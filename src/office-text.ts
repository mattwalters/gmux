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

import { isOverCap, readCapped } from "./bytes.js";

export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** The most bytes the parts read from one file may inflate to, all together. */
export const OFFICE_MAX_EXPANDED_BYTES = 30_000_000;
/** The most slides or worksheets read from one file. */
const MAX_PARTS = 500;
const MAX_ENTRIES = 10_000;

/** The file can't be read as the Office type it claims to be. `message` is gmux's own wording, safe to show. */
export class OfficeTextError extends Error {}

export interface ZipEntry {
	name: string;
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
			method: view.getUint16(at + 10, true),
			compressedSize: view.getUint32(at + 20, true),
			size: view.getUint32(at + 24, true),
			offset: view.getUint32(at + 42, true),
		});
		at = next;
	}
	return entries;
}

/** What may still be inflated from one file. */
interface Budget {
	left: number;
}

/** One entry's content as text. Inflation stops at the budget, whatever size the archive declares. */
async function readEntry(bytes: Uint8Array, entry: ZipEntry, budget: Budget): Promise<string> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const header = entry.offset;
	if (header + 30 > bytes.length || view.getUint32(header, true) !== 0x04034b50) {
		throw new OfficeTextError("it is not a valid Office file");
	}
	const start = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
	const data = bytes.subarray(start, start + entry.compressedSize);
	if (data.length !== entry.compressedSize) throw new OfficeTextError("it is not a valid Office file");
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
	return new TextDecoder().decode(content);
}

function tooLarge(): string {
	return `its text parts expand to more than ${OFFICE_MAX_EXPANDED_BYTES} bytes`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML character data as text: the five named entities and numeric references. */
export function decodeXmlText(value: string): string {
	return value.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
		if (body[0] !== "#") return ENTITIES[body] ?? whole;
		const code = body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

/**
 * The paragraphs of a WordprocessingML or DrawingML part, one string each:
 * the text runs (`w:t`, `a:t`) joined, a tab element as a tab and a break as a
 * line break. `ns` is the element prefix, `w` or `a`.
 */
export function paragraphTexts(xml: string, ns: "w" | "a"): string[] {
	const token = new RegExp(`<${ns}:t(?:\\s[^>]*)?>([^<]*)</${ns}:t>|<${ns}:(tab|br|cr)/>`, "g");
	const paragraphs: string[] = [];
	for (const chunk of xml.split(`</${ns}:p>`)) {
		let text = "";
		for (const match of chunk.matchAll(token)) {
			if (match[2] === undefined) text += decodeXmlText(match[1] ?? "");
			else text += match[2] === "tab" ? "\t" : "\n";
		}
		if (text !== "") paragraphs.push(text);
	}
	return paragraphs;
}

/** A workbook's shared strings, in index order. */
function sharedStrings(xml: string): string[] {
	// A phonetic run repeats the text in another script; it isn't the cell's value.
	const items = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").split("</si>");
	items.pop();
	return items.map((item) =>
		[...item.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((match) => decodeXmlText(match[1] ?? "")).join(""),
	);
}

/** One worksheet as lines: a row per line, its cells' values tab-separated, empty cells left out. */
function sheetRows(xml: string, strings: string[]): string[] {
	const rows: string[] = [];
	// A row with no cells may be self-closing; it must not swallow the row after it.
	for (const row of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
		const cells: string[] = [];
		for (const cell of (row[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
			const body = cell[2] ?? "";
			const type = /\bt="([^"]*)"/.exec(cell[1] ?? "")?.[1];
			let value: string | undefined;
			if (type === "inlineStr") {
				value = [...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((match) => match[1] ?? "").join("");
			} else {
				value = /<v(?:\s[^>]*)?>([^<]*)<\/v>/.exec(body)?.[1];
				if (value !== undefined && type === "s") value = strings[Number(value)];
			}
			if (value !== undefined && value !== "") cells.push(decodeXmlText(value));
		}
		if (cells.length > 0) rows.push(cells.join("\t"));
	}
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
 * that can be shown, when the bytes aren't that kind of file or expand past
 * the budget. An empty string is a file with no text in it.
 */
export async function officeText(bytes: Uint8Array, mimeType: string): Promise<OfficeText> {
	const entries = zipEntries(bytes);
	if (!entries) throw new OfficeTextError("it is not a valid Office file");
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	const budget: Budget = { left: OFFICE_MAX_EXPANDED_BYTES };
	const required = (name: string): ZipEntry => {
		const entry = byName.get(name);
		if (!entry) throw new OfficeTextError(`it has no ${name}, so it is not the kind of file its type says`);
		return entry;
	};
	const numbered = (pattern: RegExp): ZipEntry[] => {
		const parts = entries.filter((entry) => pattern.test(entry.name));
		if (parts.length > MAX_PARTS) throw new OfficeTextError(`it has more than ${MAX_PARTS} parts`);
		return parts.sort((a, b) => partNumber(a.name) - partNumber(b.name));
	};

	if (mimeType === DOCX) {
		const xml = await readEntry(bytes, required("word/document.xml"), budget);
		return {
			text: paragraphTexts(xml, "w").join("\n"),
			note: "Word document, read as plain text from its own XML: the body's paragraphs and table cells in order, without formatting, images, comments, headers, footers or footnotes.",
		};
	}
	if (mimeType === PPTX) {
		required("ppt/presentation.xml");
		const slides: string[] = [];
		for (const part of numbered(/^ppt\/slides\/slide\d+\.xml$/)) {
			const text = paragraphTexts(await readEntry(bytes, part, budget), "a").join("\n");
			slides.push(`Slide ${partNumber(part.name)}:\n${text || "(no text)"}`);
		}
		return {
			text: slides.join("\n\n"),
			note: "PowerPoint presentation, read as plain text from its own XML: each slide's text in file order (slide numbers are the file's part numbers, which a reordered deck may show in another order), without speaker notes, images or layout.",
		};
	}
	if (mimeType === XLSX) {
		required("xl/workbook.xml");
		const stringsEntry = byName.get("xl/sharedStrings.xml");
		const strings = stringsEntry ? sharedStrings(await readEntry(bytes, stringsEntry, budget)) : [];
		const sheets: string[] = [];
		for (const part of numbered(/^xl\/worksheets\/sheet\d+\.xml$/)) {
			const rows = sheetRows(await readEntry(bytes, part, budget), strings);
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
