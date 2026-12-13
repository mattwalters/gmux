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

/** The deepest brackets or emphasis may nest in one run of inline markdown before the parse is refused. */
export const MARKDOWN_NESTING_MAX = 32;
/** The longest line of markdown the parser takes, in UTF-16 code units. */
export const MARKDOWN_LINE_MAX = 20_000;

/** What a parse couldn't carry over, for the result to say. */
export interface MarkdownNotes {
	/** Links whose target isn't an http, https or mailto URL: their text is kept, unlinked. */
	linksNotApplied: number;
	/** Set when the markdown is refused whole: why. Nothing is rendered then. */
	refusal?: string;
}

const ESCAPABLE = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/;
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy;

/** One run of `*`, `_` or `~` that may open or close emphasis: a node of a doubly linked list, in source order. */
interface Delimiter {
	part: number;
	char: string;
	count: number;
	canOpen: boolean;
	canClose: boolean;
	prev: number;
	next: number;
	/** The deepest emphasis already closed between this run and the next one. */
	depthAfter: number;
}

interface Bracket {
	part: number;
	width: number;
	image: boolean;
	/** A link can't hold a link: an opener outside one that closed is text. */
	active: boolean;
	/** The last delimiter in front of it: emphasis inside the label is settled above this. */
	bottom: number;
	lengthBefore: number;
}

interface PartSpan {
	from: number;
	to: number;
	textStyle: Record<string, unknown>;
	fields: string;
}

/**
 * Inline markdown in one pass over the source and no recursion, so its cost
 * grows with the length of the text and not with how it nests: the text
 * arrives from a caller, and a parser that searched ahead for each closing
 * mark, or called itself for each bracket, could be made to run for seconds
 * or to overflow the stack. Brackets are matched on a stack as they close,
 * emphasis with CommonMark's delimiter-stack method (each closer looks back
 * for an opener, and a failed search is never repeated), code spans and link
 * targets against positions found once up front.
 */
class InlineParser {
	constructor(readonly notes: MarkdownNotes) {}

	/** For each `(` of the source, the index of the `)` that balances it, or -1. */
	private parens(source: string): Int32Array {
		const close = new Int32Array(source.length).fill(-1);
		const open: number[] = [];
		for (let i = 0; i < source.length; i++) {
			const char = source[i];
			if (char === "\\") i++;
			else if (char === "(") open.push(i);
			else if (char === ")") {
				const from = open.pop();
				if (from !== undefined) close[from] = i;
			}
		}
		return close;
	}

	/** Where each run of backticks starts, by the run's length, in source order. */
	private ticks(source: string): Map<number, { starts: number[]; next: number }> {
		const runs = new Map<number, { starts: number[]; next: number }>();
		for (let i = source.indexOf("`"); i !== -1 && i < source.length; ) {
			let length = 1;
			while (source[i + length] === "`") length++;
			const known = runs.get(length);
			if (known) known.starts.push(i);
			else runs.set(length, { starts: [i], next: 0 });
			i = source.indexOf("`", i + length);
		}
		return runs;
	}

