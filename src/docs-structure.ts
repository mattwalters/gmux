// A Docs API document as the positions an edit needs: its tabs, each
// structural element with the index range it occupies, and where a piece of
// text sits. Pure: no I/O, no Google calls. src/docs.ts fetches the document
// and builds the edit; src/docs-tools.ts renders what is listed here.
//
// Docs indices count UTF-16 code units, which is what a JavaScript string's
// own length and offsets count, so no conversion happens anywhere in here.
//
// Attribution: the index-aligned paragraph text (a non-text element shown as
// one placeholder per index it occupies, so it can't shift what follows), the
// element listing and the rule that an anchor must match exactly once follow
// taylorwilsdon/google_workspace_mcp (MIT licence: gdocs/docs_structure.py,
// gdocs/docs_helpers.py and gdocs/docs_anchors.py). Reimplemented here; no
// code was copied.

// biome-ignore lint/suspicious/noExplicitAny: the Docs API document is an untyped JSON tree, read defensively
type Json = any;

/** Stands for one index occupied by something that isn't text: an image, a footnote reference, a break, a chip. */
export const OBJECT_PLACEHOLDER = "\ufffc";

export interface DocTab {
	/** Empty for a response without tabs, whose body is the document's only one. */
	id: string;
	title: string;
	/** 0 for a top-level tab, 1 for a tab inside it, and so on. */
	depth: number;
	/** The id of the tab this one sits inside. */
	parentId?: string;
	/** The tab's body content, or undefined when Google returned none for it. */
	content?: Json[];
}

const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const int = (value: unknown) => (typeof value === "number" && Number.isInteger(value) ? value : 0);

function flattenTabs(tabs: Json[], depth: number, parentId?: string): DocTab[] {
	return tabs.flatMap((tab) => {
		const id = str(tab?.tabProperties?.tabId) ?? "";
		const content = tab?.documentTab?.body?.content;
		return [
			{
				id,
				title: str(tab?.tabProperties?.title) ?? "",
				depth,
				parentId,
				content: Array.isArray(content) ? content : undefined,
			},
			...flattenTabs(Array.isArray(tab?.childTabs) ? tab.childTabs : [], depth + 1, id),
		];
	});
}

/**
 * Every tab of a `documents.get` response, depth first, which is the order
 * Docs shows them in. A response without `tabs` (one not asked for with
 * includeTabsContent) is its top-level body as a single tab with no id; one
 * with neither is no tabs at all.
 */
export function listTabs(document: Json): DocTab[] {
	if (Array.isArray(document?.tabs)) return flattenTabs(document.tabs, 0);
	const content = document?.body?.content;
	return Array.isArray(content) ? [{ id: "", title: "", depth: 0, content }] : [];
}

/** A paragraph's text, one character per index: a text run as it is, anything else as placeholders for its span. */
function alignedParts(paragraph: Json): { start: number; text: string }[] {
	const elements: Json[] = Array.isArray(paragraph?.elements) ? paragraph.elements : [];
	return elements.map((element) => {
		const content = element?.textRun?.content;
		const span = int(element?.endIndex) - int(element?.startIndex);
		return {
			start: int(element?.startIndex),
			text: typeof content === "string" ? content : OBJECT_PLACEHOLDER.repeat(Math.max(span, 0)),
		};
	});
}

function hasSuggestions(paragraph: Json): boolean {
	const elements: Json[] = Array.isArray(paragraph?.elements) ? paragraph.elements : [];
	return elements.some((element) => {
		const run = element?.textRun;
		const some = (ids: unknown) => Array.isArray(ids) && ids.length > 0;
		return some(run?.suggestedInsertionIds) || some(run?.suggestedDeletionIds);
	});
}

export interface DocElement {
	kind: "paragraph" | "table" | "cell" | "section_break" | "table_of_contents" | "other";
	start: number;
	end: number;
	/** 0 for the body's own elements; one more for each table cell or table of contents it is inside. */
	depth: number;
	/** A paragraph's named style, such as HEADING_1 or NORMAL_TEXT, when Google gave one. */
	style?: string;
	/** A list item's nesting level, 0 for the outermost. Undefined for a paragraph that isn't in a list. */
	listLevel?: number;
	/** A paragraph's index-aligned text, its final line break included. */
	text?: string;
	/** A paragraph holding text someone suggested inserting or deleting. Both occupy indices. */
	suggested?: boolean;
	/** A table's size, or a cell's place in its table, counted from 1. */
	rows?: number;
	columns?: number;
	row?: number;
	column?: number;
}

/**
 * The structural elements of one content list (a body's, a table cell's), in
 * document order, with what is inside a table or a table of contents listed
 * after it one level deeper.
 */
