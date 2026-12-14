// The rest of the Sheets layer (GMX-29): everything that goes through the
// spreadsheet-level batch update, a tab copied into another spreadsheet, a
// clear of several ranges, and the reads of grid data and of a spreadsheet's
// structure. Every request goes through sheetsFetch (src/sheets-api.ts), by
// way of the helpers src/sheets.ts exports; this file builds no Sheets URL and
// no request body of its own. A write is a list of typed operations, which the
// guard turns into request objects.
//
// Which calls to make, and what was learned against the live API, come from
// taylorwilsdon/google_workspace_mcp (MIT licence, gsheets/sheets_tools.py and
// gsheets/sheets_helpers.py): turning an A1 range into a grid range against the
// spreadsheet's own tabs (its _parse_a1_range and _split_sheet_and_range), a
// range with no tab meaning the first visible one, the field masks of the grid
// reads, a tab's index being read "before the move" when it is reordered, and
// a table's rows being appended through its tab's id. The code is gmux's own.
//
// A write that needs to know the spreadsheet first (a tab's id for a title, a
// rule as it stands) reads it once, then sends one batch. Google applies a
// batch together or not at all, so a refusal means nothing changed. The batch
// is never repeated: no answer, or a server error, is Unconfirmed, because a
// second "insert three rows" or "delete rule 0" would do it twice.

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, record } from "./api-shapes.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import type { GoogleClient } from "./google.js";
import {
	ask,
	cappedJson,
	type GridRange,
	isTooLarge,
	isUnconfirmed,
	quoteTabTitle,
	RESPONSE_MAX_BYTES,
	type SheetsRefusal,
	type Spreadsheet,
	send,
	sendOnce,
	type Tab,
	type TooLarge,
	toSpreadsheet,
	toTab,
	type Unconfirmed,
} from "./sheets.js";
import {
	type BatchOp,
	type CellPart,
	type GridRangeInput,
	type SheetsRequest,
	SPREADSHEET_FIELDS,
	type StructurePart,
	structureField,
} from "./sheets-api.js";

const unreadable = (account: string) => new UpstreamUnavailableError(account, "outage", "unreadable response");

/** One corner of a cell range: a column, a row, or both, as indexes from 0. */
export interface Corner {
	column?: number;
	row?: number;
}

/** What a caller's range text says: cells (maybe on a named tab), a whole tab, or a bare name. */
export type ParsedA1 =
	| { kind: "cells"; tab?: string; start: Corner; end: Corner }
	| { kind: "tab"; tab: string }
	| { kind: "name"; name: string };

const CORNER = String.raw`\$?([A-Za-z]{0,3})\$?([0-9]{0,8})`;
const CELLS = new RegExp(`^${CORNER}(?::${CORNER})?$`);

/** A column's index from 0, from its letters. */
export function columnIndexOf(letters: string): number {
	let index = 0;
	for (const letter of letters.toUpperCase()) index = index * 26 + (letter.charCodeAt(0) - 64);
	return index - 1;
}

function corner(letters: string | undefined, digits: string | undefined): Corner | undefined {
	const at: Corner = {};
	if (letters) at.column = columnIndexOf(letters);
	if (digits) {
		const row = Number(digits);
		if (row < 1) return undefined;
		at.row = row - 1;
	}
	return at.column === undefined && at.row === undefined ? undefined : at;
}

/**
 * `A1`, `A1:C10`, `A:C`, `2:5` or `A2:C`, dollar signs allowed. One corner
 * alone needs both a column and a row, and two corners can't mix kinds.
 */
