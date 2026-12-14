// The only place gmux builds a Drive or Docs API request. driveFetch is an
// allowlist: a request goes out only if its method, host and path shape are
// one of the few the tools need, so this code can't be used to reach the other
// APIs that share www.googleapis.com, to share a file, or to delete one for
// good. The reads live here; the file-level writes are in src/drive-files.ts
// and the edits inside a Doc in src/docs.ts, and both reach Google through the
// same guard.
//
// Two different APIs: Drive (find, list, metadata, export, raw content, and
// the writes) and Docs (a document's structure, which src/docs-markdown.ts
// renders).
//
// Three kinds of write never go through driveFetch at all (GMX-27). Sharing
// (a permission created, changed or removed, and the two file settings that
// govern sharing) goes out only through sharingWrite; a comment written (a
// comment, a reply, a resolve or reopen, an edit, a delete, a copy that
// carries comments) only through commentWrite; and a resumable upload session
// is opened only through uploadSessionOpen. Each is the one function that can
// build its requests, and each checks its capability before it builds
// anything. All four capabilities ship off: see the switches below. Reading
// who has access, and reading comments, are ordinary guarded GETs.

import { DRIVE_READ_SCOPES, hasScopes } from "./accounts.js";
import { isOverCap, readCapped } from "./bytes.js";
import { docsToMarkdown } from "./docs-markdown.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, fileRefusal, type GoogleClient } from "./google.js";
import { sanitizeOneLine } from "./mail-text.js";
import { isOfficeType, OfficeTextError, officeText } from "./office-text.js";

const DRIVE_ORIGIN = "https://www.googleapis.com";
const DOCS_ORIGIN = "https://docs.googleapis.com";
export const DRIVE_PREFIX = "/drive/v3/";
/** Where content goes up: the same files collection, under Drive's upload root. */
export const DRIVE_UPLOAD_PREFIX = "/upload/drive/v3/";
/** The Docs collection. A document's own path is this plus `/` and its id. */
export const DOCS_ROOT = "/v1/documents";
const DOCS_PREFIX = `${DOCS_ROOT}/`;
export const DRIVE_API = "Google Drive API";
export const DOCS_API = "Google Docs API";

/** The most content characters a read returns. */
export const CONTENT_LIMIT = 200_000;
/** Above this size in bytes a raw file isn't downloaded at all. */
export const DOWNLOAD_LIMIT = 10_000_000;

const FILE_FIELDS = "id,name,mimeType,modifiedTime,size,owners(emailAddress),webViewLink,parents";
/** What a read of one file asks for: the same, and what tells one state of the file from the next. */
const READ_FIELDS = `${FILE_FIELDS},version,md5Checksum`;

const DOC = "application/vnd.google-apps.document";
const SHEET = "application/vnd.google-apps.spreadsheet";
const SLIDES = "application/vnd.google-apps.presentation";

// --- The capabilities that ship switched off (GMX-27) -----------------------
// A door opens only to a capability object this file made, and it makes one
// only while that capability's switch is on. A stray `true`, a look-alike
// object or another capability's opens nothing.
//
// The four switches. These constants are the only thing in the codebase that
// decides, and they are read in one place: driveCapability, below. GMX-20
// turns them into per-account switches in the admin: driveCapability then
// takes the account's own setting and decides by it, and nothing under it
// changes, because every layer already takes the capability as a required
// argument.

/** Whether gmux may change who a Drive file is shared with. */
export const DRIVE_SHARING_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch
/** Whether a share may also have Google email the person it is shared with. A second switch, on top of sharing. */
export const DRIVE_SHARING_EMAIL_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch
/**
 * Whether gmux may write a comment: create one, reply, resolve or reopen,
 * edit, delete, or copy a file with its comments. Off because Google documents
 * no way to post a comment that is sure to notify nobody: the file's owner and
 * the people in a thread get comment notifications by their own Drive
 * settings, and a `@` or `+` address in the text mentions (and emails) that
 * person. A delete is here too: Google documents no notification for one, which
 * is not a promise of none, and deleting a comment takes with it the replies
 * other people wrote.
 */
export const DRIVE_COMMENT_WRITE_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch
/**
 * Whether gmux may open a resumable upload session and hand its address to
 * the caller. Off because the address is a credential: for about a week it
 * lets whoever holds it write bytes of any size to the account's Drive, with
 * no token and outside every check gmux makes, and a tool result stays in the
 * transcript it was returned to.
 */
export const DRIVE_UPLOAD_URL_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch

export type DriveCapability = "sharing" | "sharing-email" | "comment-write" | "upload-url";

/** What each capability ships at. Read in one place: driveCapability, just below. */
const SHIPPED: Readonly<Record<DriveCapability, boolean>> = {
	sharing: DRIVE_SHARING_ENABLED,
	"sharing-email": DRIVE_SHARING_EMAIL_ENABLED,
	"comment-write": DRIVE_COMMENT_WRITE_ENABLED,
	"upload-url": DRIVE_UPLOAD_URL_ENABLED,
};

/**
 * Leave to use one capability. Not a boolean: it is an object this file made,
 * and driveCapability makes one only while that capability's switch is on.
 * Every function that could build a gated request takes one as a required
 * argument and checks that this file made it, for that capability.
 */
export interface DriveCapabilityOf<C extends DriveCapability> {
	readonly capability: `drive-${C}`;
}
export type DriveSharingCapability = DriveCapabilityOf<"sharing">;
export type DriveSharingEmailCapability = DriveCapabilityOf<"sharing-email">;
export type DriveCommentWriteCapability = DriveCapabilityOf<"comment-write">;
export type DriveUploadUrlCapability = DriveCapabilityOf<"upload-url">;

const MINTED = new WeakSet<object>();

function mint<C extends DriveCapability>(which: C): DriveCapabilityOf<C> {
	const capability: DriveCapabilityOf<C> = Object.freeze({ capability: `drive-${which}` as const });
	MINTED.add(capability);
	return capability;
}

/** The capability, while its switch is on; null while it is off, which is how gmux ships. */
export function driveCapability<C extends DriveCapability>(which: C): DriveCapabilityOf<C> | null {
	return SHIPPED[which] === true ? mint(which) : null;
}

