// Markdown -> the Docs API requests that write it into a document at a known
// index. Pure: no I/O, no Google calls. src/docs.ts decides where the index is
// and ties the batch to a revision.
//
// Attribution: the rendering is a port of taylorwilsdon/google_workspace_mcp's
// writer (MIT licence: gdocs/docs_markdown_writer.py): each block is inserted
// as text ending in a line break and then styled over the range it took, a
// cursor carrying the index forward; a heading gets its named style and every
// other block NORMAL_TEXT, so nothing inherits the style of what it was
// inserted after; paragraphs, lists, code and quotes get 12 points of space
// below their last line; code is Courier New; a quote is indented 36 points; a
// table is a real table whose cells are filled last-to-first so no insertion
// moves another's index, with a bold first row; a rule is an empty paragraph,
// because the Docs API has no request that inserts a horizontal rule. The
// table arithmetic (a table inserted at index i starts at i + 1, its first
// cell's text at i + 4, each cell two indices and each row one more) is the
// reference's, learned against the live API.
//
// Where this differs from the reference: the markdown is parsed here (the
// reference uses the markdown-it library; gmux adds no dependency), every
// offset is counted in UTF-16 code units, a nested list keeps its nesting, a
// hard line break is Docs' own soft break rather than a new paragraph, and
// `~~text~~` is struck through.

import { type DocsRequest, type Location, points, type Range } from "./docs-requests.js";

interface StyleSpan {
	start: number;
	end: number;
	textStyle: Record<string, unknown>;
	fields: string;
}

interface Inline {
	text: string;
	styles: StyleSpan[];
}

const CODE_STYLE = { weightedFontFamily: { fontFamily: "Courier New", weight: 400 } };
const SOFT_BREAK = "\u000b";
// What Docs strips from inserted text without saying so (which would leave every later index wrong), and a
// carriage return, which it turns into a paragraph break.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
const STRIPPED = /[\u0000-\u0008\u000c-\u001f\ue000-\uf8ff]/g;
const LINKABLE = /^(https?:\/\/|mailto:)[^\s]+$/i;

/** What a parse couldn't carry over, for the result to say. */
export interface MarkdownNotes {
	/** Links whose target isn't an http, https or mailto URL: their text is kept, unlinked. */
	linksNotApplied: number;
}

class InlineParser {
	constructor(private readonly notes: MarkdownNotes) {}

	/** The index of the `delimiter` that closes one opened just before `from`, or -1. */
	private closer(source: string, from: number, delimiter: string): number {
		const single = delimiter.length === 1;
		for (let at = from; at < source.length; at++) {
			const char = source[at];
			if (char === "\\") {
				at++;
				continue;
			}
			if (char === "`") {
				const end = source.indexOf("`", at + 1);
				if (end !== -1) at = end;
				continue;
			}
			if (!source.startsWith(delimiter, at)) continue;
			// A run of the same character longer than the delimiter belongs to a wider one.
			if (single && (source[at + 1] === delimiter || source[at - 1] === delimiter)) {
				while (source[at + 1] === delimiter) at++;
				continue;
			}
			if (at === from || /\s/.test(source[at - 1])) continue;
			if (delimiter[0] === "_" && /[\p{L}\p{N}]/u.test(source[at + delimiter.length] ?? "")) continue;
			return at;
		}
		return -1;
	}

	private wrap(inner: Inline, textStyle: Record<string, unknown>, fields: string): Inline {
		if (inner.text === "") return inner;
		return { text: inner.text, styles: [...inner.styles, { start: 0, end: inner.text.length, textStyle, fields }] };
	}

	/** `[text](target)` or `![alt](target)` starting at `at` (the `[`): the pieces and where it ends, or undefined. */
	private link(source: string, at: number): { label: string; target: string; end: number } | undefined {
		let depth = 0;
		let close = -1;
		for (let i = at; i < source.length; i++) {
			if (source[i] === "\\") i++;
			else if (source[i] === "[") depth++;
			else if (source[i] === "]" && --depth === 0) {
				close = i;
				break;
			}
		}
		if (close === -1 || source[close + 1] !== "(") return undefined;
		let parens = 0;
		for (let i = close + 1; i < source.length; i++) {
			if (source[i] === "\\") i++;
			else if (source[i] === "(") parens++;
			else if (source[i] === ")" && --parens === 0) {
				// An optional title after the target isn't shown anywhere in a Doc.
				const inside = source.slice(close + 2, i).trim();
				const target = (/^<([^>]*)>/.exec(inside)?.[1] ?? inside.split(/\s+/)[0] ?? "").replace(/\\(.)/g, "$1");
				return { label: source.slice(at + 1, close), target, end: i + 1 };
			}
		}
		return undefined;
	}

