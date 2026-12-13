// The Sheets layer: describe a spreadsheet (its tabs and named ranges), read
// the values of one or several ranges, write a range, write several, append
// rows, clear a range, create a spreadsheet, and add a tab to one. Every request goes through
// sheetsFetch (src/sheets-api.ts); this file builds no Sheets URL of its own.
//
// Which calls to make, and several things learned against the live API, come
// from taylorwilsdon/google_workspace_mcp (MIT licence, gsheets/sheets_tools.py
// and gsheets/sheets_helpers.py): the field masks, `USER_ENTERED` as the
// default input option, that a values answer leaves `values` out altogether
// when the range holds none, that a grid range leaves out a sheet id of 0 and
// a start index of 0, and gridRangeToA1, which is that project's
// _grid_range_to_a1. The code is gmux's own.
//
// Values, and one new tab at a time. Everything else a spreadsheet takes
// (tabs, rows and columns, formatting, rules, named ranges, tables, grid data)
// is src/sheets-edit.ts, built on the same guard and the helpers exported here.
//
// Each write is one request, so "nothing was changed" is true of every
// refusal. A write Google accepted but whose answer can't be read, and an
// append, a create or a new tab that got no answer, or a server error for one,
// come back as Unconfirmed, not as an outage to retry: retrying an append adds
// the rows twice.

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, type Refusal, record, rejection, text } from "./api-shapes.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, errorReasonsOf, type GoogleClient } from "./google.js";
import {
	CREATED_FIELDS,
	type NewTab,
	SheetsGuardError,
	type SheetsRequest,
	SPREADSHEET_FIELDS,
	sheetsFetch,
} from "./sheets-api.js";

const SHEETS = "Google Sheets API";

/**
 * The most bytes of a values answer gmux will read. A Worker has 128 MB, and a
 * whole tab of a large spreadsheet can be tens of megabytes of JSON, held
 * several times over while it is parsed. Past this the read stops and says so;
 * it never returns part of an answer as if it were all of it.
 */
export const RESPONSE_MAX_BYTES = 4_000_000;

/** The most cells one write call may carry, across all its ranges. */
export const WRITE_MAX_CELLS = 50_000;
/** The most bytes one write call's values may be, as the JSON Google receives. Google suggests 2 MB a request. */
export const WRITE_MAX_BYTES = 2_000_000;

/** A request to Sheets, with a network throw mapped to the upstream class. */
async function call(accessToken: string, account: string, request: SheetsRequest): Promise<Response> {
	try {
		return await sheetsFetch(accessToken, request);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof SheetsGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/**
 * Google's own answer that a Sheets request can't be done as asked.
 * `forbidden` is a 403 about the spreadsheet itself: the account can't open
 * it, or can view it but not edit it.
 */
export interface SheetsRefusal extends Refusal {
	forbidden?: true;
}

// A 403 with one of these reasons isn't about the spreadsheet: the grant lacks
// a scope, the API is off in the Cloud project, or Google is rate-limiting.
// apiError maps each to its class.
const NOT_ABOUT_THE_FILE = [
	"insufficientPermissions",
	"ACCESS_TOKEN_SCOPE_INSUFFICIENT",
	"accessNotConfigured",
	"SERVICE_DISABLED",
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"RATE_LIMIT_EXCEEDED",
	"quotaExceeded",
	"dailyLimitExceeded",
];

/**
 * True when a 403 is Sheets refusing this spreadsheet to this account. Drive
 * names its file-level refusals with a reason (see WRITE_REFUSALS in
 * src/drive-files.ts); Sheets gives none, only the status PERMISSION_DENIED,
 * so this is that status without any reason that means something else. Reads
 * a clone, so apiError can still read the response.
 */
async function isForbidden(response: Response): Promise<boolean> {
	if (response.status !== 403) return false;
	let status: string | undefined;
	try {
		status = text(record(record(await response.clone().json())?.error)?.status);
	} catch {
		return false;
	}
	if (status !== "PERMISSION_DENIED") return false;
	const reasons = await errorReasonsOf(response);
	return !reasons.some((reason) => NOT_ABOUT_THE_FILE.includes(reason));
}

/**
 * The refusal a non-2xx answer amounts to, or undefined when it is a reach
 * failure for apiError to map. A 404 is the spreadsheet not being there for
 * this account. A 400 is Google rejecting the request itself: a range it
 * can't parse, a tab that doesn't exist, cells past the edge of the grid, a
 * protected range, or a file that isn't a Google Sheet. A 403 counts only
 * when isForbidden says so. Consumes the body only when it returns a refusal.
 */
async function refusalOf(response: Response): Promise<SheetsRefusal | undefined> {
	if (response.status === 404) return { refused: "not_found" };
	if (response.status === 400) return rejection(response);
	if (await isForbidden(response)) return { ...(await rejection(response)), forbidden: true };
	return undefined;
}

/** `call`, with Google's refusal as a value and every other non-2xx answer mapped to one of the three classes. */
export async function ask(
	accessToken: string,
	account: string,
	request: SheetsRequest,
): Promise<Response | SheetsRefusal> {
	const response = await call(accessToken, account, request);
	if (response.ok) return response;
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, SHEETS);
}

/** A values answer bigger than gmux will read. Nothing of it was kept. */
export interface TooLarge {
	tooLarge: number;
}

export function isTooLarge(value: object): value is TooLarge {
	return "tooLarge" in value;
}

/**
 * A 2xx answer's body as a JSON object, read no further than `maxBytes`. An
 * unreadable body, or a connection that drops part-way, is Google not
 * answering properly.
 */
export async function cappedJson(
	response: Response,
	account: string,
	maxBytes: number,
): Promise<Record<string, unknown> | TooLarge> {
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (reader) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				return { tooLarge: maxBytes };
			}
			chunks.push(value);
		}
	} catch {
		throw new UpstreamUnavailableError(account, "outage", "unreadable response");
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// fall through: an unreadable body is Google not answering properly
	}
	throw new UpstreamUnavailableError(account, "outage", "unreadable response");
}