/**
 * A capability whatever the switch says, so the tests can run the paths that
 * ship switched off. Nothing in `src` may name this: a test holds that.
 */
export function driveCapabilityForTests<C extends DriveCapability>(which: C): DriveCapabilityOf<C> {
	return mint(which);
}

/**
 * How a tool learns what it may do: asked for a capability, it answers with
 * the object or null. driveCapability is the one the server runs with.
 */
export type DriveLeave = <C extends DriveCapability>(which: C) => DriveCapabilityOf<C> | null;

/** Whether `value` is a capability this file made, for `which`. */
export function isDriveCapability<C extends DriveCapability>(value: unknown, which: C): value is DriveCapabilityOf<C> {
	return (
		typeof value === "object" &&
		value !== null &&
		MINTED.has(value) &&
		(value as { capability?: unknown }).capability === `drive-${which}`
	);
}

/** A write gmux didn't attempt because its capability is switched off. No request was built. */
export interface SwitchedOff {
	switchedOff: "sharing" | "sharing_email" | "comment_write" | "upload_url";
}

export function isSwitchedOff(value: object): value is SwitchedOff {
	return "switchedOff" in value;
}

// Drive ids are letters, digits, `-` and `_`; `root` is an alias in the same
// alphabet. Anything else in an id's place could only be an attempt to change
// the path.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
// Words that name an endpoint where an id would sit, or after one. None is a
// real id, and as a path segment each would turn a file request into another
// kind of request.
const RESERVED_IDS = new Set([
	"batch",
	"comments",
	"copy",
	"delete",
	"download",
	"emptytrash",
	"export",
	"generateids",
	"listlabels",
	"modifylabels",
	"permissions",
	"replies",
	"revisions",
	"trash",
	"untrash",
	"upload",
	"watch",
]);

/** True for a string that can stand as a file or folder id in a Drive path without changing the endpoint. */
export function isDriveId(id: string): boolean {
	return ID_PATTERN.test(id) && !RESERVED_IDS.has(id.toLowerCase());
}

/**
 * The formats Drive exports a Google file to, by the short name the tools
 * take. The guard lets an export name one of these MIME types and no other.
 */
export const EXPORT_FORMATS = {
	pdf: "application/pdf",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	odt: "application/vnd.oasis.opendocument.text",
	ods: "application/vnd.oasis.opendocument.spreadsheet",
	odp: "application/vnd.oasis.opendocument.presentation",
	rtf: "application/rtf",
	epub: "application/epub+zip",
	txt: "text/plain",
	md: "text/markdown",
	html: "text/html",
	zip: "application/zip",
	csv: "text/csv",
	tsv: "text/tab-separated-values",
	png: "image/png",
	jpg: "image/jpeg",
	svg: "image/svg+xml",
	json: "application/vnd.google-apps.script+json",
} as const;
export type ExportFormat = keyof typeof EXPORT_FORMATS;
const EXPORT_MIME_TYPES: readonly string[] = Object.values(EXPORT_FORMATS);

// Every request gmux may make to Drive or Docs: method, origin and path shape.
// Each group captures an id, which must also pass isDriveId. The paths are matched
// against the raw pathname, so an encoded slash or dot never matches.
const ID = "([A-Za-z0-9_-]+)";
interface Route {
	method: string;
	origin: string;
	path: RegExp;
	/** Every query parameter the request may carry. Anything else is refused. */
	query: readonly string[];
	/** The one `uploadType` an upload route takes; it must be present. */
	uploadType?: "multipart" | "media" | "resumable";
	/** A further test of the query's values. */
	check?: (query: URLSearchParams) => boolean;
}
const WRITE_QUERY = ["supportsAllDrives", "fields"];
const ROUTES: readonly Route[] = [
	// Reads (GMX-11): list and search, one file's metadata or content, an export, a Doc's structure.
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: /^\/drive\/v3\/files$/,
		query: [
			"q",
			"corpora",
			"driveId",
			"includeItemsFromAllDrives",
			"supportsAllDrives",
			"orderBy",
			"pageSize",
			"pageToken",
			"fields",
		],
	},
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}$`),
		query: ["supportsAllDrives", "fields", "alt"],
	},
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/export$`),
		query: ["mimeType"],
		// Only a format on the list, so an export can't be pointed at a type gmux never chose.
		check: (query) => EXPORT_MIME_TYPES.includes(query.get("mimeType") ?? ""),
	},
	{
		method: "GET",
		origin: DOCS_ORIGIN,
		path: new RegExp(`^/v1/documents/${ID}$`),
		query: ["includeTabsContent", "suggestionsViewMode", "fields"],
	},
	// The account's shared drives, by name and id (GMX-17).
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: /^\/drive\/v3\/drives$/,
		query: ["pageSize", "pageToken", "q", "fields"],
	},
	// Writes (GMX-17): create (metadata only, or with content), change metadata or content, copy.
	{ method: "POST", origin: DRIVE_ORIGIN, path: /^\/drive\/v3\/files$/, query: WRITE_QUERY },
	{
		method: "POST",
		origin: DRIVE_ORIGIN,
		path: /^\/upload\/drive\/v3\/files$/,
		query: [...WRITE_QUERY, "uploadType"],
		uploadType: "multipart",
	},
	{
		method: "PATCH",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}$`),
		query: [...WRITE_QUERY, "addParents", "removeParents"],
	},
	{
		method: "PATCH",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/upload/drive/v3/files/${ID}$`),
		query: [...WRITE_QUERY, "uploadType"],
		uploadType: "media",
	},
	{ method: "POST", origin: DRIVE_ORIGIN, path: new RegExp(`^/drive/v3/files/${ID}/copy$`), query: WRITE_QUERY },
	// Drive in depth (GMX-27). Reads: one shared drive, who has access to a file (the list, and one
	// permission), a file's revisions (the list, one revision, or with `alt=media` one revision's
	// bytes), and its comments. All reads: no permissions write, no comment write, no upload session and
	// no delete is on this list.
	{ method: "GET", origin: DRIVE_ORIGIN, path: new RegExp(`^/drive/v3/drives/${ID}$`), query: ["fields"] },
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/permissions$`),
		query: ["supportsAllDrives", "pageSize", "pageToken", "fields"],
	},
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/permissions/${ID}$`),
		query: ["supportsAllDrives", "fields"],
	},
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/revisions$`),
		query: ["pageSize", "pageToken", "fields"],
	},
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/revisions/${ID}$`),
		query: ["fields", "alt"],
	},
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/comments$`),
		query: ["pageSize", "pageToken", "includeDeleted", "fields"],
	},
	{
		method: "GET",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/comments/${ID}$`),
		query: ["includeDeleted", "fields"],
	},
	// Docs writes (GMX-18): create a document, and edit one. Neither takes a query parameter. What an edit
	// may carry is held in src/docs.ts.
	{ method: "POST", origin: DOCS_ORIGIN, path: /^\/v1\/documents$/, query: [] },
	{ method: "POST", origin: DOCS_ORIGIN, path: new RegExp(`^/v1/documents/${ID}:batchUpdate$`), query: [] },
];

