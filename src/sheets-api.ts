// The only place gmux builds a Google Sheets API request. Every Sheets call
// goes through sheetsFetch, which takes a description of the request, never a
// path, and builds the URL itself from an allowlist: one host, a fixed set of
// path shapes, the methods each shape may be called with, the query parameters
// each of those takes and the values those may have, and the shape of each body.
//
// A spreadsheet id is checked against the alphabet Google's ids use. An A1
// range is the caller's own text (a tab can be named anything, a slash or a
// question mark included), so it is never trusted to be harmless: it goes in
// as one percent-encoded path segment, and the path is checked again after the
// URL parser has resolved it. A range therefore can't turn a values request
// into another endpoint.
//
// The spreadsheet-level batch update can do almost anything to a spreadsheet
// (delete a tab, rewrite cells, change formatting). Three endpoint kinds reach
// it, and this file writes or checks the whole body of each:
//   - `addTab`: one tab, from a title, a position and a grid size (addTabBody).
//   - `batch`: a list of typed operations (BatchOp). Each is turned into one
//     request object by its builder in BUILD, field by field, so nothing the
//     caller holds is copied into the body.
//   - `rawBatch`: request objects as the caller wrote them, for what has no
//     typed operation. Each must hold exactly one kind from RAW_ALLOWED, and
//     the whole of it is walked for the fields in rawRefusal (see there).
// Not in RAW_ALLOWED, and so unreachable: the kinds that connect or refresh an
// external data source, the kinds that change a protected range (who may edit
// is a kind of sharing), and the comment kinds (a comment can notify people;
// comments are the Drive tools' to carry). test/sheets-api.test.ts holds the
// list against Google's own Request union, so a kind Google adds is neither
// allowed nor silently dropped: the test fails until someone decides.
//
// Grid data and a spreadsheet's structure are read through two kinds whose
// field masks this file writes from a fixed list of parts, so a read can ask
// for nothing else.
//
// What isn't here can't be reached: developer metadata search, the data-filter
// variants, and every other Google API. test/sheets-api.test.ts scans the
// source for anyone who talks to Sheets another way.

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
	| { kind: "valuesBatchClear"; spreadsheetId: string }
	| { kind: "addTab"; spreadsheetId: string; tab: NewTab }
	/** Typed operations, each built into one request object by this file. */
	| { kind: "batch"; spreadsheetId: string; ops: readonly BatchOp[] }
	/** Request objects as the caller wrote them, checked against RAW_ALLOWED and rawRefusal. */
	| { kind: "rawBatch"; spreadsheetId: string; requests: readonly unknown[] }
	/** One tab copied into another spreadsheet. */
	| { kind: "copyTab"; spreadsheetId: string; sheetId: number; destinationSpreadsheetId: string }
	/** The cells of one range, with the parts of each cell named in `parts` and no others. */
	| { kind: "grid"; spreadsheetId: string; range: string; parts: readonly CellPart[] }
	/** What a spreadsheet's tabs hold besides cells, with the parts named in `parts` and no others. */
	| { kind: "structure"; spreadsheetId: string; parts: readonly StructurePart[] };

export type SheetsMethod = "GET" | "POST" | "PUT";