export const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** A rectangle of a tab as Google describes one: indexes from 0, ends exclusive, a missing edge unbounded. */
export interface GridRange {
	sheetId?: number;
	startRowIndex?: number;
	endRowIndex?: number;
	startColumnIndex?: number;
	endColumnIndex?: number;
}

export function toGridRange(raw: unknown): GridRange | undefined {
	const range = record(raw);
	if (!range) return undefined;
	return {
		sheetId: count(range.sheetId),
		startRowIndex: count(range.startRowIndex),
		endRowIndex: count(range.endRowIndex),
		startColumnIndex: count(range.startColumnIndex),
		endColumnIndex: count(range.endColumnIndex),
	};
}

/** Column letters for an index from 0: 0 is A, 25 is Z, 26 is AA. */
export function columnLetters(index: number): string {
	let letters = "";
	for (let n = Math.floor(index) + 1; n > 0; n = Math.floor((n - 1) / 26)) {
		letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
	}
	return letters;
}

/** A tab title as A1 notation wants it: quoted, with any quote doubled, unless it is plain letters, digits and `_`. */
export function quoteTabTitle(title: string): string {
	return /^[A-Za-z0-9_]+$/.test(title) ? title : `'${title.replaceAll("'", "''")}'`;
}

/**
 * A grid range in A1 notation. Google leaves a sheet id of 0 and a start
 * index of 0 out of its answer, so a missing sheet id is the tab with id 0
 * when there is one, and a missing start beside a given end is 0. `titles`
 * maps each tab's id to its title; an id it doesn't hold comes back undefined,
 * since a range on an unknown tab can't be written as A1.
 */
export function gridRangeToA1(range: GridRange, titles: ReadonlyMap<number, string>): string | undefined {
	const sheetId = range.sheetId ?? 0;
	const title = titles.get(sheetId);
	if (title === undefined) return undefined;
	const tab = quoteTabTitle(title);
	const { endRowIndex: endRow, endColumnIndex: endColumn } = range;
	const startRow = range.startRowIndex ?? (endRow === undefined ? undefined : 0);
	const startColumn = range.startColumnIndex ?? (endColumn === undefined ? undefined : 0);
	if (startRow === undefined && startColumn === undefined && endRow === undefined && endColumn === undefined) {
		return tab;
	}
	const label = (column: number | undefined, row: number | undefined) =>
		`${column === undefined ? "" : columnLetters(column)}${row === undefined ? "" : row + 1}`;
	const start = label(startColumn, startRow);
	const end = label(endColumn === undefined ? undefined : endColumn - 1, endRow === undefined ? undefined : endRow - 1);
	if (!end) return `${tab}!${start}`;
	// Only a cell with both a column and a row may stand alone: `A` and `1` aren't A1, `A:A` and `1:1` are.
	const oneCell = start === end && startColumn !== undefined && startRow !== undefined;
	return `${tab}!${oneCell ? start : `${start}:${end}`}`;
}

