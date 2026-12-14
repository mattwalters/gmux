// The only place gmux builds a Google Slides API request. Every Slides call
// goes through slidesFetch, which takes a description of the request, never a
// path, and builds the URL itself from an allowlist: one host, five endpoints,
// each with the one method it is called with and the query names it may
// carry. A presentation id or a page's object id is one encoded path segment,
// so a caller-supplied id can't reach a different endpoint.
//
// A batch update is the API's own request objects, passed through (GMX-22):
// the guard holds the list of request kinds it will carry (the editing kinds,
// not the comment kinds, which can notify people), one kind per request
// object, and caps on how many and how large, checked before any
// request is made.
//
// It also holds the one fetch gmux makes to a URL Google's answer supplied:
// a rendered page's image. That URL is fetched only when it is https on
// Google's image-serving hosts, without the account's token, without
// following a redirect, and up to a size cap. Anything else is not fetched.
// test/slides-api.test.ts scans the source for anyone who talks to Slides
// another way.

const ORIGIN = "https://slides.googleapis.com";
const BASE = "/v1/presentations";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class SlidesGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Slides code refused a request: ${reason}`);
		this.name = "SlidesGuardError";
	}
}

export type SlidesEndpoint =
	| { kind: "create" }
	| { kind: "presentation"; presentationId: string }
	| { kind: "page"; presentationId: string; pageId: string }
	| { kind: "thumbnail"; presentationId: string; pageId: string }
	| { kind: "batchUpdate"; presentationId: string };

export interface SlidesRequest {
	endpoint: SlidesEndpoint;
	/** Query parameters, for a GET only, and only the names QUERY lists for the endpoint. */
	query?: URLSearchParams;
	/** A JSON body: `{ title }` for a create, `{ requests, writeControl? }` for a batch update. */
	body?: Record<string, unknown>;
}

type Kind = SlidesEndpoint["kind"];

/** The one method each endpoint is called with. */
const METHOD: Record<Kind, "GET" | "POST"> = {
	create: "POST",
	presentation: "GET",
	page: "GET",
	thumbnail: "GET",
	batchUpdate: "POST",
};

/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<Kind, RegExp> = {
	create: /^\/v1\/presentations$/,
	presentation: /^\/v1\/presentations\/[A-Za-z0-9_-]+$/,
	page: /^\/v1\/presentations\/[A-Za-z0-9_-]+\/pages\/[A-Za-z0-9_%-]+$/,
	thumbnail: /^\/v1\/presentations\/[A-Za-z0-9_-]+\/pages\/[A-Za-z0-9_%-]+\/thumbnail$/,
	batchUpdate: /^\/v1\/presentations\/[A-Za-z0-9_-]+:batchUpdate$/,
};

/** The widths `presentations.pages.getThumbnail` renders at, by the name of each size. */
export const THUMBNAIL_WIDTHS = { SMALL: 200, MEDIUM: 800, LARGE: 1600, WIDTH2000_PX: 2000 } as const;
export type ThumbnailSize = keyof typeof THUMBNAIL_WIDTHS;

// A partial-response field mask: names, dots, commas, parentheses, slashes and `*`.
const FIELD_MASK = /^[A-Za-z0-9_.,()/*]{1,2000}$/;

/** The query names each endpoint may carry, and what each value must be. */
const QUERY: Record<Kind, Record<string, (value: string) => boolean>> = {
	create: {},
	batchUpdate: {},
	presentation: { fields: (value) => FIELD_MASK.test(value) },
	page: {},
	thumbnail: {
		"thumbnailProperties.mimeType": (value) => value === "PNG",
		"thumbnailProperties.thumbnailSize": (value) => Object.hasOwn(THUMBNAIL_WIDTHS, value),
	},
};

const PRESENTATION_ID = /^[A-Za-z0-9_-]{1,200}$/;
// Google's rule for an object id: it starts with a letter, a digit or an
// underscore, and goes on with those, hyphens and colons. An id a caller
// chooses is 5 to 50 characters; ones Google made can be shorter (a new
// deck's first slide is `p`), so the length here is only a cap.
const OBJECT_ID = /^[A-Za-z0-9_][A-Za-z0-9_:-]{0,99}$/;

/** A presentation id: a Drive file id, in Drive's alphabet. */
export function isPresentationId(id: string): boolean {
	return PRESENTATION_ID.test(id);
}

/** The object id of a page (a slide, layout, master or notes page) or of a page element. */
export function isObjectId(id: string): boolean {
	return OBJECT_ID.test(id);
}

/**
 * The 44 request kinds of `presentations.batchUpdate` that edit a
 * presentation's content. A request object carries exactly one of them. None
 * can email, share or delete a file. Google documents five more, which are in
 * COMMENT_KINDS below and are deliberately not carried.
 *
 * Some make Google fetch or read something on the caller's say-so:
 * createImage, replaceImage, replaceAllShapesWithImage and updatePageProperties
 * (a picture background's contentUrl) fetch a URL the caller supplies;
 * createSheetsChart, refreshSheetsChart and replaceAllShapesWithSheetsChart
 * read a spreadsheet as the account; createVideo names a YouTube or Drive
 * video. The tool's description says so.
 */
export const BATCH_REQUEST_KINDS = [
	"createSlide",
	"createShape",
	"createTable",
	"insertText",
	"insertTableRows",
	"insertTableColumns",
	"deleteTableRow",
	"deleteTableColumn",
	"replaceAllText",
	"deleteObject",
	"updatePageElementTransform",
	"updateSlidesPosition",
	"deleteText",
	"createImage",
	"createVideo",
	"createSheetsChart",
	"createLine",
	"refreshSheetsChart",
	"updateShapeProperties",
	"updateImageProperties",
	"updateVideoProperties",
	"updatePageProperties",
	"updateTableCellProperties",
	"updateLineProperties",
	"createParagraphBullets",
	"replaceAllShapesWithImage",
	"duplicateObject",
	"updateTextStyle",
	"replaceAllShapesWithSheetsChart",
	"deleteParagraphBullets",
	"updateParagraphStyle",
	"updateTableBorderProperties",
	"updateTableColumnProperties",
	"updateTableRowProperties",
	"mergeTableCells",
	"unmergeTableCells",
	"groupObjects",
	"ungroupObjects",
	"updatePageElementAltText",
	"replaceImage",
	"updateSlideProperties",
	"updatePageElementsZOrder",
	"updateLineCategory",
	"rerouteLine",
] as const;
const KINDS: ReadonlySet<string> = new Set(BATCH_REQUEST_KINDS);

/**
 * The comment requests Google documents for a batch update. gmux does not
 * carry them: a comment can notify people (an assigned comment emails its
 * assignee), and nothing gmux does may notify anyone without a switch that
 * allows it. Whether comment tools exist at all is GMX-27's decision.
 */
export const COMMENT_KINDS = [
	"insertComment",
	"addCommentReply",
	"updateCommentPost",
	"deleteComment",
	"deleteCommentReply",
] as const;

/** The most request objects one batch update may carry. */
export const BATCH_MAX_REQUESTS = 500;
/** The largest batch update body gmux sends, in bytes of JSON. */
export const BATCH_MAX_BYTES = 2_000_000;
/** The longest title a create may carry. */
export const TITLE_MAX = 1000;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What is wrong with a batch update's `requests`, as a sentence naming the
 * request at fault, or undefined when the guard will carry them. The tools
 * call it first, so a caller hears this and not a guard error.
 */
export function batchProblem(requests: unknown): string | undefined {
	if (!Array.isArray(requests) || requests.length === 0) return "`requests` must hold at least one request object.";
	if (requests.length > BATCH_MAX_REQUESTS) {
		return `\`requests\` holds ${requests.length} request objects; one batch update carries at most ${BATCH_MAX_REQUESTS}.`;
	}
	for (const [index, request] of requests.entries()) {
		if (!isPlainObject(request)) return `requests[${index}] must be an object holding exactly one Slides request kind.`;
		const keys = Object.keys(request);
		if (keys.length !== 1) {
			return `requests[${index}] holds ${keys.length} fields; it must hold exactly one Slides request kind, such as createSlide, insertText or deleteObject.`;
		}
		// The key is the caller's own text: it is named only by its position, never echoed.
		const comment = COMMENT_KINDS.find((kind) => kind === keys[0]);
		if (comment) {
			return `requests[${index}] is ${comment}, one of the Slides comment requests (${COMMENT_KINDS.join(", ")}). gmux deliberately doesn't carry them, because a comment can notify people by email.`;
		}
		if (!KINDS.has(keys[0])) {
			return `requests[${index}] names a request kind that isn't one of the ${BATCH_REQUEST_KINDS.length} editing kinds of a Slides batch update that gmux carries (createSlide, createShape, insertText, replaceAllText, deleteObject and the like).`;
		}
		if (!isPlainObject(request[keys[0]])) return `requests[${index}].${keys[0]} must be an object.`;
	}
	if (new TextEncoder().encode(JSON.stringify(requests)).length > BATCH_MAX_BYTES) {
		return `The requests are larger than ${BATCH_MAX_BYTES} bytes as JSON, the most one batch update may carry. Split them into several batches.`;
	}
	return undefined;
}

