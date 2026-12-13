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
	/** The tab's headers, footers and footnotes: each its own index space, starting at 0. */
	segments: DocSegment[];
	/** The ids the tab's document style, or its first section, names for each kind of header and footer. */
	headerFooterIds: Record<string, string>;
	namedRanges: NamedRange[];
}

/** A header, a footer or a footnote: content outside the body, addressed by its own id. */
export interface DocSegment {
	id: string;
	kind: "header" | "footer" | "footnote";
	content: Json[];
}

export interface NamedRange {
	id: string;
	name: string;
	ranges: { start: number; end: number; segmentId?: string }[];
}

/** The document-style fields that name a header or footer, by the kind and type a caller asks for. */
export const HEADER_FOOTER_FIELDS = {
	header: { DEFAULT: "defaultHeaderId", FIRST_PAGE: "firstPageHeaderId", EVEN_PAGE: "evenPageHeaderId" },
	footer: { DEFAULT: "defaultFooterId", FIRST_PAGE: "firstPageFooterId", EVEN_PAGE: "evenPageFooterId" },
} as const;
const STYLE_ID_FIELDS = [...Object.values(HEADER_FOOTER_FIELDS.header), ...Object.values(HEADER_FOOTER_FIELDS.footer)];

function segmentsOf(holder: Json): DocSegment[] {
	const out: DocSegment[] = [];
	for (const [field, kind] of [
		["headers", "header"],
		["footers", "footer"],
		["footnotes", "footnote"],
	] as const) {
		const map = holder?.[field];
		if (typeof map !== "object" || map === null) continue;
		for (const [id, segment] of Object.entries(map as Record<string, Json>)) {
			out.push({ id, kind, content: Array.isArray(segment?.content) ? segment.content : [] });
		}
	}
	return out;
}

/**
 * The header and footer ids in force for a tab: its first section's own, and
 * where that names none, the document style's. A section style overrides the
 * document style for the first section (the reference's
 * _resolve_section_id_from_styles).
 */
function headerFooterIdsOf(holder: Json): Record<string, string> {
	const content = holder?.body?.content;
	const first = (Array.isArray(content) ? content : []).find((element: Json) => element?.sectionBreak);
	const out: Record<string, string> = {};
	for (const field of STYLE_ID_FIELDS) {
		const id = str(first?.sectionBreak?.sectionStyle?.[field]) ?? str(holder?.documentStyle?.[field]);
		if (id) out[field] = id;
	}
	return out;
}

function namedRangesOf(holder: Json): NamedRange[] {
	const map = holder?.namedRanges;
	if (typeof map !== "object" || map === null) return [];
	return Object.values(map as Record<string, Json>).flatMap((group) =>
		(Array.isArray(group?.namedRanges) ? group.namedRanges : []).map((range: Json) => ({
			id: str(range?.namedRangeId) ?? "",
			name: str(range?.name) ?? "",
			ranges: (Array.isArray(range?.ranges) ? range.ranges : []).map((part: Json) => ({
				start: int(part?.startIndex),
				end: int(part?.endIndex),
				segmentId: str(part?.segmentId) || undefined,
			})),
		})),
	);
}

const outsideBody = (holder: Json) => ({
	segments: segmentsOf(holder),
	headerFooterIds: headerFooterIdsOf(holder),
	namedRanges: namedRangesOf(holder),
});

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
				...outsideBody(tab?.documentTab),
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
	return Array.isArray(content) ? [{ id: "", title: "", depth: 0, content, ...outsideBody(document) }] : [];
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

/** One cell of a table, with where its text sits. Rows and columns count from 1, as the listing shows them. */
export interface DocCell {
	row: number;
	column: number;
	start: number;
	end: number;
	/** The first index inside the cell that text can be inserted at: the start of its first paragraph. */
	insertAt: number;
	/** The index of the cell's final line break, which Docs keeps. Text appended to the cell goes in before it. */
	lastBreak: number;
	/** The cell's text, index-aligned from `insertAt`, final line break included. Undefined when it holds more than paragraphs. */
	text?: string;
}