export interface SheetsRequest {
	method: SheetsMethod;
	endpoint: SheetsEndpoint;
	/** Query parameters. Only the names QUERY allows for this method and endpoint, with values QUERY_VALUES allows. */
	query?: URLSearchParams;
	/**
	 * A JSON body, in the one shape its endpoint takes (see assertBody). A read
	 * carries none, and neither does a kind whose body this file writes
	 * (WRITTEN_HERE).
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
	"POST valuesBatchClear": [],
	"POST addTab": [],
	"POST batch": [],
	"POST rawBatch": [],
	"POST copyTab": [],
	"GET grid": [],
	"GET structure": [],
};

/** The kinds whose body, or whose query, this file writes itself: a caller gives neither. */
const WRITTEN_HERE: readonly SheetsEndpoint["kind"][] = ["addTab", "batch", "rawBatch", "copyTab", "grid", "structure"];
/** The three kinds that are the spreadsheet-level batch update. */
const BATCH_KINDS: readonly SheetsEndpoint["kind"][] = ["addTab", "batch", "rawBatch"];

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

const BATCH_PATH = new RegExp(`^/v4/spreadsheets/${ID}:batchUpdate$`);

/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<SheetsEndpoint["kind"], RegExp> = {
	create: /^\/v4\/spreadsheets$/,
	spreadsheet: new RegExp(`^/v4/spreadsheets/${ID}$`),
	values: new RegExp(`^/v4/spreadsheets/${ID}/values/${RANGE}$`),
	valuesBatchGet: new RegExp(`^/v4/spreadsheets/${ID}/values:batchGet$`),
	valuesBatchUpdate: new RegExp(`^/v4/spreadsheets/${ID}/values:batchUpdate$`),
	valuesAppend: new RegExp(`^/v4/spreadsheets/${ID}/values/${RANGE}:append$`),
	valuesClear: new RegExp(`^/v4/spreadsheets/${ID}/values/${RANGE}:clear$`),
	valuesBatchClear: new RegExp(`^/v4/spreadsheets/${ID}/values:batchClear$`),
	addTab: BATCH_PATH,
	batch: BATCH_PATH,
	rawBatch: BATCH_PATH,
	copyTab: new RegExp(`^/v4/spreadsheets/${ID}/sheets/[0-9]+:copyTo$`),
	grid: new RegExp(`^/v4/spreadsheets/${ID}$`),
	structure: new RegExp(`^/v4/spreadsheets/${ID}$`),
};

/** The most ranges one clear of several may name. */
export const BATCH_CLEAR_MAX = 100;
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
	if (endpoint.kind === "spreadsheet" || endpoint.kind === "grid" || endpoint.kind === "structure") return spreadsheet;
	if (BATCH_KINDS.includes(endpoint.kind)) return `${spreadsheet}:batchUpdate`;
	if (endpoint.kind === "copyTab")
		return `${spreadsheet}/sheets/${int(endpoint.sheetId, "a sheet id", 0, INT_MAX)}:copyTo`;
	if (endpoint.kind === "valuesBatchGet") return `${spreadsheet}/values:batchGet`;
	if (endpoint.kind === "valuesBatchUpdate") return `${spreadsheet}/values:batchUpdate`;
	if (endpoint.kind === "valuesBatchClear") return `${spreadsheet}/values:batchClear`;
	if (endpoint.kind !== "values" && endpoint.kind !== "valuesAppend" && endpoint.kind !== "valuesClear") {
		throw new SheetsGuardError("unknown endpoint");
	}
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
	} else if (endpoint.kind === "valuesBatchClear") {
		const ranges = onlyKeys(body, ["ranges"], "a clear of several ranges").ranges;
		if (!Array.isArray(ranges) || ranges.length === 0 || ranges.length > BATCH_CLEAR_MAX) {
			throw new SheetsGuardError(`a clear of several ranges needs 1 to ${BATCH_CLEAR_MAX} ranges`);
		}
		if (!ranges.every((range) => isA1Range(range))) {
			throw new SheetsGuardError("a clear of several ranges has one that isn't an A1 range");
		}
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

// ---------------------------------------------------------------------------
// The spreadsheet-level batch update: typed operations.
//
// Each BatchOp below is one thing a friendly tool does. Its builder in BUILD
// checks every field and writes the request object out; a field the builder
// doesn't name never reaches Google. Which request each operation needs, and
// its field masks, follow taylorwilsdon/google_workspace_mcp (MIT licence,
// gsheets/sheets_tools.py and gsheets/sheets_helpers.py).
// ---------------------------------------------------------------------------

/** A rectangle of one tab: the tab's id, indexes from 0, ends exclusive, a missing edge open. */
export interface GridRangeInput {
	sheetId: number;
	startRowIndex?: number;
	endRowIndex?: number;
	startColumnIndex?: number;
	endColumnIndex?: number;
}

/** A run of whole rows or whole columns of one tab: indexes from 0, the end exclusive. */
export interface DimensionSpan {
	sheetId: number;
	dimension: "ROWS" | "COLUMNS";
	startIndex: number;
	endIndex: number;
}

/** A colour, each channel from 0 to 1. */
export interface Rgb {
	red: number;
	green: number;
	blue: number;
}

export interface TextStyle {
	textColor?: Rgb;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strikethrough?: boolean;
	fontFamily?: string;
	fontSize?: number;
}

export interface CellFormat extends TextStyle {
	backgroundColor?: Rgb;
	numberFormat?: { type: string; pattern?: string };
	wrap?: string;
	horizontal?: string;
	vertical?: string;
}

/** A condition, for a conditional-format rule or a validation rule. A value is text as typed, or a relative date. */
export interface Condition {
	type: string;
	values?: readonly (string | { relativeDate: string })[];
}

export interface GradientPoint {
	type: string;
	value?: string;
	color: Rgb;
}

/** A conditional-format rule: a condition and the format it applies, or a colour scale of two or three points. */
export type ConditionalRule =
	| { ranges: readonly GridRangeInput[]; condition: Condition; format: CellFormat }
	| { ranges: readonly GridRangeInput[]; gradient: readonly GradientPoint[] };

export interface ValidationRule {
	condition: Condition;
	strict: boolean;
	showDropdown: boolean;
	inputMessage?: string;
}

/** A cell to append: a literal, nothing (null), or a formula. */
export type CellWrite = string | number | boolean | null | { formula: string };

export type BorderSide = "top" | "bottom" | "left" | "right" | "innerHorizontal" | "innerVertical";

export type BatchOp =
	| {
			op: "updateTab";
			sheetId: number;
			title?: string;
			hidden?: boolean;
			index?: number;
			/** A colour, or null to remove the tab's colour. */
			tabColor?: Rgb | null;
			hideGridlines?: boolean;
			frozenRows?: number;
			frozenColumns?: number;
	  }
	| { op: "duplicateTab"; sheetId: number; title?: string; index?: number }
	| { op: "deleteTab"; sheetId: number }
	| { op: "format"; range: GridRangeInput; format: CellFormat }
	| { op: "clearFormat"; range: GridRangeInput }
	| { op: "borders"; range: GridRangeInput; sides: readonly BorderSide[]; style: string; color?: Rgb }
	| { op: "merge"; range: GridRangeInput; mergeType: string }
	| { op: "unmerge"; range: GridRangeInput }
	/** Sets the rule on every cell of the range, or with no rule removes whatever validation they have. */
	| { op: "validation"; range: GridRangeInput; rule?: ValidationRule }
	| { op: "addConditional"; rule: ConditionalRule; index?: number }
	| { op: "updateConditional"; sheetId: number; index: number; rule: ConditionalRule }
	| { op: "deleteConditional"; sheetId: number; index: number }
	| { op: "dimensionProperties"; span: DimensionSpan; pixelSize?: number; hidden?: boolean }
	| { op: "autoResize"; span: DimensionSpan }
	| { op: "insertDimension"; span: DimensionSpan; inheritFromBefore: boolean }
	| { op: "appendDimension"; sheetId: number; dimension: "ROWS" | "COLUMNS"; length: number }
	| { op: "deleteDimension"; span: DimensionSpan }
	| { op: "moveDimension"; span: DimensionSpan; destinationIndex: number }
	| { op: "copyPaste"; source: GridRangeInput; destination: GridRangeInput; pasteType: string; transpose?: boolean }
	| {
			op: "cutPaste";
			source: GridRangeInput;
			destination: { sheetId: number; rowIndex: number; columnIndex: number };
			pasteType: string;
	  }
	| { op: "sort"; range: GridRangeInput; specs: readonly { column: number; descending: boolean }[] }
	| {
			op: "findReplace";
			find: string;
			replacement: string;
			/** One range, one tab by its id, or (with neither) every tab. */
			range?: GridRangeInput;
			sheetId?: number;
			matchCase: boolean;
			matchEntireCell: boolean;
			regex: boolean;
			includeFormulas: boolean;
	  }
	| { op: "addNamedRange"; name: string; range: GridRangeInput }
	| { op: "updateNamedRange"; id: string; name?: string; range?: GridRangeInput }
	| { op: "deleteNamedRange"; id: string }
	| { op: "appendCells"; sheetId: number; tableId?: string; rows: readonly (readonly CellWrite[])[] }
	/** Writes links to Drive files into one cell as chips, replacing what the cell held. */
	| { op: "chips"; sheetId: number; rowIndex: number; columnIndex: number; uris: readonly string[] };

/** The most request objects one batch may carry, typed or raw. */
export const BATCH_MAX_REQUESTS = 500;
/** The most bytes one batch's body may be, as the JSON Google receives. Google suggests 2 MB a request. */
export const BATCH_MAX_BYTES = 2_000_000;
/** The most chips one cell may be given, and the longest link a chip may hold (Google's own limit, in bytes). */
export const CHIPS_PER_CELL_MAX = 8;
export const CHIP_URI_MAX_BYTES = 2000;

const INT_MAX = 2_147_483_647;
const GRID_MAX = 10_000_000;

export const NUMBER_FORMAT_TYPES = ["TEXT", "NUMBER", "PERCENT", "CURRENCY", "DATE", "TIME", "DATE_TIME", "SCIENTIFIC"];
export const WRAP_STRATEGIES = ["OVERFLOW_CELL", "LEGACY_WRAP", "CLIP", "WRAP"];
export const HORIZONTAL_ALIGNMENTS = ["LEFT", "CENTER", "RIGHT"];
export const VERTICAL_ALIGNMENTS = ["TOP", "MIDDLE", "BOTTOM"];
export const BORDER_STYLES = ["DOTTED", "DASHED", "SOLID", "SOLID_MEDIUM", "SOLID_THICK", "DOUBLE", "NONE"];
export const BORDER_SIDES: readonly BorderSide[] = [
	"top",
	"bottom",
	"left",
	"right",
	"innerHorizontal",
	"innerVertical",
];
export const MERGE_TYPES = ["MERGE_ALL", "MERGE_COLUMNS", "MERGE_ROWS"];
export const PASTE_TYPES = [
	"PASTE_NORMAL",
	"PASTE_VALUES",
	"PASTE_FORMAT",
	"PASTE_NO_BORDERS",
	"PASTE_FORMULA",
	"PASTE_DATA_VALIDATION",
	"PASTE_CONDITIONAL_FORMATTING",
];
/** Google's BooleanCondition types. Which of them a conditional format or a validation rule takes is Google's to say. */
export const CONDITION_TYPES = [
	"NUMBER_GREATER",
	"NUMBER_GREATER_THAN_EQ",
	"NUMBER_LESS",
	"NUMBER_LESS_THAN_EQ",
	"NUMBER_EQ",
	"NUMBER_NOT_EQ",
	"NUMBER_BETWEEN",
	"NUMBER_NOT_BETWEEN",
	"TEXT_CONTAINS",
	"TEXT_NOT_CONTAINS",
	"TEXT_STARTS_WITH",
	"TEXT_ENDS_WITH",
	"TEXT_EQ",
	"TEXT_NOT_EQ",
	"TEXT_IS_EMAIL",
	"TEXT_IS_URL",
	"DATE_EQ",
	"DATE_NOT_EQ",
	"DATE_BEFORE",
	"DATE_AFTER",
	"DATE_ON_OR_BEFORE",
	"DATE_ON_OR_AFTER",
	"DATE_BETWEEN",
	"DATE_NOT_BETWEEN",
	"DATE_IS_VALID",
	"ONE_OF_RANGE",
	"ONE_OF_LIST",
	"BLANK",
	"NOT_BLANK",
	"CUSTOM_FORMULA",
	"BOOLEAN",
	"FILTER_EXPRESSION",
];
export const RELATIVE_DATES = ["PAST_YEAR", "PAST_MONTH", "PAST_WEEK", "YESTERDAY", "TODAY", "TOMORROW"];
export const GRADIENT_POINT_TYPES = ["MIN", "MAX", "NUMBER", "PERCENT", "PERCENTILE"];

function int(value: unknown, what: string, least = 0, most = GRID_MAX): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < least || value > most) {
		throw new SheetsGuardError(`${what} must be a whole number from ${least} to ${most}`);
	}
	return value;
}

