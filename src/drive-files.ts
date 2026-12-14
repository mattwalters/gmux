// The Drive write layer: create a file from text (as it is, or converted by
// Drive into a Google Doc or Sheet), create a folder or a shortcut, list a
// folder or the account's shared drives, replace or extend a file's content,
// change its name, description, star or custom properties, move it, copy it,
// and trash or untrash it. Since GMX-27 also: query one account's files in
// Drive's own syntax, read a file's full metadata, its revisions and one
// shared drive, download a file or export a Google one (src/bytes.ts holds the
// rule for how bytes come back), upload binary content, and open a resumable
// upload session. Sharing is src/drive-sharing.ts and comments
// src/drive-comments.ts; permanent delete is out. Every request goes through
// driveFetch (src/drive.ts), which allows these endpoints and refuses every
// permissions write and every DELETE of a file; this file builds relative
// paths only.
//
// Each tool makes at most one write request, so "nothing was changed" is true
// of every refusal. Refusal and the JSON helpers are the shared ones in
// src/api-shapes.ts; callWrite here mirrors the mail layer's.
//
// Which calls to make, and several things learned against the live API, come
// from taylorwilsdon/google_workspace_mcp (MIT licence, gdrive/drive_tools.py
// and gdrive/drive_helpers.py): a conversion is an upload whose metadata names
// the Google type while the media part keeps the source type; replacing a
// Google Doc's content is the same conversion, and any other file keeps its
// own type; a move skips the destination when it removes parents; the default
// `user` corpus misses shared drives; a folder id may be a shortcut to a
// folder, and a copy of a shortcut copies its target; and the seam rule for
// append and prepend, which is that project's _splice_content.

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import { INLINE_MAX_BYTES, type InlineImageType, isOverCap, readCapped, sniffImage } from "./bytes.js";
import {
	commentWrite,
	DOWNLOAD_LIMIT,
	DRIVE_API,
	DRIVE_PREFIX,
	DRIVE_UPLOAD_PREFIX,
	type DriveCommentWriteCapability,
	type DriveUploadUrlCapability,
	EXPORT_FORMATS,
	type ExportFormat,
	escapeQueryValue,
	isDriveCapability,
	isDriveId,
	isKnownBinary,
	isTextual,
	request,
	type SwitchedOff,
	textFromBytes,
	uploadSessionAddress,
	uploadSessionOpen,
	versionToken,
} from "./drive.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, errorReasonsOf, fileRefusal, type GoogleClient } from "./google.js";
import { containerProblem } from "./office-text.js";

const GOOGLE_PREFIX = "application/vnd.google-apps.";
export const FOLDER = `${GOOGLE_PREFIX}folder`;
export const SHORTCUT = `${GOOGLE_PREFIX}shortcut`;
export const GOOGLE_DOC = `${GOOGLE_PREFIX}document`;
export const GOOGLE_SHEET = `${GOOGLE_PREFIX}spreadsheet`;
export const GOOGLE_SLIDES = `${GOOGLE_PREFIX}presentation`;
export const GOOGLE_DRAWING = `${GOOGLE_PREFIX}drawing`;
export const GOOGLE_SCRIPT = `${GOOGLE_PREFIX}script`;

/**
 * The most content one call may carry, in UTF-8 bytes. Drive's one-request
 * uploads (uploadType=media and multipart) take 5 MB at most; a Worker holds
 * the content several times over while it handles the call (the request body,
 * the parsed string, the encoded upload) inside 128 MB; and drive_read_file
 * returns 200,000 characters. Two megabytes is well under the first two and
 * ten times the third.
 */
export const CONTENT_MAX_BYTES = 2_000_000;

/** The text types `content` usually is. Any type isTextContentType accepts will do. */
export const CONTENT_TYPES = [
	"text/plain",
	"text/markdown",
	"text/html",
	"text/csv",
	"text/tab-separated-values",
	"application/rtf",
] as const;
/** A MIME type isTextContentType accepts. */
export type ContentType = string;

// A bare MIME type: RFC 6838's token characters and nothing else, so no line
// break, space, quote or parameter can ride into the multipart part header or
// the Content-Type header the type is written into.
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,99}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,99}$/i;

/**
 * True for a MIME type gmux will upload a string as: `text/*`,
 * `application/json`, `application/xml`, anything ending `+json` or `+xml`,
 * and `application/rtf`. The reference implementation's rule
 * (_is_text_like_mime_type), over a strictly shaped type.
 */
export function isTextContentType(value: string): boolean {
	if (!MIME_TYPE.test(value)) return false;
	const type = value.toLowerCase();
	return !type.startsWith(GOOGLE_PREFIX) && (isTextual(type) || type === "application/rtf");
}

/**
 * A caller's `content_type` as the bare lower-case type, or undefined when it
 * isn't a text type gmux uploads. `; charset=utf-8` is the one parameter
 * accepted, and dropped: every upload is sent as UTF-8 anyway.
 */
export function parseContentType(value: string): ContentType | undefined {
	const bare = value.replace(/; ?charset=utf-8$/i, "");
	return isTextContentType(bare) ? bare.toLowerCase() : undefined;
}

/** The text types Drive converts into each Google type. The binary sources (DOCX, XLSX, PPTX) need binary upload. */
export const CONVERSION_SOURCES: Record<string, readonly ContentType[]> = {
	[GOOGLE_DOC]: ["text/plain", "text/markdown", "text/html", "application/rtf"],
	[GOOGLE_SHEET]: ["text/csv", "text/tab-separated-values"],
};

const WRITE_FIELDS =
	"id,name,mimeType,description,parents,webViewLink,trashed,starred,properties,size,shortcutDetails(targetId,targetMimeType)";
const LIST_FIELDS =
	"id,name,mimeType,createdTime,modifiedTime,lastModifyingUser(displayName,emailAddress),size,webViewLink,driveId,shortcutDetails(targetId,targetMimeType)";
// A query's results also say whether each file is in the trash and, where Google reports it, who it is shared with.
const QUERY_FIELDS = `${LIST_FIELDS},trashed,permissions(type,role)`;

// The 403s that are not Drive's answer about a file: a token without the
// scope, an API that isn't enabled, and rate or quota limits. Each has its own
// error class and its own advice (reconnect, enable the API, try again), which
// apiError gives. Every other 403 is Drive refusing this request for this
// file, folder or account, whatever reason it names, and no retry changes it.
const REACH_403 = [
	"insufficientPermissions",
	"ACCESS_TOKEN_SCOPE_INSUFFICIENT",
	"accessNotConfigured",
	"SERVICE_DISABLED",
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"dailyLimitExceeded",
	"quotaExceeded",
	"sharingRateLimitExceeded",
];

/**
 * The Refusal a non-2xx Drive answer is, or undefined when it is a failure for
 * apiError. A 404 is an id in the request not being there. A 400 is Drive
 * rejecting the request itself (a parent that isn't a folder, content it can't
 * convert). A 403 is a refusal unless its reason is one of REACH_403: the
 * account can view the file but not edit it, the storage is full, a shared
 * drive's or a domain's rules forbid it, and whatever else Drive names. On a
 * write, a 409 or 412 (the file changed underneath) and a 413 (the content is
 * too large) are refusals too. `detail` is Google's own message, untrusted.
 * Reads a clone, so apiError can still read the response.
 */
