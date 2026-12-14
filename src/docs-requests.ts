// What a Docs batchUpdate from gmux may carry: the request kinds, the kinds
// held back and why, and the builders for the requests the friendly tools send.
// Pure: no I/O, no Google calls. src/docs.ts sends what is built here, and its
// assertBatchBody holds every body to PASSED_KINDS whoever built it.
//
// The kinds are Google's `Request` union for `documents.batchUpdate`, read from
// the Docs API discovery document (revision 20261207), which lists 53. gmux
// passes 44 and holds back 9. If Google adds a kind, it is refused until it is
// added here: the list is an allowlist, not "everything but".
//
// Which request each operation needs, the field masks, and several things
// learned against the live API come from taylorwilsdon/google_workspace_mcp
// (MIT licence: gdocs/docs_helpers.py, gdocs/managers/batch_operation_manager.py):
// a paragraph border needs its colour, width, padding and dash style all set;
// line spacing is a percentage; a list's nesting level is set by tab characters
// in front of each paragraph before the bullets are created; a table's header
// rows are pinned by their own request, not through the row style.

import { record } from "./api-shapes.js";

/** The request kinds gmux sends to Google, its own tools' and a caller's alike. */
export const PASSED_KINDS = [
	// Text and its styling.
	"insertText",
	"deleteContentRange",
	"replaceAllText",
	"updateTextStyle",
	"updateParagraphStyle",
	"updateNamedStyle",
	"createParagraphBullets",
	"deleteParagraphBullets",
	// Tables.
	"insertTable",
	"insertTableRow",
	"insertTableColumn",
	"deleteTableRow",
	"deleteTableColumn",
	"mergeTableCells",
	"unmergeTableCells",
	"updateTableCellStyle",
	"updateTableColumnProperties",
	"updateTableRowStyle",
	"pinTableHeaderRows",
	// Images and other objects.
	"insertInlineImage",
	"replaceImage",
	"deletePositionedObject",
	// Breaks, sections, headers, footers, footnotes, the document's own style.
	"insertPageBreak",
	"insertSectionBreak",
	"updateSectionStyle",
	"updateDocumentStyle",
	"createHeader",
	"createFooter",
	"deleteHeader",
	"deleteFooter",
	"createFootnote",
	// Named ranges.
	"createNamedRange",
	"deleteNamedRange",
	"replaceNamedRangeContent",
	// Tabs.
	"addDocumentTab",
	"deleteTab",
	"updateDocumentTabProperties",
	// Chips that name no person.
	"insertDate",
	"insertRichLink",
	"createDropdownDefinition",
	"deleteDropdownDefinition",
	"updateDropdownDefinitionProperties",
	"insertDropdown",
	"updateDropdownProperties",
] as const;

// One wording for every comment kind, the same as the README gives.
const COMMENTS = `Comments are the Drive comment tools' job; writing them needs the account's "Drive: comment writes" switch, and a comment anchored to text isn't available.`;

/**
 * The kinds Google's API has that gmux doesn't pass, each with the reason a
 * refusal gives. Nothing gmux does may notify another person unless a
 * capability switch allows it, and none of these has one here: comment
 * writes belong to the Drive comment tools, behind a switch that ships off.
 */
export const HELD_BACK_KINDS: Record<string, string> = {
	insertComment: COMMENTS,
	addCommentReply: COMMENTS,
	updateCommentPost: COMMENTS,
	deleteComment: COMMENTS,
	deleteCommentReply: COMMENTS,
	acceptSuggestion:
		"it settles a suggestion someone else made, and Google doesn't say whether that notifies them, so gmux doesn't send it",
	rejectSuggestion:
		"it settles a suggestion someone else made, and Google doesn't say whether that notifies them, so gmux doesn't send it",
	deleteSuggestion:
		"it removes a suggestion someone else may have made, and Google doesn't say whether that notifies them, so gmux doesn't send it",
	insertPerson:
		"it mentions a person by email address, and Google doesn't say whether a mention made through the API notifies them, so gmux doesn't send it",
};

/** The kinds that make Google fetch a URL the caller supplies, or look up another file. */
export const FETCHING_KINDS = ["insertInlineImage", "replaceImage", "insertRichLink"] as const;

// Fields that only the held-back kinds, or a write mode, could give meaning to.
// Refused wherever they sit, so one can't ride inside a kind that is passed.
const HELD_BACK_FIELDS = ["personProperties", "assigneeEmailAddress", "writeMode", "targetRevisionId"];