	parse(source: string): Inline {
		const notes = this.notes;
		// Once the markdown is refused, nothing of it will be written.
		if (notes.refusal !== undefined) return { text: "", styles: [] };
		const parts: string[] = [];
		const spans: PartSpan[] = [];
		let length = 0;
		let plain = "";
		const push = (text: string): number => {
			parts.push(text);
			length += text.length;
			return parts.length - 1;
		};
		const flush = () => {
			if (plain !== "") push(plain);
			plain = "";
		};

		// Index 0 is a sentinel, so every real delimiter has one before it.
		const delimiters: Delimiter[] = [
			{ part: -1, char: "", count: 0, canOpen: false, canClose: false, prev: -1, next: -1, depthAfter: 0 },
		];
		let tail = 0;
		const unlink = (index: number) => {
			const { prev, next } = delimiters[index];
			delimiters[prev].next = next;
			if (next === -1) tail = prev;
			else delimiters[next].prev = prev;
		};
		/** Settles the emphasis among the delimiters after `bottom`, and takes them all off the list. */
		const settle = (bottom: number) => {
			// The lowest place an opener of each kind could still be: a search that found none isn't made again.
			const floor: Record<string, number> = { "*": bottom, _: bottom, "~": bottom };
			let at = delimiters[bottom].next;
			while (at !== -1) {
				const closer = delimiters[at];
				if (!closer.canClose) {
					at = closer.next;
					continue;
				}
				let found = closer.prev;
				while (found > floor[closer.char] && !(delimiters[found].char === closer.char && delimiters[found].canOpen)) {
					found = delimiters[found].prev;
				}
				if (found <= floor[closer.char]) {
					floor[closer.char] = closer.prev;
					const next = closer.next;
					if (!closer.canOpen) unlink(at);
					at = next;
					continue;
				}
				const opener = delimiters[found];
				let depth = opener.depthAfter;
				for (let between = opener.next; between !== at; between = delimiters[between].next) {
					depth = Math.max(depth, delimiters[between].depthAfter);
				}
				depth++;
				if (depth > MARKDOWN_NESTING_MAX) {
					notes.refusal ??= `The markdown nests emphasis more than ${MARKDOWN_NESTING_MAX} deep, which gmux doesn't parse.`;
					return;
				}
				// What sat between them opened or closed nothing.
				opener.next = at;
				closer.prev = found;
				const use = closer.char === "~" || (opener.count >= 2 && closer.count >= 2) ? 2 : 1;
				parts[opener.part] = parts[opener.part].slice(0, parts[opener.part].length - use);
				parts[closer.part] = parts[closer.part].slice(use);
				length -= 2 * use;
				opener.count -= use;
				closer.count -= use;
				spans.push({
					from: opener.part + 1,
					to: closer.part,
					...(closer.char === "~"
						? { textStyle: { strikethrough: true }, fields: "strikethrough" }
						: use === 2
							? { textStyle: { bold: true }, fields: "bold" }
							: { textStyle: { italic: true }, fields: "italic" }),
				});
				opener.depthAfter = depth;
				if (opener.count === 0) {
					const before = delimiters[opener.prev];
					before.depthAfter = Math.max(before.depthAfter, depth);
					unlink(found);
				}
				if (closer.count === 0) {
					const next = closer.next;
					unlink(at);
					at = next;
				}
			}
			const kept = delimiters[bottom];
			for (let gone = kept.next; gone !== -1; gone = delimiters[gone].next) {
				kept.depthAfter = Math.max(kept.depthAfter, delimiters[gone].depthAfter);
			}
			kept.next = -1;
			tail = bottom;
		};

		const brackets: Bracket[] = [];
		const open = (text: string, image: boolean): boolean => {
			if (brackets.length >= MARKDOWN_NESTING_MAX) {
				notes.refusal ??= `The markdown nests square brackets more than ${MARKDOWN_NESTING_MAX} deep, which gmux doesn't parse. Put a backslash in front of a bracket that is only text.`;
				return false;
			}
			flush();
			const lengthBefore = length;
			brackets.push({ part: push(text), width: text.length, image, active: true, bottom: tail, lengthBefore });
			return true;
		};
		let parens: Int32Array | undefined;
		const ticks = this.ticks(source);

		let at = 0;
		while (at < source.length) {
			const char = source[at];
			if (char === "\\" && at + 1 < source.length && ESCAPABLE.test(source[at + 1])) {
				plain += source[at + 1];
				at += 2;
				continue;
			}
			if (char === "`") {
				let run = 1;
				while (source[at + run] === "`") run++;
				// The next run of exactly as many backticks closes it.
				const same = ticks.get(run);
				let end = -1;
				if (same) {
					while (same.next < same.starts.length && same.starts[same.next] < at + run) same.next++;
					end = same.starts[same.next] ?? -1;
				}
				if (end === -1) {
					plain += source.slice(at, at + run);
					at += run;
					continue;
				}
				let code = source.slice(at + run, end);
				// One space each side comes off, unless the span is only spaces.
				if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "")
					code = code.slice(1, -1);
				if (code !== "") {
					flush();
					const part = push(code);
					spans.push({ from: part, to: part + 1, textStyle: CODE_STYLE, fields: "weightedFontFamily" });
				}
				at = end + run;
				continue;
			}
			if (char === "[" || (char === "!" && source[at + 1] === "[")) {
				const text = char === "[" ? "[" : "![";
				if (!open(text, char === "!")) return { text: "", styles: [] };
				at += text.length;
				continue;
			}
			if (char === "]") {
				const opener = brackets.pop();
				let close = -1;
				if (opener?.active && source[at + 1] === "(") {
					parens ??= this.parens(source);
					close = parens[at + 1];
				}
				if (!opener || close === -1) {
					plain += "]";
					at++;
					continue;
				}
				flush();
				settle(opener.bottom);
				if (notes.refusal !== undefined) return { text: "", styles: [] };
				// An optional title after the target isn't shown anywhere in a Doc.
				const inside = source.slice(at + 2, close).trim();
				const target = (/^<([^>]*)>/.exec(inside)?.[1] ?? inside.split(/\s+/, 1)[0] ?? "").replace(/\\(.)/g, "$1");
				parts[opener.part] = "";
				length -= opener.width;
				// The Docs API takes an image only as its own request: the reference shows its label, linked to the source.
				if (opener.image && length === opener.lengthBefore) push(target);
				if (LINKABLE.test(target)) {
					spans.push({ from: opener.part + 1, to: parts.length, textStyle: { link: { url: target } }, fields: "link" });
				} else if (target !== "") notes.linksNotApplied++;
				if (!opener.image) {
					for (const outer of brackets) if (!outer.image) outer.active = false;
				}
				at = close + 1;
				continue;
			}
			if (char === "<") {
				AUTOLINK.lastIndex = at;
				const auto = AUTOLINK.exec(source);
				if (auto) {
					flush();
					const part = push(auto[1]);
					spans.push({ from: part, to: part + 1, textStyle: { link: { url: auto[1] } }, fields: "link" });
					at += auto[0].length;
					continue;
				}
			}
			if (char === "*" || char === "_" || char === "~") {
				let run = 1;
				while (source[at + run] === char) run++;
				const before = at === 0 ? " " : source[at - 1];
				const after = source[at + run] ?? " ";
				// Strikethrough is two tildes exactly; an underscore inside a word is only an underscore.
				const marks = char !== "~" || run === 2;
				const canOpen = marks && !SPACE.test(after) && (char !== "_" || !WORD.test(before));
				const canClose = marks && !SPACE.test(before) && (char !== "_" || !WORD.test(after));
				if (canOpen || canClose) {
					flush();
					const part = push(source.slice(at, at + run));
					delimiters.push({ part, char, count: run, canOpen, canClose, prev: tail, next: -1, depthAfter: 0 });
					delimiters[tail].next = delimiters.length - 1;
					tail = delimiters.length - 1;
				} else plain += source.slice(at, at + run);
				at += run;
				continue;
			}
			plain += char;
			at++;
		}
		flush();
		settle(0);
		if (notes.refusal !== undefined) return { text: "", styles: [] };

