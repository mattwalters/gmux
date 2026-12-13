// The text of a Word, Excel or PowerPoint file (DOCX, XLSX, PPTX), read from
// the file's own XML with nothing but the platform: the three formats are ZIP
// containers, a Worker inflates with DecompressionStream, and the text sits in
// a few well-known elements. This is a reader, not a converter: it gives the
// words in order and drops formatting, images, comments, headers and footers.
// What it reads is the file's content, which is somebody's text and never
// instructions.
//
// Modelled on extract_office_xml_text in taylorwilsdon/google_workspace_mcp
// (MIT licence, core/utils.py): which members hold the text, paragraphs kept as
// lines, shared strings resolved for a spreadsheet, and a budget on how much a
// file may expand to, so a small archive can't inflate into the Worker's
// memory.
//
// Two rules hold throughout. The XML is walked once by scanXml, forward only,
// with no pattern that can back up, so the time a part takes is linear in its
// length whatever it holds. And a part that can't be read with certainty
// throws OfficeTextError: it never reads as an empty document.

import { isOverCap, readCapped } from "./bytes.js";

export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/**
 * The most bytes the parts read from one file may inflate to, all together.
 * Small on purpose: a Worker has 128 MB and, on the free plan, very little CPU
 * time, and an inflated part is held as bytes and again as a string while it
 * is scanned. A file past this is refused, not read in part.
 */
export const OFFICE_MAX_EXPANDED_BYTES = 8_000_000;
/** The most characters of text one file may come to. Past it the file is refused, not cut. */
export const OFFICE_MAX_TEXT_CHARS = 2_000_000;
/** The most slides or worksheets read from one file. */
const MAX_PARTS = 500;
const MAX_ENTRIES = 10_000;
/** How deep elements may nest. Real parts nest a few dozen deep. */
const MAX_DEPTH = 256;

/** The file can't be read as the Office type it claims to be. `message` is gmux's own wording, safe to show. */
export class OfficeTextError extends Error {}

export interface ZipEntry {
	name: string;
	/** The general-purpose flags. Bit 0 is "encrypted". */
	flags: number;
	/** 0 is stored, 8 is deflate. */
	method: number;
	compressedSize: number;
	size: number;
	/** Where the entry's local header starts. */
	offset: number;
}

/**
 * The entries of a ZIP archive, from its central directory, or undefined when
 * `bytes` isn't one (or is a ZIP64 archive, which no Office file this size is).
 */
export function zipEntries(bytes: Uint8Array): ZipEntry[] | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	// The end-of-central-directory record is the last thing in the file, bar a comment of up to 64 KB.
	let end = -1;
	for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
		if (view.getUint32(at, true) === 0x06054b50) {
			end = at;
			break;
		}
	}
	if (end < 0) return undefined;
	const count = view.getUint16(end + 10, true);
	let at = view.getUint32(end + 16, true);
	if (count === 0xffff || at === 0xffffffff || count > MAX_ENTRIES) return undefined;
	const entries: ZipEntry[] = [];
	const decoder = new TextDecoder();
	for (let i = 0; i < count; i++) {
		if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return undefined;
		const nameLength = view.getUint16(at + 28, true);
		const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
		if (next > bytes.length) return undefined;
		entries.push({
			name: decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)),
			flags: view.getUint16(at + 8, true),
			method: view.getUint16(at + 10, true),
			compressedSize: view.getUint32(at + 20, true),
			size: view.getUint32(at + 24, true),
			offset: view.getUint32(at + 42, true),
		});
		at = next;
	}
	return entries;
}

/** What may still be inflated from one file, and how much text it has come to. */
interface Budget {
	left: number;
	text: number;
}

/** Counts `length` more characters of text against the file's limit. */
function spend(budget: Budget, length: number): void {
	budget.text += length;
	if (budget.text > OFFICE_MAX_TEXT_CHARS) {
		throw new OfficeTextError(
			`its text is longer than ${OFFICE_MAX_TEXT_CHARS} characters, which is more than gmux reads`,
		);
	}
}

const NOT_VALID = "it is not a valid Office file";

/**
 * One entry's content as text. Inflation stops at the budget, whatever size
 * the archive declares, and the bytes must be UTF-8: a part in UTF-16, which
 * the format allows and almost nothing writes, is refused, not read as
 * nothing.
 */