export async function driveRefusal(response: Response, kind: "read" | "write"): Promise<Refusal | undefined> {
	const { status } = response;
	const onWrite = kind === "write" && (status === 409 || status === 412 || status === 413);
	if (status !== 404 && status !== 400 && status !== 403 && !onWrite) return undefined;
	if (status === 403) {
		const reasons = await errorReasonsOf(response);
		if (reasons.some((reason) => REACH_403.includes(reason))) return undefined;
	}
	const { detail } = await rejection(response.clone());
	if (status === 404) return { refused: "not_found", detail };
	if (status === 413) {
		return {
			refused: "rejected",
			detail: `the content is too large for Drive (HTTP 413)${detail ? `: ${detail}` : ""}`,
		};
	}
	return { refused: "rejected", detail };
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing came back, so it may or may
 * not have happened. Neither is a reach failure to retry blind: retrying a
 * create or a copy would make a second file. The same shape as Calendar's
 * (src/calendar.ts).
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer";
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/** gmux's own reason for not attempting a write. No write was made. */
export interface Declined {
	declined: string;
}

export function isDeclined(value: object): value is Declined {
	return "declined" in value;
}

/** A GET whose 404, 400 or file-level 403 is Drive's answer, not a reach failure. */
export async function callRead(accessToken: string, account: string, path: string): Promise<Response | Refusal> {
	const response = await request(accessToken, account, path);
	if (response.ok) return response;
	const refusal = await driveRefusal(response, "read");
	if (refusal) return refusal;
	throw await apiError(account, response, DRIVE_API);
}

// The only file fields a request body here may set. Anything that changes who
// can reach a file or what they may do with it (its permission lists,
// `writersCanShare`, `copyRequiresWriterPermission`) is not among them, and
// GMX-27 is where that is decided, not here.
const METADATA_KEYS = [
	"name",
	"mimeType",
	"parents",
	"description",
	"starred",
	"properties",
	"trashed",
	"shortcutDetails",
] as const;

/**
 * `values` as a Drive file resource for a request body: only METADATA_KEYS,
 * and of a shortcut only its target. Throws on any other key, which is a bug
 * in the calling code, not something Google said.
 */
export function fileMetadata(values: Record<string, unknown>): Record<string, unknown> {
	const stranger = Object.keys(values).find((key) => !(METADATA_KEYS as readonly string[]).includes(key));
	if (stranger !== undefined) throw new Error(`gmux Drive code refused to set the file field ${stranger}`);
	const body: Record<string, unknown> = {};
	for (const key of METADATA_KEYS) {
		if (values[key] === undefined) continue;
		body[key] = key === "shortcutDetails" ? { targetId: record(values[key])?.targetId } : values[key];
	}
	return body;
}

/**
 * One write request. A JSON body is a file resource and goes through
 * fileMetadata; with `contentType` the body is sent as it is (an upload).
 * What Drive refuses comes back as a Refusal (see driveRefusal), and every
 * other failure is mapped by apiError. When the write isn't `repeatable`, a
 * network failure once the request is on its way is `no_answer`: it may have
 * happened, and doing it again would do it twice.
 */
async function send(
	accessToken: string,
	account: string,
	method: "POST" | "PATCH",
	path: string,
	body: unknown,
	contentType: string | undefined,
	repeatable: boolean,
): Promise<Response | Refusal | Unconfirmed> {
	const init: RequestInit =
		contentType === undefined
			? {
					method,
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(fileMetadata(record(body) ?? {})),
				}
			: { method, headers: { "Content-Type": contentType }, body: body as string | Blob };
	let response: Response;
	try {
		response = await request(accessToken, account, path, init);
	} catch (error) {
		// `request` throws this class only for a fetch that threw; the guard's refusals are plain errors.
		if (!repeatable && error instanceof UpstreamUnavailableError) return { unconfirmed: "no_answer" };
		throw error;
	}
	if (response.ok) return response;
	const refusal = await driveRefusal(response, "write");
	if (refusal) return refusal;
	throw await apiError(account, response, DRIVE_API);
}

/**
 * A write to Drive that is safe to repeat: a JSON file resource, or with
 * `contentType` a body sent as it is (an upload). What Drive refuses comes
 * back as a Refusal (see driveRefusal). Every other failure is mapped by
 * apiError, a network failure included.
 */
export async function callWrite(
	accessToken: string,
	account: string,
	method: "POST" | "PATCH",
	path: string,
	body: unknown,
	contentType?: string,
): Promise<Response | Refusal> {
	const answer = await send(accessToken, account, method, path, body, contentType, true);
	// Unreachable: a repeatable send never reports `no_answer`.
	if (!(answer instanceof Response) && isUnconfirmed(answer)) throw new UpstreamUnavailableError(account);
	return answer;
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

/** The file in a write's 2xx answer, or `unreadable_answer` when the body isn't a JSON object. */
async function writtenFile(response: Response): Promise<WrittenFile | Unconfirmed> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return toWritten(parsed as Record<string, unknown>);
		}
	} catch {
		// fall through: the write was accepted, its answer just can't be read
	}
	return { unconfirmed: "unreadable_answer" };
}

/** An id the caller gave that was a shortcut, and the id it points at, which was used instead. */
export interface Followed {
	given: string;
	target: string;
}

/** What a write did: the file as Google's answer describes it, and any shortcut followed on the way. */
export interface Written {
	file: WrittenFile;
	followed: Followed[];
}

export type WriteOutcome = Written | Refusal | Declined | Unconfirmed;

async function outcome(answer: Response | Refusal | Unconfirmed, followed: Followed[]): Promise<WriteOutcome> {
	if (!(answer instanceof Response)) return answer;
	const file = await writtenFile(answer);
	return isUnconfirmed(file) ? file : { file, followed };
}

/** A folder id as Drive knows it. */
interface ResolvedFolder {
	/** The folder's own id: `root` as the real id behind the alias, a shortcut as the folder it points at. */
	id: string;
	followed?: Followed;
}

/**
 * Reads the folder a caller named, before a write uses it, as the reference's
 * resolve_folder_id does. `root` comes back as the real id Drive reports
 * parents by. A shortcut to a folder comes back as that folder. An id that is
 * a file, or a shortcut to one, is declined here instead of being sent for
 * Drive to reject. When Google doesn't say what the id is, it is used as
 * given.
 */
async function resolveFolder(
	accessToken: string,
	account: string,
	given: string,
): Promise<ResolvedFolder | Refusal | Declined> {
	const fields = "id,mimeType,shortcutDetails(targetId,targetMimeType)";
	const params = new URLSearchParams({ supportsAllDrives: "true", fields });
	const found = await callRead(accessToken, account, `${filePath(given)}?${params}`);
	if (isRefusal(found)) {
		return found.refused === "not_found" ? { declined: `No folder with id ${given} is visible to ${account}.` } : found;
	}
	const folder = toWritten(await json(found, account));
	if (folder.mimeType === SHORTCUT) {
		const target = folder.shortcut;
		if (target?.id === undefined || !isDriveId(target.id) || target.mimeType !== FOLDER) {
			return {
				declined: `${given} is a shortcut${target?.mimeType ? ` to a ${target.mimeType}` : ""}, not a folder or a shortcut to one.`,
			};
		}
		return { id: target.id, followed: { given, target: target.id } };
	}
	if (folder.mimeType !== undefined && folder.mimeType !== FOLDER) {
		return { declined: `${given} is a ${folder.mimeType}, not a folder.` };
	}
	return { id: folder.id !== undefined && isDriveId(folder.id) ? folder.id : given };
}