// The only requests that change who a file is shared with. Reachable through
// sharingWrite and nothing else: assertDriveRequest refuses every one of them.
// `sendNotificationEmail` and `emailMessage` are allowed on a create and
// nowhere else; nothing here transfers ownership or uses an admin's reach.
const SHARING_ROUTES: readonly Route[] = [
	{
		method: "POST",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/permissions$`),
		query: [...WRITE_QUERY, "sendNotificationEmail", "emailMessage"],
	},
	{
		method: "PATCH",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/permissions/${ID}$`),
		query: [...WRITE_QUERY, "removeExpiration"],
	},
	{
		method: "DELETE",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/permissions/${ID}$`),
		query: ["supportsAllDrives"],
	},
	// The two file settings that govern sharing: whether editors may share, and whether viewers may copy.
	{ method: "PATCH", origin: DRIVE_ORIGIN, path: new RegExp(`^/drive/v3/files/${ID}$`), query: WRITE_QUERY },
];

// The only requests that write a comment. Reachable through commentWrite and
// nothing else. A copy is here only in the form that carries the comments over.
const COMMENT_WRITE_ROUTES: readonly Route[] = [
	{ method: "POST", origin: DRIVE_ORIGIN, path: new RegExp(`^/drive/v3/files/${ID}/comments$`), query: ["fields"] },
	{
		method: "PATCH",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/comments/${ID}$`),
		query: ["fields"],
	},
	{
		method: "POST",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/comments/${ID}/replies$`),
		query: ["fields"],
	},
	{
		method: "POST",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/drive/v3/files/${ID}/copy$`),
		query: [...WRITE_QUERY, "copyComments"],
		check: (query) => query.get("copyComments") === "true",
	},
	// The one DELETE gmux can build anywhere in Drive: a single comment's, and only from commentWrite.
	{ method: "DELETE", origin: DRIVE_ORIGIN, path: new RegExp(`^/drive/v3/files/${ID}/comments/${ID}$`), query: [] },
];

// The only requests that open a resumable upload session, for a new file or
// for an existing file's content. Reachable through uploadSessionOpen and
// nothing else: the answer carries an address that is a credential.
const UPLOAD_SESSION_ROUTES: readonly Route[] = [
	{
		method: "POST",
		origin: DRIVE_ORIGIN,
		path: /^\/upload\/drive\/v3\/files$/,
		query: ["supportsAllDrives", "uploadType"],
		uploadType: "resumable",
	},
	{
		method: "PATCH",
		origin: DRIVE_ORIGIN,
		path: new RegExp(`^/upload/drive/v3/files/${ID}$`),
		query: ["supportsAllDrives", "uploadType"],
		uploadType: "resumable",
	},
];

// Query parameters that hand a file to someone else, email someone, or act with
// a domain admin's reach. No route's allowlist has them; they are named here so
// the refusal says what it is, and stays if an allowlist is ever widened.
const SHARING_PARAMS = [
	"transferownership",
	"sendnotificationemail",
	"emailmessage",
	"movetonewownersroot",
	"usedomainadminaccess",
];

/**
 * True if the query asks to change who a file is shared with, or to email
 * someone. A read (GET) may name permissions in its field mask, which is how
 * who has access is read; no write may, so a write's answer never carries them.
 */
function queryTouchesSharing(method: string, query: URLSearchParams): boolean {
	for (const [name, value] of query) {
		const key = name.toLowerCase();
		if (SHARING_PARAMS.includes(key)) return true;
		if (method !== "GET" && (key === "fields" || key === "$fields") && /permission/i.test(value)) return true;
	}
	return false;
}

/** True if the query has only names the route allows, each once, the route's own `uploadType`, and passes its check. */
function queryAllowed(route: Route, query: URLSearchParams): boolean {
	const seen = new Set<string>();
	for (const [name, value] of query) {
		if (!route.query.includes(name) || seen.has(name)) return false;
		if (name === "alt" && value !== "media") return false;
		seen.add(name);
	}
	if (route.uploadType !== undefined && query.get("uploadType") !== route.uploadType) return false;
	return route.check === undefined || route.check(query);
}

/** The path as Google would resolve it: decoded until stable, lower-cased, split into segments. */
function pathSegments(pathname: string): string[] {
	let path = pathname;
	for (let i = 0; i < 10; i++) {
		const decoded = decodeURIComponent(path);
		if (decoded === path) break;
		path = decoded;
	}
	return path.toLowerCase().split(/[/:]/);
}

/** True if any segment of the URL's path, however it is encoded, is one of `names`. Unreadable counts as true. */
function hasSegment(url: string | URL, names: readonly string[]): boolean {
	try {
		return pathSegments(new URL(url).pathname).some((segment) => names.includes(segment));
	} catch {
		// Refuse what can't be read.
		return true;
	}
}

/** True if any segment of the URL's path, however it is encoded, is `permissions`. */
export function looksLikePermissions(url: string | URL): boolean {
	return hasSegment(url, ["permissions"]);
}

/** True if any segment of the URL's path, however it is encoded, is `comments` or `replies`. */
export function looksLikeComments(url: string | URL): boolean {
	return hasSegment(url, ["comments", "replies"]);
}