function flag(value: unknown, what: string): boolean {
	if (typeof value !== "boolean") throw new SheetsGuardError(`${what} must be true or false`);
	return value;
}

/** Text of any shape (a formula, text to find, a message), at most `most` characters, that can be sent as UTF-8. */
function words(value: unknown, what: string, most: number): string {
	if (typeof value !== "string" || value.length > most) {
		throw new SheetsGuardError(`${what} must be text of at most ${most} characters`);
	}
	try {
		encodeURIComponent(value);
	} catch {
		throw new SheetsGuardError(`${what} holds half of a surrogate pair`);
	}
	return value;
}

/** Some text on one line, with no control character. */
function oneLine(value: unknown, what: string, most: number): string {
	if (typeof value !== "string" || value.length === 0 || value.length > most || !isSendableText(value)) {
		throw new SheetsGuardError(`${what} must be 1 to ${most} characters on one line`);
	}
	return value;
}

function pick(value: unknown, allowed: readonly string[], what: string): string {
	if (typeof value !== "string" || !allowed.includes(value)) throw new SheetsGuardError(`${what} isn't one gmux sends`);
	return value;
}

const GRID_KEYS = ["sheetId", "startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex"] as const;

function gridRange(value: unknown, what: string): Record<string, number> {
	const given = onlyKeys(value, GRID_KEYS, what);
	const range: Record<string, number> = { sheetId: int(given.sheetId, `${what}'s sheet id`, 0, INT_MAX) };
	for (const key of GRID_KEYS.slice(1)) {
		if (given[key] !== undefined) range[key] = int(given[key], `${what}'s ${key}`);
	}
	if (range.endRowIndex !== undefined && range.endRowIndex <= (range.startRowIndex ?? 0)) {
		throw new SheetsGuardError(`${what} ends before the row it starts at`);
	}
	if (range.endColumnIndex !== undefined && range.endColumnIndex <= (range.startColumnIndex ?? 0)) {
		throw new SheetsGuardError(`${what} ends before the column it starts at`);
	}
	return range;
}

function dimensionSpan(value: unknown, what: string): Record<string, unknown> {
	const given = onlyKeys(value, ["sheetId", "dimension", "startIndex", "endIndex"], what);
	const startIndex = int(given.startIndex, `${what}'s start`);
	const endIndex = int(given.endIndex, `${what}'s end`, startIndex + 1);
	return {
		sheetId: int(given.sheetId, `${what}'s sheet id`, 0, INT_MAX),
		dimension: pick(given.dimension, DIMENSIONS, `${what}'s dimension`),
		startIndex,
		endIndex,
	};
}

function rgb(value: unknown, what: string): Rgb {
	const given = onlyKeys(value, ["red", "green", "blue"], what);
	const channel = (name: string) => {
		const level = given[name];
		if (typeof level !== "number" || !(level >= 0 && level <= 1)) {
			throw new SheetsGuardError(`${what} needs red, green and blue from 0 to 1`);
		}
		return level;
	};
	return { red: channel("red"), green: channel("green"), blue: channel("blue") };
}

const TEXT_KEYS = ["textColor", "bold", "italic", "underline", "strikethrough", "fontFamily", "fontSize"];
const FORMAT_KEYS = [...TEXT_KEYS, "backgroundColor", "numberFormat", "wrap", "horizontal", "vertical"];

/**
 * A TextFormat and the names of the fields it sets. `fonts` is false for a
 * conditional format, which takes colour, bold, italic, underline and
 * strikethrough and nothing else.
 */
