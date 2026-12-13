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

import { DRIVE_READ_SCOPES, hasScopes } from "./accounts.js";
import { docsToMarkdown } from "./docs-markdown.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, fileRefusal, type GoogleClient } from "./google.js";
import { sanitizeOneLine } from "./mail-text.js";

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
const DOWNLOAD_LIMIT = 10_000_000;

const FILE_FIELDS = "id,name,mimeType,modifiedTime,size,owners(emailAddress),webViewLink,parents";

const DOC = "application/vnd.google-apps.document";
const SHEET = "application/vnd.google-apps.spreadsheet";
const SLIDES = "application/vnd.google-apps.presentation";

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

// Every request gmux may make to Drive or Docs: method, origin and path shape.
// The group captures the id, which must also pass isDriveId. The paths are matched
// against the raw pathname, so an encoded slash or dot never matches.
const ID = "([A-Za-z0-9_-]+)";
interface Route {
	method: string;
	origin: string;
	path: RegExp;
	/** Every query parameter the request may carry. Anything else is refused. */
	query: readonly string[];
	/** The one `uploadType` an upload route takes; it must be present. */
	uploadType?: "multipart" | "media";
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
	{ method: "GET", origin: DRIVE_ORIGIN, path: new RegExp(`^/drive/v3/files/${ID}/export$`), query: ["mimeType"] },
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
	// Docs writes (GMX-18): create a document, and edit one. Neither takes a query parameter. What an edit
	// may carry is held in src/docs.ts.
	{ method: "POST", origin: DOCS_ORIGIN, path: /^\/v1\/documents$/, query: [] },
	{ method: "POST", origin: DOCS_ORIGIN, path: new RegExp(`^/v1/documents/${ID}:batchUpdate$`), query: [] },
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

/** True if the query asks for anything about who a file is shared with, or to change it. */
function queryTouchesSharing(query: URLSearchParams): boolean {
	for (const [name, value] of query) {
		const key = name.toLowerCase();
		if (SHARING_PARAMS.includes(key)) return true;
		// No read here needs a file's permissions, so a field mask never names them.
		if ((key === "fields" || key === "$fields") && /permission/i.test(value)) return true;
	}
	return false;
}

/** True if the query has only names the route allows, each once, and the route's own `uploadType`. */
function queryAllowed(route: Route, query: URLSearchParams): boolean {
	const seen = new Set<string>();
	for (const [name, value] of query) {
		if (!route.query.includes(name) || seen.has(name)) return false;
		if (name === "alt" && value !== "media") return false;
		seen.add(name);
	}
	return route.uploadType === undefined || query.get("uploadType") === route.uploadType;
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

/** True if any segment of the URL's path, however it is encoded, is `permissions`. */
export function looksLikePermissions(url: string | URL): boolean {
	try {
		return pathSegments(new URL(url).pathname).includes("permissions");
	} catch {
		// Refuse what can't be read.
		return true;
	}
}

/**
 * Throws unless `method` to `url` is one of ROUTES, with only the query
 * parameters that route lists. Three refusals come first and are absolute,
 * whatever ROUTES says: DELETE with any path (gmux trashes, it never deletes
 * for good); any `permissions` path with any method, any query parameter that
 * transfers ownership, emails someone or uses domain-admin access, and any
 * field mask naming permissions (gmux doesn't share); and `emptyTrash`,
 * `batch` (a batch body could carry either) and Gmail paths.
 */
export function assertDriveRequest(method: string, url: URL): void {
	const where = `${url.hostname}${url.pathname}`;
	if (method === "DELETE") throw new Error(`gmux Drive code never deletes: refused DELETE to ${where}`);
	// The code-level form of "no sharing". GMX-27 adds permission writes as one
	// separate function that checks a capability switch; it doesn't loosen this.
	if (looksLikePermissions(url) || queryTouchesSharing(url.searchParams)) {
		throw new Error(`gmux Drive code never shares: refused ${method} to ${where}`);
	}
	// A URL with a user or password in it is never one this code built.
	let refused = url.hash !== "" || url.username !== "" || url.password !== "";
	if (!refused) {
		try {
			const segments = pathSegments(url.pathname);
			refused = segments.some((segment) => ["..", ".", "batch", "gmail", "emptytrash"].includes(segment));
		} catch {
			refused = true;
		}
	}
	if (!refused) {
		refused = !ROUTES.some((route) => {
			if (route.method !== method || route.origin !== url.origin) return false;
			const match = route.path.exec(url.pathname);
			if (match === null || (match[1] !== undefined && !isDriveId(match[1]))) return false;
			return queryAllowed(route, url.searchParams);
		});
	}
	if (refused) throw new Error(`gmux Drive code refused ${method} to ${where}`);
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

export type ReadResult = { notFound: true } | { notFound?: false; file: DriveFile; content: FileContent };

export function isTextual(mimeType: string): boolean {
	return (
		mimeType.startsWith("text/") ||
		mimeType === "application/json" ||
		mimeType === "application/xml" ||
		mimeType.endsWith("+json") ||
		mimeType.endsWith("+xml")
	);
}

function capped(text: string, note: string): FileContent {
	if (text.length <= CONTENT_LIMIT) return { text, note, truncated: false };
	return {
		text: text.slice(0, CONTENT_LIMIT),
		note: `${note} Truncated to the first ${CONTENT_LIMIT} characters.`,
		truncated: true,
	};
}

async function readContent(accessToken: string, account: string, file: DriveFile): Promise<FileContent> {
	const id = encodeURIComponent(file.id);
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
		return capped(
			text,
			text === ""
				? "The document is empty."
				: "Google Doc, rendered as markdown from the Docs API, without pending suggestions.",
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
		return capped(await response.text(), note);
	}
	if (isTextual(type)) {
		if (file.size !== undefined && Number(file.size) > DOWNLOAD_LIMIT) {
			return {
				text: null,
				note: `Content not read: the file is ${file.size} bytes, over the ${DOWNLOAD_LIMIT} byte limit.`,
				truncated: false,
			};
		}
		const response = await callContent(
			accessToken,
			account,
			`${DRIVE_PREFIX}files/${id}?alt=media&supportsAllDrives=true`,
			"download",
		);
		if (!(response instanceof Response)) return response;
		return capped(await response.text(), "Text file, read as stored.");
	}
	return {
		text: null,
		note: `Content not read: gmux doesn't read ${type || "this kind of file"} content. Metadata only.`,
		truncated: false,
	};
}

/**
 * One file's metadata plus its content. A 404 on the metadata call is Google's
 * answer, not a reach failure, so it returns `{ notFound: true }`.
 */
export async function readFile(env: Env, client: GoogleClient, account: string, fileId: string): Promise<ReadResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	// Not an id Drive could have issued, so no file has it; the guard would refuse the path it makes.
	if (!isDriveId(fileId)) return { notFound: true };
	const path = `${DRIVE_PREFIX}files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
	const response = await request(accessToken, account, path);
	if (response.status === 404) return { notFound: true };
	if (!response.ok) throw await apiError(account, response, DRIVE_API);
	const file = toFile(await json(response, account));
	return { file, content: await readContent(accessToken, account, file) };
}