/** True for a URL with no fragment, no user or password, and no segment that walks the path or names a refused endpoint. */
function cleanUrl(url: URL): boolean {
	// A URL with a user or password in it is never one this code built.
	if (url.hash !== "" || url.username !== "" || url.password !== "") return false;
	return !hasSegment(url, ["..", ".", "batch", "gmail", "emptytrash"]);
}

/** True if `method` to `url` is one of `routes`: its origin, its path with ids Drive could have issued, its query. */
function matchesRoute(routes: readonly Route[], method: string, url: URL): boolean {
	return routes.some((route) => {
		if (route.method !== method || route.origin !== url.origin) return false;
		const match = route.path.exec(url.pathname);
		if (match === null || !match.slice(1).every((id) => id === undefined || isDriveId(id))) return false;
		return queryAllowed(route, url.searchParams);
	});
}

/**
 * Throws unless `method` to `url` is one of ROUTES, with only the query
 * parameters that route lists. These refusals come first and are absolute,
 * whatever ROUTES says:
 *
 * - DELETE, with any path (gmux trashes a file, it never deletes one for
 *   good, and it removes no permission here).
 * - Any `permissions` path with any method but GET, any query parameter that
 *   transfers ownership, emails someone or uses domain-admin access, and on a
 *   write any field mask naming permissions. Sharing goes through sharingWrite.
 * - Any `comments` or `replies` path with a method that writes. Comment
 *   writes, a delete among them, go through commentWrite.
 * - `emptyTrash`, `batch` (a batch body could carry any of these) and Gmail
 *   paths.
 */
export function assertDriveRequest(method: string, url: URL): void {
	const where = `${url.hostname}${url.pathname}`;
	if (method === "DELETE") throw new Error(`gmux Drive code never deletes: refused DELETE to ${where}`);
	// The code-level form of "sharing is off": nothing here writes a permission.
	if ((method !== "GET" && looksLikePermissions(url)) || queryTouchesSharing(method, url.searchParams)) {
		throw new Error(`gmux Drive code never shares: refused ${method} to ${where}`);
	}
	if (method !== "GET" && looksLikeComments(url)) {
		throw new Error(`gmux Drive code writes no comment outside commentWrite: refused ${method} to ${where}`);
	}
	if (!cleanUrl(url) || !matchesRoute(ROUTES, method, url)) {
		throw new Error(`gmux Drive code refused ${method} to ${where}`);
	}
}

/**
 * Calls a Drive v3 path (`/drive/v3/...`, `/upload/drive/v3/...`) or a Docs v1
 * path (`/v1/documents`, `/v1/documents/...`) with `accessToken`. Anything assertDriveRequest
 * doesn't allow (another method, host or path) throws before fetch runs.
 */
