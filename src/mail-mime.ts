// Builds the RFC 5322 message a draft carries, by hand. Pure: no network, no
// Gmail. Copied in shape from ops-mail's draft.ts, deliberately not shared
// (see AGENTS.md), and widened to Cc, Bcc and display names.
//
// Three things hold for every message built here. No caller-supplied value
// can add a header: a line break or control character in a recipient or a
// subject is refused, never stripped, so nothing is written that the caller
// didn't ask for. Every header line is ASCII: a non-ASCII subject or display
// name becomes RFC 2047 encoded-words. And the body is UTF-8 text/plain sent
// as base64, which sidesteps line-length, lone-dot and 8-bit problems.
//
// Plain text only, and no attachments: both are left for a follow-up.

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

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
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

export interface MessageFields {
	/** The account's own address. Never caller-supplied, so a draft can't claim another sender. */
	from: string;
	to: Mailbox[];
	cc: Mailbox[];
	bcc: Mailbox[];
	subject: string;
	body: string;
	/** The Message-ID being answered, or several separated by single spaces, which RFC 5322 allows; see safeMessageId. */
	inReplyTo?: string;
	/** The reply chain, oldest first; see safeReferences. */
	references?: string[];
}

/**
 * The complete message: headers, a blank line, the base64 body, every line
 * ending CRLF and every character ASCII. Each value is checked again here,
 * whatever the caller already checked, and a value that could add a header
 * throws MailInputError.
 */
export function buildMessage(fields: MessageFields): string {
	const from = parseMailbox(fields.from, "From");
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

	const lines = [`From: ${from.address}`];
	if (fields.to.length > 0) lines.push(addressHeader("To", fields.to));
	if (fields.cc.length > 0) lines.push(addressHeader("Cc", fields.cc));
	if (fields.bcc.length > 0) lines.push(addressHeader("Bcc", fields.bcc));
	lines.push(subjectHeader(fields.subject));
	if (inReplyTo.length > 0) lines.push(foldHeader("In-Reply-To", inReplyTo));
	if (references.length > 0) lines.push(foldHeader("References", references));
	lines.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64");

	const body = fields.body.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
	const encoded = bytesToBase64(new TextEncoder().encode(body));
	const wrapped: string[] = [];
	for (let i = 0; i < encoded.length; i += LINE_MAX) wrapped.push(encoded.slice(i, i + LINE_MAX));

	return `${lines.join("\r\n")}\r\n\r\n${wrapped.join("\r\n")}${wrapped.length > 0 ? "\r\n" : ""}`;
}

/** A built message as Gmail's `raw` field: base64url, no padding. */
export function toRaw(message: string): string {
	return bytesToBase64(new TextEncoder().encode(message)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