	parse(source: string): Inline {
		let text = "";
		const styles: StyleSpan[] = [];
		const add = (inline: Inline) => {
			for (const style of inline.styles) {
				styles.push({ ...style, start: style.start + text.length, end: style.end + text.length });
			}
			text += inline.text;
		};
		let at = 0;
		while (at < source.length) {
			const char = source[at];
			if (char === "\\" && at + 1 < source.length && /[!-/:-@[-`{-~]/.test(source[at + 1])) {
				text += source[at + 1];
				at += 2;
				continue;
			}
			if (char === "`") {
				const ticks = /^`+/.exec(source.slice(at))?.[0] ?? "`";
				const end = source.indexOf(ticks, at + ticks.length);
				if (end !== -1) {
					const code = source.slice(at + ticks.length, end).replace(/^ (.*[^ ].*) $/s, "$1");
					add(this.wrap({ text: code, styles: [] }, CODE_STYLE, "weightedFontFamily"));
					at = end + ticks.length;
					continue;
				}
			}
			if (char === "!" && source[at + 1] === "[") {
				const image = this.link(source, at + 1);
				if (image) {
					// The Docs API takes an image only as its own request: the reference shows its label, linked to the source.
					const label = image.label || image.target;
					add(this.linked({ text: label, styles: [] }, image.target));
					at = image.end;
					continue;
				}
			}
			if (char === "[") {
				const link = this.link(source, at);
				if (link) {
					add(this.linked(this.parse(link.label), link.target));
					at = link.end;
					continue;
				}
			}
			if (char === "<") {
				const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(source.slice(at));
				if (auto) {
					add(this.linked({ text: auto[1], styles: [] }, auto[1]));
					at += auto[0].length;
					continue;
				}
			}
			if (char === "*" || char === "_" || char === "~") {
				const run = new RegExp(`^\\${char}+`).exec(source.slice(at))?.[0] ?? char;
				const before = source[at - 1] ?? " ";
				const after = source[at + run.length] ?? " ";
				const opens =
					!/\s/.test(after) && (char !== "_" || !/[\p{L}\p{N}]/u.test(before)) && (char !== "~" || run.length === 2);
				const widths = char === "~" ? [2] : run.length >= 3 ? [3, 2, 1] : run.length === 2 ? [2, 1] : [1];
				let done = false;
				for (const width of opens ? widths : []) {
					const delimiter = char.repeat(width);
					const start = at + run.length;
					const end =
						width === 3 ? source.indexOf(delimiter, start) : this.closer(source, start, delimiter.slice(0, width));
					if (end === -1 || end === start) continue;
					// Whatever the run holds beyond this delimiter stays in front as text.
					text += char.repeat(run.length - width);
					let inner = this.parse(source.slice(start, end));
					if (char === "~") inner = this.wrap(inner, { strikethrough: true }, "strikethrough");
					if (char !== "~" && width !== 1) inner = this.wrap(inner, { bold: true }, "bold");
					if (char !== "~" && width !== 2) inner = this.wrap(inner, { italic: true }, "italic");
					add(inner);
					at = end + width;
					done = true;
					break;
				}
				if (done) continue;
				text += run;
				at += run.length;
				continue;
			}
			text += char;
			at++;
		}
		return { text, styles };
	}

	private linked(inner: Inline, target: string): Inline {
		if (!LINKABLE.test(target)) {
			if (target !== "") this.notes.linksNotApplied++;
			return inner;
		}
		return this.wrap(inner, { link: { url: target } }, "link");
	}
}

type Block =
	| { kind: "heading"; level: number; inline: Inline }
	| { kind: "paragraph"; inline: Inline }
	| { kind: "list"; ordered: boolean; items: { level: number; inline: Inline }[] }
	| { kind: "code"; text: string }
	| { kind: "quote"; paragraphs: Inline[] }
	| { kind: "rule" }
	| { kind: "table"; rows: Inline[][] };

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const TABLE_RULE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function tableCells(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	const cells: string[] = [];
	let cell = "";
	for (let i = 0; i < trimmed.length; i++) {
		if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
			cell += "|";
			i++;
		} else if (trimmed[i] === "|") {
			cells.push(cell.trim());
			cell = "";
		} else cell += trimmed[i];
	}
	cells.push(cell.trim());
	return cells;
}

const indentOf = (space: string) => space.replaceAll("\t", "    ").length;

/** Lines of a paragraph as one inline source: a trailing backslash or two spaces is a hard break, any other line end a space. */
function joinLines(lines: string[]): string {
	return lines
		.map((line, index) => {
			const last = index === lines.length - 1;
			const hard = !last && (/ {2,}$/.test(line) || /\\$/.test(line));
			const body = line.replace(/\\$/, hard ? "" : "\\").trim();
			return last ? body : `${body}${hard ? SOFT_BREAK : " "}`;
		})
		.join("");
}

function parseBlocks(markdown: string, inline: InlineParser): Block[] {
	const lines = markdown.replace(/\r\n?/g, "\n").replace(STRIPPED, "").split("\n");
	const blocks: Block[] = [];
	const blank = (line: string | undefined) => line === undefined || line.trim() === "";
	const startsBlock = (line: string) =>
		FENCE.test(line) || ATX.test(line) || RULE.test(line) || ITEM.test(line) || QUOTE.test(line);
	let at = 0;
	while (at < lines.length) {
		const line = lines[at];
		if (blank(line)) {
			at++;
			continue;
		}
		const fence = FENCE.exec(line);
		if (fence) {
			const body: string[] = [];
			at++;
			while (at < lines.length && !new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`).test(lines[at])) {
				body.push(lines[at]);
				at++;
			}
			at++;
			blocks.push({ kind: "code", text: body.join("\n") });
			continue;
		}
		const heading = ATX.exec(line);
		if (heading) {
			blocks.push({ kind: "heading", level: heading[1].length, inline: inline.parse((heading[2] ?? "").trim()) });
			at++;
			continue;
		}
		if (RULE.test(line)) {
			blocks.push({ kind: "rule" });
			at++;
			continue;
		}
		if (QUOTE.test(line)) {
			const paragraphs: Inline[] = [];
			let current: string[] = [];
			const flush = () => {
				if (current.length > 0) paragraphs.push(inline.parse(joinLines(current)));
				current = [];
			};
			while (at < lines.length && QUOTE.test(lines[at])) {
				const inner = lines[at].replace(QUOTE, "");
				if (blank(inner)) flush();
				else current.push(inner);
				at++;
			}
			flush();
			if (paragraphs.length > 0) blocks.push({ kind: "quote", paragraphs });
			continue;
		}
		const first = ITEM.exec(line);
		if (first) {
			const items: { level: number; lines: string[] }[] = [];
			const indents: number[] = [];
			while (at < lines.length) {
				const item = ITEM.exec(lines[at]);
				if (item && !RULE.test(lines[at])) {
					const indent = indentOf(item[1]);
					while (indents.length > 0 && indent < indents[indents.length - 1]) indents.pop();
					if (indents.length === 0 || indent > indents[indents.length - 1]) indents.push(indent);
					items.push({ level: Math.min(indents.length - 1, 8), lines: [item[3]] });
					at++;
				} else if (blank(lines[at])) {
					// A blank line keeps the list going only when another item follows it.
					if (blank(lines[at + 1]) || !ITEM.test(lines[at + 1] ?? "")) break;
					at++;
				} else if (/^[ \t]/.test(lines[at]) && !startsBlock(lines[at].trim())) {
					items[items.length - 1].lines.push(lines[at]);
					at++;
				} else break;
			}
			blocks.push({
				kind: "list",
				ordered: /\d/.test(first[2]),
				items: items.map((item) => ({ level: item.level, inline: inline.parse(joinLines(item.lines)) })),
			});
			continue;
		}
		if (line.includes("|") && TABLE_RULE.test(lines[at + 1] ?? "") && (lines[at + 1] ?? "").includes("-")) {
			const header = tableCells(line);
			const rows = [header];
			at += 2;
			while (at < lines.length && !blank(lines[at]) && lines[at].includes("|")) {
				const cells = tableCells(lines[at]);
				rows.push(header.map((_, column) => cells[column] ?? ""));
				at++;
			}
			blocks.push({ kind: "table", rows: rows.map((row) => row.map((cell) => inline.parse(cell))) });
			continue;
		}
		const body = [line];
		at++;
		let setext: number | undefined;
		while (at < lines.length && !blank(lines[at])) {
			if (/^ {0,3}=+[ \t]*$/.test(lines[at]) || /^ {0,3}-+[ \t]*$/.test(lines[at])) {
				setext = lines[at].trim()[0] === "=" ? 1 : 2;
				at++;
				break;
			}
			if (startsBlock(lines[at])) break;
			body.push(lines[at]);
			at++;
		}
		const parsed = inline.parse(joinLines(body));
		blocks.push(setext ? { kind: "heading", level: setext, inline: parsed } : { kind: "paragraph", inline: parsed });
	}
	return blocks;
}

const NORMAL_TEXT = { namedStyleType: "NORMAL_TEXT" };
const BLOCK_GAP = { spaceBelow: points(12) };
// The most a Docs table holds; a bigger markdown table goes in as lines of text.
const TABLE_MAX_ROWS = 1000;
const TABLE_MAX_COLUMNS = 20;

export interface MarkdownRequests extends MarkdownNotes {
	requests: DocsRequest[];
	/** The index just past everything written, once every request has been applied. */
	end: number;
}

/**
 * The requests that write `markdown` starting at `start`, which must be an
 * index inside a paragraph. Empty when the markdown renders to nothing.
 */
export function markdownRequests(
	markdown: string,
	start: number,
	tabId?: string,
	segmentId?: string,
): MarkdownRequests {
	const notes: MarkdownNotes = { linksNotApplied: 0 };
	const blocks = parseBlocks(markdown, new InlineParser(notes));
	const requests: DocsRequest[] = [];
	let cursor = start;

	const at = (index: number): Location => {
		const location: Location = { index };
		if (tabId !== undefined) location.tabId = tabId;
		if (segmentId !== undefined) location.segmentId = segmentId;
		return location;
	};
	const span = (startIndex: number, endIndex: number): Range => {
		const range: Range = { startIndex, endIndex };
		if (tabId !== undefined) range.tabId = tabId;
		if (segmentId !== undefined) range.segmentId = segmentId;
		return range;
	};
	const insert = (text: string) => {
		requests.push({ insertText: { text, location: at(cursor) } });
		cursor += text.length;
	};
	const paragraphStyle = (from: number, to: number, style: Record<string, unknown>) => {
		requests.push({
			updateParagraphStyle: {
				range: span(from, to),
				paragraphStyle: { ...style },
				fields: Object.keys(style).join(","),
			},
		});
	};
	const textStyles = (base: number, styles: StyleSpan[]) => {
		for (const style of styles) {
			if (style.end <= style.start) continue;
			requests.push({
				updateTextStyle: {
					range: span(base + style.start, base + style.end),
					textStyle: style.textStyle,
					fields: style.fields,
				},
			});
		}
	};
	const gap = (from: number, to: number) => {
		if (to > from) paragraphStyle(to - 1, to, BLOCK_GAP);
	};
	/** One paragraph of inline content: its text and a line break, then its inline styling. */
	const line = (inline: Inline, prefix = "") => {
		const from = cursor;
		insert(`${prefix}${inline.text}\n`);
		textStyles(from + prefix.length, inline.styles);
	};

	for (const block of blocks) {
		const from = cursor;
		switch (block.kind) {
			case "heading": {
				requests.push({ insertText: { text: `${block.inline.text}\n`, location: at(cursor) } });
				cursor += block.inline.text.length + 1;
				paragraphStyle(from, cursor, { namedStyleType: `HEADING_${block.level}` });
				textStyles(from, block.inline.styles);
				break;
			}
			case "paragraph": {
				requests.push({ insertText: { text: `${block.inline.text}\n`, location: at(cursor) } });
				cursor += block.inline.text.length + 1;
				paragraphStyle(from, cursor, NORMAL_TEXT);
				textStyles(from, block.inline.styles);
				gap(from, cursor);
				break;
			}
			case "list": {
				let tabs = 0;
				for (const item of block.items) {
					// Docs reads a list item's level from the tabs in front of it when the bullets are created.
					line(item.inline, "\t".repeat(item.level));
					tabs += item.level;
				}
				paragraphStyle(from, cursor, NORMAL_TEXT);
				requests.push({
					createParagraphBullets: {
						range: span(from, cursor),
						bulletPreset: block.ordered ? "NUMBERED_DECIMAL_ALPHA_ROMAN" : "BULLET_DISC_CIRCLE_SQUARE",
					},
				});
				// And removes them, which moves everything after them down.
				cursor -= tabs;
				gap(from, cursor);
				break;
			}
			case "code": {
				insert(`${block.text}\n`);
				paragraphStyle(from, cursor, NORMAL_TEXT);
				textStyles(from, [{ start: 0, end: cursor - 1 - from, textStyle: CODE_STYLE, fields: "weightedFontFamily" }]);
				gap(from, cursor);
				break;
			}
			case "quote": {
				for (const paragraph of block.paragraphs) line(paragraph);
				// One request: Docs applies the named style before the indent.
				paragraphStyle(from, cursor, { ...NORMAL_TEXT, indentStart: points(36) });
				gap(from, cursor);
				break;
			}
			case "rule": {
				insert("\n");
				paragraphStyle(from, cursor, NORMAL_TEXT);
				break;
			}
			case "table": {
				const rows = block.rows.length;
				const columns = block.rows[0].length;
				if (rows > TABLE_MAX_ROWS || columns > TABLE_MAX_COLUMNS) {
					for (const row of block.rows) insert(`${row.map((cell) => cell.text).join(" | ")}\n`);
					paragraphStyle(from, cursor, NORMAL_TEXT);
					break;
				}
				// The table's own line break would carry the gap of the block before it.
				const last = requests[requests.length - 1]?.updateParagraphStyle;
				const lastRange = last?.range as Range | undefined;
				if (last && last.fields === "spaceBelow" && lastRange?.startIndex === from - 1 && lastRange.endIndex === from) {
					requests.pop();
				}
				requests.push({ insertTable: { rows, columns, location: at(from) } });
				paragraphStyle(from, from + 1, NORMAL_TEXT);
				const stride = 1 + 2 * columns;
				cursor = from + 3 + rows * stride;
				for (let row = rows - 1; row >= 0; row--) {
					for (let column = columns - 1; column >= 0; column--) {
						const cell = block.rows[row][column];
						if (cell.text === "") continue;
						const index = from + 4 + row * stride + 2 * column;
						requests.push({ insertText: { text: cell.text, location: at(index) } });
						textStyles(index, cell.styles);
						if (row === 0) {
							textStyles(index, [{ start: 0, end: cell.text.length, textStyle: { bold: true }, fields: "bold" }]);
						}
						cursor += cell.text.length;
					}
				}
				break;
			}
		}
	}
	return { requests, end: cursor, ...notes };
}

/**
 * The requests that insert markdown at `insertAt`. `splitParagraph` opens a
 * new paragraph first, for an index in the middle of one; `dropBullet` stops
 * the first rendered paragraph inheriting the bullet of the paragraph it is
 * inserted into. The reference's build_markdown_insert_requests.
 */
export function markdownInsertRequests(
	markdown: string,
	insertAt: number,
	options: { tabId?: string; segmentId?: string; splitParagraph?: boolean; dropBullet?: boolean } = {},
): MarkdownRequests {
	const contentStart = options.splitParagraph ? insertAt + 1 : insertAt;
	const rendered = markdownRequests(markdown, contentStart, options.tabId, options.segmentId);
	if (rendered.requests.length === 0) return rendered;
	const scope = {
		...(options.tabId === undefined ? {} : { tabId: options.tabId }),
		...(options.segmentId === undefined ? {} : { segmentId: options.segmentId }),
	};
	const lead: DocsRequest[] = [];
	if (options.splitParagraph) lead.push({ insertText: { text: "\n", location: { index: insertAt, ...scope } } });
	if (options.dropBullet) {
		lead.push({
			deleteParagraphBullets: { range: { startIndex: contentStart, endIndex: contentStart + 1, ...scope } },
		});
	}
	return { ...rendered, requests: [...lead, ...rendered.requests] };
}
