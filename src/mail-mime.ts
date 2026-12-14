// Builds the RFC 5322 message a draft carries, by hand. Pure: no network, no
// Gmail. Copied in shape from ops-mail's draft.ts, deliberately not shared
// (see AGENTS.md), and widened to Cc, Bcc and display names.
//
// Three things hold for every message built here. No caller-supplied value
// can add a header: a line break or control character in a recipient, a
// subject, a file name, a content type or a content id is refused, never
// stripped, so nothing is written that the caller didn't ask for. Every header
// line is ASCII: a non-ASCII subject, display name or file name becomes RFC
// 2047 encoded-words. And every body part is sent as base64, which sidesteps
// line-length, lone-dot and 8-bit problems.
//
// A plain-text message with no attachments is one text/plain part, as it
// always was. An HTML body makes multipart/alternative (the plain text first);
// inline images, referenced from the HTML by `cid:`, wrap that in
// multipart/related; other attachments wrap the lot in multipart/mixed. The
// layering follows the reference project's _prepare_gmail_message
// (taylorwilsdon/google_workspace_mcp, MIT), written out by hand here.

/** What the caller asked for can't be written as mail. Reported as a tool error, with nothing written. */
export class MailInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MailInputError";
	}
}

/** CR, LF and every other C0 and C1 control character, plus the Unicode line and paragraph separators. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const UNSAFE_HEADER_CHAR = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above, for showing a refused value
const UNSAFE_HEADER_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** A refused value, made safe to show in the refusal itself. */
function shown(value: string): string {
	const flat = value.replace(UNSAFE_HEADER_CHARS, " ").trim();
	return flat.length > 80 ? `${flat.slice(0, 80)}...` : flat;
}

/** Throws MailInputError when `value` holds a line break or control character. `field` names it in the refusal. */
export function assertHeaderSafe(value: string, field: string): void {
	if (UNSAFE_HEADER_CHAR.test(value)) {
		throw new MailInputError(
			`${field} contains a line break or control character, which a mail header can't carry: "${shown(value)}". Nothing was written.`,
		);
	}
}

/**
 * An address gmux will write into a header: ASCII local part and domain, at
 * least one dot in the domain. Stricter than RFC 5322 on purpose (no quoted
 * local parts, no comments, no internationalised addresses), so nothing in it
 * can be anything but an address.
 */
const ADDR_SPEC =
	/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const ADDRESS_MAX = 254;
const DISPLAY_NAME_MAX = 100;

export function isAddress(value: string): boolean {
	return value.length <= ADDRESS_MAX && ADDR_SPEC.test(value);
}

export interface Mailbox {
	/** The display name, unquoted. Empty when there is none. */
	name: string;
	address: string;
}

/**
 * One recipient as the caller wrote it: `jane@example.com`,
 * `Jane Doe <jane@example.com>` or `"Doe, Jane" <jane@example.com>`. Exactly
 * one address per string; anything else is refused, and so is an unquoted
 * name that could be read as a second recipient.
 */
export function parseMailbox(input: string, field: string): Mailbox {
	assertHeaderSafe(input, field);
	const trimmed = input.trim();
	const angle = /^(.*)<([^<>]*)>$/.exec(trimmed);
	const address = (angle ? angle[2] : trimmed).trim();
	let name = angle ? angle[1].trim() : "";
	let ambiguous = false;
	if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
		name = name.slice(1, -1).replace(/\\(.)/g, "$1").trim();
	} else {
		// Outside quotes these could be a second recipient, so a name carrying one must be quoted.
		ambiguous = /[<>,;"]/.test(name);
	}
	if (ambiguous || !isAddress(address)) {
		throw new MailInputError(
			`${field}: "${shown(input)}" isn't one email address gmux can write. Give each recipient as its own item, as an address or as Name <address>. Nothing was written.`,
		);
	}
	if (name.length > DISPLAY_NAME_MAX) {
		throw new MailInputError(
			`${field}: the display name for ${address} is over ${DISPLAY_NAME_MAX} characters. Nothing was written.`,
		);
	}
	return { name, address };
}