function textFormat(given: Record<string, unknown>, what: string, fonts: boolean) {
	const format: Record<string, unknown> = {};
	if (given.textColor !== undefined) format.foregroundColor = rgb(given.textColor, `${what}'s text colour`);
	for (const key of ["bold", "italic", "underline", "strikethrough"]) {
		if (given[key] !== undefined) format[key] = flag(given[key], `${what}'s ${key}`);
	}
	if (given.fontFamily !== undefined || given.fontSize !== undefined) {
		if (!fonts) throw new SheetsGuardError(`${what} takes no font family or size`);
		if (given.fontFamily !== undefined) format.fontFamily = oneLine(given.fontFamily, `${what}'s font family`, 100);
		if (given.fontSize !== undefined) format.fontSize = int(given.fontSize, `${what}'s font size`, 1, 400);
	}
	return { format, fields: Object.keys(format) };
}

function condition(value: unknown, what: string): Record<string, unknown> {
	const given = onlyKeys(value, ["type", "values"], what);
	const built: Record<string, unknown> = { type: pick(given.type, CONDITION_TYPES, `${what}'s type`) };
	if (given.values !== undefined) {
		if (!Array.isArray(given.values) || given.values.length > 500) {
			throw new SheetsGuardError(`${what}'s values must be a list of at most 500`);
		}
		built.values = given.values.map((item: unknown) =>
			typeof item === "string"
				? { userEnteredValue: words(item, `${what}'s value`, 5000) }
				: {
						relativeDate: pick(
							onlyKeys(item, ["relativeDate"], `${what}'s value`).relativeDate,
							RELATIVE_DATES,
							`${what}'s relative date`,
						),
					},
		);
	}
	return built;
}

function conditionalRule(value: unknown): Record<string, unknown> {
	const what = "a conditional-format rule";
	const given = onlyKeys(value, ["ranges", "condition", "format", "gradient"], what);
	if (!Array.isArray(given.ranges) || given.ranges.length === 0 || given.ranges.length > 100) {
		throw new SheetsGuardError(`${what} needs 1 to 100 ranges`);
	}
	const ranges = given.ranges.map((range: unknown) => gridRange(range, `${what}'s range`));
	if (given.gradient !== undefined) {
		if (given.condition !== undefined || given.format !== undefined) {
			throw new SheetsGuardError(`${what} is a colour scale or a condition, not both`);
		}
		const points = given.gradient;
		if (!Array.isArray(points) || points.length < 2 || points.length > 3) {
			throw new SheetsGuardError(`${what}'s colour scale needs two or three points`);
		}
		const [first, ...rest] = points.map((point: unknown) => {
			const item = onlyKeys(point, ["type", "value", "color"], "a colour-scale point");
			const built: Record<string, unknown> = {
				type: pick(item.type, GRADIENT_POINT_TYPES, "a colour-scale point's type"),
				color: rgb(item.color, "a colour-scale point's colour"),
			};
			if (item.value !== undefined) built.value = words(item.value, "a colour-scale point's value", 5000);
			return built;
		});
		const gradientRule: Record<string, unknown> = { minpoint: first, maxpoint: rest[rest.length - 1] };
		if (rest.length === 2) gradientRule.midpoint = rest[0];
		return { ranges, gradientRule };
	}
	const style = onlyKeys(given.format, FORMAT_KEYS, `${what}'s format`);
	const format: Record<string, unknown> = {};
	if (style.backgroundColor !== undefined) {
		format.backgroundColor = rgb(style.backgroundColor, `${what}'s background colour`);
	}
	const text = textFormat(style, `${what}'s format`, false);
	if (text.fields.length > 0) format.textFormat = text.format;
	if (
		style.numberFormat !== undefined ||
		style.wrap !== undefined ||
		style.horizontal !== undefined ||
		style.vertical !== undefined
	) {
		throw new SheetsGuardError(`${what}'s format takes colours, bold, italic, underline and strikethrough only`);
	}
	if (Object.keys(format).length === 0) throw new SheetsGuardError(`${what} needs a format`);
	return { ranges, booleanRule: { condition: condition(given.condition, `${what}'s condition`), format } };
}

/** An ExtendedValue for a cell to append, or nothing for a cell to leave empty. */
function cellWrite(value: unknown): Record<string, unknown> {
	if (value === null) return {};
	if (typeof value === "boolean") return { userEnteredValue: { boolValue: value } };
	if (typeof value === "number" && Number.isFinite(value)) return { userEnteredValue: { numberValue: value } };
	if (typeof value === "string") return { userEnteredValue: { stringValue: words(value, "a cell", 50_000) } };
	const formula = onlyKeys(value, ["formula"], "a cell").formula;
	if (typeof formula !== "string" || !formula.startsWith("=")) {
		throw new SheetsGuardError("a cell's formula must be text that starts with =");
	}
	return { userEnteredValue: { formulaValue: words(formula, "a cell's formula", 50_000) } };
}

/** The hosts a file's link is on. These are addresses of files as people open them, not an API this file calls. */
export const CHIP_HOSTS: readonly string[] = ["docs.google.com", "drive.google.com"];

/** A link a chip may hold: an https address on one of CHIP_HOSTS, within Google's length limit. */
function chipUri(value: unknown): string {
	const uri = oneLine(value, "a chip's link", CHIP_URI_MAX_BYTES);
	let host = "";
	try {
		const url = new URL(uri);
		if (url.protocol === "https:" && url.username === "" && url.password === "") host = url.hostname;
	} catch {
		host = "";
	}
	if (!CHIP_HOSTS.includes(host) || new TextEncoder().encode(uri).length > CHIP_URI_MAX_BYTES) {
		throw new SheetsGuardError("a chip's link must be an https link to a Google file");
	}
	return uri;
}

type Built = Record<string, unknown>;
type Builder<K extends BatchOp["op"]> = (op: Extract<BatchOp, { op: K }>) => Built;