export async function driveFetch(accessToken: string, path: string, init: RequestInit = {}): Promise<Response> {
	const method = (init.method ?? "GET").toUpperCase();
	const base = path === DOCS_ROOT || path.startsWith(DOCS_PREFIX) ? DOCS_ORIGIN : DRIVE_ORIGIN;
	const url = new URL(path, base);
	assertDriveRequest(method, url);
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${accessToken}`);
	return fetch(url, { ...init, method, headers });
}

// --- The three gated writes ---------------------------------------------------

/** One request on a gated list, sent. A path off the list is a bug here and throws before fetch; a fetch that throws is Google not answering. */
async function gatedFetch(
	routes: readonly Route[],
	accessToken: string,
	account: string,
	method: "POST" | "PATCH" | "DELETE",
	path: string,
	body?: Record<string, unknown>,
	more: Record<string, string> = {},
): Promise<Response> {
	const url = new URL(path, DRIVE_ORIGIN);
	if (!cleanUrl(url) || !matchesRoute(routes, method, url)) {
		throw new Error(`gmux Drive code refused ${method} to ${url.hostname}${url.pathname}`);
	}
	const headers: Record<string, string> = { ...more, Authorization: `Bearer ${accessToken}` };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	try {
		return await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	} catch {
		throw new UpstreamUnavailableError(account);
	}
}

const filePath = (fileId: string, suffix = "") => `${DRIVE_PREFIX}files/${encodeURIComponent(fileId)}${suffix}`;

/** Who a permission is for. */
export type ShareType = "user" | "group" | "domain" | "anyone";
/** What a permission lets them do. Never `owner`: gmux doesn't transfer ownership. */
export type ShareRole = "reader" | "commenter" | "writer";
const SHARE_TYPES: readonly string[] = ["user", "group", "domain", "anyone"];
const SHARE_ROLES: readonly string[] = ["reader", "commenter", "writer"];

/** The fields a permission is read with, here and in src/drive-sharing.ts. */
export const PERMISSION_FIELDS =
	"id,type,role,emailAddress,domain,displayName,expirationTime,allowFileDiscovery,deleted,pendingOwner,permissionDetails(permissionType,role,inherited,inheritedFrom)";
const PERMISSION_WRITE_FIELDS = "id,type,role,emailAddress,domain,displayName,expirationTime,allowFileDiscovery";

export type SharingWrite =
	| {
			kind: "grant";
			fileId: string;
			type: ShareType;
			role: ShareRole;
			/** The person or group, for `user` and `group`. */
			emailAddress?: string;
			/** The domain, for `domain`. */
			domain?: string;
			expirationTime?: string;
			/** For `domain` and `anyone`: whether the file can be found by search, not only by link. */
			allowFileDiscovery?: boolean;
			/** Have Google email the person or group. Needs the second switch. */
			notify?: boolean;
			/** A message for that email. */
			emailMessage?: string;
	  }
	| {
			kind: "update";
			fileId: string;
			permissionId: string;
			role: ShareRole;
			expirationTime?: string;
			removeExpiration?: boolean;
			allowFileDiscovery?: boolean;
	  }
	| { kind: "revoke"; fileId: string; permissionId: string }
	/** The two file settings that govern sharing, under gmux's own names: Google's are spelled only in this file. */
	| { kind: "settings"; fileId: string; editorsCanShare?: boolean; viewersMustBeEditorsToCopy?: boolean };

/**
 * The one function that changes who a Drive file is shared with: no other
 * code builds a permissions write, and the guard refuses one from anywhere
 * else. It checks its capability first, and builds nothing unless it is
 * handed the sharing capability this file made.
 *
 * The notification email is handled on every create, never left to Google's
 * default (which is to send one): a share with a person or a group always
 * carries `sendNotificationEmail`, `false` unless `notify` was asked for, and
 * asking for it without the second capability, the email one, is refused
 * before any request. A
 * share with a domain or with anyone sends no email and takes no such
 * parameter (Google's reference: "not allowed for other requests"). Two cases
 * Google won't do silently both end as Google's refusal with nothing shared:
 * an address with no Google account must be notified, and an ownership
 * transfer must be ("It must not be disabled for ownership transfers"), which
 * is one reason gmux has no way to ask for one. The role is never `owner`, and
 * no request carries `transferOwnership`, `moveToNewOwnersRoot` or
 * `useDomainAdminAccess`.
 *
 * Returns Google's response whatever its status. Throws
 * UpstreamUnavailableError when the request went out and nothing came back.
 */
export async function sharingWrite(
	accessToken: string,
	account: string,
	capability: DriveSharingCapability | null,
	emailCapability: DriveSharingEmailCapability | null,
	write: SharingWrite,
): Promise<Response | SwitchedOff> {
	if (!isDriveCapability(capability, "sharing")) return { switchedOff: "sharing" };
	if (write.kind === "revoke") {
		const path = `${filePath(write.fileId, "/permissions/")}${encodeURIComponent(write.permissionId)}?supportsAllDrives=true`;
		return gatedFetch(SHARING_ROUTES, accessToken, account, "DELETE", path);
	}
	if (write.kind === "settings") {
		const body: Record<string, unknown> = {};
		if (write.editorsCanShare !== undefined) body.writersCanShare = write.editorsCanShare;
		if (write.viewersMustBeEditorsToCopy !== undefined) {
			body.copyRequiresWriterPermission = write.viewersMustBeEditorsToCopy;
		}
		const query = new URLSearchParams({
			supportsAllDrives: "true",
			fields: "id,name,writersCanShare,copyRequiresWriterPermission",
		});
		return gatedFetch(SHARING_ROUTES, accessToken, account, "PATCH", `${filePath(write.fileId)}?${query}`, body);
	}
	if (!SHARE_ROLES.includes(write.role)) throw new Error("gmux Drive code refused a role for a permission");
	const query = new URLSearchParams({ supportsAllDrives: "true", fields: PERMISSION_WRITE_FIELDS });
	if (write.kind === "update") {
		const body: Record<string, unknown> = { role: write.role };
		if (write.expirationTime !== undefined) body.expirationTime = write.expirationTime;
		if (write.allowFileDiscovery !== undefined) body.allowFileDiscovery = write.allowFileDiscovery;
		if (write.removeExpiration) query.set("removeExpiration", "true");
		const path = `${filePath(write.fileId, "/permissions/")}${encodeURIComponent(write.permissionId)}?${query}`;
		return gatedFetch(SHARING_ROUTES, accessToken, account, "PATCH", path, body);
	}
	if (!SHARE_TYPES.includes(write.type)) throw new Error("gmux Drive code refused a type for a permission");
	const personal = write.type === "user" || write.type === "group";
	const notify = personal && write.notify === true;
	if (notify && !isDriveCapability(emailCapability, "sharing-email")) return { switchedOff: "sharing_email" };
	const body: Record<string, unknown> = { type: write.type, role: write.role };
	if (personal) body.emailAddress = write.emailAddress;
	if (write.type === "domain") body.domain = write.domain;
	if (write.expirationTime !== undefined) body.expirationTime = write.expirationTime;
	if (!personal && write.allowFileDiscovery !== undefined) body.allowFileDiscovery = write.allowFileDiscovery;
	if (personal) {
		query.set("sendNotificationEmail", notify ? "true" : "false");
		if (notify && write.emailMessage) query.set("emailMessage", write.emailMessage);
	}
	return gatedFetch(
		SHARING_ROUTES,
		accessToken,
		account,
		"POST",
		`${filePath(write.fileId, "/permissions")}?${query}`,
		body,
	);
}

/** The path that lists who has access to a file, or reads one permission. A read: it goes through driveFetch. */
export function permissionsReadPath(fileId: string, query: URLSearchParams, permissionId?: string): string {
	const one = permissionId === undefined ? "" : `/${encodeURIComponent(permissionId)}`;
	return `${filePath(fileId, "/permissions")}${one}?${query}`;
}

const COMMENT_WRITE_FIELDS = "id,content,resolved,createdTime,modifiedTime,author(displayName,me)";
const REPLY_WRITE_FIELDS = "id,content,action,createdTime,modifiedTime,author(displayName,me)";

export type CommentWrite =
	| { kind: "create"; fileId: string; content: string }
	| { kind: "edit"; fileId: string; commentId: string; content: string }
	/** A reply, or with `action` the reply that resolves or reopens the thread (which is how Drive does either). */
	| { kind: "reply"; fileId: string; commentId: string; content?: string; action?: "resolve" | "reopen" }
	/** A copy of the file that carries its open comments over. */
	| { kind: "copy"; fileId: string; name?: string; parents?: string[]; fields: string }
	/** A comment deleted, with every reply under it. */
	| { kind: "delete"; fileId: string; commentId: string };

/**
 * The one function that writes a comment: no other code builds one of these
 * requests, and the guard refuses a comment write from anywhere else. It
 * checks its capability first, and builds nothing unless it is handed the
 * comment-write capability this file made.
 *
 * Drive has no parameter that keeps a comment quiet, which is why this is a
 * capability and not a default: see DRIVE_COMMENT_WRITE_ENABLED. The one
 * DELETE gmux can send to Drive is built here and nowhere else.
 *
 * Returns Google's response whatever its status. Throws
 * UpstreamUnavailableError when the request went out and nothing came back.
 */
export async function commentWrite(
	accessToken: string,
	account: string,
	capability: DriveCommentWriteCapability | null,
	write: CommentWrite,
): Promise<Response | SwitchedOff> {
	if (!isDriveCapability(capability, "comment-write")) return { switchedOff: "comment_write" };
	const send = (method: "POST" | "PATCH", path: string, body: Record<string, unknown>) =>
		gatedFetch(COMMENT_WRITE_ROUTES, accessToken, account, method, path, body);
	if (write.kind === "copy") {
		const body: Record<string, unknown> = {};
		if (write.name !== undefined) body.name = write.name;
		if (write.parents !== undefined) body.parents = write.parents;
		const query = new URLSearchParams({ supportsAllDrives: "true", copyComments: "true", fields: write.fields });
		return send("POST", `${filePath(write.fileId, "/copy")}?${query}`, body);
	}
	if (write.kind === "create") {
		const query = new URLSearchParams({ fields: COMMENT_WRITE_FIELDS });
		return send("POST", `${filePath(write.fileId, "/comments")}?${query}`, { content: write.content });
	}
	const comment = `${filePath(write.fileId, "/comments/")}${encodeURIComponent(write.commentId)}`;
	if (write.kind === "delete") return gatedFetch(COMMENT_WRITE_ROUTES, accessToken, account, "DELETE", comment);
	if (write.kind === "edit") {
		const query = new URLSearchParams({ fields: COMMENT_WRITE_FIELDS });
		return send("PATCH", `${comment}?${query}`, { content: write.content });
	}
	const body: Record<string, unknown> = {};
	if (write.content !== undefined) body.content = write.content;
	if (write.action !== undefined) body.action = write.action;
	const query = new URLSearchParams({ fields: REPLY_WRITE_FIELDS });
	return send("POST", `${comment}/replies?${query}`, body);
}

/**
 * The one function that opens a resumable upload session: no other code
 * builds a resumable upload request, and the guard refuses one from
 * anywhere else. It checks its capability first, and builds nothing unless it
 * is handed the upload-url capability this file made.
 *
 * `fileId` is the existing file whose content the upload replaces; without it
 * the session creates a file from `metadata`. Returns Google's response
 * whatever its status: the session's address is in its `Location` header, and
 * uploadSessionAddress is what decides whether it may be passed on.
 */
export async function uploadSessionOpen(
	accessToken: string,
	account: string,
	capability: DriveUploadUrlCapability | null,
	session: { fileId?: string; metadata: Record<string, unknown>; contentType: string },
): Promise<Response | SwitchedOff> {
	if (!isDriveCapability(capability, "upload-url")) return { switchedOff: "upload_url" };
	const one = session.fileId === undefined ? "" : `/${encodeURIComponent(session.fileId)}`;
	return gatedFetch(
		UPLOAD_SESSION_ROUTES,
		accessToken,
		account,
		session.fileId === undefined ? "POST" : "PATCH",
		`${DRIVE_UPLOAD_PREFIX}files${one}?uploadType=resumable&supportsAllDrives=true`,
		session.metadata,
		{ "X-Upload-Content-Type": session.contentType },
	);
}

/**
 * The session address in `location`, if it is one gmux will pass on: https,
 * Drive's own host, exactly the upload path the session was opened on (the
 * files collection, or that one file), an `upload_id`, and nothing else in
 * the URL that could carry it elsewhere. Anything else is undefined.
 */
export function uploadSessionAddress(location: string | null, fileId?: string): string | undefined {
	if (!location) return undefined;
	let url: URL;
	try {
		url = new URL(location);
	} catch {
		return undefined;
	}
	const path = fileId === undefined ? "/upload/drive/v3/files" : `/upload/drive/v3/files/${fileId}`;
	if (url.origin !== DRIVE_ORIGIN || url.pathname !== path) return undefined;
	if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
	if (fileId !== undefined && !isDriveId(fileId)) return undefined;
	if (!url.searchParams.get("upload_id")) return undefined;
	return url.toString();
}

/** driveFetch, with a network throw mapped to the upstream class. The response comes back whatever its status. */
export async function request(
	accessToken: string,
	account: string,
	path: string,
	init?: RequestInit,
): Promise<Response> {
	try {
		return await driveFetch(accessToken, path, init);
	} catch (error) {
		// driveFetch's own refusal is a bug in the calling code, not a reach failure.
		if (error instanceof Error && error.message.startsWith("gmux Drive code")) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/** `request`, with a non-2xx answer mapped to one of the three error classes. */
async function call(accessToken: string, account: string, path: string, api: string): Promise<Response> {
	const response = await request(accessToken, account, path);
	if (!response.ok) throw await apiError(account, response, api);
	return response;
}

/**
 * `call` for an export or download. A permanent per-file refusal from Google
 * (too large to export, download-restricted) is Google's answer about that
 * file, not an outage: it comes back as a FileContent saying so, with no retry
 * advice. Every other failure is mapped as `call` does.
 */
async function callContent(
	accessToken: string,
	account: string,
	path: string,
	what: string,
): Promise<Response | FileContent> {
	const response = await request(accessToken, account, path);
	if (response.ok) return response;
	const refusal = await fileRefusal(response);
	if (refusal) {
		return {
			text: null,
			note: `Content not read: Google refused to ${what} this file (${refusal}). Retrying won't help. Metadata only.`,
			truncated: false,
		};
	}
	throw await apiError(account, response, DRIVE_API);
}