function assertBody(kind: Kind, body: Record<string, unknown> | undefined): void {
	if (METHOD[kind] === "GET") {
		if (body) throw new SlidesGuardError("a GET takes no body");
		return;
	}
	if (!isPlainObject(body)) throw new SlidesGuardError(`${kind} needs a body`);
	const keys = Object.keys(body);
	if (kind === "create") {
		// Google's create honours the title and ignores the rest; nothing else is sent.
		if (keys.length !== 1 || typeof body.title !== "string" || body.title.length > TITLE_MAX) {
			throw new SlidesGuardError("a create carries a title and nothing else");
		}
		return;
	}
	if (keys.some((key) => key !== "requests" && key !== "writeControl")) {
		throw new SlidesGuardError("a batch update carries requests and writeControl only");
	}
	const problem = batchProblem(body.requests);
	if (problem) throw new SlidesGuardError(problem);
	if (body.writeControl === undefined) return;
	const control = body.writeControl;
	if (
		!isPlainObject(control) ||
		Object.keys(control).length !== 1 ||
		typeof control.requiredRevisionId !== "string" ||
		control.requiredRevisionId.length === 0
	) {
		throw new SlidesGuardError("writeControl carries requiredRevisionId and nothing else");
	}
}

function pathOf(endpoint: SlidesEndpoint): string {
	if (endpoint.kind === "create") return BASE;
	if (!Object.hasOwn(METHOD, endpoint.kind)) throw new SlidesGuardError("unknown endpoint");
	if (typeof endpoint.presentationId !== "string" || !isPresentationId(endpoint.presentationId)) {
		throw new SlidesGuardError("not a presentation id");
	}
	const presentation = `${BASE}/${encodeURIComponent(endpoint.presentationId)}`;
	if (endpoint.kind === "presentation") return presentation;
	if (endpoint.kind === "batchUpdate") return `${presentation}:batchUpdate`;
	if (typeof endpoint.pageId !== "string" || !isObjectId(endpoint.pageId)) {
		throw new SlidesGuardError("not a page object id");
	}
	const page = `${presentation}/pages/${encodeURIComponent(endpoint.pageId)}`;
	return endpoint.kind === "thumbnail" ? `${page}/thumbnail` : page;
}