/** One builder per operation. Each returns one request object holding exactly one request kind. */
const BUILD: { [K in BatchOp["op"]]: Builder<K> } = {
	updateTab: (op) => {
		const properties: Built = { sheetId: int(op.sheetId, "a sheet id", 0, INT_MAX) };
		const grid: Built = {};
		const fields: string[] = [];
		if (op.title !== undefined) {
			if (!isTabTitle(op.title)) throw new SheetsGuardError("not a tab title");
			properties.title = op.title;
			fields.push("title");
		}
		if (op.hidden !== undefined) {
			properties.hidden = flag(op.hidden, "a tab's hidden");
			fields.push("hidden");
		}
		if (op.index !== undefined) {
			properties.index = int(op.index, "a tab's index", 0, 10_000);
			fields.push("index");
		}
		if (op.tabColor !== undefined) {
			// An empty colour style, with the field in the mask, removes the colour.
			properties.tabColorStyle = op.tabColor === null ? {} : { rgbColor: rgb(op.tabColor, "a tab's colour") };
			fields.push("tabColorStyle");
		}
		if (op.hideGridlines !== undefined) {
			grid.hideGridlines = flag(op.hideGridlines, "a tab's gridlines");
			fields.push("gridProperties.hideGridlines");
		}
		if (op.frozenRows !== undefined) {
			grid.frozenRowCount = int(op.frozenRows, "a tab's frozen rows");
			fields.push("gridProperties.frozenRowCount");
		}
		if (op.frozenColumns !== undefined) {
			grid.frozenColumnCount = int(op.frozenColumns, "a tab's frozen columns");
			fields.push("gridProperties.frozenColumnCount");
		}
		if (fields.length === 0) throw new SheetsGuardError("a tab update changes nothing");
		if (Object.keys(grid).length > 0) properties.gridProperties = grid;
		return { updateSheetProperties: { properties, fields: fields.join(",") } };
	},
	duplicateTab: (op) => {
		const duplicate: Built = { sourceSheetId: int(op.sheetId, "a sheet id", 0, INT_MAX) };
		if (op.title !== undefined) {
			if (!isTabTitle(op.title)) throw new SheetsGuardError("not a tab title");
			duplicate.newSheetName = op.title;
		}
		if (op.index !== undefined) duplicate.insertSheetIndex = int(op.index, "a tab's index", 0, 10_000);
		return { duplicateSheet: duplicate };
	},
	deleteTab: (op) => ({ deleteSheet: { sheetId: int(op.sheetId, "a sheet id", 0, INT_MAX) } }),
	format: (op) => {
		const what = "a format";
		const given = onlyKeys(op.format, FORMAT_KEYS, what);
		const format: Built = {};
		const fields: string[] = [];
		if (given.backgroundColor !== undefined) {
			format.backgroundColor = rgb(given.backgroundColor, `${what}'s background colour`);
			fields.push("userEnteredFormat.backgroundColor");
		}
		const text = textFormat(given, what, true);
		if (text.fields.length > 0) {
			format.textFormat = text.format;
			fields.push(...text.fields.map((field) => `userEnteredFormat.textFormat.${field}`));
		}
		if (given.numberFormat !== undefined) {
			const number = onlyKeys(given.numberFormat, ["type", "pattern"], `${what}'s number format`);
			const built: Built = { type: pick(number.type, NUMBER_FORMAT_TYPES, `${what}'s number format type`) };
			if (number.pattern !== undefined) built.pattern = oneLine(number.pattern, `${what}'s number pattern`, 500);
			format.numberFormat = built;
			fields.push("userEnteredFormat.numberFormat");
		}
		if (given.wrap !== undefined) {
			format.wrapStrategy = pick(given.wrap, WRAP_STRATEGIES, `${what}'s wrap`);
			fields.push("userEnteredFormat.wrapStrategy");
		}
		if (given.horizontal !== undefined) {
			format.horizontalAlignment = pick(given.horizontal, HORIZONTAL_ALIGNMENTS, `${what}'s horizontal alignment`);
			fields.push("userEnteredFormat.horizontalAlignment");
		}
		if (given.vertical !== undefined) {
			format.verticalAlignment = pick(given.vertical, VERTICAL_ALIGNMENTS, `${what}'s vertical alignment`);
			fields.push("userEnteredFormat.verticalAlignment");
		}
		if (fields.length === 0) throw new SheetsGuardError("a format changes nothing");
		return {
			repeatCell: {
				range: gridRange(op.range, "a format's range"),
				cell: { userEnteredFormat: format },
				fields: fields.join(","),
			},
		};
	},
	// An empty cell with the whole format in the mask puts every cell of the range back to the default format.
	clearFormat: (op) => ({
		repeatCell: { range: gridRange(op.range, "a range to clear"), cell: {}, fields: "userEnteredFormat" },
	}),
	borders: (op) => {
		if (!Array.isArray(op.sides) || op.sides.length === 0) throw new SheetsGuardError("borders need a side");
		const border: Built = { style: pick(op.style, BORDER_STYLES, "a border's style") };
		if (border.style !== "NONE") {
			border.color = op.color === undefined ? { red: 0, green: 0, blue: 0 } : rgb(op.color, "a border's colour");
		}
		const borders: Built = { range: gridRange(op.range, "a border's range") };
		for (const side of op.sides) borders[pick(side, BORDER_SIDES, "a border's side")] = { ...border };
		return { updateBorders: borders };
	},
	merge: (op) => ({
		mergeCells: {
			range: gridRange(op.range, "a merge's range"),
			mergeType: pick(op.mergeType, MERGE_TYPES, "a merge's type"),
		},
	}),
	unmerge: (op) => ({ unmergeCells: { range: gridRange(op.range, "a range to unmerge") } }),
	validation: (op) => {
		const validation: Built = { range: gridRange(op.range, "a validation's range") };
		if (op.rule !== undefined) {
			const given = onlyKeys(op.rule, ["condition", "strict", "showDropdown", "inputMessage"], "a validation rule");
			const rule: Built = {
				condition: condition(given.condition, "a validation rule's condition"),
				strict: flag(given.strict, "a validation rule's strict"),
				showCustomUi: flag(given.showDropdown, "a validation rule's dropdown"),
			};
			if (given.inputMessage !== undefined) {
				rule.inputMessage = words(given.inputMessage, "a validation rule's message", 2000);
			}
			validation.rule = rule;
		}
		return { setDataValidation: validation };
	},
	addConditional: (op) => {
		const added: Built = { rule: conditionalRule(op.rule) };
		if (op.index !== undefined) added.index = int(op.index, "a rule's index", 0, 100_000);
		return { addConditionalFormatRule: added };
	},
	updateConditional: (op) => ({
		updateConditionalFormatRule: {
			index: int(op.index, "a rule's index", 0, 100_000),
			sheetId: int(op.sheetId, "a sheet id", 0, INT_MAX),
			rule: conditionalRule(op.rule),
		},
	}),
	deleteConditional: (op) => ({
		deleteConditionalFormatRule: {
			index: int(op.index, "a rule's index", 0, 100_000),
			sheetId: int(op.sheetId, "a sheet id", 0, INT_MAX),
		},
	}),
	dimensionProperties: (op) => {
		const properties: Built = {};
		if (op.pixelSize !== undefined) properties.pixelSize = int(op.pixelSize, "a size in pixels", 1, 10_000);
		if (op.hidden !== undefined) properties.hiddenByUser = flag(op.hidden, "a row or column's hidden");
		const fields = Object.keys(properties);
		if (fields.length === 0) throw new SheetsGuardError("a row or column update changes nothing");
		return {
			updateDimensionProperties: {
				range: dimensionSpan(op.span, "rows or columns"),
				properties,
				fields: fields.join(","),
			},
		};
	},
	autoResize: (op) => ({ autoResizeDimensions: { dimensions: dimensionSpan(op.span, "rows or columns") } }),
	insertDimension: (op) => {
		const range = dimensionSpan(op.span, "rows or columns to insert");
		const inheritFromBefore = flag(op.inheritFromBefore, "an insert's inherit");
		// Google refuses to inherit from before the first row or column: there is nothing there.
		if (inheritFromBefore && range.startIndex === 0) {
			throw new SheetsGuardError("an insert at the start can't inherit from before");
		}
		return { insertDimension: { range, inheritFromBefore } };
	},
	appendDimension: (op) => ({
		appendDimension: {
			sheetId: int(op.sheetId, "a sheet id", 0, INT_MAX),
			dimension: pick(op.dimension, DIMENSIONS, "a dimension"),
			length: int(op.length, "how many to append", 1),
		},
	}),
	deleteDimension: (op) => ({ deleteDimension: { range: dimensionSpan(op.span, "rows or columns to delete") } }),
	moveDimension: (op) => ({
		moveDimension: {
			source: dimensionSpan(op.span, "rows or columns to move"),
			destinationIndex: int(op.destinationIndex, "where to move to"),
		},
	}),
	copyPaste: (op) => {
		const paste: Built = {
			source: gridRange(op.source, "a copy's source"),
			destination: gridRange(op.destination, "a copy's destination"),
			pasteType: pick(op.pasteType, PASTE_TYPES, "a paste type"),
		};
		if (op.transpose !== undefined && flag(op.transpose, "a copy's transpose")) paste.pasteOrientation = "TRANSPOSE";
		return { copyPaste: paste };
	},
	cutPaste: (op) => {
		const to = onlyKeys(op.destination, ["sheetId", "rowIndex", "columnIndex"], "a cut's destination");
		return {
			cutPaste: {
				source: gridRange(op.source, "a cut's source"),
				destination: {
					sheetId: int(to.sheetId, "a cut's destination sheet id", 0, INT_MAX),
					rowIndex: int(to.rowIndex, "a cut's destination row"),
					columnIndex: int(to.columnIndex, "a cut's destination column"),
				},
				pasteType: pick(op.pasteType, PASTE_TYPES, "a paste type"),
			},
		};
	},
	sort: (op) => {
		if (!Array.isArray(op.specs) || op.specs.length === 0 || op.specs.length > 50) {
			throw new SheetsGuardError("a sort needs 1 to 50 columns to sort by");
		}
		return {
			sortRange: {
				range: gridRange(op.range, "a sort's range"),
				sortSpecs: op.specs.map((spec) => {
					const given = onlyKeys(spec, ["column", "descending"], "a sort column");
					return {
						dimensionIndex: int(given.column, "a sort column's index"),
						sortOrder: flag(given.descending, "a sort column's order") ? "DESCENDING" : "ASCENDING",
					};
				}),
			},
		};
	},
	findReplace: (op) => {
		const find = words(op.find, "text to find", 5000);
		if (find.length === 0) throw new SheetsGuardError("text to find can't be empty");
		const built: Built = {
			find,
			replacement: words(op.replacement, "a replacement", 50_000),
			matchCase: flag(op.matchCase, "match case"),
			matchEntireCell: flag(op.matchEntireCell, "match entire cell"),
			searchByRegex: flag(op.regex, "search by regex"),
			includeFormulas: flag(op.includeFormulas, "include formulas"),
		};
		if (op.range !== undefined && op.sheetId !== undefined) {
			throw new SheetsGuardError("a find and replace covers one range or one tab, not both");
		}
		if (op.range !== undefined) built.range = gridRange(op.range, "a find and replace's range");
		else if (op.sheetId !== undefined) built.sheetId = int(op.sheetId, "a sheet id", 0, INT_MAX);
		else built.allSheets = true;
		return { findReplace: built };
	},
	addNamedRange: (op) => ({
		addNamedRange: {
			namedRange: { name: oneLine(op.name, "a named range's name", 250), range: gridRange(op.range, "a named range") },
		},
	}),
	updateNamedRange: (op) => {
		const namedRange: Built = { namedRangeId: oneLine(op.id, "a named range's id", 200) };
		const fields: string[] = [];
		if (op.name !== undefined) {
			namedRange.name = oneLine(op.name, "a named range's name", 250);
			fields.push("name");
		}
		if (op.range !== undefined) {
			namedRange.range = gridRange(op.range, "a named range");
			fields.push("range");
		}
		if (fields.length === 0) throw new SheetsGuardError("a named-range update changes nothing");
		return { updateNamedRange: { namedRange, fields: fields.join(",") } };
	},
	deleteNamedRange: (op) => ({ deleteNamedRange: { namedRangeId: oneLine(op.id, "a named range's id", 200) } }),
	appendCells: (op) => {
		if (!Array.isArray(op.rows) || op.rows.length === 0) throw new SheetsGuardError("an append needs rows");
		const appended: Built = { sheetId: int(op.sheetId, "a sheet id", 0, INT_MAX) };
		if (op.tableId !== undefined) appended.tableId = oneLine(op.tableId, "a table's id", 200);
		appended.rows = op.rows.map((row) => {
			if (!Array.isArray(row)) throw new SheetsGuardError("an append has a row that isn't a list of cells");
			return { values: row.map(cellWrite) };
		});
		appended.fields = "userEnteredValue";
		return { appendCells: appended };
	},
	chips: (op) => {
		if (!Array.isArray(op.uris) || op.uris.length === 0 || op.uris.length > CHIPS_PER_CELL_MAX) {
			throw new SheetsGuardError(`a cell takes 1 to ${CHIPS_PER_CELL_MAX} chips`);
		}
		const rowIndex = int(op.rowIndex, "a chip's row");
		const columnIndex = int(op.columnIndex, "a chip's column");
		// One `@` placeholder per chip, a space between them: each chip's run starts on its placeholder.
		const cell = {
			userEnteredValue: { stringValue: op.uris.map(() => "@").join(" ") },
			chipRuns: op.uris.map((uri, at) => ({ startIndex: at * 2, chip: { richLinkProperties: { uri: chipUri(uri) } } })),
		};
		return {
			updateCells: {
				range: {
					sheetId: int(op.sheetId, "a sheet id", 0, INT_MAX),
					startRowIndex: rowIndex,
					endRowIndex: rowIndex + 1,
					startColumnIndex: columnIndex,
					endColumnIndex: columnIndex + 1,
				},
				rows: [{ values: [cell] }],
				fields: "userEnteredValue,chipRuns",
			},
		};
	},
};