const isResolved = (value: ResolvedFolder | Refusal | Declined): value is ResolvedFolder => "id" in value;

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
 * boundary is random, and redrawn if the content happens to contain it. The
 * content type goes into a part header, so anything but a bare text type is a
 * bug in the calling code.
 */
export function multipartBody(metadata: Record<string, unknown>, content: string, contentType: string) {
	if (!isTextContentType(contentType)) throw new Error("gmux Drive code refused a content type for an upload");
	let boundary: string;
	do {
		boundary = `gmux-${crypto.randomUUID()}`;
	} while (content.includes(boundary));
	const body = [
		`--${boundary}`,
		"Content-Type: application/json; charset=UTF-8",
		"",
		JSON.stringify(fileMetadata(metadata)),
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
 * Drive import the text as a Google Doc or Sheet. A create isn't repeatable:
 * see Unconfirmed.
 */
export async function createFile(
	env: Env,
	client: GoogleClient,
	account: string,
	file: NewFile,
): Promise<WriteOutcome> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = { name: file.name, mimeType: file.convertTo ?? file.contentType };
	const followed: Followed[] = [];
	if (file.parent) {
		const parent = await resolveFolder(accessToken, account, file.parent);
		if (!isResolved(parent)) return parent;
		if (parent.followed) followed.push(parent.followed);
		metadata.parents = [parent.id];
	}
	if (file.description !== undefined) metadata.description = file.description;
	const upload = multipartBody(metadata, file.content, file.contentType);
	const path = `${DRIVE_UPLOAD_PREFIX}files?${writeQuery({ uploadType: "multipart" })}`;
	return outcome(await send(accessToken, account, "POST", path, upload.body, upload.contentType, false), followed);
}

/** Creates an empty folder, in `parent` or at the top of My Drive. */
export async function createFolder(
	env: Env,
	client: GoogleClient,
	account: string,
	folder: { name: string; parent?: string; description?: string },
): Promise<WriteOutcome> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = { name: folder.name, mimeType: FOLDER };
	const followed: Followed[] = [];
	if (folder.parent) {
		const parent = await resolveFolder(accessToken, account, folder.parent);
		if (!isResolved(parent)) return parent;
		if (parent.followed) followed.push(parent.followed);
		metadata.parents = [parent.id];
	}
	if (folder.description !== undefined) metadata.description = folder.description;
	const path = `${DRIVE_PREFIX}files?${writeQuery()}`;
	return outcome(await send(accessToken, account, "POST", path, metadata, undefined, false), followed);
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
): Promise<WriteOutcome> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = {
		name: shortcut.name,
		mimeType: SHORTCUT,
		shortcutDetails: { targetId: shortcut.target },
	};
	const followed: Followed[] = [];
	if (shortcut.parent) {
		const parent = await resolveFolder(accessToken, account, shortcut.parent);
		if (!isResolved(parent)) return parent;
		if (parent.followed) followed.push(parent.followed);
		metadata.parents = [parent.id];
	}
	const path = `${DRIVE_PREFIX}files?${writeQuery()}`;
	return outcome(await send(accessToken, account, "POST", path, metadata, undefined, false), followed);
}

/** One child of a folder, as the list describes it. Empty strings where Google said nothing. */
export interface ListedItem {
	id: string;
	name: string;
	mimeType: string;
	createdTime?: string;
	modifiedTime?: string;
	/** Who last changed it, as Google names them: a display name, an email address, or both. */
	lastModifiedBy?: { name?: string; email?: string };
	size?: string;
	webViewLink?: string;
	/** The shared drive the item is in, when it is in one. */
	driveId?: string;
	shortcut?: ShortcutTarget;
	/** Whether it is in the trash, where the listing asked. */
	trashed?: boolean;
	/** The role anyone with the link has, when Google reported the file's permissions and one is for anyone. */
	linkRole?: string;
}

function toListed(raw: unknown): ListedItem {
	const item = record(raw) ?? {};
	const modifier = record(item.lastModifyingUser);
	return {
		id: text(item.id) ?? "",
		name: text(item.name) ?? "",
		mimeType: text(item.mimeType) ?? "",
		createdTime: text(item.createdTime),
		modifiedTime: text(item.modifiedTime),
		lastModifiedBy: modifier ? { name: text(modifier.displayName), email: text(modifier.emailAddress) } : undefined,
		size: text(item.size),
		webViewLink: text(item.webViewLink),
		driveId: text(item.driveId),
		shortcut: toShortcut(item.shortcutDetails),
		trashed: typeof item.trashed === "boolean" ? item.trashed : undefined,
		linkRole: (Array.isArray(item.permissions) ? item.permissions : [])
			.map((permission) => record(permission))
			.filter((permission) => permission?.type === "anyone")
			.map((permission) => text(permission?.role))
			.find((role) => role !== undefined),
	};
}

export interface FolderListing {
	/** The folder itself, as Google described it. */
	folder: WrittenFile;
	/** Set when the id is a file of this type, not a folder. Nothing was listed. */
	notAFolder?: string;
	/** The children, or undefined when Google's answer carried no list at all: unknown, not empty. */
	items?: ListedItem[];
	/** Google's token for the next page, when there is one. */
	nextPageToken?: string;
	/** Google says it didn't look everywhere (`incompleteSearch`). */
	incompleteSearch: boolean;
}

export type Corpora = "user" | "drive" | "allDrives" | "domain";

export interface FolderListOptions {
	folderId: string;
	pageSize: number;
	pageToken?: string;
	/** Only children of this MIME type. */
	mimeType?: string;
	/** Drive's `orderBy`, as given. */
	orderBy: string;
	/** A shared drive to keep the listing to. */
	driveId?: string;
	/** Drive's `corpora`. Defaults to `drive` with `driveId`, and `allDrives` without. */
	corpora?: Corpora;
}

/**
 * One page of a folder's direct children, trashed files left out. Two
 * requests: the folder's own metadata, so a file id isn't answered with an
 * empty list, then the list. Without a drive the list asks for `allDrives`,
 * because Drive's default `user` corpus leaves out shared drives the account
 * belongs to even with includeItemsFromAllDrives set; `allDrives` is also the
 * corpus Google may answer incompletely, which one `driveId` avoids.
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
		corpora: options.corpora ?? (options.driveId ? "drive" : "allDrives"),
		includeItemsFromAllDrives: "true",
		supportsAllDrives: "true",
		orderBy: options.orderBy,
		pageSize: String(options.pageSize),
		fields: `nextPageToken,incompleteSearch,files(${LIST_FIELDS})`,
	});
	if (options.driveId) params.set("driveId", options.driveId);
	if (options.pageToken) params.set("pageToken", options.pageToken);
	const listed = await callRead(accessToken, account, `${DRIVE_PREFIX}files?${params}`);
	if (isRefusal(listed)) return listed;
	const body = await json(listed, account);
	return {
		folder,
		items: Array.isArray(body.files) ? body.files.map(toListed) : undefined,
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
	/** The drives, or undefined when Google's answer carried no list at all: unknown, not none. */
	drives?: SharedDrive[];
	nextPageToken?: string;
}

