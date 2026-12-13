// What the Docs tools share: how a result names a document, a tab and a piece
// of document text, how a refusal and an edit are reported, and how a tool's
// arguments name a position or a range. Used by src/docs-tools.ts and
// src/docs-depth-tools.ts.
//
// Titles and document text come from the document, which anyone it is shared
// with may have written: a title is made one line, and document text is shown
// as a JSON string (or, for a whole document, on fenced lines), with the
// characters that hide or reorder text escaped, so neither can forge a line of
// a result.

import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isRefusal, type Refusal } from "./api-shapes.js";
import {
	documentLink,
	type Edit,
	type EditRefusal,
	type EditResult,
	isUnconfirmed,
	type Position,
	type RangeTarget,
	TEXT_MAX,
} from "./docs.js";
import { isDriveId } from "./drive.js";
import { isDeclined } from "./drive-files.js";
import { sanitizeOneLine } from "./mail-text.js";
import { errorResult, textResult } from "./tool-frame.js";

export const TITLE_SHOWN = 300;
export const ID_SHOWN = 200;
export const NOT_REPORTED = "not reported by Google";

export const CHECK_EDIT =
	"Check before retrying: read the document with docs_read_structure. Repeating the edit blind could apply it twice.";

export const shown = (value: string | undefined, max: number) =>
	(value === undefined ? "" : sanitizeOneLine(value, max)) || NOT_REPORTED;

// Characters that could break a line, hide, or reorder what is shown: C1
// controls, soft hyphen, zero-width and bidi controls, the line and paragraph
// separators, and the placeholder for a non-text element (so it is visible).
// JSON.stringify has already escaped the C0 controls, quotes and backslashes.
// biome-ignore lint/suspicious/noMisleadingCharacterClass: the combining grapheme joiner is one of the invisible characters to escape
const HIDDEN = /[\u007f-\u009f\u00ad\u034f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufffc]/g;

const escaped = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

/**
 * Document text as a JSON string on one line. It decodes to exactly the text
 * in the document, one character per index, so an offset counted in it is an
 * offset in the document.
 */