function parseCells(cells: string): { start: Corner; end: Corner } | undefined {
	const match = CELLS.exec(cells);
	if (!match) return undefined;
	const start = corner(match[1], match[2]);
	if (!start) return undefined;
	if (match[3] === undefined) {
		return start.column === undefined || start.row === undefined ? undefined : { start, end: start };
	}
	const end = corner(match[3], match[4]);
	if (!end) return undefined;
	// Both corners the same kind (cells, columns or rows), or a cell and then a column (`A2:C`: from A2
	// down). Anything else (`A:1`, `A1:1`, `2:C5`) isn't notation Google documents, and what it would
	// cover is a guess.
	const kind = (at: Corner) => (at.column === undefined ? "row" : at.row === undefined ? "column" : "cell");
	if (kind(start) !== kind(end) && !(kind(start) === "cell" && kind(end) === "column")) return undefined;
	if (start.column !== undefined && end.column !== undefined && end.column < start.column) return undefined;
	if (start.row !== undefined && end.row !== undefined && end.row < start.row) return undefined;
	return { start, end };
}

/**
 * Reads A1 notation without knowing the spreadsheet. A quoted tab title has
 * its doubled quotes undone. Text with no `!` that isn't cells is a bare name:
 * a named range or a tab's title, which only the spreadsheet can tell apart.
 * Undefined when it is none of these.
 */
export function parseA1(range: string): ParsedA1 | undefined {
	const quoted = /^'((?:[^']|'')*)'(?:!([\s\S]*))?$/.exec(range);
	if (quoted) {
		const tab = quoted[1].replaceAll("''", "'");
		if (tab === "") return undefined;
		if (quoted[2] === undefined) return { kind: "tab", tab };
		const cells = parseCells(quoted[2]);
		return cells ? { kind: "cells", tab, ...cells } : undefined;
	}
	const bang = range.indexOf("!");
	if (bang === -1) {
		const cells = parseCells(range);
		if (cells) return { kind: "cells", ...cells };
		// Two corners that don't make a range are a mistake in a range, not the name of something.
		return range.includes(":") && CELLS.test(range) ? undefined : { kind: "name", name: range };
	}
	const cells = parseCells(range.slice(bang + 1));
	return bang > 0 && cells ? { kind: "cells", tab: range.slice(0, bang), ...cells } : undefined;
}

/** Why a caller's range couldn't be placed in the spreadsheet. `given` is the caller's own text. */
export interface Unresolved {
	unresolved: "not_a1" | "no_tab" | "no_name" | "no_tabs";
	given: string;
}

export function isUnresolved(value: object): value is Unresolved {
	return "unresolved" in value;
}

/** A grid range as Google returned it, with the sheet id of 0 it leaves out put back. */
export function fromGoogleRange(range: GridRange): GridRangeInput {
	const filled: GridRangeInput = { sheetId: range.sheetId ?? 0 };
	if (range.startRowIndex !== undefined) filled.startRowIndex = range.startRowIndex;
	if (range.endRowIndex !== undefined) filled.endRowIndex = range.endRowIndex;
	if (range.startColumnIndex !== undefined) filled.startColumnIndex = range.startColumnIndex;
	if (range.endColumnIndex !== undefined) filled.endColumnIndex = range.endColumnIndex;
	return filled;
}

/**
 * A caller's A1 range as a grid range of this spreadsheet. A range with no
 * tab is on the first tab that isn't hidden, as Google reads one. A bare name
 * is a named range when there is one (exactly, then whatever its case), and
 * otherwise a tab's title, meaning the whole tab.
 */
export function resolveRange(a1: string, book: Spreadsheet): GridRangeInput | Unresolved {
	const parsed = parseA1(a1);
	if (!parsed) return { unresolved: "not_a1", given: a1 };
	const titled = (title: string) => book.tabs.find((tab) => tab.title === title);
	if (parsed.kind === "name") {
		const lower = parsed.name.toLowerCase();
		const named =
			book.namedRanges.find((item) => item.name === parsed.name) ??
			book.namedRanges.find((item) => item.name?.toLowerCase() === lower);
		if (named?.range) return fromGoogleRange(named.range);
		const tab = titled(parsed.name);
		return tab ? { sheetId: tab.sheetId ?? 0 } : { unresolved: "no_name", given: a1 };
	}
	if (book.tabs.length === 0) return { unresolved: "no_tabs", given: a1 };
	const tab = parsed.tab === undefined ? (book.tabs.find((item) => !item.hidden) ?? book.tabs[0]) : titled(parsed.tab);
	if (!tab) return { unresolved: "no_tab", given: a1 };
	const range: GridRangeInput = { sheetId: tab.sheetId ?? 0 };
	if (parsed.kind === "tab") return range;
	if (parsed.start.row !== undefined) range.startRowIndex = parsed.start.row;
	if (parsed.start.column !== undefined) range.startColumnIndex = parsed.start.column;
	if (parsed.end.row !== undefined) range.endRowIndex = parsed.end.row + 1;
	if (parsed.end.column !== undefined) range.endColumnIndex = parsed.end.column + 1;
	return range;
}