/**
 * One page of the shared drives the account belongs to. A drive's id is also
 * the id of its top folder.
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
		drives: Array.isArray(body.drives) ? body.drives.map(toSharedDrive) : undefined,
		nextPageToken: text(body.nextPageToken) || undefined,
	};
}

function toSharedDrive(raw: unknown): SharedDrive {
	const drive = record(raw) ?? {};
	return {
		id: text(drive.id) ?? "",
		name: text(drive.name) ?? "",
		createdTime: text(drive.createdTime),
		hidden: drive.hidden === true,
		capabilities: trueKeys(drive.capabilities),
		restrictions: trueKeys(drive.restrictions),
	};
}

/**
 * One shared drive's metadata, with everything Google says the account can do
 * in it. Who belongs to it is listPermissions (src/drive-sharing.ts) on the
 * drive's id.
 */
export async function getSharedDrive(
	env: Env,
	client: GoogleClient,
	account: string,
	driveId: string,
): Promise<SharedDrive | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({ fields: "id,name,createdTime,hidden,restrictions,capabilities" });
	const found = await callRead(accessToken, account, `${DRIVE_PREFIX}drives/${encodeURIComponent(driveId)}?${params}`);
	if (isRefusal(found)) return found;
	return toSharedDrive(await json(found, account));
}

export type ContentMode = "replace" | "append" | "prepend";

/** Joins new text onto existing text, with a line break at the seam when neither side has one. */
export function spliceContent(existing: string, addition: string, mode: "append" | "prepend"): string {
	const [head, tail] = mode === "append" ? [existing, addition] : [addition, existing];
	const separator = head && !head.endsWith("\n") && !tail.startsWith("\n") ? "\n" : "";
	return `${head}${separator}${tail}`;
}

const BOM = "\uFEFF";

/**
 * `bytes` as text, or undefined when they aren't valid UTF-8. Decoded
 * strictly: a lenient decode would turn every byte it couldn't read into
 * U+FFFD, and writing that back would destroy the file. A byte-order mark is
 * kept, as the first character.
 */
export function decodeUtf8(bytes: ArrayBuffer | Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

/** spliceContent, with the existing text's byte-order mark kept at the very start. */
export function spliceKeepingBom(existing: string, addition: string, mode: "append" | "prepend"): string {
	if (!existing.startsWith(BOM)) return spliceContent(existing, addition, mode);
	return `${BOM}${spliceContent(existing.slice(1), addition, mode)}`;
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
 *   `prepend` its current content is downloaded, decoded strictly as UTF-8 and
 *   joined here; that is a read and then a write, not one atomic step.
 * - A shortcut, a binary file, a file that isn't UTF-8 (for `append` and
 *   `prepend`), or a Google type Drive can't import text into is declined
 *   before any write.
 *
 * The upload isn't treated as repeatable (a second `append` would add the text
 * twice): see Unconfirmed.
 */
export async function updateContent(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	change: ContentChange,
): Promise<ContentUpdate | Refusal | Declined | Unconfirmed> {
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
		if (!isTextContentType(type)) {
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
			const decoded = decodeUtf8(await existing.arrayBuffer());
			if (decoded === undefined) {
				return {
					declined: `File ${fileId} isn't valid UTF-8 text, so adding to it here would damage what it holds. Use \`replace\` with the whole content, which stores it as UTF-8.`,
				};
			}
			content = spliceKeepingBom(decoded, change.content, change.mode);
			const bytes = new TextEncoder().encode(content).length;
			if (bytes > CONTENT_MAX_BYTES) {
				return {
					declined: `With the new text the file would be ${bytes} bytes, over the ${CONTENT_MAX_BYTES} byte limit for one call.`,
				};
			}
		}
	}

	const path = `${DRIVE_UPLOAD_PREFIX}files/${encodeURIComponent(fileId)}?${writeQuery({ uploadType: "media" })}`;
	const answer = await send(accessToken, account, "PATCH", path, content, `${uploadedAs}; charset=UTF-8`, false);
	if (!(answer instanceof Response)) return answer;
	const file = await writtenFile(answer);
	return isUnconfirmed(file) ? file : { file, uploadedAs, converted: sources !== undefined };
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
): Promise<WriteOutcome> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = {};
	if (change.name !== undefined) metadata.name = change.name;
	if (change.description !== undefined) metadata.description = change.description;
	if (change.starred !== undefined) metadata.starred = change.starred;
	if (change.properties !== undefined) metadata.properties = change.properties;
	const path = `${filePath(fileId)}?${writeQuery()}`;
	return outcome(await send(accessToken, account, "PATCH", path, metadata, undefined, true), []);
}

export interface MoveResult {
	file: WrittenFile;
	/** The destination folder's own id: `root` and a shortcut already resolved. */
	to: string;
	/** The file's parents as Google reported them before the move, or undefined when it didn't. */
	before?: string[];
	/** The folders the request asked Drive to take the file out of. */
	removed: string[];
	followed: Followed[];
	/** True when the file was already in the folder with nothing to leave: no write was made. */
	unchanged: boolean;
}

/**
 * Moves a file into `to`. The file's parents are read first, and so is each
 * folder named, so `root` and a shortcut to a folder are compared by the real
 * id Drive reports parents by. Without `from` the file leaves every parent it
 * has; with `from`, a folder the file isn't in is declined, not sent. The
 * destination is never among the parents removed, and isn't added again when
 * the file is already in it, so no request both adds and removes one folder.
 */
export async function moveFile(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	move: { to: string; from?: string },
): Promise<MoveResult | Refusal | Declined | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const found = await callRead(accessToken, account, `${filePath(fileId)}?${writeQuery()}`);
	if (isRefusal(found)) return found;
	const current = toWritten(await json(found, account));
	const before = current.parents;
	const followed: Followed[] = [];

	const to = await resolveFolder(accessToken, account, move.to);
	if (!isResolved(to)) return to;
	if (to.followed) followed.push(to.followed);

	let removed: string[];
	if (move.from === undefined) {
		removed = before ?? [];
	} else {
		const from = await resolveFolder(accessToken, account, move.from);
		if (!isResolved(from)) return from;
		if (from.followed) followed.push(from.followed);
		if (before !== undefined && !before.includes(from.id)) {
			return {
				declined: `File ${fileId} isn't in folder ${from.id}: Google lists its parents as ${before.join(", ") || "none"}. Leave \`from_folder_id\` out to take it out of every folder it is in.`,
			};
		}
		removed = [from.id];
	}
	removed = removed.filter((id) => id !== to.id);
	const alreadyThere = before?.includes(to.id) === true;
	if (alreadyThere && removed.length === 0) {
		return { file: current, to: to.id, before, removed: [], followed, unchanged: true };
	}
	const query: Record<string, string> = {};
	if (!alreadyThere) query.addParents = to.id;
	if (removed.length > 0) query.removeParents = removed.join(",");
	// Repeatable: the same move again leaves the file where it now is.
	const answer = await send(
		accessToken,
		account,
		"PATCH",
		`${filePath(fileId)}?${writeQuery(query)}`,
		{},
		undefined,
		true,
	);
	if (!(answer instanceof Response)) return answer;
	const file = await writtenFile(answer);
	return isUnconfirmed(file) ? file : { file, to: to.id, before, removed, followed, unchanged: false };
}

/**
 * Copies a file. Without `name` Drive names it "Copy of ..."; without `parent`
 * it sits beside the original. The file is read first: a shortcut is followed,
 * so the copy is of the file it points at, not a second shortcut. A copy isn't
 * repeatable: see Unconfirmed.
 */
