// The Drive write layer: create a file from text (as it is, or converted by
// Drive into a Google Doc or Sheet), create a folder or a shortcut, list a
// folder or the account's shared drives, replace or extend a file's content,
// change its name, description, star or custom properties, move it, copy it,
// and trash or untrash it. Sharing, permanent delete, binary content, comments
// and revisions are out. Every request goes through driveFetch
// (src/drive.ts), which allows these endpoints and refuses every permissions
// path and every DELETE; this file builds relative paths only.
//
// Each tool makes at most one write request, so "nothing was changed" is true
// of every refusal. The request helpers mirror the mail layer's (callWrite and
// Refusal in src/mail.ts), so the two can be made one later.
//
// Which calls to make, and several things learned against the live API, come
// from taylorwilsdon/google_workspace_mcp (MIT licence, gdrive/drive_tools.py
// and gdrive/drive_helpers.py): a conversion is an upload whose metadata names
// the Google type while the media part keeps the source type; replacing a
// Google Doc's content is the same conversion, and any other file keeps its
// own type; a move skips the destination when it removes parents; the default
// `user` corpus misses shared drives; and the seam rule for append and
// prepend, which is that project's _splice_content.

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { DRIVE_API, DRIVE_PREFIX, DRIVE_UPLOAD_PREFIX, escapeQueryValue, isTextual, json, request } from "./drive.js";
import type { Env } from "./env.js";
import { apiError, errorReasonsOf, type GoogleClient } from "./google.js";

const GOOGLE_PREFIX = "application/vnd.google-apps.";
export const FOLDER = `${GOOGLE_PREFIX}folder`;
export const SHORTCUT = `${GOOGLE_PREFIX}shortcut`;
export const GOOGLE_DOC = `${GOOGLE_PREFIX}document`;
export const GOOGLE_SHEET = `${GOOGLE_PREFIX}spreadsheet`;

/**
 * The most content one call may carry, in UTF-8 bytes. Drive's one-request
 * uploads (uploadType=media and multipart) take 5 MB at most; a Worker holds
 * the content several times over while it handles the call (the request body,
 * the parsed string, the encoded upload) inside 128 MB; and drive_read_file
 * returns 200,000 characters. Two megabytes is well under the first two and
 * ten times the third.
 */
export const CONTENT_MAX_BYTES = 2_000_000;

/** The text types `content` may be. Drive stores the file as this type, or converts from it. */
export const CONTENT_TYPES = [
	"text/plain",
	"text/markdown",
	"text/html",
	"text/csv",
	"text/tab-separated-values",
	"application/rtf",
] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

/** The text types Drive converts into each Google type. The binary sources (DOCX, XLSX, PPTX) need binary upload. */
export const CONVERSION_SOURCES: Record<string, readonly ContentType[]> = {
	[GOOGLE_DOC]: ["text/plain", "text/markdown", "text/html", "application/rtf"],
	[GOOGLE_SHEET]: ["text/csv", "text/tab-separated-values"],
};

const WRITE_FIELDS =
	"id,name,mimeType,description,parents,webViewLink,trashed,starred,properties,size,shortcutDetails(targetId,targetMimeType)";
const LIST_FIELDS = "id,name,mimeType,modifiedTime,size,webViewLink,driveId,shortcutDetails(targetId,targetMimeType)";

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const record = (value: unknown) =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

/**
 * Drive's own answer that a request can't be done as asked. Like a read's "not
 * found", it isn't a reach failure, so it isn't one of the error classes: the
 * tool reports it as an error naming what Google said, never as success.
 */
export interface Refusal {
	refused: "not_found" | "rejected";
	/** Google's own message, when it sent one. Untrusted: sanitise before showing. */
	detail?: string;
}

export function isRefusal(value: object): value is Refusal {
	return "refused" in value;
}

