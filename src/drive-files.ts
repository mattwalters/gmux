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
import {
	DRIVE_API,
	DRIVE_PREFIX,
	DRIVE_UPLOAD_PREFIX,
	escapeQueryValue,
	isDriveId,
	isTextual,
	request,
} from "./drive.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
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
async function callRead(accessToken: string, account: string, path: string): Promise<Response | Refusal> {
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
			: { method, headers: { "Content-Type": contentType }, body: body as string };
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
		drives: Array.isArray(body.drives)
			? body.drives.map((raw) => {
					const drive = record(raw) ?? {};
					return {
						id: text(drive.id) ?? "",
						name: text(drive.name) ?? "",
						createdTime: text(drive.createdTime),
						hidden: drive.hidden === true,
						capabilities: trueKeys(drive.capabilities),
						restrictions: trueKeys(drive.restrictions),
					};
				})
			: undefined,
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

const BOM = "\uFEFF";

/**
 * `bytes` as text, or undefined when they aren't valid UTF-8. Decoded
 * strictly: a lenient decode would turn every byte it couldn't read into
 * U+FFFD, and writing that back would destroy the file. A byte-order mark is
 * kept, as the first character.
 */
export function decodeUtf8(bytes: ArrayBuffer): string | undefined {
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
	const path = `${filePath(sourceId, "/copy")}?${writeQuery()}`;
	return outcome(await send(accessToken, account, "POST", path, metadata, undefined, false), followed);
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