		const offsets = new Array<number>(parts.length + 1);
		offsets[0] = 0;
		for (let part = 0; part < parts.length; part++) offsets[part + 1] = offsets[part] + parts[part].length;
		const styles: StyleSpan[] = [];
		for (const span of spans) {
			const start = offsets[span.from];
			const end = offsets[span.to];
			if (end > start) styles.push({ start, end, textStyle: span.textStyle, fields: span.fields });
		}
		// Inner styling first, as it reads: by where each ends, and for the same end the shorter one first.
		styles.sort((a, b) => a.end - b.end || b.start - a.start);
		return { text: parts.join(""), styles };
	}
}

/** Docs removes every tab that leads a paragraph when it makes it a list item, so a list item is written without any. */
function withoutLeadingTabs(inline: Inline): Inline {
	let tabs = 0;
	while (inline.text[tabs] === "\t") tabs++;
	if (tabs === 0) return inline;
	return {
		text: inline.text.slice(tabs),
		styles: inline.styles
			.map((style) => ({ ...style, start: Math.max(0, style.start - tabs), end: Math.max(0, style.end - tabs) }))
			.filter((style) => style.end > style.start),
	};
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
const ATX = /^ {0,3}(#{1,6})(?=[ \t]|$)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const TABLE_RULE_CELL = /^:?-+:?$/;

/** An ATX heading's text: what follows the marks, less a closing run of `#` that has a space before it. */
function atxText(rest: string): string {
	const text = rest.trim();
	let end = text.length;
	while (end > 0 && text[end - 1] === "#") end--;
	if (end === text.length) return text;
	if (end === 0) return "";
	return text[end - 1] === " " || text[end - 1] === "\t" ? text.slice(0, end).trim() : text;
}

/**
 * GitHub's rule for a table: the line under the header is a delimiter row,
 * every cell of it dashes with an optional colon at either end, and it has as
 * many cells as the header. A line of dashes under a line that merely holds a
 * pipe is not one.
 */
function tableColumns(header: string, rule: string | undefined): number | undefined {
	if (rule === undefined || !header.includes("|") || !rule.includes("-")) return undefined;
	const cells = tableCells(rule);
	if (!cells.every((cell) => TABLE_RULE_CELL.test(cell))) return undefined;
	return tableCells(header).length === cells.length ? cells.length : undefined;
}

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
			const slashed = line.endsWith("\\");
			const hard = !last && (slashed || line.endsWith("  "));
			const body = (slashed && hard ? line.slice(0, -1) : line).trim();
			return last ? body : `${body}${hard ? SOFT_BREAK : " "}`;
		})
		.join("");
}

function parseBlocks(markdown: string, inline: InlineParser): Block[] {
	const lines = markdown.replace(/\r\n?/g, "\n").replace(STRIPPED, "").split("\n");
	const blocks: Block[] = [];
	const longest = lines.reduce((most, line) => Math.max(most, line.length), 0);
	if (longest > MARKDOWN_LINE_MAX) {
		inline.notes.refusal = `A line of the markdown is ${longest} UTF-16 code units long, over the ${MARKDOWN_LINE_MAX} gmux parses in one line. Break it into shorter lines: a single line break inside a paragraph doesn't end it.`;
		return blocks;
	}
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
			const closes = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
			while (at < lines.length && !closes.test(lines[at])) {
				body.push(lines[at]);
				at++;
			}
			at++;
			blocks.push({ kind: "code", text: body.join("\n") });
			continue;
		}
		const heading = ATX.exec(line);
		if (heading) {
			blocks.push({
				kind: "heading",
				level: heading[1].length,
				inline: inline.parse(atxText(line.slice(heading[0].length))),
			});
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
				items: items.map((item) => ({
					level: item.level,
					inline: withoutLeadingTabs(inline.parse(joinLines(item.lines))),
				})),
			});
			continue;
		}
		if (tableColumns(line, lines[at + 1]) !== undefined) {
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
	if (notes.refusal !== undefined) return { requests: [], end: start, ...notes };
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