// A 403 with one of these reasons is Drive's answer about this file, folder or
// account's storage, which trying again or reconnecting won't change: the
// account can view the file but not edit it, the storage is full, a shared
// drive's rules forbid the move. The names are Google's (its "Resolve errors"
// guide for the Drive API), plus two it has used for the same things. A 403
// that is a missing scope, a disabled API or a rate limit isn't here, and goes
// to apiError like every other failure.
const WRITE_REFUSALS = [
	"insufficientFilePermissions",
	"appNotAuthorizedToFile",
	"fileNotWritable",
	"cannotAddParent",
	"storageQuotaExceeded",
	"domainPolicy",
	"teamDriveFileLimitExceeded",
	"numChildrenInNonRootLimitExceeded",
	"teamDriveHierarchyTooDeep",
	"myDriveHierarchyDepthLimitExceeded",
	"teamDriveMembershipRequired",
	"teamDrivesFolderMoveInNotSupported",
	"teamDrivesParentLimit",
	"fileOwnerNotMemberOfTeamDrive",
	"fileWriterTeamDriveMoveInDisabled",
	"activeItemCreationLimitExceeded",
];

/**
 * The Refusal a non-2xx answer is, or undefined when it is a failure for
 * apiError. A 404 is an id in the request not being there; a 400 is Drive
 * rejecting the request itself (a parent that isn't a folder, content it can't
 * convert); a 403 counts only with one of WRITE_REFUSALS. Reads a clone, so
 * apiError can still read the response.
 */
async function refusalOf(response: Response): Promise<Refusal | undefined> {
	const { status } = response;
	if (status !== 404 && status !== 400 && status !== 403) return undefined;
	if (status === 403) {
		const reasons = await errorReasonsOf(response);
		if (!reasons.some((reason) => WRITE_REFUSALS.includes(reason))) return undefined;
	}
	let detail: string | undefined;
	try {
		detail = text(record(record(await response.clone().json())?.error)?.message);
	} catch {
		detail = undefined;
	}
	return { refused: status === 404 ? "not_found" : "rejected", detail };
}

/** A GET whose 404, 400 or file-level 403 is Drive's answer, not a reach failure. */
async function callRead(accessToken: string, account: string, path: string): Promise<Response | Refusal> {
	const response = await request(accessToken, account, path);
	if (response.ok) return response;
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, DRIVE_API);
}

/**
 * A write to Drive: a JSON body, or with `contentType` a body sent as it is
 * (an upload). What Drive refuses comes back as a Refusal (see refusalOf).
 * Every other failure is mapped by apiError.
 */
export async function callWrite(
	accessToken: string,
	account: string,
	method: "POST" | "PATCH",
	path: string,
	body: unknown,
	contentType?: string,
): Promise<Response | Refusal> {
	const init: RequestInit =
		contentType === undefined
			? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
			: { method, headers: { "Content-Type": contentType }, body: body as string };
	const response = await request(accessToken, account, path, init);
	if (response.ok) return response;
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, DRIVE_API);
}

/** What a shortcut points at, as far as Google said. */
export interface ShortcutTarget {
	id?: string;
	mimeType?: string;
}

/** A file as a write's response describes it. A field Google left out is undefined, never made up. */
export interface WrittenFile {
	id?: string;
	name?: string;
	mimeType?: string;
	description?: string;
	parents?: string[];
	webViewLink?: string;
	trashed?: boolean;
	starred?: boolean;
	/** The file's custom properties. */
	properties?: Record<string, string>;
	/** Bytes, as Google's decimal string. Google files have none. */
	size?: string;
	/** Set when the file is a shortcut. */
	shortcut?: ShortcutTarget;
}

function toShortcut(raw: unknown): ShortcutTarget | undefined {
	const details = record(raw);
	return details ? { id: text(details.targetId), mimeType: text(details.targetMimeType) } : undefined;
}

function toWritten(raw: Record<string, unknown>): WrittenFile {
	const properties = record(raw.properties);
	return {
		id: text(raw.id),
		name: text(raw.name),
		mimeType: text(raw.mimeType),
		description: text(raw.description),
		parents: Array.isArray(raw.parents) ? raw.parents.filter((id): id is string => typeof id === "string") : undefined,
		webViewLink: text(raw.webViewLink),
		trashed: typeof raw.trashed === "boolean" ? raw.trashed : undefined,
		starred: typeof raw.starred === "boolean" ? raw.starred : undefined,
		properties: properties
			? Object.fromEntries(
					Object.entries(properties).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
				)
			: undefined,
		size: text(raw.size),
		shortcut: toShortcut(raw.shortcutDetails),
	};
}

/** The query every write carries: shared drives as GMX-11's reads treat them, and the fields a result reports. */
function writeQuery(extra: Record<string, string> = {}): string {
	return new URLSearchParams({ ...extra, supportsAllDrives: "true", fields: WRITE_FIELDS }).toString();
}