export interface DocTable {
	start: number;
	end: number;
	rows: number;
	columns: number;
	cells: DocCell[][];
}

/**
 * The tables that sit directly in one content list (a body's, a header's), in
 * document order, which is how a table is numbered. A table inside another
 * table's cell isn't counted, as in the reference's find_tables.
 */
export function listTables(content: Json[]): DocTable[] {
	const tables: DocTable[] = [];
	for (const element of content) {
		if (!element?.table) continue;
		const rows: Json[] = Array.isArray(element.table.tableRows) ? element.table.tableRows : [];
		const cells = rows.map((row, rowIndex) =>
			(Array.isArray(row?.tableCells) ? (row.tableCells as Json[]) : []).map((cell, columnIndex): DocCell => {
				const inner: Json[] = Array.isArray(cell?.content) ? cell.content : [];
				const plain = inner.length > 0 && inner.every((part) => part?.paragraph);
				const start = int(cell?.startIndex);
				const end = int(cell?.endIndex);
				return {
					row: rowIndex + 1,
					column: columnIndex + 1,
					start,
					end,
					insertAt: inner.length > 0 ? int(inner[0]?.startIndex) : start + 1,
					lastBreak: end - 1,
					text: plain
						? inner
								.flatMap((part) => alignedParts(part.paragraph))
								.map((part) => part.text)
								.join("")
						: undefined,
				};
			}),
		);
		tables.push({
			start: int(element.startIndex),
			end: int(element.endIndex),
			rows: rows.length,
			columns: Math.max(0, ...cells.map((row) => row.length)),
			cells,
		});
	}
	return tables;
}

const HEADING = /^HEADING_([1-6])$/;

function headingLevel(element: Json): number | undefined {
	const match = HEADING.exec(str(element?.paragraph?.paragraphStyle?.namedStyleType) ?? "");
	return match ? Number(match[1]) : undefined;
}

function paragraphText(element: Json): string {
	return alignedParts(element?.paragraph)
		.map((part) => part.text)
		.join("");
}

/** How a heading is compared: its text without the surrounding white space, case ignored. */
const headingKey = (value: string) => value.trim().toLowerCase();

export interface HeadingSection {
	/** The heading paragraph's own range. */
	headingStart: number;
	headingEnd: number;
	level: number;
	/** Where the section's content starts: the index just past the heading paragraph. */
	bodyStart: number;
	/**
	 * Where it ends: the start of the next heading of the same or a shallower
	 * level (or of a TITLE), or, when the section runs to the end of the body,
	 * the body's final line break, which Docs keeps.
	 */
	sectionEnd: number;
	/** The section runs to the end of the body. */
	atBodyEnd: boolean;
	/** The element straight after the heading is a paragraph, so the index after the heading is inside one. */
	paragraphFollows: boolean;
	/** The last paragraph of the heading and its section. */
	lastParagraph: { start: number; end: number; inList: boolean };
	/** Footnote references inside the section's content. Replacing it would orphan their footnotes. */
	footnoteReferences: number;
}

export type HeadingMatch =
	| { found: HeadingSection }
	/** No heading matched: the headings the body has, for the refusal. */
	| { none: string[] }
	/** More than one did: where each starts. */
	| { many: number[] };

/**
 * The one heading of a body whose text is `heading`, and the section under it.
 * Only the body's own HEADING_1 to HEADING_6 paragraphs count: a heading
 * inside a table, a header or a footnote isn't addressable this way. Follows
 * the reference's find_heading_section (gdocs/docs_structure.py).
 */