export interface Tab {
	/** The tab's numeric id (`gid` in its URL). 0 is a real id. */
	sheetId?: number;
	title?: string;
	/** Its position among the tabs, from 0. */
	index?: number;
	/** "GRID", "OBJECT" (a chart on its own tab) or "DATA_SOURCE", as Google reports it. */
	type?: string;
	hidden: boolean;
	/** The grid's size: every row and column the tab has, empty ones included. */
	rows?: number;
	columns?: number;
	frozenRows?: number;
	frozenColumns?: number;
	/** How many conditional-format rules the tab has. */
	conditionalFormats: number;
}

export interface NamedRange {
	id?: string;
	name?: string;
	range?: GridRange;
}

export interface Spreadsheet {
	id?: string;
	url?: string;
	title?: string;
	locale?: string;
	timeZone?: string;
	tabs: Tab[];
	namedRanges: NamedRange[];
	/** False when Google's answer had neither an id nor a title nor a tab: it returned something, but not a spreadsheet. */
	reported: boolean;
}

export function toTab(raw: unknown): Tab {
	const sheet = record(raw) ?? {};
	const properties = record(sheet.properties) ?? {};
	const grid = record(properties.gridProperties) ?? {};
	return {
		sheetId: count(properties.sheetId),
		title: text(properties.title),
		index: count(properties.index),
		type: text(properties.sheetType),
		hidden: properties.hidden === true,
		rows: count(grid.rowCount),
		columns: count(grid.columnCount),
		frozenRows: count(grid.frozenRowCount),
		frozenColumns: count(grid.frozenColumnCount),
		conditionalFormats: Array.isArray(sheet.conditionalFormats) ? sheet.conditionalFormats.length : 0,
	};
}

/** Lenient, as Drive's toFile is: a field Google left out is undefined, it doesn't throw. */
export function toSpreadsheet(raw: Record<string, unknown>): Spreadsheet {
	const properties = record(raw.properties) ?? {};
	const id = text(raw.spreadsheetId);
	const title = text(properties.title);
	const tabs = (Array.isArray(raw.sheets) ? raw.sheets : []).map(toTab);
	return {
		id,
		url: text(raw.spreadsheetUrl),
		title,
		locale: text(properties.locale),
		timeZone: text(properties.timeZone),
		tabs,
		namedRanges: (Array.isArray(raw.namedRanges) ? raw.namedRanges : []).map((item) => {
			const named = record(item) ?? {};
			return { id: text(named.namedRangeId), name: text(named.name), range: toGridRange(named.range) };
		}),
		reported: id !== undefined || title !== undefined || tabs.length > 0,
	};
}

/** A spreadsheet's title, locale, tabs and named ranges. No cell values. */
export async function readSpreadsheet(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
): Promise<Spreadsheet | SheetsRefusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const response = await ask(accessToken, account, {
		method: "GET",
		endpoint: { kind: "spreadsheet", spreadsheetId },
		query: new URLSearchParams({ fields: SPREADSHEET_FIELDS }),
	});
	if (isRefusal(response)) return response;
	const body = await cappedJson(response, account, RESPONSE_MAX_BYTES);
	// A spreadsheet's description without grid data is small; one this size isn't an answer to this request.
	if (isTooLarge(body)) throw new UpstreamUnavailableError(account, "outage", "unreadable response");
	return toSpreadsheet(body);
}

/** What a read returns for each cell. The names are the Sheets API's `valueRenderOption`. */
export type ValueRender = "FORMATTED_VALUE" | "UNFORMATTED_VALUE" | "FORMULA";
/** How a date comes back when values aren't formatted. The Sheets API's `dateTimeRenderOption`. */
export type DateTimeRender = "SERIAL_NUMBER" | "FORMATTED_STRING";

export interface ValueRange {
	/** The range as Google resolved it, such as `Sheet1!A1:Z1000`: clipped to the tab's grid, a named range spelled out. */
	range: string;
	/**
	 * Rows of cells, as Google returned them. Google leaves out every empty row
	 * after the last one with a value, and in each row every empty cell after
	 * the last one with a value, so this is often smaller than the range. Empty
	 * when the range holds no values at all. A null row is one Google sent as
	 * something other than a list of cells: it is unreadable, not empty.
	 */
	values: (unknown[] | null)[];
}

/**
 * One range of a values answer. Google always names the range it resolved,
 * and leaves `values` out when the range holds none. An answer with no range,
 * or with `values` that isn't a list, isn't a values answer at all: it is
 * Google not answering properly, never an empty range.
 */
function toValueRange(raw: unknown, account: string): ValueRange {
	const item = record(raw);
	const range = text(item?.range);
	const rows = item?.values;
	if (!item || range === undefined || (rows !== undefined && !Array.isArray(rows))) {
		throw new UpstreamUnavailableError(account, "outage", "unreadable response");
	}
	return { range, values: (rows ?? []).map((row: unknown) => (Array.isArray(row) ? row : null)) };
}