function filePath(fileId: string, suffix = ""): string {
	return `${DRIVE_PREFIX}files/${encodeURIComponent(fileId)}${suffix}`;
}

async function written(response: Response | Refusal, account: string): Promise<WrittenFile | Refusal> {
	return isRefusal(response) ? response : toWritten(await json(response, account));
}

export interface NewFile {
	name: string;
	content: string;
	contentType: ContentType;
	/** A Google type for Drive to convert the content into, or undefined to store it as it is. */
	convertTo?: typeof GOOGLE_DOC | typeof GOOGLE_SHEET;
	parent?: string;
	description?: string;
}

/**
 * A multipart/related body: the file's metadata, then its content. The
 * boundary is random, and redrawn if the content happens to contain it.
 */
export function multipartBody(metadata: unknown, content: string, contentType: string) {
	let boundary: string;
	do {
		boundary = `gmux-${crypto.randomUUID()}`;
	} while (content.includes(boundary));
	const body = [
		`--${boundary}`,
		"Content-Type: application/json; charset=UTF-8",
		"",
		JSON.stringify(metadata),
		`--${boundary}`,
		`Content-Type: ${contentType}; charset=UTF-8`,
		"",
		content,
		`--${boundary}--`,
		"",
	].join("\r\n");
	return { body, contentType: `multipart/related; boundary=${boundary}` };
}

/**
 * Creates a file from text in one upload. With `convertTo`, the metadata names
 * the Google type and the media part keeps the source type, which is what has
 * Drive import the text as a Google Doc or Sheet.
 */
export async function createFile(
	env: Env,
	client: GoogleClient,
	account: string,
	file: NewFile,
): Promise<WrittenFile | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = { name: file.name, mimeType: file.convertTo ?? file.contentType };
	if (file.parent) metadata.parents = [file.parent];
	if (file.description !== undefined) metadata.description = file.description;
	const upload = multipartBody(metadata, file.content, file.contentType);
	const path = `${DRIVE_UPLOAD_PREFIX}files?${writeQuery({ uploadType: "multipart" })}`;
	return written(await callWrite(accessToken, account, "POST", path, upload.body, upload.contentType), account);
}

/** Creates an empty folder, in `parent` or at the top of My Drive. */
export async function createFolder(
	env: Env,
	client: GoogleClient,
	account: string,
	folder: { name: string; parent?: string; description?: string },
): Promise<WrittenFile | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = { name: folder.name, mimeType: FOLDER };
	if (folder.parent) metadata.parents = [folder.parent];
	if (folder.description !== undefined) metadata.description = folder.description;
	const path = `${DRIVE_PREFIX}files?${writeQuery()}`;
	return written(await callWrite(accessToken, account, "POST", path, metadata), account);
}

/**
 * Creates a shortcut to an existing file or folder: a pointer that shows the
 * target in a second place without copying it. It changes nobody's access to
 * the target.
 */
export async function createShortcut(
	env: Env,
	client: GoogleClient,
	account: string,
	shortcut: { name: string; target: string; parent?: string },
): Promise<WrittenFile | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = {
		name: shortcut.name,
		mimeType: SHORTCUT,
		shortcutDetails: { targetId: shortcut.target },
	};
	if (shortcut.parent) metadata.parents = [shortcut.parent];
	const path = `${DRIVE_PREFIX}files?${writeQuery()}`;
	return written(await callWrite(accessToken, account, "POST", path, metadata), account);
}

/** One child of a folder, as the list describes it. Empty strings where Google said nothing. */
export interface ListedItem {
	id: string;
	name: string;
	mimeType: string;
	modifiedTime?: string;
	size?: string;
	webViewLink?: string;
	/** The shared drive the item is in, when it is in one. */
	driveId?: string;
	shortcut?: ShortcutTarget;
}

function toListed(raw: unknown): ListedItem {
	const item = record(raw) ?? {};
	return {
		id: text(item.id) ?? "",
		name: text(item.name) ?? "",
		mimeType: text(item.mimeType) ?? "",
		modifiedTime: text(item.modifiedTime),
		size: text(item.size),
		webViewLink: text(item.webViewLink),
		driveId: text(item.driveId),
		shortcut: toShortcut(item.shortcutDetails),
	};
}