/** A change gmux didn't send, because of what the spreadsheet turned out to hold. Nothing was changed. */
export interface Declined {
	declined: string;
}

export function isDeclined(value: object): value is Declined {
	return "declined" in value;
}

/** What a plan can know of the spreadsheet before it writes. */
export interface PlanContext {
	/** The spreadsheet's tabs, and its named ranges when the plan read the whole description. Empty when it read nothing. */
	book: Spreadsheet;
	/** Each tab as Google returned it, in the same order as `book.tabs`, when the plan read structure parts. */
	raw: Record<string, unknown>[];
	/**
	 * The number of the last row of a tab with any value in it (0 for an empty
	 * tab), by reading the tab's values: one more request.
	 */
	lastValueRow: (tabTitle: string) => Promise<number | TooLarge | SheetsRefusal>;
}

export type Planned = BatchOp[] | Declined | SheetsRefusal;

export interface EditPlan {
	/** What to read first: the spreadsheet's description, or some of its structure. Omit to read nothing. */
	read?: "spreadsheet" | readonly StructurePart[];
	plan: (context: PlanContext) => Planned | Promise<Planned>;
}

export interface Edited {
	/** Google's reply to each request, in order. Most kinds reply with an empty object. */
	replies: unknown[];
	/** False when Google's answer had no list of replies in it. */
	reported: boolean;
}

interface Described {
	book: Spreadsheet;
	raw: Record<string, unknown>[];
}

async function describe(
	accessToken: string,
	account: string,
	spreadsheetId: string,
	read: "spreadsheet" | readonly StructurePart[],
): Promise<Described | SheetsRefusal | TooLarge> {
	const request: SheetsRequest =
		read === "spreadsheet"
			? {
					method: "GET",
					endpoint: { kind: "spreadsheet", spreadsheetId },
					query: new URLSearchParams({ fields: SPREADSHEET_FIELDS }),
				}
			: { method: "GET", endpoint: { kind: "structure", spreadsheetId, parts: read } };
	const response = await ask(accessToken, account, request);
	if (isRefusal(response)) return response;
	const body = await cappedJson(response, account, RESPONSE_MAX_BYTES);
	if (isTooLarge(body)) return body;
	return {
		book: toSpreadsheet(body),
		raw: (Array.isArray(body.sheets) ? body.sheets : []).map((sheet) => record(sheet) ?? {}),
	};
}

const NO_BOOK: Spreadsheet = { tabs: [], namedRanges: [], reported: false };

/**
 * Changes a spreadsheet with one batch of typed operations, after at most one
 * read of it (and one of a tab's values, if the plan asks). The grant is
 * checked for write access before anything is asked of Sheets. Not safe to
 * repeat, whatever the operations: see sendOnce.
 */