/**
 * Every address in a header Gmail returned (a From, Reply-To or To), display
 * names and comments dropped. The header is untrusted: quoted names are removed first so an
 * address-shaped name can't become a recipient, and anything that isn't a
 * plain address is left out.
 */
export function addressesIn(header: string): string[] {
	// Quoted names and (comments) go first: neither is an address, and either may hold a comma or an address-shaped string.
	const bare = header.replace(/"(?:[^"\\]|\\.)*"/g, " ").replace(/\([^()]*\)/g, " ");
	const seen = new Set<string>();
	const found: string[] = [];
	for (const item of bare.split(/[,;]/)) {
		// One list item is `Name <address>` or a bare address.
		const angled = /<([^<>]*)>/.exec(item);
		const address = (angled ? angled[1] : item).trim();
		const key = address.toLowerCase();
		if (!isAddress(address) || seen.has(key)) continue;
		seen.add(key);
		found.push(address);
	}
	return found;
}

/** A Message-ID safe to echo into In-Reply-To and References: angle brackets around printable ASCII, no spaces. Gmail's copy of the header is untrusted. */
const SAFE_MESSAGE_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>$/;
/** References kept on a reply, newest last; a long thread's oldest ids are dropped first. */
const REFERENCES_MAX = 20;

/** The Message-ID in `header`, if it is one gmux will echo. */
/** RFC 2047 encoded words in a header value, decoded. One that can't be decoded is left as it is. */
function decodeWords(value: string): string {
	// White space between two encoded words isn't part of the text (RFC 2047, 6.2).
	const joined = value.replace(/(\?=)\s+(?==\?)/g, "$1");
	return joined.replace(
		/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g,
		(word, charset: string, kind: string, data: string) => {
			try {
				const binary =
					kind.toLowerCase() === "b"
						? atob(data)
						: data
								.replaceAll("_", " ")
								.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
				return new TextDecoder(charset).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
			} catch {
				return word;
			}
		},
	);
}

/**
 * Every mailbox in an address header as it is stored or built (`"Doe, Jane"
 * <jane@example.com>, Sam <sam@example.com>, x@example.com`): the display
 * name, unquoted and with encoded words decoded, as a mail client shows it,
 * and the address. Folded lines are unfolded. An item with no plain address
 * is left out, as addressesIn leaves it out.
 */
export function mailboxesIn(header: string): Mailbox[] {
	const found: Mailbox[] = [];
	const text = header.replace(/\r?\n[ \t]+/g, " ");
	let name = "";
	let address: string | undefined;
	let quoted = false;
	let inAngle = false;
	const push = () => {
		const bare = (address ?? name).trim();
		if (isAddress(bare)) found.push({ name: address === undefined ? "" : decodeWords(name).trim(), address: bare });
		name = "";
		address = undefined;
	};
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted) {
			if (char === "\\" && i + 1 < text.length) name += text[++i];
			else if (char === '"') quoted = false;
			else name += char;
		} else if (inAngle) {
			if (char === ">") inAngle = false;
			else address += char;
		} else if (char === '"') quoted = true;
		else if (char === "<") {
			inAngle = true;
			address = "";
		} else if (char === "," || char === ";") push();
		else if (address === undefined) name += char;
	}
	push();
	return found;
}

/** A mailbox as it reads on the wire, for a result: the address, or the quoted name and the address. */
export function shownMailbox(mailbox: Mailbox): string {
	return mailbox.name === "" ? mailbox.address : `"${mailbox.name}" <${mailbox.address}>`;
}

