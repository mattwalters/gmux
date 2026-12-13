// The only place gmux builds a Google Sheets API request. Every Sheets call
// goes through sheetsFetch, which takes a description of the request, never a
// path, and builds the URL itself from an allowlist: one host, seven path
// shapes, the methods each shape may be called with, and the query parameters
// each of those takes.
//
// A spreadsheet id is checked against the alphabet Google's ids use. An A1
// range is the caller's own text (a tab can be named anything, a slash or a
// question mark included), so it is never trusted to be harmless: it goes in
// as one percent-encoded path segment, and the path is checked again after the
// URL parser has resolved it. A range therefore can't turn a values request
// into another endpoint.
//
// What isn't here can't be reached: the spreadsheet-level batch update (tabs,
// formatting, dimensions; GMX-29 adds it as its own endpoint kind, with its own
// rules), developer metadata, copying a tab into another spreadsheet, the
// data-filter variants, and every other Google API. test/sheets-api.test.ts
// scans the source for anyone who talks to Sheets another way.

const ORIGIN = "https://sheets.googleapis.com";
const BASE = "/v4/spreadsheets";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class SheetsGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Sheets code refused a request: ${reason}`);
		this.name = "SheetsGuardError";
	}
}

export type SheetsEndpoint =
	| { kind: "create" }
	| { kind: "spreadsheet"; spreadsheetId: string }
	| { kind: "values"; spreadsheetId: string; range: string }
	| { kind: "valuesBatchGet"; spreadsheetId: string }
	| { kind: "valuesBatchUpdate"; spreadsheetId: string }
	| { kind: "valuesAppend"; spreadsheetId: string; range: string }
	| { kind: "valuesClear"; spreadsheetId: string; range: string };

export type SheetsMethod = "GET" | "POST" | "PUT";

export interface SheetsRequest {
	method: SheetsMethod;
	endpoint: SheetsEndpoint;
	/** Query parameters. Only the names QUERY allows for this method and endpoint. */
	query?: URLSearchParams;
	/** A JSON body. Every write carries one; a read carries none. */
	body?: Record<string, unknown>;
}

/**
 * Every request gmux may make to Sheets: the method on the endpoint kind, and
 * the query parameter names that request takes. Anything else never reaches
 * fetch. A spreadsheet read takes `fields` only, so it can't ask for grid data.
 */
const QUERY: Record<string, readonly string[]> = {
	"POST create": ["fields"],
	"GET spreadsheet": ["fields"],
	"GET values": ["valueRenderOption", "dateTimeRenderOption"],
	"GET valuesBatchGet": ["ranges", "valueRenderOption", "dateTimeRenderOption"],
	"PUT values": ["valueInputOption"],
	"POST valuesBatchUpdate": [],
	"POST valuesAppend": ["valueInputOption", "insertDataOption"],
	"POST valuesClear": [],
};

const ID = "[A-Za-z0-9_-]+";
// One encoded segment: no slash, and no raw colon, which is how Google marks a custom method.
const RANGE = "[^/:]+";

/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<SheetsEndpoint["kind"], RegExp> = {
	create: /^\/v4\/spreadsheets$/,
	spreadsheet: new RegExp(`^/v4/spreadsheets/${ID}$`),
	values: new RegExp(`^/v4/spreadsheets/${ID}/values/${RANGE}$`),
	valuesBatchGet: new RegExp(`^/v4/spreadsheets/${ID}/values:batchGet$`),
	valuesBatchUpdate: new RegExp(`^/v4/spreadsheets/${ID}/values:batchUpdate$`),
	valuesAppend: new RegExp(`^/v4/spreadsheets/${ID}/values/${RANGE}:append$`),
	valuesClear: new RegExp(`^/v4/spreadsheets/${ID}/values/${RANGE}:clear$`),
};

/** The longest A1 range a request may carry. A tab title is at most 100 characters. */
export const RANGE_MAX = 300;

/** A spreadsheet id: the letters, digits, `-` and `_` Google's file ids are made of. */
export function isSpreadsheetId(id: string): boolean {
	return /^[A-Za-z0-9_-]{1,200}$/.test(id);
}

/**
 * Text that can go to Google as an A1 range: a cell range, a whole tab or a
 * named range, whatever characters the tab's title holds. Refused: nothing at
 * all, `.` and `..` (which a URL parser would resolve away), control
 * characters, half a surrogate pair, and anything over RANGE_MAX. Whether it
 * names something real is Google's to say.
 */
export function isA1Range(range: string): boolean {
	if (range.length === 0 || range.length > RANGE_MAX || range === "." || range === "..") return false;
	for (let i = 0; i < range.length; i++) {
		const code = range.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return false;
	}
	try {
		// Throws on half a surrogate pair, which can't be sent as UTF-8.
		encodeURIComponent(range);
	} catch {
		return false;
	}
	return true;
}

function pathOf(endpoint: SheetsEndpoint): string {
	if (endpoint.kind === "create") return BASE;
	if (!Object.hasOwn(PATH_SHAPE, endpoint.kind)) throw new SheetsGuardError("unknown endpoint");
	if (typeof endpoint.spreadsheetId !== "string" || !isSpreadsheetId(endpoint.spreadsheetId)) {
		throw new SheetsGuardError("not a spreadsheet id");
	}
	const spreadsheet = `${BASE}/${endpoint.spreadsheetId}`;
	if (endpoint.kind === "spreadsheet") return spreadsheet;
	if (endpoint.kind === "valuesBatchGet") return `${spreadsheet}/values:batchGet`;
	if (endpoint.kind === "valuesBatchUpdate") return `${spreadsheet}/values:batchUpdate`;
	if (typeof endpoint.range !== "string" || !isA1Range(endpoint.range)) throw new SheetsGuardError("not an A1 range");
	// encodeURIComponent leaves nothing that ends a segment, starts a query or a
	// fragment, or reads as a custom method: `/`, `?`, `#`, `%` and `:` are all encoded.
	const values = `${spreadsheet}/values/${encodeURIComponent(endpoint.range)}`;
	if (endpoint.kind === "valuesAppend") return `${values}:append`;
	if (endpoint.kind === "valuesClear") return `${values}:clear`;
	return values;
}

