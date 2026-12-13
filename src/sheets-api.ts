// The only place gmux builds a Google Sheets API request. Every Sheets call
// goes through sheetsFetch, which takes a description of the request, never a
// path, and builds the URL itself from an allowlist: one host, eight path
// shapes, the methods each shape may be called with, the query parameters each
// of those takes and the values those may have, and the shape of each body.
//
// A spreadsheet id is checked against the alphabet Google's ids use. An A1
// range is the caller's own text (a tab can be named anything, a slash or a
// question mark included), so it is never trusted to be harmless: it goes in
// as one percent-encoded path segment, and the path is checked again after the
// URL parser has resolved it. A range therefore can't turn a values request
// into another endpoint.
//
// The spreadsheet-level batch update can do almost anything to a spreadsheet
// (delete a tab, rewrite cells, change formatting). gmux uses it for one thing,
// adding a tab, and this file is what keeps it to that: the `addTab` endpoint
// takes a title, a position and a grid size, never a body, and the one request
// it sends is written out in addTabBody below. GMX-29 widens this, one typed
// request at a time; it must not add a way to pass a body through.
//
// What isn't here can't be reached: developer metadata, copying a tab into
// another spreadsheet, the data-filter variants, grid data, and every other
// Google API. test/sheets-api.test.ts scans the source for anyone who talks to
// Sheets another way.

const ORIGIN = "https://sheets.googleapis.com";
const BASE = "/v4/spreadsheets";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class SheetsGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Sheets code refused a request: ${reason}`);
		this.name = "SheetsGuardError";
	}
}

/** A tab to add: its title, and optionally where it goes among the tabs and how big its grid is. */
export interface NewTab {
	title: string;
	/** Its position among the tabs, from 0. Google puts it last when omitted. */
	index?: number;
	rows?: number;
	columns?: number;
}

export type SheetsEndpoint =
	| { kind: "create" }
	| { kind: "spreadsheet"; spreadsheetId: string }
	| { kind: "values"; spreadsheetId: string; range: string }
	| { kind: "valuesBatchGet"; spreadsheetId: string }
	| { kind: "valuesBatchUpdate"; spreadsheetId: string }
	| { kind: "valuesAppend"; spreadsheetId: string; range: string }
	| { kind: "valuesClear"; spreadsheetId: string; range: string }
	| { kind: "addTab"; spreadsheetId: string; tab: NewTab };

export type SheetsMethod = "GET" | "POST" | "PUT";

export interface SheetsRequest {
	method: SheetsMethod;
	endpoint: SheetsEndpoint;
	/** Query parameters. Only the names QUERY allows for this method and endpoint, with values QUERY_VALUES allows. */
	query?: URLSearchParams;
	/**
	 * A JSON body, in the one shape its endpoint takes (see assertBody). A read
	 * carries none, and neither does `addTab`, whose body this file writes.
	 */
	body?: Record<string, unknown>;
}

const TAB_FIELDS =
	"properties(sheetId,title,index,sheetType,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount))";
/**
 * The field mask of a spreadsheet read: its properties, tabs and named ranges.
 * Of the conditional-format rules it asks for one small field each, enough to
 * count them; the rules themselves are GMX-29's.
 */
export const SPREADSHEET_FIELDS = `spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),sheets(${TAB_FIELDS},conditionalFormats(ranges(sheetId))),namedRanges(namedRangeId,name,range)`;
/** The field mask of a create's answer. */
export const CREATED_FIELDS = `spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),sheets(${TAB_FIELDS})`;

/**
 * Every request gmux may make to Sheets: the method on the endpoint kind, and
 * the query parameter names that request takes. Anything else never reaches
 * fetch.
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
	"POST addTab": [],
};

/** The one field mask each request that takes `fields` may carry, so no read can ask for grid data or anything else. */
const FIELDS: Record<string, string> = {
	"POST create": CREATED_FIELDS,
	"GET spreadsheet": SPREADSHEET_FIELDS,
};

const VALUE_INPUTS = ["USER_ENTERED", "RAW"];
const DIMENSIONS = ["ROWS", "COLUMNS"];

/** The values each query parameter may have. `fields` is checked against FIELDS instead. */
const QUERY_VALUES: Record<string, (value: string) => boolean> = {
	valueRenderOption: (value) => ["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"].includes(value),
	dateTimeRenderOption: (value) => ["SERIAL_NUMBER", "FORMATTED_STRING"].includes(value),
	valueInputOption: (value) => VALUE_INPUTS.includes(value),
	insertDataOption: (value) => ["INSERT_ROWS", "OVERWRITE"].includes(value),
	ranges: (value) => isA1Range(value),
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
	addTab: new RegExp(`^/v4/spreadsheets/${ID}:batchUpdate$`),
};

/** The longest A1 range a request may carry. A tab title is at most 100 characters. */
export const RANGE_MAX = 300;
/** The longest title Google Sheets gives a tab. */
export const TAB_TITLE_MAX = 100;

/** A spreadsheet id: the letters, digits, `-` and `_` Google's file ids are made of. */
export function isSpreadsheetId(id: string): boolean {
	return /^[A-Za-z0-9_-]{1,200}$/.test(id);
}

/** True when `value` has no control character and can be sent as UTF-8 (no half of a surrogate pair). */
function isSendableText(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return false;
	}
	try {
		encodeURIComponent(value);
	} catch {
		return false;
	}
	return true;
}

/**
 * Text that can go to Google as an A1 range: a cell range, a whole tab or a
 * named range, whatever characters the tab's title holds. Refused: nothing at
 * all, `.` and `..` (which a URL parser would resolve away), control
 * characters, half a surrogate pair, and anything over RANGE_MAX. Whether it
 * names something real is Google's to say.
 */
export function isA1Range(range: string): boolean {
	if (typeof range !== "string") return false;
	if (range.length === 0 || range.length > RANGE_MAX || range === "." || range === "..") return false;
	return isSendableText(range);
}

/** A title a new tab can be given: some text, at most TAB_TITLE_MAX characters, on one line. */
export function isTabTitle(title: string): boolean {
	return typeof title === "string" && title.length > 0 && title.length <= TAB_TITLE_MAX && isSendableText(title);
}

function pathOf(endpoint: SheetsEndpoint): string {
	if (endpoint.kind === "create") return BASE;
	if (!Object.hasOwn(PATH_SHAPE, endpoint.kind)) throw new SheetsGuardError("unknown endpoint");
	if (typeof endpoint.spreadsheetId !== "string" || !isSpreadsheetId(endpoint.spreadsheetId)) {
		throw new SheetsGuardError("not a spreadsheet id");
	}
	const spreadsheet = `${BASE}/${endpoint.spreadsheetId}`;
	if (endpoint.kind === "spreadsheet") return spreadsheet;
	if (endpoint.kind === "addTab") return `${spreadsheet}:batchUpdate`;
	if (endpoint.kind === "valuesBatchGet") return `${spreadsheet}/values:batchGet`;
	if (endpoint.kind === "valuesBatchUpdate") return `${spreadsheet}/values:batchUpdate`;
	if (!isA1Range(endpoint.range)) throw new SheetsGuardError("not an A1 range");
	// encodeURIComponent leaves nothing that ends a segment, starts a query or a
	// fragment, or reads as a custom method: `/`, `?`, `#`, `%` and `:` are all encoded.
	const values = `${spreadsheet}/values/${encodeURIComponent(endpoint.range)}`;
	if (endpoint.kind === "valuesAppend") return `${values}:append`;
	if (endpoint.kind === "valuesClear") return `${values}:clear`;
	return values;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Throws unless `value` is an object whose every key is in `allowed`. */