/**
 * Whether a display name could be read as an address, or as a second
 * recipient, when the message is SENT: it contains `<` or `>`, or something
 * that is itself an email address. A mail client shows the name, and often
 * only the name, so `"ceo@example.com" <someone-else@example.com>` reads as
 * mail to the first address. Commas, quotes and everything else an ordinary
 * name carries (`Doe, Jane`, `Jane "JJ" Doe`) are fine: the encoder quotes
 * them. A draft may carry any name for its owner to look at; a send has
 * nobody to look.
 */
export function misleadingName(name: string): boolean {
	if (/[<>]/.test(name)) return true;
	return name.split(/[\s"'(),;:[\]]+/).some((token) => token.includes("@") && /^[^@]+@[^@]+$/.test(token));
}

/** The header block of a message built here (base64url), unfolded, one header per entry. */
export function builtHeaders(raw: string): { name: string; value: string }[] {
	const text = new TextDecoder().decode(base64ToBytes(raw) ?? new Uint8Array());
	const end = text.indexOf("\r\n\r\n");
	return (end === -1 ? text : text.slice(0, end))
		.replace(/\r\n[ \t]+/g, " ")
		.split("\r\n")
		.map((line) => {
			const colon = line.indexOf(":");
			return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
		});
}

export function safeMessageId(header: string | undefined): string | undefined {
	const id = header?.trim();
	return id !== undefined && SAFE_MESSAGE_ID.test(id) ? id : undefined;
}

/** The usable Message-IDs in a References or In-Reply-To header (either may hold several), capped at the newest REFERENCES_MAX. */
export function safeReferences(header: string | undefined): string[] {
	return (header ?? "")
		.split(/\s+/)
		.filter((token) => SAFE_MESSAGE_ID.test(token))
		.slice(-REFERENCES_MAX);
}

/** Standard base64 of `bytes`, built a chunk at a time so a few megabytes of attachment don't cost a string append per byte. */
export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

/** The bytes of standard or URL-safe base64, padded or not; undefined when it isn't base64. */
export function base64ToBytes(data: string): Uint8Array | undefined {
	const standard = data
		.replace(/[\r\n]/g, "")
		.replaceAll("-", "+")
		.replaceAll("_", "/")
		.replace(/=+$/, "");
	if (!/^[A-Za-z0-9+/]*$/.test(standard) || standard.length % 4 === 1) return undefined;
	let binary: string;
	try {
		binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
	} catch {
		return undefined;
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** UTF-8 bytes per encoded-word: 52 base64 characters plus the 12 of `=?UTF-8?B?` and `?=`, which with the longest header name here stays under RFC 2047's 76-character line. */
const ENCODED_WORD_BYTES = 39;

/** `text` as RFC 2047 `=?UTF-8?B?...?=` encoded-words, never splitting a code point across two. */
function encodedWords(text: string): string[] {
	const bytes = new TextEncoder().encode(text);
	const words: string[] = [];
	let start = 0;
	while (start < bytes.length) {
		let end = Math.min(start + ENCODED_WORD_BYTES, bytes.length);
		while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
		words.push(`=?UTF-8?B?${bytesToBase64(bytes.slice(start, end))}?=`);
		start = end;
	}
	return words;
}

/** A header value needs encoded-words when it isn't printable ASCII, or would itself read as an encoded-word. */
function needsEncoding(value: string): boolean {
	return !PRINTABLE_ASCII.test(value) || value.includes("=?");
}

/** The units a mailbox may be folded between. A quoted display name is one unit with its address: folding inside a quoted string isn't worth the risk. */
function mailboxUnits(mailbox: Mailbox): string[] {
	if (mailbox.name === "") return [mailbox.address];
	if (needsEncoding(mailbox.name)) return [...encodedWords(mailbox.name), `<${mailbox.address}>`];
	return [`"${mailbox.name.replace(/[\\"]/g, "\\$&")}" <${mailbox.address}>`];
}

const LINE_MAX = 76;

/** `Name: unit unit ...`, folded with CRLF and a space wherever the next unit would pass LINE_MAX. Unfolding gives the units back joined by single spaces. */
function foldHeader(name: string, units: string[]): string {
	let header = `${name}:`;
	let lineLength = header.length;
	for (const unit of units) {
		if (lineLength + 1 + unit.length > LINE_MAX && lineLength > name.length + 1) {
			header += `\r\n ${unit}`;
			lineLength = 1 + unit.length;
		} else {
			header += ` ${unit}`;
			lineLength += 1 + unit.length;
		}
	}
	return header;
}

function addressHeader(name: string, mailboxes: Mailbox[]): string {
	const units = mailboxes.flatMap((mailbox, index) => {
		const own = mailboxUnits(mailbox);
		if (index < mailboxes.length - 1) own[own.length - 1] += ",";
		return own;
	});
	return foldHeader(name, units);
}

function subjectHeader(subject: string): string {
	const trimmed = subject.trim();
	if (trimmed === "") return "Subject:";
	// Split before each word, keeping any run of spaces with the word it follows, so unfolding restores the subject exactly.
	return foldHeader("Subject", needsEncoding(trimmed) ? encodedWords(trimmed) : trimmed.split(/ (?=[^ ])/));
}

// What a value taken from somebody else's message loses before it is written
// into a draft: control characters, which become spaces, and the characters
// that reorder or hide text (bidi overrides and isolates, and the tag block).
// Kept as numbers so none of them sits in this file.
const UNWRITABLE_RANGES: readonly (readonly [number, number])[] = [
	[0x202a, 0x202e],
	[0x2066, 0x2069],
	[0xe0000, 0xe007f],
];

/**
 * Text taken from an existing message (a subject, a sender, a file name) as
 * it goes into a draft a person will send. Not sanitizeOneLine, which is for
 * showing text and would cut it short and strip what real words are spelled
 * with: here nothing is truncated, and joiners, variation selectors and the
 * soft hyphen stay, so a name in any script arrives as it was written. Line
 * breaks and control characters become spaces, so it is one header-safe line.
 */
export function writable(value: string): string {
	let out = "";
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) out += " ";
		else if (!UNWRITABLE_RANGES.some(([from, to]) => code >= from && code <= to)) out += char;
	}
	return out.replace(/ {2,}/g, " ").trim();
}

/** One file a message carries. */
export interface Attachment {
	filename: string;
	/** A `type/subtype` content type. */
	mimeType: string;
	bytes: Uint8Array;
	/** Set for an inline part the HTML body shows with `cid:<contentId>`. */
	contentId?: string;
	/** The charset of a text file's bytes, written beside its type. Dropped unless it is a plain charset name. */
	charset?: string;
}

export const FILENAME_MAX = 200;
const CONTENT_ID_MAX = 100;
/** `type/subtype`, each an RFC 2045 token: no spaces, no parameters, nothing that could start another header. */
const CONTENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
/** A content id as the reference project accepts it: no angle brackets, spaces or quotes. */
const CONTENT_ID = /^[A-Za-z0-9][A-Za-z0-9._+@-]*$/;

export function isContentType(value: string): boolean {
	return CONTENT_TYPE.test(value);
}

/** Throws MailInputError unless every part of `attachment` is fit to write into a header. */
export function assertAttachmentSafe(attachment: Attachment): void {
	const { filename, mimeType, contentId } = attachment;
	assertHeaderSafe(filename, "An attachment's file name");
	if (filename.trim() === "" || filename.length > FILENAME_MAX || /[/\\]/.test(filename)) {
		throw new MailInputError(
			`An attachment's file name must be 1 to ${FILENAME_MAX} characters with no slash: "${shown(filename)}". Nothing was written.`,
		);
	}
	if (!isContentType(mimeType)) {
		throw new MailInputError(
			`"${shown(mimeType)}" isn't a content type gmux can write for ${shown(filename)}: give type/subtype, such as application/pdf, with no parameters. Nothing was written.`,
		);
	}
	if (contentId !== undefined && (contentId.length > CONTENT_ID_MAX || !CONTENT_ID.test(contentId))) {
		throw new MailInputError(
			`"${shown(contentId)}" isn't a content id gmux can write for ${shown(filename)}: use letters, digits and . _ + - @ only. Nothing was written.`,
		);
	}
}

export type Priority = "high" | "normal" | "low";

/** The headers Outlook, Apple Mail and Thunderbird read as priority. Gmail ignores them. From the reference project's _PRIORITY_HEADERS. */
const PRIORITY_HEADERS: Record<Priority, readonly string[]> = {
	high: ["Importance: High", "X-Priority: 1 (Highest)", "Priority: urgent"],
	normal: [],
	low: ["Importance: Low", "X-Priority: 5 (Lowest)", "Priority: non-urgent"],
};

export interface MessageFields {
	/** The account's own address, or one of its verified send-as addresses. Never free text from the caller. */
	from: string;
	/** The display name beside `from`. */
	fromName?: string;
	to: Mailbox[];
	cc: Mailbox[];
	bcc: Mailbox[];
	subject: string;
	/** The plain text. With `html` it is the text alternative. */
	body: string;
	/** The HTML body, when the message has one. */
	html?: string;
	attachments?: Attachment[];
	priority?: Priority;
	/** The Message-ID being answered, or several separated by single spaces, which RFC 5322 allows; see safeMessageId. */
	inReplyTo?: string;
	/** The reply chain, oldest first; see safeReferences. */
	references?: string[];
}

/** `bytes` as base64 lines of at most LINE_MAX characters, each ending CRLF. */
function base64Body(bytes: Uint8Array): string {
	const encoded = bytesToBase64(bytes);
	const wrapped: string[] = [];
	for (let i = 0; i < encoded.length; i += LINE_MAX) wrapped.push(encoded.slice(i, i + LINE_MAX));
	return wrapped.length > 0 ? `${wrapped.join("\r\n")}\r\n` : "";
}

/** A text part's headers and body. Line breaks become CRLF first, as mail text has them. */
function textPart(subtype: "plain" | "html", text: string): string {
	const crlf = text.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
	return `Content-Type: text/${subtype}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Body(new TextEncoder().encode(crlf))}`;
}

/** A boundary no base64 body can contain (it has an underscore pair and equals signs base64 lines never start with). */
function boundary(): string {
	const random = crypto.getRandomValues(new Uint8Array(12));
	return `=_gmux_${Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function multipart(subtype: string, parts: string[], parameters = ""): string {
	const mark = boundary();
	const body = parts.map((part) => `--${mark}\r\n${part}`).join("\r\n");
	return `Content-Type: multipart/${subtype}; boundary="${mark}"${parameters}\r\n\r\n${body}\r\n--${mark}--\r\n`;
}

/** `; name="..."`-style parameter value for a file name: quoted ASCII, or encoded-words for anything else, as Gmail writes them. */
function filenameUnits(parameter: string, filename: string): string[] {
	if (!needsEncoding(filename)) return [`${parameter}="${filename.replace(/[\\"]/g, "\\$&")}"`];
	const words = encodedWords(filename);
	words[0] = `${parameter}="${words[0]}`;
	words[words.length - 1] += '"';
	return words;
}