const INDEX_KEYS = ["index", "startIndex", "endIndex"];
const DEPTH_MAX = 40;

/**
 * What is wrong anywhere inside a request's body, or undefined.
 *
 * Google's JSON parser takes a field under two names, the camelCase one and
 * the snake_case one of its schema, and takes a number written as a string.
 * gmux's checks read one spelling, so the other is refused, not sent: a
 * `write_mode` or a `start_index`, or an `index` of "5", would otherwise pass
 * a check that was looking for something else. No field of a request gmux
 * passes has an underscore in its name.
 */
function bodyFault(value: unknown, depth = 0): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	if (depth > DEPTH_MAX) return `it nests more than ${DEPTH_MAX} levels deep, which gmux doesn't read`;
	const array = Array.isArray(value);
	for (const [key, inner] of Object.entries(value)) {
		if (!array) {
			if (key.includes("_")) {
				return "it has a field name with an underscore in it; gmux takes the Docs API's camelCase names only (startIndex, not start_index)";
			}
			if (HELD_BACK_FIELDS.includes(key)) return `it carries ${key}, which gmux doesn't send`;
			if (INDEX_KEYS.includes(key) && !(typeof inner === "number" && Number.isInteger(inner) && inner >= 0)) {
				return `its ${key} isn't a whole number; gmux takes an index as a JSON number only, not as a string`;
			}
		}
		const found = bodyFault(inner, depth + 1);
		if (found !== undefined) return found;
	}
	return undefined;
}

/**
 * What is wrong with one request, or undefined when it may be sent: an object
 * with exactly one key, a kind in PASSED_KINDS, holding an object, and none of
 * the held-back fields anywhere inside. A kind gmux doesn't know is never
 * echoed back: it is the caller's text, and may be anything.
 */
export function requestFault(request: unknown): string | undefined {
	const item = record(request);
	if (!item || Array.isArray(request)) return "it isn't an object";
	const keys = Object.keys(item);
	if (keys.length !== 1) return `it has ${keys.length} keys, and a request is exactly one kind`;
	const [kind] = keys;
	if (Object.hasOwn(HELD_BACK_KINDS, kind)) return `gmux doesn't send ${kind}: ${HELD_BACK_KINDS[kind]}`;
	if (!(PASSED_KINDS as readonly string[]).includes(kind)) return "its kind isn't one gmux passes to Google";
	if (!record(item[kind]) || Array.isArray(item[kind])) return `its ${kind} isn't an object`;
	return bodyFault(item[kind]);
}

/** The kind of a request that passed requestFault. */
export function kindOf(request: unknown): string {
	return Object.keys(record(request) ?? {})[0] ?? "";
}

/**
 * True if a request names a position by index anywhere inside it: an insertion
 * index, a range, a table's start. Such a request is only right for the
 * revision the index was read from. A tab's place among its siblings
 * (`tabProperties.index`) and a cell's row and column are not document indices.
 */
export function namesAnIndex(value: unknown, depth = 0): boolean {
	if (typeof value !== "object" || value === null) return false;
	// Deeper than requestFault lets anything through: counted as naming one, never as not.
	if (depth > DEPTH_MAX) return true;
	for (const [key, inner] of Object.entries(value)) {
		if (key === "tabProperties") continue;
		// Whatever its value: requestFault has refused one that isn't a number.
		if (INDEX_KEYS.includes(key)) return true;
		if (namesAnIndex(inner, depth + 1)) return true;
	}
	return false;
}

/** Every `uri` a fetching kind carries, for saying so in a result. */
export function fetchedUris(requests: unknown[]): string[] {
	return requests.flatMap((request) => {
		const kind = kindOf(request);
		if (!(FETCHING_KINDS as readonly string[]).includes(kind)) return [];
		const inner = record(record(request)?.[kind]);
		const uri = inner?.uri ?? record(inner?.richLinkProperties)?.uri;
		return typeof uri === "string" ? [uri] : [];
	});
}

/** A request as gmux sends it: one kind and that kind's fields. */
export type DocsRequest = Record<string, Record<string, unknown>>;

export interface Location {
	index: number;
	tabId?: string;
	segmentId?: string;
}

export interface Range {
	startIndex: number;
	endIndex: number;
	tabId?: string;
	segmentId?: string;
}

/** Where an insertion goes, as the field of the request that says so. */
export type Place = { location: Location } | { endOfSegmentLocation: { tabId?: string; segmentId?: string } };