export interface ReadOptions {
	render: ValueRender;
	dateTime?: DateTimeRender;
}

export interface ValuesRead {
	/**
	 * One per range Google answered for, in its order. A read of one range has
	 * one; a read of several should have as many as were asked, in the order
	 * asked, and the caller checks that it does before pairing them up.
	 */
	ranges: ValueRange[];
}

/**
 * The values of one range (values.get) or several (values.batchGet, one
 * request). Google fails a batch whole when any one range is bad, and its
 * message names the range, so that refusal is the whole answer.
 */
export async function readValues(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	ranges: string[],
	options: ReadOptions,
): Promise<ValuesRead | SheetsRefusal | TooLarge> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const query = new URLSearchParams({ valueRenderOption: options.render });
	if (options.dateTime) query.set("dateTimeRenderOption", options.dateTime);
	const single = ranges.length === 1;
	if (!single) for (const range of ranges) query.append("ranges", range);
	const response = await ask(accessToken, account, {
		method: "GET",
		endpoint: single ? { kind: "values", spreadsheetId, range: ranges[0] } : { kind: "valuesBatchGet", spreadsheetId },
		query,
	});
	if (isRefusal(response)) return response;
	const body = await cappedJson(response, account, RESPONSE_MAX_BYTES);
	if (isTooLarge(body)) return body;
	if (single) return { ranges: [toValueRange(body, account)] };
	if (!Array.isArray(body.valueRanges)) throw new UpstreamUnavailableError(account, "outage", "unreadable response");
	return { ranges: body.valueRanges.map((item) => toValueRange(item, account)) };
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing came back, so it may or may
 * not have happened. `error_answer`: a write that isn't safe to repeat was
 * answered with a server error (`status`), which Google can send after it has
 * applied the write. None is a reach failure to retry blind.
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer" | "error_answer";
	/** The HTTP status of an `error_answer`. */
	status?: number;
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/** A write's 2xx answer as a JSON object, or `unreadable_answer` when it isn't one. */
async function writtenJson(response: Response): Promise<Record<string, unknown> | Unconfirmed> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// fall through: the write was accepted, its answer just can't be read
	}
	return { unconfirmed: "unreadable_answer" };
}

/**
 * A write that isn't safe to repeat (an append, a create, a new tab): once
 * the request is on its way, a network failure is `no_answer`, and a 5xx or a
 * 409 is `error_answer`, because Google may have applied the write before it
 * failed to say so. Neither is ever an outage to retry. What Google turned
 * down before doing anything keeps its meaning: a refusal (404, 400, a 403
 * about the spreadsheet), and through apiError a 401, a 429 and a 403 with a
 * reason.
 */