export function listElements(content: Json[], depth = 0): DocElement[] {
	const out: DocElement[] = [];
	for (const element of content) {
		const at = { start: int(element?.startIndex), end: int(element?.endIndex), depth };
		if (element?.paragraph) {
			const paragraph = element.paragraph;
			const level = paragraph.bullet ? int(paragraph.bullet.nestingLevel) : undefined;
			out.push({
				kind: "paragraph",
				...at,
				style: str(paragraph.paragraphStyle?.namedStyleType),
				listLevel: level,
				text: alignedParts(paragraph)
					.map((part) => part.text)
					.join(""),
				suggested: hasSuggestions(paragraph),
			});
		} else if (element?.table) {
			const rows: Json[] = Array.isArray(element.table.tableRows) ? element.table.tableRows : [];
			const cellsOf = (row: Json): Json[] => (Array.isArray(row?.tableCells) ? row.tableCells : []);
			out.push({
				kind: "table",
				...at,
				rows: rows.length,
				columns: Math.max(0, ...rows.map((row) => cellsOf(row).length)),
			});
			rows.forEach((row, rowIndex) => {
				cellsOf(row).forEach((cell, columnIndex) => {
					out.push({
						kind: "cell",
						start: int(cell?.startIndex),
						end: int(cell?.endIndex),
						depth: depth + 1,
						row: rowIndex + 1,
						column: columnIndex + 1,
					});
					out.push(...listElements(Array.isArray(cell?.content) ? cell.content : [], depth + 2));
				});
			});
		} else if (element?.tableOfContents) {
			out.push({ kind: "table_of_contents", ...at });
			const inner = element.tableOfContents.content;
			out.push(...listElements(Array.isArray(inner) ? inner : [], depth + 1));
		} else if (element?.sectionBreak) {
			out.push({ kind: "section_break", ...at });
		} else {
			out.push({ kind: "other", ...at });
		}
	}
	return out;
}

/** The index just past a content list's last element: for a body, one past its final line break. */
export function endOf(content: Json[]): number {
	return content.length === 0 ? 0 : int(content[content.length - 1]?.endIndex);
}

interface EditableParagraph {
	start: number;
	end: number;
	parts: { start: number; text: string }[];
	/** True when the next element of the same content list is a paragraph too. */
	paragraphFollows: boolean;
}

/**
 * Every paragraph text can be edited in: the body's and each table cell's,
 * nested tables included. A table of contents is left out: Docs generates it,
 * and its entries repeat the headings, so they would make a heading's text
 * match twice.
 */
function editableParagraphs(content: Json[]): EditableParagraph[] {
	const out: EditableParagraph[] = [];
	content.forEach((element, position) => {
		if (element?.paragraph) {
			out.push({
				start: int(element.startIndex),
				end: int(element.endIndex),
				parts: alignedParts(element.paragraph),
				paragraphFollows: Boolean(content[position + 1]?.paragraph),
			});
		} else if (element?.table) {
			for (const row of Array.isArray(element.table.tableRows) ? element.table.tableRows : []) {
				for (const cell of Array.isArray(row?.tableCells) ? row.tableCells : []) {
					out.push(...editableParagraphs(Array.isArray(cell?.content) ? cell.content : []));
				}
			}
		}
	});
	return out;
}

export interface AnchorMatch {
	/** The index of the match's first code unit. */
	start: number;
	/** The index just past its last. */
	end: number;
	/** The match runs to the very end of its paragraph, final line break included. */
	reachesParagraphEnd: boolean;
	/**
	 * The paragraph it is in is followed by another paragraph. When false, the
	 * paragraph's final line break is one Docs won't delete (the last of a body
	 * or a table cell, or the one before a table, a table of contents or a
	 * section break), and the index after it isn't inside a paragraph.
	 */
	paragraphFollows: boolean;
}

/**
 * Every place `anchor` occurs in `content`, exactly as given and case
 * sensitive. The search runs one paragraph at a time, so an anchor never
 * matches across a paragraph break, and no match straddles the edge of a
 * table: an edit placed by one can't cut into the table's structure.
 */
export function findAnchor(content: Json[], anchor: string): AnchorMatch[] {
	if (anchor === "") return [];
	const matches: AnchorMatch[] = [];
	for (const paragraph of editableParagraphs(content)) {
		const text = paragraph.parts.map((part) => part.text).join("");
		// An offset into the joined text, as a document index: through the part it
		// falls in, so a part whose text and span disagree can't shift the rest.
		const indexAt = (offset: number): number => {
			let passed = 0;
			for (const part of paragraph.parts) {
				if (offset < passed + part.text.length) return part.start + (offset - passed);
				passed += part.text.length;
			}
			return paragraph.end;
		};
		for (let offset = text.indexOf(anchor); offset !== -1; offset = text.indexOf(anchor, offset + 1)) {
			const last = offset + anchor.length;
			matches.push({
				start: indexAt(offset),
				end: indexAt(last - 1) + 1,
				reachesParagraphEnd: last === text.length,
				paragraphFollows: paragraph.paragraphFollows,
			});
		}
	}
	return matches;
}