/** Throws when a batch has no request, too many, or is too large as JSON. */
function assertBatchSize(list: readonly unknown[]): void {
	if (list.length === 0 || list.length > BATCH_MAX_REQUESTS) {
		throw new SheetsGuardError(`a batch needs 1 to ${BATCH_MAX_REQUESTS} requests`);
	}
	if (new TextEncoder().encode(JSON.stringify(list)).length > BATCH_MAX_BYTES) {
		throw new SheetsGuardError(`a batch is over ${BATCH_MAX_BYTES} bytes as JSON`);
	}
}

/** The whole body of a typed batch: one request object per operation, in order, each written by its builder. */
function batchBody(ops: readonly BatchOp[]): Record<string, unknown> {
	if (!Array.isArray(ops)) throw new SheetsGuardError("a batch needs a list of operations");
	const built = ops.map((op) => {
		if (!isRecord(op) || typeof op.op !== "string" || !Object.hasOwn(BUILD, op.op)) {
			throw new SheetsGuardError("not an operation gmux knows");
		}
		return (BUILD[op.op as BatchOp["op"]] as unknown as (op: BatchOp) => Built)(op as BatchOp);
	});
	assertBatchSize(built);
	return { requests: built };
}

/**
 * Every request kind a raw batch may carry: Google's Request union (Sheets API
 * v4, discovery revision 20261207, 74 kinds) less the 13 that could reach
 * outside the spreadsheet or tell other people about it. Left out on purpose:
 * the five data-source kinds (they connect the spreadsheet to BigQuery or
 * another outside source, and run or cancel queries against it), the three
 * protected-range kinds (they change who may edit, which is a kind of
 * sharing), and the five comment kinds (a comment's text is handled as the
 * editor handles it, notifications and assignment included).
 */