export async function copyFile(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	copy: { name?: string; parent?: string },
): Promise<WriteOutcome> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const prepared = await prepareCopy(accessToken, account, fileId, copy);
	if (!("sourceId" in prepared)) return prepared;
	const path = `${filePath(prepared.sourceId, "/copy")}?${writeQuery()}`;
	return outcome(
		await send(accessToken, account, "POST", path, prepared.metadata, undefined, false),
		prepared.followed,
	);
}

/**
 * copyFile, with the file's open comments carried over to the copy. That is a
 * comment write, so it takes the comment-write capability, checks it before
 * anything else (not even a token is fetched without it), and sends the copy
 * through commentWrite (src/drive.ts), which checks it again.
 */
export async function copyFileWithComments(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	copy: { name?: string; parent?: string },
	capability: DriveCommentWriteCapability | null,
): Promise<WriteOutcome | SwitchedOff> {
	if (!isDriveCapability(capability, "comment-write")) return { switchedOff: "comment_write" };
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const prepared = await prepareCopy(accessToken, account, fileId, copy);
	if (!("sourceId" in prepared)) return prepared;
	let answer: Response | SwitchedOff;
	try {
		answer = await commentWrite(accessToken, account, capability, {
			kind: "copy",
			fileId: prepared.sourceId,
			name: copy.name,
			parents: prepared.metadata.parents as string[] | undefined,
			fields: WRITE_FIELDS,
		});
	} catch (error) {
		if (error instanceof UpstreamUnavailableError) return { unconfirmed: "no_answer" };
		throw error;
	}
	if (!(answer instanceof Response)) return answer;
	return outcome(await settle(answer, account), prepared.followed);
}

/** What a copy needs before it is sent: the file to copy (a shortcut's target), the new file's metadata, and what was followed. */
async function prepareCopy(
	accessToken: string,
	account: string,
	fileId: string,
	copy: { name?: string; parent?: string },
): Promise<{ sourceId: string; metadata: Record<string, unknown>; followed: Followed[] } | Refusal | Declined> {
	const found = await callRead(accessToken, account, `${filePath(fileId)}?${writeQuery()}`);
	if (isRefusal(found)) return found;
	const source = toWritten(await json(found, account));
	const followed: Followed[] = [];
	let sourceId = fileId;
	if (source.mimeType === SHORTCUT) {
		const target = source.shortcut?.id;
		if (target === undefined || !isDriveId(target)) {
			return { declined: `File ${fileId} is a shortcut, and Google didn't report what it points at.` };
		}
		followed.push({ given: fileId, target });
		sourceId = target;
	}
	const metadata: Record<string, unknown> = {};
	if (copy.name !== undefined) metadata.name = copy.name;
	if (copy.parent) {
		const parent = await resolveFolder(accessToken, account, copy.parent);
		if (!isResolved(parent)) return parent;
		if (parent.followed) followed.push(parent.followed);
		metadata.parents = [parent.id];
	}
	return { sourceId, metadata, followed };
}

/** A write's answer as `send` gives it: the response when Google accepted it, its refusal, or a failure thrown. */
export async function settle(response: Response, account: string): Promise<Response | Refusal> {
	if (response.ok) return response;
	const refusal = await driveRefusal(response, "write");
	if (refusal) return refusal;
	throw await apiError(account, response, DRIVE_API);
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
): Promise<WriteOutcome> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const path = `${filePath(fileId)}?${writeQuery()}`;
	return outcome(await send(accessToken, account, "PATCH", path, { trashed }, undefined, true), []);
}

// --- Drive in depth (GMX-27) -------------------------------------------------

// A quoted value in a Drive query, either quote style, with backslash escapes.
const QUERY_LITERAL = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g;

/**
 * True when `query` has its own `trashed = ...` or `trashed != ...` clause
 * outside a quoted value, so a search for a file named "trashed=false" isn't
 * read as one. The reference's has_explicit_trashed_clause.
 */
export function hasTrashedClause(query: string): boolean {
	return /\btrashed\s*!?=\s*(true|false)\b/i.test(query.replace(QUERY_LITERAL, "''"));
}

export interface FileQuery {
	/** Drive's own query syntax, as given. */
	query?: string;
	mimeType?: string;
	includeTrashed: boolean;
	pageSize: number;
	pageToken?: string;
	orderBy?: string;
	driveId?: string;
	corpora?: Corpora;
}

export interface QueryResult {
	/** The `q` that was sent, or undefined when none was. */
	sent?: string;
	/** The files, or undefined when Google's answer carried no list at all: unknown, not none. */
	items?: ListedItem[];
	nextPageToken?: string;
	incompleteSearch: boolean;
}

/**
 * One page of one account's files matching a query in Drive's own syntax.
 * Trashed files are left out unless asked for or the query says which it
 * wants. Shared drives are searched the way listFolder lists them: `allDrives`
 * unless one drive or another corpus is named.
 */
export async function queryFiles(
	env: Env,
	client: GoogleClient,
	account: string,
	options: FileQuery,
): Promise<QueryResult | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const clauses: string[] = [];
	if (options.query) clauses.push(`(${options.query})`);
	if (!options.includeTrashed && !hasTrashedClause(options.query ?? "")) clauses.push("trashed = false");
	if (options.mimeType) clauses.push(`mimeType = '${escapeQueryValue(options.mimeType)}'`);
	const sent = clauses.length > 0 ? clauses.join(" and ") : undefined;
	const params = new URLSearchParams({
		corpora: options.corpora ?? (options.driveId ? "drive" : "allDrives"),
		includeItemsFromAllDrives: "true",
		supportsAllDrives: "true",
		pageSize: String(options.pageSize),
		fields: `nextPageToken,incompleteSearch,files(${QUERY_FIELDS})`,
	});
	if (sent) params.set("q", sent);
	if (options.orderBy) params.set("orderBy", options.orderBy);
	if (options.driveId) params.set("driveId", options.driveId);
	if (options.pageToken) params.set("pageToken", options.pageToken);
	const listed = await callRead(accessToken, account, `${DRIVE_PREFIX}files?${params}`);
	if (isRefusal(listed)) return listed;
	const body = await json(listed, account);
	return {
		sent,
		items: Array.isArray(body.files) ? body.files.map(toListed) : undefined,
		nextPageToken: text(body.nextPageToken) || undefined,
		incompleteSearch: body.incompleteSearch === true,
	};
}

/** Everything gmux reads about one file. `permissions` is not among them: that is listPermissions. */
const DETAIL_FIELDS = [
	"id,name,mimeType,description,size,quotaBytesUsed,version,createdTime,modifiedTime,viewedByMeTime",
	"trashed,trashedTime,starred,parents,driveId,shared,ownedByMe,webViewLink,webContentLink",
	"md5Checksum,sha256Checksum,fileExtension,originalFilename,headRevisionId,properties",
	"owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),sharingUser(displayName,emailAddress)",
	"shortcutDetails(targetId,targetMimeType),writersCanShare,copyRequiresWriterPermission,capabilities",
].join(",");

/**
 * One file's metadata, as the object Google returned. Nothing is filled in:
 * the tool shows what is there and says what isn't. A shortcut is described as
 * itself, with what it points at.
 */
export async function getFileMetadata(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
): Promise<Record<string, unknown> | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({ supportsAllDrives: "true", fields: DETAIL_FIELDS });
	const found = await callRead(accessToken, account, `${filePath(fileId)}?${params}`);
	if (isRefusal(found)) return found;
	return json(found, account);
}

export interface Revision {
	id: string;
	mimeType?: string;
	modifiedTime?: string;
	lastModifiedBy?: { name?: string; email?: string };
	/** Bytes, as Google's decimal string. A Google file's revisions have none. */
	size?: string;
	originalFilename?: string;
	keepForever: boolean;
	published: boolean;
}