export interface FolderListing {
	/** The folder itself, as Google described it. */
	folder: WrittenFile;
	/** Set when the id is a file of this type, not a folder. Nothing was listed. */
	notAFolder?: string;
	items: ListedItem[];
	/** Google's token for the next page, when there is one. */
	nextPageToken?: string;
	/** Google says it didn't look everywhere (`incompleteSearch`). */
	incompleteSearch: boolean;
}

export interface FolderListOptions {
	folderId: string;
	pageSize: number;
	pageToken?: string;
	/** Only children of this MIME type. */
	mimeType?: string;
	/** Drive's `orderBy`, as given. */
	orderBy: string;
}

/**
 * One page of a folder's direct children, trashed files left out. Two
 * requests: the folder's own metadata, so a file id isn't answered with an
 * empty list, then the list. The list asks for `allDrives`, because Drive's
 * default `user` corpus leaves out shared drives the account belongs to even
 * with includeItemsFromAllDrives set.
 */
export async function listFolder(
	env: Env,
	client: GoogleClient,
	account: string,
	options: FolderListOptions,
): Promise<FolderListing | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const found = await callRead(accessToken, account, `${filePath(options.folderId)}?${writeQuery()}`);
	if (isRefusal(found)) return found;
	const folder = toWritten(await json(found, account));
	if (folder.mimeType !== undefined && folder.mimeType !== FOLDER) {
		return { folder, notAFolder: folder.mimeType, items: [], incompleteSearch: false };
	}
	const clauses = [`'${escapeQueryValue(options.folderId)}' in parents`, "trashed = false"];
	if (options.mimeType) clauses.push(`mimeType = '${escapeQueryValue(options.mimeType)}'`);
	const params = new URLSearchParams({
		q: clauses.join(" and "),
		corpora: "allDrives",
		includeItemsFromAllDrives: "true",
		supportsAllDrives: "true",
		orderBy: options.orderBy,
		pageSize: String(options.pageSize),
		fields: `nextPageToken,incompleteSearch,files(${LIST_FIELDS})`,
	});
	if (options.pageToken) params.set("pageToken", options.pageToken);
	const listed = await callRead(accessToken, account, `${DRIVE_PREFIX}files?${params}`);
	if (isRefusal(listed)) return listed;
	const body = await json(listed, account);
	return {
		folder,
		items: (Array.isArray(body.files) ? body.files : []).map(toListed),
		nextPageToken: text(body.nextPageToken) || undefined,
		incompleteSearch: body.incompleteSearch === true,
	};
}

export interface SharedDrive {
	id: string;
	name: string;
	createdTime?: string;
	hidden: boolean;
	/** The names of the capabilities Google reports as true for this account, such as canEdit. */
	capabilities: string[];
	/** The names of the restrictions Google reports as on. */
	restrictions: string[];
}

function trueKeys(raw: unknown): string[] {
	return Object.entries(record(raw) ?? {})
		.filter(([, value]) => value === true)
		.map(([key]) => key);
}

export interface SharedDriveListing {
	drives: SharedDrive[];
	nextPageToken?: string;
}

/**
 * One page of the shared drives the account belongs to. A drive's id is also
 * the id of its top folder. Who organises a drive is a permissions read, which
 * gmux doesn't make.
 */
export async function listSharedDrives(
	env: Env,
	client: GoogleClient,
	account: string,
	options: { pageSize: number; pageToken?: string; query?: string },
): Promise<SharedDriveListing | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({
		pageSize: String(options.pageSize),
		fields: "nextPageToken,drives(id,name,createdTime,hidden,restrictions,capabilities(canManageMembers,canEdit))",
	});
	if (options.pageToken) params.set("pageToken", options.pageToken);
	if (options.query) params.set("q", options.query);
	const listed = await callRead(accessToken, account, `${DRIVE_PREFIX}drives?${params}`);
	if (isRefusal(listed)) return listed;
	const body = await json(listed, account);
	return {
		drives: (Array.isArray(body.drives) ? body.drives : []).map((raw) => {
			const drive = record(raw) ?? {};
			return {
				id: text(drive.id) ?? "",
				name: text(drive.name) ?? "",
				createdTime: text(drive.createdTime),
				hidden: drive.hidden === true,
				capabilities: trueKeys(drive.capabilities),
				restrictions: trueKeys(drive.restrictions),
			};
		}),
		nextPageToken: text(body.nextPageToken) || undefined,
	};
}