export async function json(response: Response, account: string): Promise<Record<string, unknown>> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null) return parsed as Record<string, unknown>;
	} catch {
		// fall through: an unreadable body is Google not answering properly
	}
	throw new UpstreamUnavailableError(account, "outage", "unreadable response");
}

export interface DriveFile {
	id: string;
	name: string;
	mimeType: string;
	modifiedTime?: string;
	size?: string;
	owners: string[];
	webViewLink?: string;
}

function toFile(raw: unknown): DriveFile {
	const file = (raw ?? {}) as Record<string, unknown>;
	const owners = Array.isArray(file.owners) ? file.owners : [];
	const text = (value: unknown) => (typeof value === "string" ? value : undefined);
	return {
		id: text(file.id) ?? "",
		name: text(file.name) ?? "",
		mimeType: text(file.mimeType) ?? "",
		modifiedTime: text(file.modifiedTime),
		size: text(file.size),
		owners: owners.flatMap((owner) => {
			const email = text((owner as Record<string, unknown> | null)?.emailAddress);
			return email ? [email] : [];
		}),
		webViewLink: text(file.webViewLink),
	};
}

/**
 * What tells one state of a file from the next, as one short token: Drive's
 * `version`, which counts every change to the file, or where Google gave none
 * the modified time and the content's checksum together. Undefined when Google
 * reported neither. A long read hands it back (`expected_version`) so a page
 * read after the file changed is not stitched onto pages read before.
 */