export async function sendOnce(
	accessToken: string,
	account: string,
	request: SheetsRequest,
): Promise<Record<string, unknown> | SheetsRefusal | Unconfirmed> {
	let sent: Response;
	try {
		sent = await sheetsFetch(accessToken, request);
	} catch (error) {
		if (error instanceof SheetsGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	if (sent.ok) return writtenJson(sent);
	const refusal = await refusalOf(sent);
	if (refusal) return refusal;
	if (sent.status >= 500 || sent.status === 409) return { unconfirmed: "error_answer", status: sent.status };
	throw await apiError(account, sent, SHEETS);
}

/** A write that gives the same result when repeated (set these cells, clear this range). */
export async function send(
	accessToken: string,
	account: string,
	request: SheetsRequest,
): Promise<Record<string, unknown> | SheetsRefusal | Unconfirmed> {
	const response = await ask(accessToken, account, request);
	return isRefusal(response) ? response : writtenJson(response);
}

/** How Google takes written values. The names are the Sheets API's `valueInputOption`. */
export type ValueInput = "USER_ENTERED" | "RAW";

/** A cell to write. Null leaves the cell as it is; an empty string empties it. */
export type CellInput = string | number | boolean | null;

/** What Google reported a write changed. A count it left out is undefined, never made up. */
export interface Updated {
	range?: string;
	rows?: number;
	columns?: number;
	cells?: number;
	/** False when Google's answer had none of these. */
	reported: boolean;
}

function toUpdated(raw: unknown): Updated {
	const update = record(raw) ?? {};
	const shaped = {
		range: text(update.updatedRange),
		rows: count(update.updatedRows),
		columns: count(update.updatedColumns),
		cells: count(update.updatedCells),
	};
	return { ...shaped, reported: Object.values(shaped).some((value) => value !== undefined) };
}

/** Writes one range (values.update). Cells outside `values` are untouched; a null cell is skipped. */
export async function updateValues(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	range: string,
	values: CellInput[][],
	input: ValueInput,
): Promise<Updated | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await send(accessToken, account, {
		method: "PUT",
		endpoint: { kind: "values", spreadsheetId, range },
		query: new URLSearchParams({ valueInputOption: input }),
		body: { values },
	});
	return isRefusal(body) || isUnconfirmed(body) ? body : toUpdated(body);
}

export interface BatchUpdated {
	/** One per range written, in the order given, as Google reported each. */
	ranges: Updated[];
	/** Google's own totals across the ranges. */
	totalSheets?: number;
	totalRows?: number;
	totalColumns?: number;
	totalCells?: number;
	reported: boolean;
}

/** Writes several ranges of one spreadsheet in one request (values.batchUpdate). */
export async function batchUpdateValues(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	data: { range: string; values: CellInput[][] }[],
	input: ValueInput,
): Promise<BatchUpdated | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await send(accessToken, account, {
		method: "POST",
		endpoint: { kind: "valuesBatchUpdate", spreadsheetId },
		body: { valueInputOption: input, data: data.map(({ range, values }) => ({ range, values })) },
	});
	if (isRefusal(body) || isUnconfirmed(body)) return body;
	const ranges = (Array.isArray(body.responses) ? body.responses : []).map(toUpdated);
	const totals = {
		totalSheets: count(body.totalUpdatedSheets),
		totalRows: count(body.totalUpdatedRows),
		totalColumns: count(body.totalUpdatedColumns),
		totalCells: count(body.totalUpdatedCells),
	};
	return {
		ranges,
		...totals,
		reported: ranges.some((range) => range.reported) || Object.values(totals).some((value) => value !== undefined),
	};
}

/** Where appended rows go. The names are the Sheets API's `insertDataOption`. */
export type InsertData = "INSERT_ROWS" | "OVERWRITE";

export interface Appended {
	/** The table Google found at the range before it appended, when it found one. */
	tableRange?: string;
	/** Where the rows landed, and how many. */
	updates: Updated;
}

/**
 * Appends rows after the table Google finds at `range` (values.append). Not
 * safe to repeat: a second call appends the rows a second time.
 */
export async function appendValues(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	range: string,
	values: CellInput[][],
	input: ValueInput,
	insert: InsertData,
): Promise<Appended | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "valuesAppend", spreadsheetId, range },
		query: new URLSearchParams({ valueInputOption: input, insertDataOption: insert }),
		body: { values },
	});
	if (isRefusal(body) || isUnconfirmed(body)) return body;
	return { tableRange: text(body.tableRange), updates: toUpdated(body.updates) };
}

export interface Cleared {
	/** The range Google says it cleared. Undefined when its answer didn't say. */
	range?: string;
}

/** Empties the values of one range (values.clear). Formatting, validation and notes stay. */
export async function clearValues(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	range: string,
): Promise<Cleared | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await send(accessToken, account, {
		method: "POST",
		endpoint: { kind: "valuesClear", spreadsheetId, range },
		body: {},
	});
	return isRefusal(body) || isUnconfirmed(body) ? body : { range: text(body.clearedRange) };
}

/**
 * Creates a spreadsheet at the top of the account's My Drive, with the tabs
 * named in `tabs` or Google's one default tab. Not safe to repeat: a second
 * call makes a second spreadsheet.
 */
export async function createSpreadsheet(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheet: { title: string; tabs?: string[] },
): Promise<Spreadsheet | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body: Record<string, unknown> = { properties: { title: spreadsheet.title } };
	if (spreadsheet.tabs && spreadsheet.tabs.length > 0) {
		body.sheets = spreadsheet.tabs.map((title) => ({ properties: { title } }));
	}
	const created = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "create" },
		query: new URLSearchParams({ fields: CREATED_FIELDS }),
		body,
	});
	return isRefusal(created) || isUnconfirmed(created) ? created : toSpreadsheet(created);
}

/**
 * Adds one empty tab to a spreadsheet, and returns it as Google created it.
 * The request's body is written by the guard from `tab`; nothing here can add
 * to it. Not safe to repeat blind: with another title a second call makes a
 * second tab.
 */
export async function addTab(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	tab: NewTab,
): Promise<Tab | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "addTab", spreadsheetId, tab },
	});
	if (isRefusal(body) || isUnconfirmed(body)) return body;
	const reply = Array.isArray(body.replies) ? record(body.replies[0]) : undefined;
	return toTab(record(reply?.addSheet) ?? {});
}