export interface RevisionListing {
	/** The revisions, oldest first as Google lists them, or undefined when its answer carried no list at all. */
	revisions?: Revision[];
	nextPageToken?: string;
}

/**
 * One page of a file's revisions. For a Google Doc, Sheet or Slides the list
 * may be incomplete: Google's own note is that older revisions of those can be
 * merged or left out.
 */
export async function listRevisions(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	options: { pageSize: number; pageToken?: string },
): Promise<RevisionListing | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({
		pageSize: String(options.pageSize),
		fields:
			"nextPageToken,revisions(id,mimeType,modifiedTime,keepForever,published,size,originalFilename,lastModifyingUser(displayName,emailAddress))",
	});
	if (options.pageToken) params.set("pageToken", options.pageToken);
	const listed = await callRead(accessToken, account, `${filePath(fileId, "/revisions")}?${params}`);
	if (isRefusal(listed)) return listed;
	const body = await json(listed, account);
	return {
		revisions: Array.isArray(body.revisions)
			? body.revisions.map((raw) => {
					const revision = record(raw) ?? {};
					const modifier = record(revision.lastModifyingUser);
					return {
						id: text(revision.id) ?? "",
						mimeType: text(revision.mimeType),
						modifiedTime: text(revision.modifiedTime),
						lastModifiedBy: modifier
							? { name: text(modifier.displayName), email: text(modifier.emailAddress) }
							: undefined,
						size: text(revision.size),
						originalFilename: text(revision.originalFilename),
						keepForever: revision.keepForever === true,
						published: revision.published === true,
					};
				})
			: undefined,
		nextPageToken: text(body.nextPageToken) || undefined,
	};
}

/**
 * What each Google type exports to, and what it exports to when the caller
 * doesn't say (the reference's defaults: a document or a presentation as PDF,
 * a spreadsheet as XLSX, a drawing as PNG). From Google's "Export MIME types
 * for Google Workspace documents". CSV and TSV are the first sheet only, and
 * PNG, JPEG and SVG of a presentation are its first slide only.
 */
export const EXPORTS_BY_TYPE: Record<string, { fallback: ExportFormat; formats: readonly ExportFormat[] }> = {
	[GOOGLE_DOC]: { fallback: "pdf", formats: ["pdf", "docx", "odt", "rtf", "txt", "md", "html", "zip", "epub"] },
	[GOOGLE_SHEET]: { fallback: "xlsx", formats: ["xlsx", "ods", "pdf", "csv", "tsv", "zip"] },
	[GOOGLE_SLIDES]: { fallback: "pdf", formats: ["pdf", "pptx", "odp", "txt", "png", "jpg", "svg"] },
	[GOOGLE_DRAWING]: { fallback: "png", formats: ["png", "jpg", "svg", "pdf"] },
	[GOOGLE_SCRIPT]: { fallback: "json", formats: ["json"] },
};

const INLINE_IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** How a download's content comes back, by the house rule in src/bytes.ts. */
export type Delivered =
	/** The whole content as text. The tool pages it. */
	/** `sniffed` when the type didn't say text and the bytes did. */
	| { as: "text"; text: string; sniffed?: boolean }
	| { as: "image"; bytes: Uint8Array; mimeType: InlineImageType }
	/** The bytes, because the caller asked for them and they fit. */
	| { as: "bytes"; bytes: Uint8Array }
	/** No bytes. `why` is a sentence saying why not; `fetched` is false when no download was attempted. */
	| { as: "none"; why: string; fetched: boolean };

export interface Download {
	file: WrittenFile;
	modifiedTime?: string;
	followed: Followed[];
	/** The MIME type of the content: the file's own, or the format it was exported to. */
	contentType: string;
	/** Set when a Google file was exported. */
	exportedAs?: ExportFormat;
	/** Set when a past revision was asked for. */
	revisionId?: string;
	/** The file's version token (see versionToken in src/drive.ts), when Google reported what makes one. */
	version?: string;
	/** Set when `expectedVersion` was given and the file is no longer at it: the version it was expected at. Nothing was downloaded. */
	changedFrom?: string;
	/** The content's size in bytes: what arrived, or else what Google declared. Undefined when neither is known. */
	size?: number;
	delivered: Delivered;
}

export interface DownloadOptions {
	exportFormat?: ExportFormat;
	revisionId?: string;
	/** Return the bytes themselves, whatever the type, when they fit INLINE_MAX_BYTES. */
	includeBytes: boolean;
	/** The version token an earlier page of the same read reported. A file no longer at it is not downloaded. */
	expectedVersion?: string;
}

const DOWNLOAD_FIELDS =
	"id,name,mimeType,size,modifiedTime,version,md5Checksum,webViewLink,shortcutDetails(targetId,targetMimeType)";

/**
 * Downloads a file, or exports a Google one, and hands the content back by the
 * house rule (src/bytes.ts): text as text, a small image as an image, anything
 * else as a statement of what wasn't returned unless the bytes were asked for
 * and fit. A shortcut is followed, one hop. Nothing is downloaded that
 * couldn't be returned: a type that comes back only on request isn't fetched
 * unless requested, a declared size over the cap isn't fetched at all, and the
 * cap is held again while the body streams, since an export declares no size.
 */