export function versionToken(raw: Record<string, unknown>): string | undefined {
	const text = (value: unknown) =>
		typeof value === "string" && /^[\x21-\x7e]{1,100}$/.test(value) ? value : undefined;
	const version = text(raw.version);
	if (version !== undefined) return `v${version}`;
	const modified = text(raw.modifiedTime);
	const checksum = text(raw.md5Checksum);
	if (modified === undefined && checksum === undefined) return undefined;
	return `m${modified ?? ""}/${checksum ?? ""}`;
}

/** The answer when a file is not the version a paged read expects. Nothing of it was read. */
export function changedNote(expected: string, current: string | undefined): string {
	return `The file changed while it was being read; start again from offset 0, without \`expected_version\`. It was at version ${sanitizeOneLine(expected, 120)} when the earlier pages were read and is ${current === undefined ? "at a version Google didn't report" : `now at ${current}`}, so those pages and this one would not be the same text.`;
}

// What sanitizeOneLine takes out of a name or turns into a space: control
// characters, Unicode line and paragraph breaks, zero-width characters and
// bidi controls.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this finds
const HIDDEN_CHARACTERS = /[\x00-\x1f\x7f\u0085\u061C\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF]|\u034F/;

/**
 * A file's name as a result shows it: one line, capped, and when it carried
 * invisible or control characters, a note that they were removed, so a name
 * that reads differently in Drive isn't shown as if it were exact.
 */
export function shownName(name: string, max: number): string {
	const shown = sanitizeOneLine(name, max);
	return HIDDEN_CHARACTERS.test(name) ? `${shown} (name shown with control characters removed)` : shown;
}

/** Escapes a value for a single-quoted string in a Drive `q` expression. */
export function escapeQueryValue(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

export interface SearchOptions {
	query?: string;
	mimeType?: string;
	pageSize: number;
}

export interface SearchResult {
	files: DriveFile[];
	/** Google returned a nextPageToken: more files match than were returned. */
	truncated: boolean;
	/** Google says it didn't search everything (`incompleteSearch`). */
	incompleteSearch: boolean;
}

/** Searches one account's Drive, shared drives included, in Google's own order. */
export async function searchFiles(
	env: Env,
	client: GoogleClient,
	account: string,
	options: SearchOptions,
): Promise<SearchResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const clauses = ["trashed = false"];
	if (options.query) clauses.push(`fullText contains '${escapeQueryValue(options.query)}'`);
	if (options.mimeType) clauses.push(`mimeType = '${escapeQueryValue(options.mimeType)}'`);
	const params = new URLSearchParams({
		q: clauses.join(" and "),
		corpora: "allDrives",
		includeItemsFromAllDrives: "true",
		supportsAllDrives: "true",
		pageSize: String(options.pageSize),
		fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
	});
	if (!options.query) params.set("orderBy", "modifiedTime desc");
	const response = await call(accessToken, account, `${DRIVE_PREFIX}files?${params}`, DRIVE_API);
	const body = await json(response, account);
	return {
		files: (Array.isArray(body.files) ? body.files : []).map(toFile),
		truncated: typeof body.nextPageToken === "string" && body.nextPageToken.length > 0,
		incompleteSearch: body.incompleteSearch === true,
	};
}

export interface FileContent {
	/** The content as text, or null when none was read. */
	text: string | null;
	/** What was or wasn't read, and why, in a sentence. */
	note: string;
	truncated: boolean;
}

export type ReadResult =
	| { notFound: true }
	| {
			notFound?: false;
			file: DriveFile;
			content: FileContent;
			/** The file's version token (see versionToken), when Google reported what makes one. */
			version?: string;
			/** True when `expectedVersion` was given and the file is no longer at it. `content` then holds no text. */
			changed?: boolean;
	  };

const BINARY_TYPES = new Set([
	"application/pdf",
	"application/zip",
	"application/gzip",
	"application/x-gzip",
	"application/x-tar",
	"application/x-bzip2",
	"application/x-7z-compressed",
	"application/vnd.rar",
	"application/x-rar-compressed",
	"application/epub+zip",
	"application/wasm",
	"application/msword",
	"application/x-sqlite3",
	"application/java-archive",
]);

/**
 * True for a type that names a binary format: an image, audio, video, a font,
 * an archive, a PDF, an Office or OpenDocument file. Any other type that isn't
 * textual by name (`application/octet-stream`, `application/x-yaml`, no type at
 * all) may still be text, and is read as text when its bytes are.
 */
export function isKnownBinary(mimeType: string): boolean {
	const type = mimeType.toLowerCase();
	return (
		/^(image|audio|video|font)\//.test(type) ||
		BINARY_TYPES.has(type) ||
		type.startsWith("application/vnd.openxmlformats-officedocument.") ||
		type.startsWith("application/vnd.oasis.opendocument.") ||
		type.startsWith("application/vnd.ms-") ||
		type.startsWith("application/vnd.google-apps.")
	);
}

/**
 * `bytes` as text, if they are text: valid UTF-8 with no NUL byte, which is
 * the test the reference uses before it gives a file up as binary. Undefined
 * otherwise. A leading byte-order mark is dropped.
 */
export function textFromBytes(bytes: Uint8Array): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch {
		return undefined;
	}
}

export function isTextual(mimeType: string): boolean {
	return (
		mimeType.startsWith("text/") ||
		mimeType === "application/json" ||
		mimeType === "application/xml" ||
		mimeType.endsWith("+json") ||
		mimeType.endsWith("+xml")
	);
}

/**
 * One page of `text`: CONTENT_LIMIT characters from `offset`. Anything short
 * of the whole text says which characters these are, of how many, and the
 * offset to read on from.
 */