export function shownText(value: string): string {
	return JSON.stringify(value).replace(HIDDEN, escaped);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this escapes
const CONTROLS = /[\u0000-\u0008\u000b-\u001f]/g;

/** Many lines of document text with what hides, reorders or isn't printable escaped. Line feeds and tabs stay. */
export function visibleText(value: string): string {
	return value.replace(CONTROLS, escaped).replace(HIDDEN, escaped);
}

export function tabName(tab: { id: string; title: string }): string {
	const title = `"${sanitizeOneLine(tab.title, TITLE_SHOWN)}"`;
	return tab.id ? `${title} [tab id ${sanitizeOneLine(tab.id, ID_SHOWN)}]` : `${title} (no tab id)`;
}

/** A refusal as a tool error. `unchanged` is what stayed as it was: "nothing was changed", "no document was created". */
export function refusalResult(
	refusal: EditRefusal | Refusal,
	documentId: string,
	email: string,
	unchanged = "nothing was changed",
	ownRead = false,
): CallToolResult {
	const said = sanitizeOneLine(refusal.detail ?? "", 300) || "it gave no reason";
	if (refusal.refused === "not_found") return errorResult(`No document with id ${documentId} is visible to ${email}.`);
	// A read Google denied outright: the document isn't shared with this account.
	if ("unseen" in refusal && refusal.unseen) {
		return errorResult(`No document with id ${documentId} is visible to ${email}. Google said: ${said}`);
	}
	const revision = "revision" in refusal ? refusal.revision : undefined;
	// Google guarantees a revision id for a day and for the account it was returned to, and says an id can
	// change for reasons of its own. So a mismatch is reported as a mismatch, not as proof of an edit.
	if (revision === "changed") {
		return errorResult(
			ownRead
				? `Document ${documentId} in ${email} was no longer at the revision gmux had just read when the edit reached it (most often because someone edited it in between), so the edit was refused and ${unchanged}. Call again to work from the document as it is now. Google said: ${said}`
				: `Document ${documentId} in ${email} is no longer at the revision that was read: its revision id doesn't match, so the edit was refused and ${unchanged}. Read it again with docs_read_structure and use the new indices and revision id. (Most often the document was edited since. A revision id also stops matching after about a day, when it was read through another account, or when Google reissues ids.) Google said: ${said}`,
		);
	}
	if (revision === "same") {
		return errorResult(
			`Google rejected this edit to document ${documentId} for ${email}, and ${unchanged}. The document hasn't changed since it was read, so it is the request Google won't take: an index that isn't inside a paragraph, a range that cuts into a table or takes a line break Docs keeps, half of a surrogate pair, or a tab id the document doesn't have. Google said: ${said}`,
		);
	}
	if (revision === "unknown") {
		return errorResult(
			`Google rejected this edit to document ${documentId} for ${email}, and ${unchanged}. Whether the document changed since it was read couldn't be checked: read it again with docs_read_structure before retrying. Google said: ${said}`,
		);
	}
	return errorResult(`Docs refused this for ${email}, and ${unchanged}. Google said: ${said}`);
}

export function tabLine(edit: Pick<Edit, "tab" | "tabId">, everyTab = false): string {
	if (edit.tab) return `Tab: ${tabName(edit.tab)}`;
	if (edit.tabId !== undefined) return `Tab: [tab id ${sanitizeOneLine(edit.tabId, ID_SHOWN)}]`;
	return everyTab ? "Tabs: every tab (no tab_id was given)" : "Tab: the first tab (no tab_id was given)";
}

const segmentLines = (edit: Edit) =>
	edit.segmentId === undefined
		? []
		: [`In: the header, footer or footnote with id ${sanitizeOneLine(edit.segmentId, ID_SHOWN)}`];

/** The result of one edit tool: a refusal or gmux's own reason as an error, otherwise what Google returned. */
export function editResult(
	result: EditResult,
	documentId: string,
	email: string,
	describe: (edit: Edit) => { heading: string; lines: string[]; everyTab?: boolean; noTab?: boolean },
	ownRead: boolean,
): CallToolResult {
	if (isRefusal(result)) return refusalResult(result, documentId, email, "nothing was changed", ownRead);
	if (isDeclined(result)) return errorResult(`${result.declined} Nothing was changed in ${email}.`);
	const { heading, lines, everyTab, noTab } = describe(result);
	// An edit that isn't aimed at a tab (a new tab, a caller's own batch) has no tab to name.
	const tab = noTab ? [] : [tabLine(result, everyTab)];
	const link = `Link: ${documentLink(documentId)}`;
	if (isUnconfirmed(result.outcome) && result.outcome.unconfirmed === "no_answer") {
		return errorResult(
			[
				`The edit to document ${documentId} in ${email} went out, but Google didn't answer, or answered with a server error. The edit may or may not have happened. ${CHECK_EDIT}`,
				...tab,
				...segmentLines(result),
				link,
			].join("\n"),
		);
	}
	if (isUnconfirmed(result.outcome)) {
		return textResult([
			`Google accepted this edit to document ${documentId} in ${email}, but its answer couldn't be read, so the document's new revision isn't known. The edit probably happened. ${CHECK_EDIT}`,
			...tab,
			...segmentLines(result),
			link,
		]);
	}
	return textResult([
		heading,
		`Document id: ${shown(result.outcome.documentId, ID_SHOWN)}`,
		...tab,
		...segmentLines(result),
		...lines,
		`Revision id now: ${shown(result.outcome.revisionId, 1000)}`,
		link,
	]);
}

export interface PositionArgs {
	tab_id?: string;
	segment_id?: string;
	index?: number;
	revision_id?: string;
	anchor_text?: string;
	anchor_side?: "before" | "after";
	heading?: string;
	heading_level?: number;
	heading_side?: "before" | "after";
	at_end?: boolean;
}

const BODY_INDEX_ZERO =
	"Index 0 of a body is its opening section break, not a place text can go: the first paragraph starts at index 1. (Index 0 is a real position only inside a header, footer or footnote, with `segment_id`.)";

const ONE_PLACE = "Give one of `anchor_text`, `heading`, or `index` with `revision_id`, not more than one.";

/**
 * The one position the arguments name, or what is wrong with them. `endHint`
 * is what the refusal for no position at all says about the end of the
 * document: tools that take `at_end` say so, the others name docs_append_text.
 */
export function positionOf(
	args: PositionArgs,
	endHint = "To add at the end of the document use docs_append_text.",
): Position | string {
	const scope = { tabId: args.tab_id, segmentId: args.segment_id };
	const indexed = args.index !== undefined || args.revision_id !== undefined;
	if (args.at_end) {
		if (indexed || args.anchor_text !== undefined || args.heading !== undefined) {
			return "`at_end` names the place on its own: leave out `anchor_text`, `heading`, `index` and `revision_id`.";
		}
		return { by: "end", ...scope };
	}
	if (args.anchor_text !== undefined) {
		if (indexed && args.heading === undefined)
			return "Give either `anchor_text`, or `index` with `revision_id`, not both.";
		if (indexed || args.heading !== undefined) return ONE_PLACE;
		return { by: "anchor", anchor: args.anchor_text, side: args.anchor_side ?? "after", ...scope };
	}
	if (args.heading !== undefined) {
		if (indexed) return ONE_PLACE;
		if (args.segment_id !== undefined) return "A `heading` is looked for in a tab's body only: leave out `segment_id`.";
		return {
			by: "heading",
			heading: args.heading,
			level: args.heading_level,
			side: args.heading_side ?? "after",
			tabId: args.tab_id,
		};
	}
	if (args.heading_level !== undefined) return "`heading_level` only narrows `heading`: give the heading's text too.";
	if (args.index === undefined) {
		return `Say where: \`anchor_text\`, or \`index\` with the \`revision_id\` from docs_read_structure. ${endHint}`;
	}
	if (args.revision_id === undefined) {
		return "An `index` needs the `revision_id` that docs_read_structure returned with it, so an index from an older state of the document can't land in the wrong place.";
	}
	if (args.index === 0 && args.segment_id === undefined) return BODY_INDEX_ZERO;
	return { by: "index", index: args.index, revisionId: args.revision_id, ...scope };
}

export interface RangeArgs {
	tab_id?: string;
	segment_id?: string;
	start_index?: number;
	end_index?: number;
	revision_id?: string;
	anchor_text?: string;
	heading?: string;
	heading_level?: number;
}

const ONE_RANGE =
	"Give one of `anchor_text`, `heading`, or `start_index` and `end_index` with `revision_id`, not more than one.";

/** The one range the arguments name, or what is wrong with them. */
export function rangeOf(args: RangeArgs): RangeTarget | string {
	const scope = { tabId: args.tab_id, segmentId: args.segment_id };
	const indexed = args.start_index !== undefined || args.end_index !== undefined || args.revision_id !== undefined;
	if (args.anchor_text !== undefined) {
		if (indexed && args.heading === undefined) {
			return "Give either `anchor_text`, or `start_index` and `end_index` with `revision_id`, not both.";
		}
		if (indexed || args.heading !== undefined) return ONE_RANGE;
		return { by: "anchor", anchor: args.anchor_text, ...scope };
	}
	if (args.heading !== undefined) {
		if (indexed) return ONE_RANGE;
		if (args.segment_id !== undefined) return "A `heading` is looked for in a tab's body only: leave out `segment_id`.";
		return { by: "heading", heading: args.heading, level: args.heading_level, tabId: args.tab_id };
	}
	if (args.heading_level !== undefined) return "`heading_level` only narrows `heading`: give the heading's text too.";
	if (args.start_index === undefined || args.end_index === undefined) {
		return "Say which text: `anchor_text` (the exact text), or `start_index` and `end_index` with the `revision_id` from docs_read_structure.";
	}
	if (args.revision_id === undefined) {
		return "Indices need the `revision_id` that docs_read_structure returned with them, so a range from an older state of the document can't land in the wrong place.";
	}
	if (args.end_index <= args.start_index) {
		return `\`end_index\` (${args.end_index}) must be greater than \`start_index\` (${args.start_index}): it is one past the last index of the range.`;
	}
	if (args.start_index === 0 && args.segment_id === undefined) return BODY_INDEX_ZERO;
	return { by: "index", start: args.start_index, end: args.end_index, revisionId: args.revision_id, ...scope };
}

// The argument schemas the Docs tools share.

export const ACCOUNT = z.string().describe("The connected account (its email or its label) to act in. Exactly one.");
export const DOCUMENT_ID = z
	.string()
	.regex(/^[A-Za-z0-9_-]{1,200}$/)
	// Never a real id, and as a path segment it would spell another endpoint the guard refuses.
	.refine(isDriveId, "not a document id")
	.describe("The Google Doc's id: its Drive file id, as drive_search reports it.");
export const TAB_ID = z
	.string()
	.regex(/^[A-Za-z0-9._-]{1,100}$/)
	.optional();
export const EDIT_TAB = TAB_ID.describe(
	"The tab to edit, by the id docs_read_structure lists. Omit for the first tab. An index is only meaningful in the tab it was read from.",
);
export const SEGMENT_ID = z
	.string()
	.regex(/^[A-Za-z0-9._-]{1,100}$/)
	.optional()
	.describe(
		"Edit inside a header, a footer or a footnote instead of the body, by the id docs_read_structure lists for it. Each has its own indices, starting at 0: read them with docs_read_structure and the same `segment_id`.",
	);
// Docs strips these from inserted text without saying so, which would leave the reported range wrong.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
export const UNSTRIPPED = /^[^\u0000-\u0008\u000c-\u001f\ue000-\uf8ff]*$/;
export const UNSTRIPPED_RULE =
	"no control characters other than tab, line feed and vertical tab, and no private-use characters: Docs strips them. Use a line feed alone for a line break, not a carriage return.";
export const TEXT = z.string().min(1).max(TEXT_MAX).regex(UNSTRIPPED, UNSTRIPPED_RULE);
export const REVISION_ID = z
	.string()
	.min(1)
	.max(1000)
	.optional()
	.describe(
		"The revision id docs_read_structure returned with the indices. Needed with indices: Google then applies the edit only if the document is still at that revision.",
	);
export const ANCHOR = z.string().min(1).max(2000).optional();
export const ANCHOR_RULES =
	"The match is exact, code unit for code unit, with no Unicode normalisation: case and punctuation must match, and it can match the base letter of a letter followed by a combining mark. Text someone has suggested inserting or deleting counts as present.";
export const INDEX = z.number().int().min(1).max(2_000_000_000);
/** An index inside a header, footer or footnote can be 0. */
export const SEGMENT_INDEX = z.number().int().min(0).max(2_000_000_000);
export const COLOR = z.string().regex(/^#[0-9a-fA-F]{6}$/, "a colour as #RRGGBB");
export const HEADING = z.string().min(1).max(500).optional();
export const HEADING_LEVEL = z
	.number()
	.int()
	.min(1)
	.max(6)
	.optional()
	.describe("With `heading`: only a heading of this level (1 to 6), to tell apart headings with the same text.");
export const HEADING_RULES =
	"The heading's whole text, compared ignoring case and surrounding spaces; it must match exactly one heading (a paragraph styled Heading 1 to 6) in the tab's body.";
export const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

/** The arguments that name a range of existing content, for every tool that takes one. */
export const RANGE_ARGS = {
	start_index: SEGMENT_INDEX.optional().describe("The first index of the range, from docs_read_structure."),
	end_index: SEGMENT_INDEX.optional().describe("One past the last index of the range."),
	revision_id: REVISION_ID,
	anchor_text: ANCHOR.describe(
		`Instead of indices: the exact text, which must occur exactly once in the tab, inside one paragraph. gmux reads the document in the same call and finds it. ${ANCHOR_RULES}`,
	),
	heading: HEADING.describe(
		`Instead of indices or anchor text: everything under this heading, up to the next heading of the same or a higher level (or the end of the body). The heading itself is not part of the range. ${HEADING_RULES} gmux reads the document in the same call to find it.`,
	),
	heading_level: HEADING_LEVEL,
	tab_id: EDIT_TAB,
	segment_id: SEGMENT_ID,
};

export const ADDRESSING =
	"Say which text either with `anchor_text`, the exact text, which must occur exactly once in the tab (gmux reads the document in the same call to find it), or with `start_index` and `end_index` from docs_read_structure together with the `revision_id` it returned. With indices Google applies the edit only if the document is still at that revision: if it has changed the edit is refused, nothing is changed, and the answer says to read it again. `heading` names everything under one heading instead, found the same way as anchor text; `segment_id` aims the edit inside a header, footer or footnote.";

/** The arguments that name one position, for every tool that inserts something. */
export const POSITION_ARGS = {
	index: SEGMENT_INDEX.optional().describe(
		"The index to insert at, from docs_read_structure: it goes in before the character now at this index. Needs `revision_id`.",
	),
	revision_id: REVISION_ID,
	anchor_text: ANCHOR.describe(
		`Instead of an index: existing text to insert beside. It must occur exactly once in the tab, inside one paragraph. ${ANCHOR_RULES}`,
	),
	anchor_side: z
		.enum(["before", "after"])
		.default("after")
		.describe("With `anchor_text`: insert straight `after` it or straight `before` it."),
	heading: HEADING.describe(
		`Instead of an index or anchor text: insert beside this heading. ${HEADING_RULES} gmux reads the document in the same call to find it.`,
	),
	heading_level: HEADING_LEVEL,
	heading_side: z
		.enum(["before", "after"])
		.default("after")
		.describe(
			"With `heading`: `after` inserts at the start of the paragraph that follows the heading, `before` at the start of the heading's own paragraph.",
		),
	tab_id: EDIT_TAB,
	segment_id: SEGMENT_ID,
};

export const AT_END = z
	.boolean()
	.optional()
	.describe(
		"Instead of an index, anchor text or heading: put it at the end of the body (or of the header, footer or footnote `segment_id` names), where Google places it itself. No read and no revision id are needed.",
	);

export const POSITIONING =
	"Say where with one of: `anchor_text`, existing text that occurs exactly once in the tab (gmux reads the document in the same call to find it); `heading`, the text of one heading; `index` from docs_read_structure together with the `revision_id` it returned; or `at_end`. With an index Google applies the edit only if the document is still at that revision; otherwise it is refused, nothing is changed, and the answer says to read it again.";