export const RAW_ALLOWED: readonly string[] = [
	"addBanding",
	"addChart",
	"addConditionalFormatRule",
	"addDimensionGroup",
	"addFilterView",
	"addNamedRange",
	"addSheet",
	"addSlicer",
	"addTable",
	"appendCells",
	"appendDimension",
	"autoFill",
	"autoResizeDimensions",
	"clearBasicFilter",
	"copyPaste",
	"createDeveloperMetadata",
	"cutPaste",
	"deleteBanding",
	"deleteConditionalFormatRule",
	"deleteDeveloperMetadata",
	"deleteDimension",
	"deleteDimensionGroup",
	"deleteDuplicates",
	"deleteEmbeddedObject",
	"deleteFilterView",
	"deleteNamedRange",
	"deleteRange",
	"deleteSheet",
	"deleteTable",
	"duplicateFilterView",
	"duplicateSheet",
	"findReplace",
	"insertDimension",
	"insertRange",
	"mergeCells",
	"moveDimension",
	"pasteData",
	"randomizeRange",
	"repeatCell",
	"setBasicFilter",
	"setDataValidation",
	"sortRange",
	"textToColumns",
	"trimWhitespace",
	"unmergeCells",
	"updateBanding",
	"updateBorders",
	"updateCells",
	"updateChartSpec",
	"updateConditionalFormatRule",
	"updateDeveloperMetadata",
	"updateDimensionGroup",
	"updateDimensionProperties",
	"updateEmbeddedObjectBorder",
	"updateEmbeddedObjectPosition",
	"updateFilterView",
	"updateNamedRange",
	"updateSheetProperties",
	"updateSlicerSpec",
	"updateSpreadsheetProperties",
	"updateTable",
];

/** How deep a raw request may nest. Google's own request objects stay well under it. */
const RAW_MAX_DEPTH = 40;

/**
 * Why a raw request's content is refused, or undefined. Walks all of it: it
 * must be plain JSON, and no object in it, at any depth, may carry
 *   - a field whose name starts with `dataSource` (a data-source sheet, table,
 *     chart, formula or column: each reaches a source outside the spreadsheet),
 *   - `personProperties` (a chip for a person; Google doesn't say whether
 *     writing one tells that person, so gmux doesn't write one), or
 *   - `importFunctionsExternalUrlAccessAllowed` (the spreadsheet-wide consent
 *     that lets import and image formulas fetch outside addresses).
 * Each is matched whatever its letter case and with or without underscores,
 * and any other field name with an underscore in it is refused too.
 */
function rawRefusal(value: unknown, depth: number): string | undefined {
	if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
	if (typeof value === "number") return Number.isFinite(value) ? undefined : "holds a number that isn't finite";
	if (depth > RAW_MAX_DEPTH) return "nests too deeply";
	if (Array.isArray(value)) {
		for (const item of value) {
			const refusal = rawRefusal(item, depth + 1);
			if (refusal) return refusal;
		}
		return undefined;
	}
	if (!isRecord(value)) return "holds something that isn't JSON";
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return "holds something that isn't a plain object";
	for (const [key, item] of Object.entries(value)) {
		// Google's JSON front ends take a field by its original proto name too (person_properties for
		// personProperties), so the three names are compared with underscores and letter case set aside.
		const name = key.replaceAll("_", "").toLowerCase();
		if (name.startsWith("datasource")) return "names a data source, which reaches outside the spreadsheet";
		if (name === "personproperties") return "writes a chip for a person, which gmux doesn't do";
		if (name === "importfunctionsexternalurlaccessallowed") {
			return "changes whether formulas may fetch outside addresses, which gmux doesn't do";
		}
		const refusal = rawRefusal(item, depth + 1);
		if (refusal) return refusal;
		// What is inside is looked at first, so the more exact reason is the one given. Then: no field name
		// with an underscore goes out at all: gmux speaks the API's camelCase JSON only,
		// so a second spelling of any field is never a way past a check made on the first.
		if (key.includes("_")) {
			return "has a field name with an underscore in it; gmux sends the Sheets API's camelCase JSON names only (userEnteredValue, not user_entered_value)";
		}
	}
	return undefined;
}

/**
 * Why a list of raw requests can't be sent, in words a caller can act on, or
 * undefined when it can. A request's own key is the caller's text: it is
 * named by its position, never echoed.
 */