export function paged(text: string, note: string, offset: number): FileContent {
	const total = text.length;
	if (offset >= total && offset > 0) {
		return {
			text: null,
			note: `${note} The content is ${total} characters long, so there is nothing at offset ${offset}.`,
			truncated: false,
		};
	}
	const page = text.slice(offset, offset + CONTENT_LIMIT);
	const end = offset + page.length;
	if (offset === 0 && end === total) return { text, note, truncated: false };
	const more =
		end < total
			? ` Truncated to ${CONTENT_LIMIT} characters: call again with \`offset\` ${end} for what follows.`
			: " This is the end of the content.";
	return { text: page, note: `${note} Characters ${offset} to ${end} of ${total}.${more}`, truncated: end < total };
}

async function readContent(
	accessToken: string,
	account: string,
	file: DriveFile,
	offset: number,
	asked: string,
): Promise<FileContent> {
	// The id asked for is the id read: an answer that leaves its own id out is still that file's.
	const id = encodeURIComponent(file.id || asked);
	const type = file.mimeType;

	if (type === DOC) {
		// Without this an editor gets suggestions inline, and the markdown would run
		// suggested deletions and insertions together with no marking.
		const response = await call(
			accessToken,
			account,
			`${DOCS_PREFIX}${id}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`,
			DOCS_API,
		);
		const text = docsToMarkdown(await json(response, account));
		return paged(
			text,
			text === ""
				? "The document is empty."
				: "Google Doc, rendered as markdown from the Docs API, without pending suggestions.",
			offset,
		);
	}
	const exportAs = type === SHEET ? "text/csv" : type === SLIDES ? "text/plain" : undefined;
	if (exportAs) {
		const response = await callContent(
			accessToken,
			account,
			`${DRIVE_PREFIX}files/${id}/export?mimeType=${encodeURIComponent(exportAs)}`,
			"export",
		);
		if (!(response instanceof Response)) return response;
		const note =
			type === SHEET
				? "Google Sheet, exported as CSV: only the first sheet, as Google exports it."
				: "Google Slides, exported as plain text.";
		return paged(await response.text(), note, offset);
	}
	const office = isOfficeType(type);
	// A type that doesn't say whether it is text is read, and shown as text only if its bytes are text.
	const unsure = !isTextual(type) && !office && !isKnownBinary(type);
	if (isTextual(type) || office || unsure) {
		const tooLarge = (size: string | number) => ({
			text: null,
			note: `Content not read: the file is ${size} bytes, over the ${DOWNLOAD_LIMIT} byte limit.`,
			truncated: false,
		});
		if (file.size !== undefined && Number(file.size) > DOWNLOAD_LIMIT) return tooLarge(file.size);
		const response = await callContent(
			accessToken,
			account,
			`${DRIVE_PREFIX}files/${id}?alt=media&supportsAllDrives=true`,
			"download",
		);
		if (!(response instanceof Response)) return response;
		if (!office && !unsure) return paged(await response.text(), "Text file, read as stored.", offset);
		// The size Google declared is checked above; the cap holds here too, while the body streams.
		let bytes: Awaited<ReturnType<typeof readCapped>>;
		try {
			bytes = await readCapped(response, DOWNLOAD_LIMIT);
		} catch {
			throw new UpstreamUnavailableError(account);
		}
		if (isOverCap(bytes)) return tooLarge(`more than ${DOWNLOAD_LIMIT}`);
		if (unsure) {
			const decoded = textFromBytes(bytes);
			if (decoded !== undefined) {
				return paged(
					decoded,
					`Read as text because its bytes are text (valid UTF-8, no NUL bytes); Drive's type for it is ${sanitizeOneLine(type, 120) || "not reported"}.`,
					offset,
				);
			}
			return {
				text: null,
				note: `Content not read: the file is ${bytes.length} bytes of ${sanitizeOneLine(type, 120) || "a type Google didn't report"}, and they are not text (not valid UTF-8, or they hold NUL bytes). Metadata only. drive_download_file can return its bytes.`,
				truncated: false,
			};
		}
		try {
			const read = await officeText(bytes, type);
			return paged(read.text, read.text === "" ? `${read.note} It holds no text.` : read.note, offset);
		} catch (error) {
			if (!(error instanceof OfficeTextError)) throw error;
			return {
				text: null,
				note: `Content not read: gmux couldn't read this file's text (${error.message}); download it with drive_download_file. The file is ${bytes.length} bytes of ${type}. This is not an empty file: its text was not read.`,
				truncated: false,
			};
		}
	}
	const how =
		type === "application/pdf"
			? "gmux doesn't extract text from a PDF"
			: `gmux doesn't read ${type || "this kind of file"} as text`;
	return {
		text: null,
		note: `Content not read: ${how}. Metadata only. drive_download_file returns an image as an image, exports a Google file to another format, and can return any file's bytes.`,
		truncated: false,
	};
}

/**
 * One file's metadata plus its content, CONTENT_LIMIT characters of it from
 * `offset`. With `expectedVersion`, the token an earlier page of the same read
 * reported, a file that has changed since is not read: the result says so. A 404 on the metadata call is Google's answer, not a reach
 * failure, so it returns `{ notFound: true }`.
 */
export async function readFile(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	offset = 0,
	expectedVersion?: string,
): Promise<ReadResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	// Not an id Drive could have issued, so no file has it; the guard would refuse the path it makes.
	if (!isDriveId(fileId)) return { notFound: true };
	const path = `${DRIVE_PREFIX}files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${encodeURIComponent(READ_FIELDS)}`;
	const response = await request(accessToken, account, path);
	if (response.status === 404) return { notFound: true };
	if (!response.ok) throw await apiError(account, response, DRIVE_API);
	const raw = await json(response, account);
	const file = toFile(raw);
	const version = versionToken(raw);
	if (expectedVersion !== undefined && expectedVersion !== version) {
		const content = { text: null, note: changedNote(expectedVersion, version), truncated: false };
		return { file, content, version, changed: true };
	}
	return { file, content: await readContent(accessToken, account, file, offset, fileId), version };
}