export type ContentMode = "replace" | "append" | "prepend";

/** Joins new text onto existing text, with a line break at the seam when neither side has one. */
export function spliceContent(existing: string, addition: string, mode: "append" | "prepend"): string {
	const [head, tail] = mode === "append" ? [existing, addition] : [addition, existing];
	const separator = head && !head.endsWith("\n") && !tail.startsWith("\n") ? "\n" : "";
	return `${head}${separator}${tail}`;
}

export interface ContentChange {
	content: string;
	/** What the text is. Needed for a Google Doc or Sheet; any other file keeps its own type. */
	contentType?: ContentType;
	mode: ContentMode;
}

export interface ContentUpdate {
	file: WrittenFile;
	/** The MIME type the upload carried. */
	uploadedAs: string;
	/** True when the file is a Google Doc or Sheet, which Drive re-imports from the upload. */
	converted: boolean;
}

/** gmux's own reason for not attempting a content update. No write was made. */
export interface Declined {
	declined: string;
}

export function isDeclined(value: object): value is Declined {
	return "declined" in value;
}

/**
 * Replaces a file's content, or with `append` or `prepend` adds to it, in one
 * upload. The file's metadata is read first, because what to upload depends on
 * what the file is:
 *
 * - A Google Doc or Sheet takes the text through Drive's import conversion, so
 *   the upload carries the text's own type (`contentType`) and the file stays a
 *   Doc or Sheet. Only `replace`: splicing would mean exporting and
 *   re-importing the whole document.
 * - Any other text file is stored under its own MIME type, whatever
 *   `contentType` says, so a markdown file stays markdown. For `append` and
 *   `prepend` its current content is downloaded and joined here; that is a
 *   read and then a write, not one atomic step.
 * - A shortcut, a binary file, or a Google type Drive can't import text into
 *   is declined before any write.
 */
export async function updateContent(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	change: ContentChange,
): Promise<ContentUpdate | Refusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const found = await callRead(accessToken, account, `${filePath(fileId)}?${writeQuery()}`);
	if (isRefusal(found)) return found;
	const current = toWritten(await json(found, account));
	const type = current.mimeType;
	const sources = type === undefined ? undefined : CONVERSION_SOURCES[type];
	let content = change.content;
	let uploadedAs: string;

	if (type === SHORTCUT) {
		const target = current.shortcut?.id;
		return {
			declined: `File ${fileId} is a shortcut${target ? ` to ${target}` : ""}, which has no content of its own. ${target ? `Give ${target} as the file id to change the file it points at.` : "Give the id of the file it points at."}`,
		};
	}
	if (sources) {
		if (change.mode !== "replace") {
			return {
				declined: `File ${fileId} is a Google ${type === GOOGLE_DOC ? "Doc" : "Sheet"}; \`${change.mode}\` works on plain text files only. Use \`replace\` with the whole content.`,
			};
		}
		if (!change.contentType || !sources.includes(change.contentType)) {
			return {
				declined: `File ${fileId} is a Google ${type === GOOGLE_DOC ? "Doc" : "Sheet"}, which Drive re-imports from the text: say what the text is with \`content_type\`, one of ${sources.join(", ")}.`,
			};
		}
		uploadedAs = change.contentType;
	} else if (type?.startsWith(GOOGLE_PREFIX)) {
		return { declined: `File ${fileId} is a ${type}, which Drive can't import text into.` };
	} else if (type === undefined) {
		// Google didn't say what the file is, so nothing here can be checked or kept.
		if (change.mode !== "replace" || !change.contentType) {
			return {
				declined: `Google didn't report what kind of file ${fileId} is, so gmux won't ${change.mode === "replace" ? "guess a type for the content: give `content_type`" : "add text to it: use `replace`"}.`,
			};
		}
		uploadedAs = change.contentType;
	} else {
		if (!isTextual(type) && !(CONTENT_TYPES as readonly string[]).includes(type)) {
			return { declined: `File ${fileId} is a ${type}, not a text file. gmux writes text content only.` };
		}
		uploadedAs = type;
		if (change.mode !== "replace") {
			if (current.size !== undefined && Number(current.size) > CONTENT_MAX_BYTES) {
				return {
					declined: `File ${fileId} is ${current.size} bytes already, over the ${CONTENT_MAX_BYTES} byte limit for one call.`,
				};
			}
			const existing = await callRead(accessToken, account, `${filePath(fileId)}?alt=media&supportsAllDrives=true`);
			if (isRefusal(existing)) return existing;
			content = spliceContent(await existing.text(), change.content, change.mode);
			const bytes = new TextEncoder().encode(content).length;
			if (bytes > CONTENT_MAX_BYTES) {
				return {
					declined: `With the new text the file would be ${bytes} bytes, over the ${CONTENT_MAX_BYTES} byte limit for one call.`,
				};
			}
		}
	}

	const path = `${DRIVE_UPLOAD_PREFIX}files/${encodeURIComponent(fileId)}?${writeQuery({ uploadType: "media" })}`;
	const response = await callWrite(accessToken, account, "PATCH", path, content, `${uploadedAs}; charset=UTF-8`);
	if (isRefusal(response)) return response;
	return { file: toWritten(await json(response, account)), uploadedAs, converted: sources !== undefined };
}