export function rawBatchProblem(requests: unknown): string | undefined {
	if (!Array.isArray(requests) || requests.length === 0) return "`requests` must hold at least one request object.";
	if (requests.length > BATCH_MAX_REQUESTS) {
		return `\`requests\` holds ${requests.length} request objects; one batch carries at most ${BATCH_MAX_REQUESTS}.`;
	}
	for (const [index, request] of requests.entries()) {
		const where = `requests[${index}]`;
		if (!isRecord(request)) return `${where} must be an object holding exactly one Sheets request kind.`;
		const keys = Object.keys(request);
		if (keys.length !== 1) {
			return `${where} holds ${keys.length} fields; it must hold exactly one Sheets request kind, such as repeatCell, addChart or setBasicFilter.`;
		}
		if (!RAW_ALLOWED.includes(keys[0])) {
			return `${where} names a request kind gmux doesn't send. It sends the Sheets API's editing kinds; the data-source, protected-range and comment kinds are left out on purpose.`;
		}
		if (!isRecord(request[keys[0]])) return `${where}'s request must be an object.`;
		const refusal = rawRefusal(request[keys[0]], 0);
		if (refusal) return `${where} ${refusal}.`;
	}
	if (new TextEncoder().encode(JSON.stringify(requests)).length > BATCH_MAX_BYTES) {
		return `The requests are larger than ${BATCH_MAX_BYTES} bytes as JSON, the most one batch may carry. Split them into several batches.`;
	}
	return undefined;
}

/** The whole body of a raw batch: the caller's request objects once rawBatchProblem finds nothing, and no other field. */
function rawBatchBody(requests: readonly unknown[]): Record<string, unknown> {
	const problem = rawBatchProblem(requests);
	if (problem) throw new SheetsGuardError(problem);
	return { requests: [...requests] };
}

/** The whole body of a tab copy: where the copy goes. */
function copyTabBody(destinationSpreadsheetId: unknown): Record<string, unknown> {
	if (typeof destinationSpreadsheetId !== "string" || !isSpreadsheetId(destinationSpreadsheetId)) {
		throw new SheetsGuardError("not a spreadsheet id");
	}
	return { destinationSpreadsheetId };
}

// ---------------------------------------------------------------------------
// Reads of grid data and structure. The field mask is written here from named
// parts, so no caller can ask for a field that isn't in one of these tables.
// ---------------------------------------------------------------------------

/** What a grid read may return of each cell, by part, and of the rows and columns themselves. */
const CELL_FIELDS = {
	formatted: "formattedValue",
	entered: "userEnteredValue",
	effective: "effectiveValue",
	hyperlinks: "hyperlink,textFormatRuns(startIndex,format(link(uri)))",
	notes: "note",
	validation: "dataValidation",
	chips: "chipRuns",
	entered_format: "userEnteredFormat",
	effective_format: "effectiveFormat",
	pivot_tables: "pivotTable",
} as const;
export type CellPart = keyof typeof CELL_FIELDS | "sizes";
export const CELL_PARTS = [...Object.keys(CELL_FIELDS), "sizes"] as CellPart[];

/** What a structure read may return of each tab, by part. */
const STRUCTURE_FIELDS = {
	conditional_formats: "conditionalFormats",
	tables: "tables",
	merges: "merges",
	basic_filter: "basicFilter",
	filter_views: "filterViews",
	protected_ranges: "protectedRanges",
	charts: "charts",
	banded_ranges: "bandedRanges",
	slicers: "slicers",
	row_groups: "rowGroups",
	column_groups: "columnGroups",
} as const;
export type StructurePart = keyof typeof STRUCTURE_FIELDS;
export const STRUCTURE_PARTS = Object.keys(STRUCTURE_FIELDS) as StructurePart[];
/** The field of a tab each structure part is read from. */
export const structureField = (part: StructurePart): string => STRUCTURE_FIELDS[part];

const TAB_NAME_FIELDS = "properties(sheetId,title,index,hidden)";

/** The parts given, once each, in the fixed order of `all`. Throws on none, or on one that isn't in `all`. */
function knownParts<T extends string>(parts: unknown, all: readonly T[], what: string): T[] {
	if (!Array.isArray(parts) || parts.length === 0) throw new SheetsGuardError(`${what} needs at least one part`);
	for (const part of parts) {
		if (typeof part !== "string" || !all.includes(part as T))
			throw new SheetsGuardError(`${what} has a part gmux doesn't read`);
	}
	return all.filter((part) => parts.includes(part));
}

/** The query of a grid read: one range, grid data, and a mask of exactly the parts asked for. */
function gridQuery(range: unknown, parts: unknown): URLSearchParams {
	if (typeof range !== "string" || !isA1Range(range)) throw new SheetsGuardError("not an A1 range");
	const wanted = knownParts(parts, CELL_PARTS, "a grid read");
	const cells = wanted.flatMap((part) => (part === "sizes" ? [] : [CELL_FIELDS[part]]));
	const data = ["startRow", "startColumn"];
	if (cells.length > 0) data.push(`rowData(values(${cells.join(",")}))`);
	if (wanted.includes("sizes")) {
		data.push("rowMetadata(pixelSize,hiddenByUser,hiddenByFilter)", "columnMetadata(pixelSize,hiddenByUser)");
	}
	return new URLSearchParams({
		ranges: range,
		includeGridData: "true",
		fields: `sheets(${TAB_NAME_FIELDS},data(${data.join(",")}))`,
	});
}

/** The query of a structure read: a mask of the tabs' names and exactly the parts asked for. No cell data. */
function structureQuery(parts: unknown): URLSearchParams {
	const wanted = knownParts(parts, STRUCTURE_PARTS, "a structure read");
	return new URLSearchParams({
		fields: `sheets(${TAB_NAME_FIELDS},${wanted.map((part) => STRUCTURE_FIELDS[part]).join(",")})`,
	});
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
	if (WRITTEN_HERE.includes(endpoint.kind)) {
		if (request.body !== undefined) throw new SheetsGuardError(`${endpoint.kind} takes no body of the caller's`);
		if (endpoint.kind === "addTab") body = addTabBody(endpoint.tab);
		else if (endpoint.kind === "batch") body = batchBody(endpoint.ops);
		else if (endpoint.kind === "rawBatch") body = rawBatchBody(endpoint.requests);
		else if (endpoint.kind === "copyTab") body = copyTabBody(endpoint.destinationSpreadsheetId);
		else if (endpoint.kind === "grid") url.search = gridQuery(endpoint.range, endpoint.parts).toString();
		else if (endpoint.kind === "structure") url.search = structureQuery(endpoint.parts).toString();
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