export async function downloadFile(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	options: DownloadOptions,
): Promise<Download | Refusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({ supportsAllDrives: "true", fields: DOWNLOAD_FIELDS });
	const read = async (id: string) => {
		const found = await callRead(accessToken, account, `${filePath(id)}?${params}`);
		if (isRefusal(found)) return found;
		const raw = await json(found, account);
		return { file: toWritten(raw), modifiedTime: text(raw.modifiedTime), version: versionToken(raw) };
	};
	let found = await read(fileId);
	if (isRefusal(found)) return found;
	const followed: Followed[] = [];
	let id = fileId;
	if (found.file.mimeType === SHORTCUT) {
		const target = found.file.shortcut?.id;
		if (target === undefined || !isDriveId(target)) {
			return { declined: `File ${fileId} is a shortcut, and Google didn't report what it points at.` };
		}
		followed.push({ given: fileId, target });
		id = target;
		found = await read(target);
		if (isRefusal(found)) return found;
		if (found.file.mimeType === SHORTCUT) {
			return {
				declined: `File ${fileId} is a shortcut to another shortcut (${target}). Give the id of the file itself.`,
			};
		}
	}
	const { file, modifiedTime, version } = found;
	const type = file.mimeType ?? "";
	if (type === FOLDER) return { declined: `${id} is a folder, which has no content. drive_list_folder lists it.` };
	// A past revision's bytes never change, so a paged read of one has nothing to check.
	if (
		options.expectedVersion !== undefined &&
		options.revisionId === undefined &&
		options.expectedVersion !== version
	) {
		return {
			file,
			modifiedTime,
			followed,
			contentType: type,
			version,
			changedFrom: options.expectedVersion,
			delivered: { as: "none", why: "the file changed while it was being read", fetched: false },
		};
	}

	let path: string;
	let contentType = type;
	let exportedAs: ExportFormat | undefined;
	let declared: number | undefined;
	if (type.startsWith(GOOGLE_PREFIX)) {
		const exports = EXPORTS_BY_TYPE[type];
		if (!exports) return { declined: `File ${id} is a ${type}, which Drive has no export for.` };
		if (options.revisionId !== undefined) {
			return {
				declined: `File ${id} is a ${type}. Drive's API exports only the current version of a Google file, not a past revision; drive_list_revisions shows when each was made.`,
			};
		}
		exportedAs = options.exportFormat ?? exports.fallback;
		if (!exports.formats.includes(exportedAs)) {
			return { declined: `A ${type} exports to ${exports.formats.join(", ")}, not ${exportedAs}.` };
		}
		contentType = EXPORT_FORMATS[exportedAs];
		path = `${filePath(id, "/export")}?mimeType=${encodeURIComponent(contentType)}`;
	} else {
		if (options.exportFormat !== undefined) {
			return {
				declined: `\`export_format\` is for Google Docs, Sheets, Slides, Drawings and Apps Script projects. File ${id} is ${type ? `a ${type}` : "of a type Google didn't report"}, which downloads as it is stored: leave \`export_format\` out.`,
			};
		}
		let size = file.size;
		if (options.revisionId === undefined) {
			path = `${filePath(id)}?alt=media&supportsAllDrives=true`;
		} else {
			// The revision's own type and size: a file's content type can change from one revision to the next.
			const revision = `${filePath(id, "/revisions/")}${encodeURIComponent(options.revisionId)}`;
			const read = await callRead(accessToken, account, `${revision}?fields=id%2CmimeType%2Csize`);
			if (isRefusal(read)) {
				return read.refused === "not_found"
					? {
							declined: `File ${id} has no revision ${options.revisionId} that this account can see. drive_list_revisions lists them.`,
						}
					: read;
			}
			const raw = await json(read, account);
			contentType = text(raw.mimeType) ?? type;
			size = text(raw.size);
			path = `${revision}?alt=media`;
		}
		if (size !== undefined && /^\d+$/.test(size)) declared = Number(size);
	}
	// `size` is what arrived; without it, what Google declared; "unknown" when a declared size proved wrong.
	const result = (delivered: Delivered, size: number | "unknown" | undefined = declared): Download => ({
		file,
		modifiedTime,
		followed,
		contentType,
		exportedAs,
		revisionId: options.revisionId,
		version,
		size: size === "unknown" ? undefined : size,
		delivered,
	});

	const named = isTextual(contentType);
	const image = INLINE_IMAGE_TYPES.includes(contentType);
	// A type that doesn't say whether it is text is fetched, and shown as text only if its bytes are text.
	const unsure = !named && !image && !exportedAs && !isKnownBinary(contentType);
	const textual = named || unsure;
	if (!options.includeBytes && !textual && !image) {
		return result({
			as: "none",
			why: `${contentType || "a file of a type Google didn't report"} is neither text nor an image gmux can show, so its bytes come back only when asked for: call again with \`include_bytes\` true (files up to ${INLINE_MAX_BYTES} bytes).`,
			fetched: false,
		});
	}
	const cap = textual && !options.includeBytes ? DOWNLOAD_LIMIT : INLINE_MAX_BYTES;
	const kind = options.includeBytes ? "returning a file's bytes" : textual ? "reading text" : "returning an image";
	if (declared !== undefined && declared > cap) {
		return result({
			as: "none",
			why: `the file is ${declared} bytes, over the ${cap} byte limit for ${kind}.`,
			fetched: false,
		});
	}

	const response = await request(accessToken, account, path);
	if (!response.ok) {
		const permanent = await fileRefusal(response);
		if (permanent) {
			return result({
				as: "none",
				why: `Google refused to ${exportedAs ? "export" : "download"} this file (${permanent}). Retrying won't help.`,
				fetched: true,
			});
		}
		const refusal = await driveRefusal(response, "read");
		if (refusal) return refusal;
		throw await apiError(account, response, DRIVE_API);
	}
	let bytes: Awaited<ReturnType<typeof readCapped>>;
	try {
		bytes = await readCapped(response, cap);
	} catch {
		// The body stopped part-way: Google not answering properly, and nothing partial is passed on.
		throw new UpstreamUnavailableError(account);
	}
	if (isOverCap(bytes)) {
		return result(
			{
				as: "none",
				why: `the content is more than ${cap} bytes, the limit for ${kind}: gmux stopped reading after ${bytes.seen} bytes and returned none of them.`,
				fetched: true,
			},
			"unknown",
		);
	}
	if (options.includeBytes) return result({ as: "bytes", bytes }, bytes.length);
	if (unsure) {
		const decoded = textFromBytes(bytes);
		if (decoded === undefined) {
			return result(
				{
					as: "none",
					why: `${contentType || "a file of a type Google didn't report"} is not a type that says it is text, and its ${bytes.length} bytes are not text (not valid UTF-8, or they hold NUL bytes). Call again with \`include_bytes\` true for the bytes (files up to ${INLINE_MAX_BYTES} bytes).`,
					fetched: true,
				},
				bytes.length,
			);
		}
		return result({ as: "text", text: decoded, sniffed: true }, bytes.length);
	}
	if (textual) {
		const decoded = decodeUtf8(bytes);
		if (decoded === undefined) {
			return result(
				{
					as: "none",
					why: `the content is ${contentType}, but its ${bytes.length} bytes are not valid UTF-8 text, so they are not shown as text. Call again with \`include_bytes\` true for the bytes.`,
					fetched: true,
				},
				bytes.length,
			);
		}
		return result({ as: "text", text: decoded.startsWith(BOM) ? decoded.slice(1) : decoded }, bytes.length);
	}
	const sniffed = sniffImage(bytes);
	if (!sniffed) {
		return result(
			{
				as: "none",
				why: `the file's type is ${contentType}, but its ${bytes.length} bytes are not a PNG, JPEG, GIF or WebP image, so they are not returned as one. Call again with \`include_bytes\` true for the bytes.`,
				fetched: true,
			},
			bytes.length,
		);
	}
	return result({ as: "image", bytes, mimeType: sniffed }, bytes.length);
}

/**
 * The most bytes one upload call may carry, decoded. What sets it is the tool
 * call itself: the MCP handler takes a request body of at most 4 MiB
 * (4,194,304 bytes, the SDK's maxRequestBodySize default, which gmux leaves
 * alone), and 3,000,000 bytes are 4,000,000 characters of base64, which leaves
 * room for the rest of the call. Drive's own limit for a one-request multipart
 * upload is higher, 5 MB. Anything larger goes through a resumable upload
 * session, which the caller sends the bytes to directly.
 */
export const UPLOAD_MAX_BYTES = 3_000_000;

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/**
 * Every type Drive converts into each Google type on upload: the text ones
 * CONVERSION_SOURCES lists, and the binary ones (the reference's
 * GOOGLE_DOCS_IMPORT_FORMATS, GOOGLE_SHEETS_IMPORT_FORMATS and
 * GOOGLE_SLIDES_IMPORT_FORMATS).
 */
export const UPLOAD_CONVERSIONS: Record<string, readonly string[]> = {
	[GOOGLE_DOC]: [
		...CONVERSION_SOURCES[GOOGLE_DOC],
		DOCX,
		"application/msword",
		"application/vnd.oasis.opendocument.text",
	],
	[GOOGLE_SHEET]: [
		...CONVERSION_SOURCES[GOOGLE_SHEET],
		XLSX,
		"application/vnd.ms-excel",
		"application/vnd.oasis.opendocument.spreadsheet",
	],
	[GOOGLE_SLIDES]: [PPTX, "application/vnd.ms-powerpoint", "application/vnd.oasis.opendocument.presentation"],
};