export interface MetadataChange {
	name?: string;
	description?: string;
	starred?: boolean;
	/** Custom properties to set. A null value removes that property. */
	properties?: Record<string, string | null>;
}

/** Changes a file's name, description, star or custom properties. Whatever is left out stays as it is. */
export async function updateMetadata(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	change: MetadataChange,
): Promise<WrittenFile | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = {};
	if (change.name !== undefined) metadata.name = change.name;
	if (change.description !== undefined) metadata.description = change.description;
	if (change.starred !== undefined) metadata.starred = change.starred;
	if (change.properties !== undefined) metadata.properties = change.properties;
	return written(
		await callWrite(accessToken, account, "PATCH", `${filePath(fileId)}?${writeQuery()}`, metadata),
		account,
	);
}

export interface MoveResult {
	file: WrittenFile;
	/** The folders the file was taken out of. */
	removed: string[];
	/** True when the file was already in the folder and nowhere else: no write was made. */
	unchanged: boolean;
}

/**
 * Moves a file into `to`. Drive wants the folder it leaves named, so without
 * `from` the file's current parents are read first and all of them are left;
 * a file with no parent this account can see is only added to `to`. The
 * destination is never among the parents removed, so a file already there
 * isn't both added and removed.
 */
export async function moveFile(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	move: { to: string; from?: string },
): Promise<MoveResult | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	let removed: string[];
	if (move.from !== undefined) {
		removed = [move.from];
	} else {
		const found = await callRead(accessToken, account, `${filePath(fileId)}?${writeQuery()}`);
		if (isRefusal(found)) return found;
		const current = toWritten(await json(found, account));
		removed = current.parents ?? [];
		if (removed.length === 1 && removed[0] === move.to) return { file: current, removed: [], unchanged: true };
	}
	removed = removed.filter((id) => id !== move.to);
	const query: Record<string, string> = { addParents: move.to };
	if (removed.length > 0) query.removeParents = removed.join(",");
	const response = await callWrite(accessToken, account, "PATCH", `${filePath(fileId)}?${writeQuery(query)}`, {});
	if (isRefusal(response)) return response;
	return { file: toWritten(await json(response, account)), removed, unchanged: false };
}

/** Copies a file. Without `name` Drive names it "Copy of ..."; without `parent` it sits beside the original. */
export async function copyFile(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	copy: { name?: string; parent?: string },
): Promise<WrittenFile | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = {};
	if (copy.name !== undefined) metadata.name = copy.name;
	if (copy.parent) metadata.parents = [copy.parent];
	return written(
		await callWrite(accessToken, account, "POST", `${filePath(fileId, "/copy")}?${writeQuery()}`, metadata),
		account,
	);
}

/**
 * Moves a file to the trash, or takes it back out. This is a metadata change
 * (`trashed`), never Drive's delete: the guard refuses DELETE outright.
 */
export async function setTrashed(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	trashed: boolean,
): Promise<WrittenFile | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	return written(
		await callWrite(accessToken, account, "PATCH", `${filePath(fileId)}?${writeQuery()}`, { trashed }),
		account,
	);
}