export const points = (magnitude: number) => ({ magnitude, unit: "PT" });

export function rgb(hex: string) {
	const channel = (at: number) => Number.parseInt(hex.slice(at, at + 2), 16) / 255;
	return { color: { rgbColor: { red: channel(1), green: channel(3), blue: channel(5) } } };
}

export const NAMED_STYLES = [
	"NORMAL_TEXT",
	"TITLE",
	"SUBTITLE",
	"HEADING_1",
	"HEADING_2",
	"HEADING_3",
	"HEADING_4",
	"HEADING_5",
	"HEADING_6",
] as const;

export const BULLET_PRESETS = [
	"BULLET_DISC_CIRCLE_SQUARE",
	"BULLET_DIAMONDX_ARROW3D_SQUARE",
	"BULLET_CHECKBOX",
	"BULLET_ARROW_DIAMOND_DISC",
	"BULLET_STAR_CIRCLE_SQUARE",
	"BULLET_ARROW3D_CIRCLE_SQUARE",
	"BULLET_LEFTTRIANGLE_DIAMOND_DISC",
	"BULLET_DIAMONDX_HOLLOWDIAMOND_SQUARE",
	"BULLET_DIAMOND_CIRCLE_SQUARE",
	"NUMBERED_DECIMAL_ALPHA_ROMAN",
	"NUMBERED_DECIMAL_ALPHA_ROMAN_PARENS",
	"NUMBERED_DECIMAL_NESTED",
	"NUMBERED_UPPERALPHA_ALPHA_ROMAN",
	"NUMBERED_UPPERROMAN_UPPERALPHA_DECIMAL",
	"NUMBERED_ZERODECIMAL_ALPHA_ROMAN",
] as const;

export const BORDER_EDGES = {
	top: "borderTop",
	bottom: "borderBottom",
	left: "borderLeft",
	right: "borderRight",
	between: "borderBetween",
} as const;

/** The paragraph formatting one call may set. Whatever is left out stays as it is. */
export interface ParagraphStyleChange {
	namedStyle?: (typeof NAMED_STYLES)[number];
	alignment?: "START" | "CENTER" | "END" | "JUSTIFIED";
	/** A multiple of single spacing: 1 is single, 2 is double. */
	lineSpacing?: number;
	/** Points, each. */
	indentFirstLine?: number;
	indentStart?: number;
	indentEnd?: number;
	spaceAbove?: number;
	spaceBelow?: number;
	direction?: "LEFT_TO_RIGHT" | "RIGHT_TO_LEFT";
	keepLinesTogether?: boolean;
	keepWithNext?: boolean;
	avoidWidowAndOrphan?: boolean;
	pageBreakBefore?: boolean;
	spacingMode?: "NEVER_COLLAPSE" | "COLLAPSE_LISTS";
	/** `#RRGGBB`. */
	shadingColor?: string;
	border?: {
		/** Which edges. Without it, the four outer ones. */
		edges?: (keyof typeof BORDER_EDGES)[];
		color?: string;
		width?: number;
		padding?: number;
		dash?: "SOLID" | "DOT" | "DASH";
	};
}

/** The `paragraphStyle` and field mask of an updateParagraphStyle. */
export function paragraphStyleOf(change: ParagraphStyleChange): {
	paragraphStyle: Record<string, unknown>;
	fields: string[];
} {
	const paragraphStyle: Record<string, unknown> = {};
	const fields: string[] = [];
	const set = (field: string, value: unknown) => {
		if (value === undefined) return;
		paragraphStyle[field] = value;
		fields.push(field);
	};
	const dimension = (value: number | undefined) => (value === undefined ? undefined : points(value));
	set("namedStyleType", change.namedStyle);
	set("alignment", change.alignment);
	// Docs counts line spacing as a percentage of single spacing.
	set("lineSpacing", change.lineSpacing === undefined ? undefined : change.lineSpacing * 100);
	set("indentFirstLine", dimension(change.indentFirstLine));
	set("indentStart", dimension(change.indentStart));
	set("indentEnd", dimension(change.indentEnd));
	set("spaceAbove", dimension(change.spaceAbove));
	set("spaceBelow", dimension(change.spaceBelow));
	set("direction", change.direction);
	set("keepLinesTogether", change.keepLinesTogether);
	set("keepWithNext", change.keepWithNext);
	set("avoidWidowAndOrphan", change.avoidWidowAndOrphan);
	set("pageBreakBefore", change.pageBreakBefore);
	set("spacingMode", change.spacingMode);
	set("shading", change.shadingColor === undefined ? undefined : { backgroundColor: rgb(change.shadingColor) });
	if (change.border) {
		// Docs takes a paragraph border only whole: colour, width, padding and dash style together.
		const border = {
			color: rgb(change.border.color ?? "#000000"),
			width: points(change.border.width ?? 1),
			padding: points(change.border.padding ?? 4),
			dashStyle: change.border.dash ?? "SOLID",
		};
		const edges = change.border.edges ?? (["top", "bottom", "left", "right"] as const);
		for (const edge of new Set(edges)) set(BORDER_EDGES[edge], { ...border });
	}
	return { paragraphStyle, fields };
}