/**
 * The exact URL and init for a Sheets request, or a SheetsGuardError.
 * Exported so the tests can see what would be sent without sending it.
 */
export function buildSheetsRequest(accessToken: string, request: SheetsRequest): { url: URL; init: RequestInit } {
	const { method, endpoint } = request;
	const allowed = `${method} ${endpoint.kind}`;
	if (!Object.hasOwn(QUERY, allowed)) throw new SheetsGuardError(`${method} is not allowed on ${endpoint.kind}`);
	const url = new URL(pathOf(endpoint), ORIGIN);
	if (url.origin !== ORIGIN || url.hash !== "" || url.search !== "" || !PATH_SHAPE[endpoint.kind].test(url.pathname)) {
		throw new SheetsGuardError(`${url.hostname}${url.pathname} is not a Sheets path gmux uses`);
	}
	for (const name of request.query?.keys() ?? []) {
		if (!QUERY[allowed].includes(name)) throw new SheetsGuardError(`${allowed} takes no "${name}" parameter`);
	}
	url.search = request.query?.toString() ?? "";

	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };
	if (method === "GET") {
		if (request.body) throw new SheetsGuardError("a GET takes no body");
	} else {
		if (!request.body) throw new SheetsGuardError(`${method} needs a body`);
		headers.set("Content-Type", "application/json");
		init.body = JSON.stringify(request.body);
	}
	return { url, init };
}

/** Calls the Sheets API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function sheetsFetch(accessToken: string, request: SheetsRequest): Promise<Response> {
	const { url, init } = buildSheetsRequest(accessToken, request);
	return fetch(url, init);
}