export async function editSpreadsheet(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	plan: EditPlan,
): Promise<Edited | SheetsRefusal | Unconfirmed | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	let described: Described = { book: NO_BOOK, raw: [] };
	if (plan.read !== undefined) {
		const answer = await describe(accessToken, account, spreadsheetId, plan.read);
		if (isRefusal(answer)) return answer;
		if (isTooLarge(answer)) {
			return {
				declined: `Google's description of this spreadsheet is more than ${RESPONSE_MAX_BYTES} bytes, which is more than gmux reads in one call, so the change couldn't be worked out.`,
			};
		}
		described = answer;
	}
	const ops = await plan.plan({
		...described,
		lastValueRow: async (tabTitle) => {
			const response = await ask(accessToken, account, {
				method: "GET",
				endpoint: { kind: "values", spreadsheetId, range: quoteTabTitle(tabTitle) },
				query: new URLSearchParams({ valueRenderOption: "FORMATTED_VALUE" }),
			});
			if (isRefusal(response)) return response;
			const body = await cappedJson(response, account, RESPONSE_MAX_BYTES);
			if (isTooLarge(body)) return body;
			if (body.values !== undefined && !Array.isArray(body.values)) throw unreadable(account);
			return Array.isArray(body.values) ? body.values.length : 0;
		},
	});
	if (!Array.isArray(ops)) return ops;
	const body = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "batch", spreadsheetId, ops },
	});
	if (isRefusal(body) || isUnconfirmed(body)) return body;
	return { replies: Array.isArray(body.replies) ? body.replies : [], reported: Array.isArray(body.replies) };
}

/**
 * Applies request objects as the caller wrote them, once the guard has checked
 * them against its allowlist. Not safe to repeat.
 */
export async function rawBatchUpdate(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	requests: unknown[],
): Promise<Edited | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "rawBatch", spreadsheetId, requests },
	});
	if (isRefusal(body) || isUnconfirmed(body)) return body;
	return { replies: Array.isArray(body.replies) ? body.replies : [], reported: Array.isArray(body.replies) };
}

/**
 * Copies one tab into another spreadsheet, and returns the new tab as Google
 * describes it. Google names it "Copy of ..." and puts it last. Not safe to
 * repeat: a second call makes a second copy.
 */
export async function copyTab(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	sheetId: number,
	destinationSpreadsheetId: string,
): Promise<Tab | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "copyTab", spreadsheetId, sheetId, destinationSpreadsheetId },
	});
	if (isRefusal(body) || isUnconfirmed(body)) return body;
	// The answer is the new tab's properties themselves, not a sheet holding them.
	return toTab({ properties: body });
}

export interface BatchCleared {
	/** The ranges Google says it cleared, in the order asked. Undefined when its answer had no such list. */
	ranges?: string[];
}

/** Empties the values of several ranges in one request (values.batchClear). Formatting, validation and notes stay. */
export async function batchClearValues(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	ranges: string[],
): Promise<BatchCleared | SheetsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const body = await send(accessToken, account, {
		method: "POST",
		endpoint: { kind: "valuesBatchClear", spreadsheetId },
		body: { ranges },
	});
	if (isRefusal(body) || isUnconfirmed(body)) return body;
	const cleared = body.clearedRanges;
	return {
		ranges: Array.isArray(cleared) ? cleared.filter((range): range is string => typeof range === "string") : undefined,
	};
}

/** A read answer's tabs. Anything but a list of at least one object is Google not answering properly. */
function sheetsOf(body: Record<string, unknown>, account: string): Record<string, unknown>[] {
	if (!Array.isArray(body.sheets) || body.sheets.length === 0) throw unreadable(account);
	return body.sheets.map((sheet) => {
		const item = record(sheet);
		if (!item || Array.isArray(sheet)) throw unreadable(account);
		return item;
	});
}

export interface CellsRead {
	/** The tab the range is on, as Google named it; nothing of it when the answer didn't say which tab that is. */
	tab: Tab;
	/**
	 * The range's rows from its first, each a list of cells from its first
	 * column, each cell the fields Google returned for it. Google leaves out
	 * trailing rows and cells that have none of the fields asked for. A null row
	 * is one Google sent in a shape that can't be read: it isn't empty.
	 */
	rows: (Record<string, unknown>[] | null)[];
	/** The size and visibility of each row and column of the range, when asked for. */
	rowSizes: unknown[];
	columnSizes: unknown[];
}