export type ListChange =
	| { remove: true }
	| { preset: (typeof BULLET_PRESETS)[number]; nestingLevel: number; paragraphStarts?: number[] };

/**
 * The requests that make a range's paragraphs a list, or take them out of one.
 * Docs has no field for a list item's nesting level: it reads the level from
 * the tab characters in front of each paragraph when the bullets are created,
 * and removes them. So for a level above 0 a tab per level goes in before each
 * paragraph first, and the range is widened by what was inserted inside it.
 */
export function listRequests(range: Range, change: ListChange): DocsRequest[] {
	if ("remove" in change) return [{ deleteParagraphBullets: { range } }];
	const requests: DocsRequest[] = [];
	let { startIndex, endIndex } = range;
	if (change.nestingLevel > 0) {
		const starts = [...new Set(change.paragraphStarts ?? [range.startIndex])].sort((a, b) => a - b);
		let inserted = 0;
		for (const start of starts) {
			const location: Location = { index: start + inserted };
			if (range.tabId !== undefined) location.tabId = range.tabId;
			if (range.segmentId !== undefined) location.segmentId = range.segmentId;
			requests.push({ insertText: { text: "\t".repeat(change.nestingLevel), location } });
			inserted += change.nestingLevel;
		}
		startIndex += starts.filter((start) => start < range.startIndex).length * change.nestingLevel;
		endIndex += starts.filter((start) => start < range.endIndex).length * change.nestingLevel;
	}
	requests.push({ createParagraphBullets: { range: { ...range, startIndex, endIndex }, bulletPreset: change.preset } });
	return requests;
}

function tableStart(index: number, tabId?: string, segmentId?: string): Location {
	const location: Location = { index };
	if (tabId !== undefined) location.tabId = tabId;
	if (segmentId !== undefined) location.segmentId = segmentId;
	return location;
}

/** A change to a table's shape. Rows and columns count from 1, as docs_read_structure lists them. */
export type TableChange =
	| { op: "insert_row"; row: number; after: boolean }
	| { op: "insert_column"; column: number; after: boolean }
	| { op: "delete_row"; row: number }
	| { op: "delete_column"; column: number }
	| { op: "merge_cells" | "unmerge_cells"; row: number; column: number; rowSpan: number; columnSpan: number }
	| { op: "pin_header_rows"; count: number };

/** The one request a table change is. Google counts rows and columns from 0. */
export function tableRequest(start: number, change: TableChange, tabId?: string, segmentId?: string): DocsRequest {
	const tableStartLocation = tableStart(start, tabId, segmentId);
	const cellAt = (row: number, column: number) => ({
		tableStartLocation,
		rowIndex: row - 1,
		columnIndex: column - 1,
	});
	switch (change.op) {
		case "insert_row":
			return { insertTableRow: { tableCellLocation: cellAt(change.row, 1), insertBelow: change.after } };
		case "insert_column":
			return { insertTableColumn: { tableCellLocation: cellAt(1, change.column), insertRight: change.after } };
		case "delete_row":
			return { deleteTableRow: { tableCellLocation: cellAt(change.row, 1) } };
		case "delete_column":
			return { deleteTableColumn: { tableCellLocation: cellAt(1, change.column) } };
		case "merge_cells":
		case "unmerge_cells": {
			const tableRange = {
				tableCellLocation: cellAt(change.row, change.column),
				rowSpan: change.rowSpan,
				columnSpan: change.columnSpan,
			};
			return change.op === "merge_cells" ? { mergeTableCells: { tableRange } } : { unmergeTableCells: { tableRange } };
		}
		case "pin_header_rows":
			return { pinTableHeaderRows: { tableStartLocation, pinnedHeaderRowsCount: change.count } };
	}
}