function attachmentPart(attachment: Attachment, shownInline: boolean): string {
	assertAttachmentSafe(attachment);
	const filename = attachment.filename.trim();
	// A wrapped message can't be base64 inside message/rfc822 (RFC 2046), so it travels as a plain file.
	const type =
		attachment.mimeType.toLowerCase() === "message/rfc822" ? "application/octet-stream" : attachment.mimeType;
	// Inline only when an HTML body is there to show it; otherwise it is a file like any other.
	const inline = shownInline && attachment.contentId !== undefined;
	const lines = [
		foldHeader("Content-Type", [
			`${type};`,
			...(type.toLowerCase().startsWith("text/") && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/.test(attachment.charset ?? "")
				? [`charset=${attachment.charset};`]
				: []),
			...filenameUnits("name", filename),
		]),
		foldHeader("Content-Disposition", [`${inline ? "inline" : "attachment"};`, ...filenameUnits("filename", filename)]),
		"Content-Transfer-Encoding: base64",
	];
	if (inline) lines.push(`Content-ID: <${attachment.contentId}>`);
	return `${lines.join("\r\n")}\r\n\r\n${base64Body(attachment.bytes)}`;
}

/**
 * The complete message: headers, a blank line, the body parts, every line
 * ending CRLF and every character ASCII. Each value is checked again here,
 * whatever the caller already checked, and a value that could add a header
 * throws MailInputError.
 */