/**
 * The cells of one range, with the parts asked for and nothing else. `expect`
 * is where the caller's range begins and how large it is: an answer that
 * begins elsewhere, holds more rows or wider rows than were asked for, or
 * holds more than the one block of one tab, is not an answer to this request
 * and is an error, never an empty range.
 */
export async function readCells(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	range: string,
	parts: CellPart[],
	expect: { row: number; column: number; rows: number; columns: number },
): Promise<CellsRead | SheetsRefusal | TooLarge> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const response = await ask(accessToken, account, {
		method: "GET",
		endpoint: { kind: "grid", spreadsheetId, range, parts },
	});
	if (isRefusal(response)) return response;
	const body = await cappedJson(response, account, RESPONSE_MAX_BYTES);
	if (isTooLarge(body)) return body;
	// Google is documented to return only the tab the range is on. If it returns others beside it, they
	// must carry no data: cells from two tabs can't both be the answer to one range.
	const sheets = sheetsOf(body, account);
	const holding = sheets.filter((sheet) => sheet.data !== undefined);
	if (holding.length > 1) throw unreadable(account);
	const sheet = holding[0] ?? (sheets.length === 1 ? sheets[0] : {});
	const blocks = sheet.data;
	if (blocks !== undefined && (!Array.isArray(blocks) || blocks.length > 1)) throw unreadable(account);
	const block = blocks === undefined || blocks.length === 0 ? {} : record(blocks[0]);
	if (!block || Array.isArray(block)) throw unreadable(account);
	// Google leaves a start of 0 out.
	if ((block.startRow ?? 0) !== expect.row || (block.startColumn ?? 0) !== expect.column) throw unreadable(account);
	const list = (value: unknown): unknown[] => {
		if (value === undefined) return [];
		if (!Array.isArray(value)) throw unreadable(account);
		return value;
	};
	const rows = list(block.rowData).map((row) => {
		const item = record(row);
		if (!item || Array.isArray(row)) return null;
		if (item.values === undefined) return [];
		if (!Array.isArray(item.values)) return null;
		const cells = item.values.map((cell) => (Array.isArray(cell) ? undefined : record(cell)));
		return cells.every((cell) => cell !== undefined) ? (cells as Record<string, unknown>[]) : null;
	});
	if (rows.length > expect.rows || rows.some((row) => row !== null && row.length > expect.columns)) {
		throw unreadable(account);
	}
	return { tab: toTab(sheet), rows, rowSizes: list(block.rowMetadata), columnSizes: list(block.columnMetadata) };
}

export interface StructureTab {
	tab: Tab;
	/** One entry per part asked for, in the order asked: what the tab holds of it, as Google returned each item. */
	parts: { part: StructurePart; items: unknown[] }[];
}

/**
 * What each tab holds besides its cells, for the parts asked for: the rules,
 * tables, merges, filters, protected ranges, charts and groups themselves. A
 * part a tab has none of is an empty list; a part in a shape that can't be
 * read is an error.
 */
export async function readStructure(
	env: Env,
	client: GoogleClient,
	account: string,
	spreadsheetId: string,
	parts: StructurePart[],
): Promise<StructureTab[] | SheetsRefusal | TooLarge> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const response = await ask(accessToken, account, {
		method: "GET",
		endpoint: { kind: "structure", spreadsheetId, parts },
	});
	if (isRefusal(response)) return response;
	const body = await cappedJson(response, account, RESPONSE_MAX_BYTES);
	if (isTooLarge(body)) return body;
	return sheetsOf(body, account).map((sheet) => ({
		tab: toTab(sheet),
		parts: parts.map((part) => {
			const value = sheet[structureField(part)];
			if (value === undefined) return { part, items: [] };
			// A tab has one basic filter, an object; every other part is a list.
			if (part === "basic_filter") {
				if (Array.isArray(value) || !record(value)) throw unreadable(account);
				return { part, items: [value] };
			}
			if (!Array.isArray(value)) throw unreadable(account);
			return { part, items: value };
		}),
	}));
}