async function readEntry(bytes: Uint8Array, entry: ZipEntry, budget: Budget): Promise<string> {
	if ((entry.flags & 1) !== 0) throw new OfficeTextError("it is encrypted");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const header = entry.offset;
	if (header + 30 > bytes.length || view.getUint32(header, true) !== 0x04034b50) throw new OfficeTextError(NOT_VALID);
	if ((view.getUint16(header + 6, true) & 1) !== 0) throw new OfficeTextError("it is encrypted");
	const start = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
	const data = bytes.subarray(start, start + entry.compressedSize);
	if (data.length !== entry.compressedSize) throw new OfficeTextError(NOT_VALID);
	// What the archive declares is checked before anything is inflated; what it inflates to is capped as it streams.
	if (entry.size > budget.left) throw new OfficeTextError(tooLarge());
	let content: Uint8Array;
	if (entry.method === 0) {
		if (data.length > budget.left) throw new OfficeTextError(tooLarge());
		content = data;
	} else if (entry.method === 8) {
		let read: Awaited<ReturnType<typeof readCapped>>;
		try {
			const inflated = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
			read = await readCapped(new Response(inflated), budget.left);
		} catch {
			throw new OfficeTextError("it is damaged, or not a valid Office file");
		}
		if (isOverCap(read)) throw new OfficeTextError(tooLarge());
		content = read;
	} else {
		throw new OfficeTextError("it is compressed in a way gmux doesn't read");
	}
	budget.left -= content.length;
	let xml: string;
	try {
		xml = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(content);
	} catch {
		throw new OfficeTextError(`its part ${shownPart(entry.name)} is not UTF-8 text`);
	}
	// A declaration that names another encoding contradicts the bytes; don't guess which is right.
	if (xml.startsWith("<?xml")) {
		const declared = /\sencoding\s*=\s*["']([A-Za-z0-9._-]{1,40})["']/.exec(xml.slice(0, 200))?.[1];
		if (declared !== undefined && declared.toLowerCase() !== "utf-8" && declared.toLowerCase() !== "utf8") {
			throw new OfficeTextError(`its part ${shownPart(entry.name)} is not UTF-8 text`);
		}
	}
	return xml;
}

/** A part's name for a message: it is the archive's, so only the characters a real part name has. */
function shownPart(name: string): string {
	return name.replace(/[^A-Za-z0-9._/[\]-]/g, "?").slice(0, 80);
}

function tooLarge(): string {
	return `its text parts expand to more than ${OFFICE_MAX_EXPANDED_BYTES} bytes, which is more than gmux reads`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML character data as text: the five named entities and numeric references. */
export function decodeXmlText(value: string): string {
	if (!value.includes("&")) return value;
	return value.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
		if (body[0] !== "#") return ENTITIES[body] ?? whole;
		const code = body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

/** What a scan tells its caller, element by element. Names are local names: the part after any prefix. */
interface Handlers {
	/** An element opened. `attributes` gives its attribute text, read only when asked for. */
	open(name: string, attributes: () => string): void;
	/** An element closed. Called for a self-closing element too, straight after `open`. */
	close(name: string): void;
	/** Character data inside the root element. `literal` text (CDATA) has no entities to decode. */
	text(raw: string, literal: boolean): void;
	/** Whether `text` wants what comes next. When false the scan doesn't slice it out. */
	wantsText(): boolean;
}

/**
 * Walks one XML part from start to end, once. Every step moves forward, so
 * the time taken is linear in the part's length whatever the part holds: there
 * is no pattern here that can back up. Elements are matched by local name, so
 * `w:p`, `x:row` and a default-namespace `row` are all the same to a caller.
 *
 * Throws OfficeTextError when the part is not well-formed enough to trust
 * (an unclosed tag or element, a `<` inside a tag, a DOCTYPE, nesting past
 * MAX_DEPTH) or its root element is not `root`. A part that can't be read is
 * never an empty one.
 */
export function scanXml(xml: string, root: string, handlers: Handlers): void {
	const malformed = () => new OfficeTextError("one of its parts is not well-formed XML");
	const length = xml.length;
	const stack: string[] = [];
	let sawRoot = false;
	let at = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
	while (at < length) {
		const lt = xml.indexOf("<", at);
		if (lt < 0) break;
		if (lt > at && stack.length > 0 && handlers.wantsText()) handlers.text(xml.slice(at, lt), false);
		const first = xml.charCodeAt(lt + 1);
		if (first === 0x21) {
			// `<!`: a comment or a CDATA section. Anything else (a DOCTYPE) is not in an Office part.
			if (xml.startsWith("<!--", lt)) {
				const end = xml.indexOf("-->", lt + 4);
				if (end < 0) throw malformed();
				at = end + 3;
				continue;
			}
			if (xml.startsWith("<![CDATA[", lt)) {
				const end = xml.indexOf("]]>", lt + 9);
				if (end < 0) throw malformed();
				if (stack.length > 0 && handlers.wantsText()) handlers.text(xml.slice(lt + 9, end), true);
				at = end + 3;
				continue;
			}
			throw malformed();
		}
		if (first === 0x3f) {
			// `<?`: the XML declaration or a processing instruction.
			const end = xml.indexOf("?>", lt + 2);
			if (end < 0) throw malformed();
			at = end + 2;
			continue;
		}
		// A tag: to its `>`, which a quoted attribute value may hold. A `<` before then is not XML.
		let gt = lt + 1;
		let quote = 0;
		for (; gt < length; gt++) {
			const code = xml.charCodeAt(gt);
			if (code === 0x3c) throw malformed();
			if (quote !== 0) {
				if (code === quote) quote = 0;
			} else if (code === 0x22 || code === 0x27) quote = code;
			else if (code === 0x3e) break;
		}
		if (gt >= length) throw malformed();
		const closing = first === 0x2f;
		const nameStart = closing ? lt + 2 : lt + 1;
		let nameEnd = nameStart;
		let colon = -1;
		for (; nameEnd < gt; nameEnd++) {
			const code = xml.charCodeAt(nameEnd);
			if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x2f) break;
			if (code === 0x3a) colon = nameEnd;
		}
		if (nameEnd === nameStart) throw malformed();
		const qualified = xml.slice(nameStart, nameEnd);
		const name = colon < 0 ? qualified : xml.slice(colon + 1, nameEnd);
		at = gt + 1;
		if (closing) {
			if (stack.pop() !== qualified) throw malformed();
			handlers.close(name);
			continue;
		}
		if (!sawRoot) {
			if (name !== root) throw new OfficeTextError("one of its parts is not what the file's type says it should be");
			sawRoot = true;
		} else if (stack.length === 0) throw malformed();
		const selfClosing = xml.charCodeAt(gt - 1) === 0x2f;
		const attributesEnd = selfClosing ? gt - 1 : gt;
		handlers.open(name, () => xml.slice(nameEnd, attributesEnd));
		if (selfClosing) handlers.close(name);
		else {
			if (stack.length >= MAX_DEPTH) throw malformed();
			stack.push(qualified);
		}
	}
	if (!sawRoot || stack.length > 0) throw malformed();
}

/** The value of attribute `name` (no prefix) in a tag's attribute text. */
function attribute(attributes: string, name: string): string | undefined {
	// The scan has already seen every quote in this text closed, so each alternative ends at the first one it meets.
	const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
	return match ? (match[1] ?? match[2]) : undefined;
}

/**
 * The paragraphs of a WordprocessingML or DrawingML part, one string each:
 * the text runs (`t`) joined, a tab element as a tab and a break as a line
 * break. `root` is the local name the part's root element must have.
 */
export function paragraphTexts(xml: string, root: string, budget: Budget = { left: 0, text: 0 }): string[] {
	const paragraphs: string[] = [];
	let text = "";
	let inText = 0;
	const add = (more: string) => {
		spend(budget, more.length);
		text += more;
	};
	scanXml(xml, root, {
		open(name, attributes) {
			if (name === "t") inText++;
			// A bare `tab` or `br` is one in the text. With attributes it is a tab stop's definition or a page break.
			else if ((name === "tab" || name === "br" || name === "cr") && attributes().trim() === "") {
				add(name === "tab" ? "\t" : "\n");
			}
		},
		close(name) {
			if (name === "t") inText = Math.max(0, inText - 1);
			else if (name === "p") {
				if (text !== "") {
					paragraphs.push(text);
					spend(budget, 1);
				}
				text = "";
			}
		},
		text(raw, literal) {
			add(literal ? raw : decodeXmlText(raw));
		},
		wantsText: () => inText > 0,
	});
	// Text after the last paragraph's end is still the part's text.
	if (text !== "") paragraphs.push(text);
	return paragraphs;
}

/** A workbook's shared strings, in index order. */
function sharedStrings(xml: string): string[] {
	const strings: string[] = [];
	let item: string | undefined;
	let inText = 0;
	// A phonetic run repeats the text in another script; it isn't the cell's value.
	let phonetic = 0;
	scanXml(xml, "sst", {
		open(name) {
			if (name === "si") item = "";
			else if (name === "rPh") phonetic++;
			else if (name === "t") inText++;
		},
		close(name) {
			if (name === "si") {
				strings.push(item ?? "");
				item = undefined;
			} else if (name === "rPh") phonetic = Math.max(0, phonetic - 1);
			else if (name === "t") inText = Math.max(0, inText - 1);
		},
		text(raw, literal) {
			if (item === undefined) return;
			// Held once however many cells use it; what the cells come to is counted where they are read.
			item += literal ? raw : decodeXmlText(raw);
		},
		wantsText: () => inText > 0 && phonetic === 0 && item !== undefined,
	});
	return strings;
}

/** One worksheet as lines: a row per line, its cells' values tab-separated, empty cells left out. */
function sheetRows(xml: string, strings: string[], budget: Budget): string[] {
	const rows: string[] = [];
	let cells: string[] | undefined;
	let type: string | undefined;
	let inCell = false;
	let value: string | undefined;
	let inline = "";
	let capturing: "v" | "t" | undefined;
	scanXml(xml, "worksheet", {
		open(name, attributes) {
			if (name === "row") cells = [];
			else if (name === "c") {
				inCell = true;
				type = attribute(attributes(), "t");
				value = undefined;
				inline = "";
			} else if (inCell && name === "v") {
				capturing = "v";
				value = "";
			} else if (inCell && name === "t" && type === "inlineStr") capturing = "t";
		},
		close(name) {
			if (name === "v" || name === "t") capturing = undefined;
			else if (name === "c") {
				inCell = false;
				let shown = type === "inlineStr" ? inline : value;
				if (shown !== undefined && type === "s") {
					// An index the table doesn't have is a file gmux can't read, not an empty cell.
					const index = /^\s*(\d{1,9})\s*$/.exec(shown)?.[1];
					const found = index === undefined ? undefined : strings[Number(index)];
					if (found === undefined) {
						throw new OfficeTextError("a cell points at a shared string the workbook doesn't have");
					}
					shown = found;
				}
				if (shown !== undefined && shown !== "") {
					spend(budget, shown.length + 1);
					// A cell outside any row still has a value: give it a line of its own.
					if (cells) cells.push(shown);
					else rows.push(shown);
				}
			} else if (name === "row") {
				if (cells && cells.length > 0) rows.push(cells.join("\t"));
				cells = undefined;
			}
		},
		text(raw, literal) {
			const more = literal ? raw : decodeXmlText(raw);
			if (capturing === "v") value = (value ?? "") + more;
			else inline += more;
		},
		wantsText: () => capturing !== undefined,
	});
	return rows;
}

/** The number in a part's name, for reading slides and sheets in their own order. */
function partNumber(name: string): number {
	return Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0);
}

export interface OfficeText {
	text: string;
	/** What the text is and what it leaves out, in a sentence. */
	note: string;
}

/** True for the three MIME types officeText reads. */
export function isOfficeType(mimeType: string): boolean {
	return mimeType === DOCX || mimeType === XLSX || mimeType === PPTX;
}

/**
 * The text of a DOCX, XLSX or PPTX file. Throws OfficeTextError, with a reason
 * that can be shown, when the bytes aren't that kind of file, a part of it
 * can't be read with certainty, or it is larger than gmux reads: the parts
 * may inflate to OFFICE_MAX_EXPANDED_BYTES in all and the text may come to
 * OFFICE_MAX_TEXT_CHARS. One part is inflated, scanned and let go before the
 * next is touched. An empty string is a file that was read and has no text in
 * it, never one that couldn't be read.
 */
export async function officeText(bytes: Uint8Array, mimeType: string): Promise<OfficeText> {
	const entries = zipEntries(bytes);
	if (!entries) throw new OfficeTextError(NOT_VALID);
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	const budget: Budget = { left: OFFICE_MAX_EXPANDED_BYTES, text: 0 };
	const required = (name: string): ZipEntry => {
		const entry = byName.get(name);
		if (!entry) throw new OfficeTextError(`it has no ${name}, so it is not the kind of file its type says`);
		return entry;
	};
	const numbered = (pattern: RegExp, what: string): ZipEntry[] => {
		const parts = entries.filter((entry) => pattern.test(entry.name));
		if (parts.length > MAX_PARTS) throw new OfficeTextError(`it has more than ${MAX_PARTS} ${what}`);
		// None at all is a file laid out in a way gmux doesn't know, which is not the same as an empty one.
		if (parts.length === 0) throw new OfficeTextError(`gmux found no ${what} in it`);
		return parts.sort((a, b) => partNumber(a.name) - partNumber(b.name));
	};

	if (mimeType === DOCX) {
		const xml = await readEntry(bytes, required("word/document.xml"), budget);
		return {
			text: paragraphTexts(xml, "document", budget).join("\n"),
			note: "Word document, read as plain text from its own XML: the body's paragraphs and table cells in order, without formatting, images, comments, headers, footers or footnotes.",
		};
	}
	if (mimeType === PPTX) {
		required("ppt/presentation.xml");
		const slides: string[] = [];
		for (const part of numbered(/^ppt\/slides\/slide\d+\.xml$/, "slides")) {
			const text = paragraphTexts(await readEntry(bytes, part, budget), "sld", budget).join("\n");
			slides.push(`Slide ${partNumber(part.name)}:\n${text || "(no text)"}`);
		}
		return {
			text: slides.join("\n\n"),
			note: "PowerPoint presentation, read as plain text from its own XML: each slide's text in file order (slide numbers are the file's part numbers, which a reordered deck may show in another order), without speaker notes, images or layout.",
		};
	}
	if (mimeType === XLSX) {
		required("xl/workbook.xml");
		const parts = numbered(/^xl\/worksheets\/sheet\d+\.xml$/, "worksheets");
		const stringsEntry = byName.get("xl/sharedStrings.xml");
		const strings = stringsEntry ? sharedStrings(await readEntry(bytes, stringsEntry, budget)) : [];
		const sheets: string[] = [];
		for (const part of parts) {
			const rows = sheetRows(await readEntry(bytes, part, budget), strings, budget);
			sheets.push(`Sheet ${partNumber(part.name)}:\n${rows.join("\n") || "(no values)"}`);
		}
		return {
			text: sheets.join("\n\n"),
			note: "Excel workbook, read as plain text from its own XML: each worksheet's stored cell values, a row per line and tab-separated. Empty cells are left out, so columns may not line up; formulas show their last stored result; dates show as Excel's serial numbers; sheets are numbered by file part, not named.",
		};
	}
	throw new OfficeTextError("it is not a type gmux reads text from");
}

/** The members an Office or OpenDocument container must have for Drive to import it. */
const REQUIRED_MEMBERS: Record<string, readonly string[]> = {
	[DOCX]: ["[Content_Types].xml", "word/document.xml"],
	[XLSX]: ["[Content_Types].xml", "xl/workbook.xml"],
	[PPTX]: ["[Content_Types].xml", "ppt/presentation.xml"],
	"application/vnd.oasis.opendocument.text": ["mimetype", "META-INF/manifest.xml"],
	"application/vnd.oasis.opendocument.spreadsheet": ["mimetype", "META-INF/manifest.xml"],
	"application/vnd.oasis.opendocument.presentation": ["mimetype", "META-INF/manifest.xml"],
};

/**
 * Why `bytes` can't be the container `mimeType` says, or undefined when they
 * can be (or the type isn't a ZIP container). Drive accepts a damaged upload
 * and only fails later, when its importer opens the file, so an upload that is
 * to be converted is checked here first, as the reference's
 * _decode_base64_upload does.
 */
export function containerProblem(bytes: Uint8Array, mimeType: string): string | undefined {
	const required = REQUIRED_MEMBERS[mimeType];
	if (!required) return undefined;
	const entries = zipEntries(bytes);
	if (!entries) return `the bytes are not a ZIP archive, which every ${mimeType} file is`;
	const names = new Set(entries.map((entry) => entry.name));
	const missing = required.filter((name) => !names.has(name));
	return missing.length > 0
		? `the archive has no ${missing.join(" or ")}, which every ${mimeType} file has`
		: undefined;
}