export function buildMessage(fields: MessageFields): string {
	const from = parseMailbox(fields.from, "From");
	const fromName = fields.fromName?.trim() ?? "";
	assertHeaderSafe(fromName, "The sender's display name");
	if (fromName.length > DISPLAY_NAME_MAX) {
		throw new MailInputError(`The sender's display name is over ${DISPLAY_NAME_MAX} characters. Nothing was written.`);
	}
	for (const [field, mailboxes] of [
		["To", fields.to],
		["Cc", fields.cc],
		["Bcc", fields.bcc],
	] as const) {
		for (const mailbox of mailboxes) {
			assertHeaderSafe(mailbox.name, field);
			if (!isAddress(mailbox.address)) throw new MailInputError(`${field}: not an email address. Nothing was written.`);
		}
	}
	assertHeaderSafe(fields.subject, "The subject");
	const references = fields.references ?? [];
	const inReplyTo = fields.inReplyTo === undefined ? [] : fields.inReplyTo.split(" ");
	for (const id of [...references, ...inReplyTo]) {
		if (!SAFE_MESSAGE_ID.test(id)) throw new MailInputError("A reply header isn't a Message-ID. Nothing was written.");
	}
	const priority = fields.priority ?? "normal";
	if (!Object.hasOwn(PRIORITY_HEADERS, priority)) throw new MailInputError("Not a priority. Nothing was written.");

	const lines = [
		fromName === "" ? `From: ${from.address}` : addressHeader("From", [{ name: fromName, address: from.address }]),
	];
	if (fields.to.length > 0) lines.push(addressHeader("To", fields.to));
	if (fields.cc.length > 0) lines.push(addressHeader("Cc", fields.cc));
	if (fields.bcc.length > 0) lines.push(addressHeader("Bcc", fields.bcc));
	lines.push(subjectHeader(fields.subject));
	if (inReplyTo.length > 0) lines.push(foldHeader("In-Reply-To", inReplyTo));
	if (references.length > 0) lines.push(foldHeader("References", references));
	lines.push(...PRIORITY_HEADERS[priority], "MIME-Version: 1.0");

	const attachments = fields.attachments ?? [];
	const inline =
		fields.html === undefined ? [] : attachments.filter((attachment) => attachment.contentId !== undefined);
	const attached = attachments.filter((attachment) => !inline.includes(attachment));

	let content = textPart("plain", fields.body);
	if (fields.html !== undefined) content = multipart("alternative", [content, textPart("html", fields.html)]);
	if (inline.length > 0) {
		content = multipart("related", [content, ...inline.map((attachment) => attachmentPart(attachment, true))]);
	}
	// An inline part with no HTML body to show it is an ordinary attachment, and says so.
	if (attached.length > 0) {
		content = multipart("mixed", [content, ...attached.map((attachment) => attachmentPart(attachment, false))]);
	}

	return `${lines.join("\r\n")}\r\n${content}`;
}

/** A built message as Gmail's `raw` field: base64url, no padding. */
export function toRaw(message: string): string {
	return bytesToBase64(new TextEncoder().encode(message)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