function onlyKeys(value: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
	if (!isRecord(value)) throw new SheetsGuardError(`${what} must be an object`);
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw new SheetsGuardError(`${what} may not carry "${key}"`);
	}
	return value;
}

/** Throws unless `value` is `{ title }` with a string title and nothing else. */
function assertTitleOnly(value: unknown, what: string): void {
	const properties = onlyKeys(value, ["title"], what);
	if (typeof properties.title !== "string") throw new SheetsGuardError(`${what} needs a title`);
}

/**
 * Throws unless `value` is one range's worth of values to write: rows of
 * plain cells, with at most a `range` (which must be `range`, when the path
 * names one) and a `majorDimension`. Nothing else rides along.
 */
function assertValueRange(value: unknown, what: string, range?: string): void {
	const body = onlyKeys(value, ["range", "values", "majorDimension"], what);
	const rows = body.values;
	if (!Array.isArray(rows)) throw new SheetsGuardError(`${what} needs rows of values`);
	for (const row of rows) {
		if (!Array.isArray(row)) throw new SheetsGuardError(`${what} has a row that isn't a list of cells`);
		for (const cell of row) {
			if (cell !== null && !["string", "number", "boolean"].includes(typeof cell)) {
				throw new SheetsGuardError(`${what} has a cell that isn't a string, a number, a boolean or null`);
			}
		}
	}
	if (body.majorDimension !== undefined && !DIMENSIONS.includes(body.majorDimension as string)) {
		throw new SheetsGuardError(`${what} has an unknown majorDimension`);
	}
	if (range === undefined) {
		if (typeof body.range !== "string" || !isA1Range(body.range)) throw new SheetsGuardError(`${what} needs a range`);
	} else if (body.range !== undefined && body.range !== range) {
		throw new SheetsGuardError(`${what} names a different range from its path`);
	}
}