/**
 * The exact URL and init for a Slides request, or a SlidesGuardError.
 * Exported so the tests can see what would be sent without sending it.
 */
export function buildSlidesRequest(accessToken: string, request: SlidesRequest): { url: URL; init: RequestInit } {
	const { endpoint } = request;
	const url = new URL(pathOf(endpoint), ORIGIN);
	if (url.origin !== ORIGIN || !PATH_SHAPE[endpoint.kind].test(url.pathname)) {
		throw new SlidesGuardError(`${url.hostname}${url.pathname} is not a Slides path gmux uses`);
	}
	const allowed = QUERY[endpoint.kind];
	const seen = new Set<string>();
	for (const [name, value] of request.query ?? []) {
		if (!Object.hasOwn(allowed, name) || seen.has(name) || !allowed[name](value)) {
			throw new SlidesGuardError(`${endpoint.kind} takes no such query parameter`);
		}
		seen.add(name);
	}
	url.search = request.query?.toString() ?? "";
	assertBody(endpoint.kind, request.body);

	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method: METHOD[endpoint.kind], headers };
	if (request.body) {
		headers.set("Content-Type", "application/json");
		init.body = JSON.stringify(request.body);
	}
	return { url, init };
}

/** Calls the Slides API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function slidesFetch(accessToken: string, request: SlidesRequest): Promise<Response> {
	const { url, init } = buildSlidesRequest(accessToken, request);
	return fetch(url, init);
}

// --- The rendered page's image ----------------------------------------------
// `getThumbnail` answers with a `contentUrl`, which is text from a response.
// It is fetched only on the hosts Google serves images from (lh3 to lh7, with
// regional forms such as lh7-us and lh7-rt), so no answer can point the Worker
// at another host.
const THUMBNAIL_HOST = /^lh[0-9]{1,2}(-[a-z0-9]{1,12}){0,3}\.googleusercontent\.com$/;
/** The largest image gmux will hand back, in bytes. As base64 it stays under 5 MB. */
export const THUMBNAIL_MAX_BYTES = 3_500_000;