/**
 * A caller's MIME type for uploaded bytes, as the bare lower-case type, or
 * undefined when it isn't one gmux will put in a header: RFC 6838's token
 * characters only, and never a Google type, which only a conversion makes.
 */
export function parseUploadType(value: string): string | undefined {
	if (!MIME_TYPE.test(value)) return undefined;
	const type = value.toLowerCase();
	return type.startsWith(GOOGLE_PREFIX) ? undefined : type;
}

/** A multipart/related body for bytes: the file's metadata, then the content as it is. */
export function multipartBytes(metadata: Record<string, unknown>, bytes: Uint8Array, contentType: string) {
	if (parseUploadType(contentType) === undefined)
		throw new Error("gmux Drive code refused a content type for an upload");
	// Drawn after the content exists, so the content can't have been made to contain it.
	const boundary = `gmux-${crypto.randomUUID()}`;
	const head = [
		`--${boundary}`,
		"Content-Type: application/json; charset=UTF-8",
		"",
		JSON.stringify(fileMetadata(metadata)),
		`--${boundary}`,
		`Content-Type: ${contentType}`,
		"",
		"",
	].join("\r\n");
	return {
		body: new Blob([head, bytes, `\r\n--${boundary}--\r\n`]),
		contentType: `multipart/related; boundary=${boundary}`,
	};
}

export interface NewBinaryFile {
	name: string;
	bytes: Uint8Array;
	/** What the bytes are. */
	contentType: string;
	/** A Google type for Drive to convert the bytes into, or undefined to store them as they are. */
	convertTo?: string;
	parent?: string;
	description?: string;
}

/**
 * Creates a file from bytes in one multipart upload. With `convertTo` the
 * metadata names the Google type and the media part keeps the source type,
 * which is what has Drive import a DOCX, XLSX or PPTX as a Doc, Sheet or
 * Slides. A container that is to be converted is checked first
 * (containerProblem): Drive accepts a damaged one and fails later. Not
 * repeatable: see Unconfirmed.
 */
export async function uploadFile(
	env: Env,
	client: GoogleClient,
	account: string,
	file: NewBinaryFile,
): Promise<WriteOutcome> {
	if (file.convertTo !== undefined) {
		const problem = containerProblem(file.bytes, file.contentType);
		if (problem) return { declined: `The upload can't be converted: ${problem}.` };
	}
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const metadata: Record<string, unknown> = { name: file.name, mimeType: file.convertTo ?? file.contentType };
	const followed: Followed[] = [];
	if (file.parent) {
		const parent = await resolveFolder(accessToken, account, file.parent);
		if (!isResolved(parent)) return parent;
		if (parent.followed) followed.push(parent.followed);
		metadata.parents = [parent.id];
	}
	if (file.description !== undefined) metadata.description = file.description;
	const upload = multipartBytes(metadata, file.bytes, file.contentType);
	const path = `${DRIVE_UPLOAD_PREFIX}files?${writeQuery({ uploadType: "multipart" })}`;
	return outcome(await send(accessToken, account, "POST", path, upload.body, upload.contentType, false), followed);
}

/** An open resumable upload session. */
export interface UploadSession {
	/**
	 * Where the bytes go. A credential: for about a week whoever holds it can
	 * send this one upload, of any size, with no token and outside gmux's checks.
	 */
	uploadUrl: string;
	/** The Content-Type the bytes must be sent with. */
	contentType: string;
	/** The existing file the upload will replace the content of, when there is one. */
	replaces?: WrittenFile;
	followed: Followed[];
}

/** Google accepted the request but gave no address gmux will pass on. No file was made or changed. */
export interface NoSession {
	noSession: string;
}

export function isNoSession(value: object): value is NoSession {
	return "noSession" in value;
}

export interface UploadTarget {
	/** An existing file whose content the upload replaces. Without it the upload creates a file. */
	fileId?: string;
	name?: string;
	contentType: string;
	convertTo?: string;
	parent?: string;
	description?: string;
}

/**
 * Opens a resumable upload session with Drive and returns its address, for
 * the caller to send the bytes to with one PUT (the reference's
 * initiate_resumable_upload_session). The address is a credential that leaves
 * gmux, so this takes the upload-url capability, checks it before anything
 * else (not even a token is fetched without it), and opens the session through
 * uploadSessionOpen (src/drive.ts), which checks it again. The bytes never
 * pass through the Worker, so there is no size limit of gmux's and no check of
 * gmux's on what is sent; nothing is created or changed until
 * the caller's upload completes. For an existing file the content is replaced
 * in place: a Google Doc, Sheet or Slides is re-imported from the bytes, whose
 * type must be one Drive converts; any other file takes them as they are. Safe
 * to repeat: a second call only opens a second session.
 */
export async function openUploadSession(
	env: Env,
	client: GoogleClient,
	account: string,
	target: UploadTarget,
	capability: DriveUploadUrlCapability | null,
): Promise<UploadSession | NoSession | SwitchedOff | Refusal | Declined> {
	if (!isDriveCapability(capability, "upload-url")) return { switchedOff: "upload_url" };
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const followed: Followed[] = [];
	const metadata: Record<string, unknown> = {};
	let replaces: WrittenFile | undefined;
	if (target.fileId !== undefined) {
		const found = await callRead(accessToken, account, `${filePath(target.fileId)}?${writeQuery()}`);
		if (isRefusal(found)) return found;
		replaces = toWritten(await json(found, account));
		const type = replaces.mimeType;
		if (type === SHORTCUT || type === FOLDER) {
			return {
				declined: `File ${target.fileId} is a ${type === FOLDER ? "folder" : "shortcut"}, which has no content.`,
			};
		}
		const sources = type === undefined ? undefined : UPLOAD_CONVERSIONS[type];
		if (sources && !sources.includes(target.contentType)) {
			return {
				declined: `File ${target.fileId} is a ${type}, which Drive re-imports from the upload: \`content_type\` must be one of ${sources.join(", ")}.`,
			};
		}
		if (!sources && type?.startsWith(GOOGLE_PREFIX)) {
			return { declined: `File ${target.fileId} is a ${type}, which Drive can't import content into.` };
		}
	} else {
		metadata.name = target.name;
		metadata.mimeType = target.convertTo ?? target.contentType;
		if (target.parent) {
			const parent = await resolveFolder(accessToken, account, target.parent);
			if (!isResolved(parent)) return parent;
			if (parent.followed) followed.push(parent.followed);
			metadata.parents = [parent.id];
		}
		if (target.description !== undefined) metadata.description = target.description;
	}
	const response = await uploadSessionOpen(accessToken, account, capability, {
		fileId: target.fileId,
		metadata: fileMetadata(metadata),
		contentType: target.contentType,
	});
	if (!(response instanceof Response)) return response;
	const settled = await settle(response, account);
	if (!(settled instanceof Response)) return settled;
	// The address comes from a response header, so it is checked before it is passed on: only Drive's
	// own upload endpoint, on exactly the path this session was opened on.
	const location = settled.headers.get("Location");
	if (!location) return { noSession: "Google's answer carried no upload address" };
	const uploadUrl = uploadSessionAddress(location, target.fileId);
	if (uploadUrl === undefined) {
		return {
			noSession: "the upload address in Google's answer is not Drive's upload endpoint, so gmux didn't pass it on",
		};
	}
	return { uploadUrl, contentType: target.contentType, replaces, followed };
}