export function findHeadingSection(content: Json[], heading: string, level?: number): HeadingMatch {
	const wanted = headingKey(heading);
	const headings = content.flatMap((element, position) => {
		const found = headingLevel(element);
		return found === undefined ? [] : [{ position, level: found, text: paragraphText(element).trim() }];
	});
	const matches = headings.filter(
		(candidate) => headingKey(candidate.text) === wanted && (level === undefined || candidate.level === level),
	);
	if (matches.length === 0) return { none: headings.map((candidate) => candidate.text).filter(Boolean) };
	if (matches.length > 1) return { many: matches.map((match) => int(content[match.position]?.startIndex)) };
	const [match] = matches;
	let stop = content.length;
	for (let position = match.position + 1; position < content.length; position++) {
		const next = headingLevel(content[position]);
		const title = str(content[position]?.paragraph?.paragraphStyle?.namedStyleType) === "TITLE";
		if (title || (next !== undefined && next <= match.level)) {
			stop = position;
			break;
		}
	}
	const own = content.slice(match.position, stop).filter((element) => element?.paragraph);
	const last = own[own.length - 1];
	const atBodyEnd = stop === content.length;
	const bodyStart = int(content[match.position]?.endIndex);
	const sectionEnd = atBodyEnd ? int(last?.endIndex) - 1 : int(content[stop]?.startIndex);
	let footnoteReferences = 0;
	for (const element of content.slice(match.position + 1, stop)) {
		for (const run of Array.isArray(element?.paragraph?.elements) ? element.paragraph.elements : []) {
			if (run?.footnoteReference && int(run.startIndex) >= bodyStart && int(run.startIndex) < sectionEnd) {
				footnoteReferences++;
			}
		}
	}
	return {
		found: {
			headingStart: int(content[match.position]?.startIndex),
			headingEnd: bodyStart,
			level: match.level,
			bodyStart,
			sectionEnd,
			atBodyEnd,
			paragraphFollows: Boolean(content[match.position + 1]?.paragraph),
			lastParagraph: {
				start: int(last?.startIndex),
				end: int(last?.endIndex),
				inList: Boolean(last?.paragraph?.bullet),
			},
			footnoteReferences,
		},
	};
}

/** The elements of a body from one heading to the end of its section, for reading that section alone. */
export function sliceHeadingSection(content: Json[], section: HeadingSection): Json[] {
	return content.filter((element) => {
		const start = int(element?.startIndex);
		return start >= section.headingStart && start < (section.atBodyEnd ? section.sectionEnd + 1 : section.sectionEnd);
	});
}

/** The start index of every paragraph of a content list that overlaps a range, cells included. */
export function paragraphStartsIn(content: Json[], start: number, end: number): number[] {
	return editableParagraphs(content)
		.filter((paragraph) => paragraph.end > start && paragraph.start < end)
		.map((paragraph) => paragraph.start);
}

/** The paragraph an index is inside, table cells included: where it starts and ends, and whether it is a list item. */
export function paragraphAround(
	content: Json[],
	index: number,
): { start: number; end: number; inList: boolean } | undefined {
	for (const element of content) {
		const start = int(element?.startIndex);
		const end = int(element?.endIndex);
		if (index < start || index >= end) continue;
		if (element?.paragraph) return { start, end, inList: Boolean(element.paragraph.bullet) };
		for (const row of Array.isArray(element?.table?.tableRows) ? element.table.tableRows : []) {
			for (const cell of Array.isArray(row?.tableCells) ? row.tableCells : []) {
				const found = paragraphAround(Array.isArray(cell?.content) ? cell.content : [], index);
				if (found) return found;
			}
		}
	}
	return undefined;
}

/** The table that starts at `start`, wherever it sits: in the content itself or inside a cell of another table. */
export function findTableAt(content: Json[], start: number): DocTable | undefined {
	// A stack, not recursion: a document decides how deep its tables nest.
	const pending: Json[][] = [content];
	while (pending.length > 0) {
		const list = pending.pop() as Json[];
		const found = listTables(list).find((table) => table.start === start);
		if (found) return found;
		for (const element of list) {
			for (const row of Array.isArray(element?.table?.tableRows) ? element.table.tableRows : []) {
				for (const cell of Array.isArray(row?.tableCells) ? row.tableCells : []) {
					if (Array.isArray(cell?.content)) pending.push(cell.content);
				}
			}
		}
	}
	return undefined;
}