/** Throws unless `body` is the one shape the endpoint takes. */
function assertBody(endpoint: SheetsEndpoint, body: Record<string, unknown>): void {
	if (endpoint.kind === "create") {
		const spreadsheet = onlyKeys(body, ["properties", "sheets"], "a new spreadsheet");
		assertTitleOnly(spreadsheet.properties, "a new spreadsheet's properties");
		if (spreadsheet.sheets === undefined) return;
		if (!Array.isArray(spreadsheet.sheets)) throw new SheetsGuardError("a new spreadsheet's tabs must be a list");
		for (const sheet of spreadsheet.sheets) {
			assertTitleOnly(onlyKeys(sheet, ["properties"], "a new spreadsheet's tab").properties, "a new tab's properties");
		}
	} else if (endpoint.kind === "values" || endpoint.kind === "valuesAppend") {
		assertValueRange(body, "a values write", endpoint.range);
	} else if (endpoint.kind === "valuesBatchUpdate") {
		const batch = onlyKeys(body, ["valueInputOption", "data"], "a batch of values");
		if (!VALUE_INPUTS.includes(batch.valueInputOption as string)) {
			throw new SheetsGuardError("a batch of values needs a known valueInputOption");
		}
		if (!Array.isArray(batch.data)) throw new SheetsGuardError("a batch of values needs a list of ranges");
		for (const item of batch.data) assertValueRange(item, "a range in a batch of values");
	} else if (endpoint.kind === "valuesClear") {
		onlyKeys(body, [], "a clear");
	} else {
		throw new SheetsGuardError(`${endpoint.kind} takes no body`);
	}
}

const isCount = (value: unknown, least: number) =>
	typeof value === "number" && Number.isInteger(value) && value >= least && value <= 10_000_000;

/**
 * The whole body of the one spreadsheet-level batch update gmux sends: add one
 * tab. Built here from typed input, field by field, so no other kind of
 * request, and no second request, can be put in it.
 */
function addTabBody(tab: NewTab): Record<string, unknown> {
	if (!isRecord(tab) || !isTabTitle(tab.title)) throw new SheetsGuardError("not a tab title");
	const properties: Record<string, unknown> = { title: tab.title };
	if (tab.index !== undefined) {
		if (!isCount(tab.index, 0)) throw new SheetsGuardError("a tab's index must be a whole number from 0");
		properties.index = tab.index;
	}
	const grid: Record<string, number> = {};
	if (tab.rows !== undefined) {
		if (!isCount(tab.rows, 1)) throw new SheetsGuardError("a tab's rows must be a whole number from 1");
		grid.rowCount = tab.rows;
	}
	if (tab.columns !== undefined) {
		if (!isCount(tab.columns, 1)) throw new SheetsGuardError("a tab's columns must be a whole number from 1");
		grid.columnCount = tab.columns;
	}
	if (Object.keys(grid).length > 0) properties.gridProperties = grid;
	return { requests: [{ addSheet: { properties } }] };
}

function assertQuery(allowed: string, query: URLSearchParams | undefined): void {
	const seen = new Set<string>();
	for (const [name, value] of query ?? []) {
		if (!QUERY[allowed].includes(name)) throw new SheetsGuardError(`${allowed} takes no "${name}" parameter`);
		if (seen.has(name) && name !== "ranges") throw new SheetsGuardError(`"${name}" was given twice`);
		seen.add(name);
		const ok = name === "fields" ? value === FIELDS[allowed] : QUERY_VALUES[name]?.(value) === true;
		if (!ok) throw new SheetsGuardError(`"${name}" has a value gmux doesn't use`);
	}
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
	assertQuery(allowed, request.query);
	url.search = request.query?.toString() ?? "";

	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };
	let body: Record<string, unknown> | undefined;
	if (endpoint.kind === "addTab") {
		if (request.body !== undefined) throw new SheetsGuardError("adding a tab takes no body of the caller's");
		body = addTabBody(endpoint.tab);
	} else if (method === "GET") {
		if (request.body !== undefined) throw new SheetsGuardError("a GET takes no body");
	} else {
		if (request.body === undefined) throw new SheetsGuardError(`${method} needs a body`);
		assertBody(endpoint, request.body);
		body = request.body;
	}
	if (body) {
		headers.set("Content-Type", "application/json");
		init.body = JSON.stringify(body);
	}
	return { url, init };
}

/** Calls the Sheets API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function sheetsFetch(accessToken: string, request: SheetsRequest): Promise<Response> {
	const { url, init } = buildSheetsRequest(accessToken, request);
	return fetch(url, init);
}