/** `raw` as a URL gmux will fetch a rendered page from, or undefined when it isn't one. */
export function thumbnailUrl(raw: string): URL | undefined {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return undefined;
	return THUMBNAIL_HOST.test(url.hostname) ? url : undefined;
}

export interface ThumbnailImage {
	bytes: Uint8Array;
	mimeType: "image/png" | "image/jpeg";
}

/** Why a rendered page's image isn't attached. `host`: the URL isn't on Google's image hosts, so it was not fetched. */
export interface ThumbnailUnavailable {
	unavailable: "host" | "network" | "redirect" | "status" | "too_large" | "not_image";
	status?: number;
}

export function isThumbnailUnavailable(value: object): value is ThumbnailUnavailable {
	return "unavailable" in value;
}

function sniff(bytes: Uint8Array): ThumbnailImage["mimeType"] | undefined {
	const starts = (...magic: number[]) => magic.every((byte, index) => bytes[index] === byte);
	if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
	return undefined;
}

/**
 * Downloads a rendered page from the URL `getThumbnail` returned. The URL
 * carries its own access, so no token is sent; a redirect is not followed; a
 * body past THUMBNAIL_MAX_BYTES is abandoned; and what comes back must be a
 * PNG or JPEG by its first bytes. Never throws: each failure is a value.
 */
export async function fetchThumbnailImage(raw: string): Promise<ThumbnailImage | ThumbnailUnavailable> {
	const url = thumbnailUrl(raw);
	if (!url) return { unavailable: "host" };
	let response: Response;
	try {
		response = await fetch(url, { method: "GET", redirect: "manual" });
	} catch {
		return { unavailable: "network" };
	}
	if (response.status >= 300 && response.status < 400) return { unavailable: "redirect", status: response.status };
	if (!response.ok) return { unavailable: "status", status: response.status };
	if (Number(response.headers.get("Content-Length") ?? 0) > THUMBNAIL_MAX_BYTES) return { unavailable: "too_large" };
	const reader = response.body?.getReader();
	if (!reader) return { unavailable: "not_image" };
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > THUMBNAIL_MAX_BYTES) {
				await reader.cancel();
				return { unavailable: "too_large" };
			}
			chunks.push(value);
		}
	} catch {
		return { unavailable: "network" };
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const mimeType = sniff(bytes);
	return mimeType ? { bytes, mimeType } : { unavailable: "not_image" };
}
