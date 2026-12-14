import { describe, expect, it } from "vitest";
import {
	addressesIn,
	buildMessage,
	MailInputError,
	type MessageFields,
	parseMailbox,
	safeMessageId,
	safeReferences,
	toRaw,
} from "../src/mail-mime.js";

const FROM = "me@example.com";

function fields(overrides: Partial<MessageFields> = {}): MessageFields {
	return { from: FROM, to: [], cc: [], bcc: [], subject: "Hello", body: "Hi", ...overrides };
}

const box = (input: string) => parseMailbox(input, "To");

function bytesOf(base64: string): Uint8Array {
	return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

/** Decodes a run of RFC 2047 B encoded-words the way a mail reader does: whitespace between adjacent words is dropped. */
function decodeWords(value: string): string {
	return value
		.replace(/(\?=)\s+(=\?UTF-8\?B\?)/g, "$1$2")
		.replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b64: string) =>
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytesOf(b64)),
		);
}

/** A built message as a reader would see it: unfolded headers by lower-cased name, and the decoded body. */
function parse(message: string) {
	const split = message.indexOf("\r\n\r\n");
	const headerLines = message
		.slice(0, split)
		.replace(/\r\n(?=[ \t])/g, "")
		.split("\r\n");
	const headers = new Map<string, string>();
	for (const line of headerLines) {
		const colon = line.indexOf(":");
		headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
	}
	const body = new TextDecoder().decode(bytesOf(message.slice(split + 4).replace(/\r\n/g, "")));
	return { headers, headerNames: headerLines.map((line) => line.slice(0, line.indexOf(":"))), body };
}

/** Every line ends CRLF with no stray CR or LF, is ASCII, and fits the line limit. */
function expectWellFormed(message: string, lineMax = 76) {
	expect(message).toMatch(/^[\x20-\x7e\r\n]*$/);
	expect(message.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
	for (const line of message.split("\r\n")) expect(line.length).toBeLessThanOrEqual(lineMax);
}

describe("buildMessage", () => {
	it("writes a plain ASCII message exactly", () => {
		const message = buildMessage(
			fields({ to: [box("jane@example.com")], cc: [box("Bob Roe <bob@example.com>")], body: "Hi\nthere" }),
		);
		expect(message).toBe(
			[
				"From: me@example.com",
				"To: jane@example.com",
				'Cc: "Bob Roe" <bob@example.com>',
				"Subject: Hello",
				"MIME-Version: 1.0",
				"Content-Type: text/plain; charset=UTF-8",
				"Content-Transfer-Encoding: base64",
				"",
				btoa("Hi\r\nthere"),
				"",
			].join("\r\n"),
		);
	});

	it("leaves out the recipient headers it has nobody for, and keeps an empty subject as a bare header", () => {
		const { headerNames } = parse(buildMessage(fields({ subject: "  " })));
		expect(headerNames).toEqual(["From", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
	});

	it("encodes a non-ASCII subject as UTF-8 encoded-words that decode back to it", () => {
		const subject = "Réunion 日本語 — déjà vu 🎉";
		const message = buildMessage(fields({ subject }));
		expectWellFormed(message);
		const written = parse(message).headers.get("subject") as string;
		expect(written).toMatch(/^=\?UTF-8\?B\?/);
		expect(decodeWords(written)).toBe(subject);
	});

	it("never splits a code point across two encoded-words, however long the subject", () => {
		for (const unit of ["é", "日", "🎉", "a🎉é日"]) {
			for (let pad = 0; pad < 4; pad++) {
				const subject = "x".repeat(pad) + unit.repeat(60);
				const message = buildMessage(fields({ subject }));
				expectWellFormed(message);
				const written = parse(message).headers.get("subject") as string;
				// decodeWords decodes each word on its own with a fatal decoder: a split code point throws.
				for (const word of written.split(" ")) expect(() => decodeWords(word)).not.toThrow();
				expect(decodeWords(written)).toBe(subject);
			}
		}
	});

	it("folds a long ASCII subject at spaces, and unfolding restores it exactly", () => {
		const subject = `Quarterly  planning ${"word ".repeat(40)}end`;
		const message = buildMessage(fields({ subject }));
		expectWellFormed(message);
		expect(message).toContain("\r\n ");
		expect(parse(message).headers.get("subject")).toBe(subject);
	});

	it("encodes a subject that would itself read as an encoded-word", () => {
		const subject = "=?UTF-8?B?aGk=?=";
		const written = parse(buildMessage(fields({ subject }))).headers.get("subject") as string;
		expect(written).not.toBe(subject);
		expect(decodeWords(written)).toBe(subject);
	});

	it("quotes an ASCII display name, escaping quotes and backslashes", () => {
		const message = buildMessage(
			fields({ to: [box('"Doe, \\"JD\\" Jane" <jane@example.com>'), box("b@example.com")] }),
		);
		expect(parse(message).headers.get("to")).toBe('"Doe, \\"JD\\" Jane" <jane@example.com>, b@example.com');
	});

	it("encodes a non-ASCII display name and keeps the address in the clear", () => {
		const name = "Søren Kierkegård-Jørgensen von Müller-Lüdenscheidt zu Österreich";
		const message = buildMessage(fields({ to: [box(`${name} <soren@example.com>`), box("b@example.com")] }));
		expectWellFormed(message);
		const to = parse(message).headers.get("to") as string;
		expect(to.endsWith("<soren@example.com>, b@example.com")).toBe(true);
		expect(decodeWords(to.slice(0, to.indexOf(" <soren")))).toBe(name);
	});

	it("folds a long recipient list between addresses", () => {
		const to = Array.from({ length: 30 }, (_, i) => box(`person${i}@example.com`));
		const message = buildMessage(fields({ to }));
		expectWellFormed(message);
		expect(parse(message).headers.get("to")).toBe(to.map((mailbox) => mailbox.address).join(", "));
	});

	it("sends the body as wrapped base64 UTF-8 with CRLF line endings, whatever it was given", () => {
		const body = `Ligne un é\r\nline two\rline three\n${"long ".repeat(200)}\nBcc: evil@example.com\n日本語`;
		const message = buildMessage(fields({ body }));
		expectWellFormed(message);
		const parsed = parse(message);
		expect(parsed.body).toBe(body.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n"));
		// A header-shaped body line stays in the body: it is base64 like the rest.
		expect(parsed.headers.has("bcc")).toBe(false);
		expect(message).not.toContain("evil@example.com");
	});

	it("writes In-Reply-To and References for a reply", () => {
		const references = Array.from({ length: 6 }, (_, i) => `<ref-${i}-${"x".repeat(20)}@mail.example.com>`);
		const message = buildMessage(fields({ inReplyTo: references[5], references }));
		expectWellFormed(message);
		const { headers } = parse(message);
		expect(headers.get("in-reply-to")).toBe(references[5]);
		expect(headers.get("references")).toBe(references.join(" "));
	});

	it("writes several Message-IDs in In-Reply-To, and refuses a list holding anything else", () => {
		const ids = "<a@mail.example.com> <b@mail.example.com>";
		expect(parse(buildMessage(fields({ inReplyTo: ids }))).headers.get("in-reply-to")).toBe(ids);
		expect(() => buildMessage(fields({ inReplyTo: `${ids}  <c@mail.example.com>` }))).toThrow(MailInputError);
		expect(() => buildMessage(fields({ inReplyTo: `${ids} Bcc:` }))).toThrow(MailInputError);
	});

	it("is From the account and nobody else", () => {
		expect(parse(buildMessage(fields())).headers.get("from")).toBe(FROM);
		expect(() => buildMessage(fields({ from: "me@example.com\r\nBcc: evil@example.com" }))).toThrow(MailInputError);
	});
});

describe("header injection", () => {
	const BREAKS = [
		"\r\n",
		"\n",
		"\r",
		"\0",
		"\t",
		"\x0b",
		"\x7f",
		"\x85",
		String.fromCharCode(0x2028),
		String.fromCharCode(0x2029),
	];

	it.each(BREAKS.map((char) => [JSON.stringify(char), char]))("refuses %s in a recipient", (_, char) => {
		for (const input of [
			`jane@example.com${char}Bcc: evil@example.com`,
			`Jane${char}Bcc: evil@example.com <jane@example.com>`,
			`${char}jane@example.com`,
		]) {
			expect(() => parseMailbox(input, "To")).toThrow(MailInputError);
		}
	});

	it.each(BREAKS.map((char) => [JSON.stringify(char), char]))("refuses %s in a subject", (_, char) => {
		expect(() => buildMessage(fields({ subject: `Hello${char}Bcc: evil@example.com` }))).toThrow(MailInputError);
	});

	it("refuses a control character that reaches buildMessage without going through parseMailbox", () => {
		const forged = { name: "Jane\r\nBcc: evil@example.com", address: "jane@example.com" };
		for (const key of ["to", "cc", "bcc"] as const) {
			expect(() => buildMessage(fields({ [key]: [forged] }))).toThrow(MailInputError);
			expect(() =>
				buildMessage(fields({ [key]: [{ name: "", address: "jane@example.com\r\nBcc: e@example.com" }] })),
			).toThrow(MailInputError);
		}
	});

	it("refuses a reply header that isn't a Message-ID", () => {
		for (const id of [
			"<a@b>\r\nBcc: evil@example.com",
			"no-brackets@example.com",
			"<a b@example.com>",
			"<é@example.com>",
		]) {
			expect(() => buildMessage(fields({ inReplyTo: id }))).toThrow(MailInputError);
			expect(() => buildMessage(fields({ references: [id] }))).toThrow(MailInputError);
		}
	});

	it("names the field and never echoes the break in its refusal", () => {
		try {
			parseMailbox("jane@example.com\r\nBcc: evil@example.com", "Cc");
			expect.unreachable();
		} catch (error) {
			const message = (error as Error).message;
			expect(message).toMatch(/^Cc contains a line break/);
			expect(message).not.toMatch(/[\r\n]/);
			expect(message).toContain("Nothing was written.");
		}
	});
});

describe("parseMailbox", () => {
	it("reads an address, a named address and a quoted name", () => {
		expect(box(" jane@example.com ")).toEqual({ name: "", address: "jane@example.com" });
		expect(box("Jane Doe <jane@example.com>")).toEqual({ name: "Jane Doe", address: "jane@example.com" });
		expect(box('"Doe, Jane" <jane@example.com>')).toEqual({ name: "Doe, Jane", address: "jane@example.com" });
		expect(box("<jane@example.com>")).toEqual({ name: "", address: "jane@example.com" });
	});

	it.each([
		"a@example.com, b@example.com",
		"a@example.com b@example.com",
		"Jane <a@example.com>, <b@example.com>",
		"not an address",
		"jane@localhost",
		"jane@@example.com",
		"jane@exa mple.com",
		"jané@example.com",
		"jane@example.com>",
		"",
		`${"a".repeat(65)}@example.com`,
	])("refuses %j", (input) => {
		expect(() => box(input)).toThrow(MailInputError);
	});

	it("refuses a display name that is too long", () => {
		expect(() => box(`${"n".repeat(101)} <jane@example.com>`)).toThrow(/display name/);
	});
});

describe("what a reply takes from the original", () => {
	it("takes addresses from a header, and never an address-shaped display name", () => {
		expect(addressesIn("Jane Doe <jane@example.com>")).toEqual(["jane@example.com"]);
		expect(addressesIn("jane@example.com")).toEqual(["jane@example.com"]);
		expect(addressesIn('"evil@example.com" <jane@example.com>')).toEqual(["jane@example.com"]);
		expect(addressesIn("A <a@example.com>, B <b@example.com>, a <A@example.com>")).toEqual([
			"a@example.com",
			"b@example.com",
		]);
		expect(addressesIn("a@example.com, b@example.com")).toEqual(["a@example.com", "b@example.com"]);
		expect(addressesIn("Mailer Daemon")).toEqual([]);
		expect(addressesIn("jane@example.com (Jane, the evil@example.com one)")).toEqual(["jane@example.com"]);
		expect(addressesIn('A <a@example.com>, c@example.com; "x, y" <d@example.com>')).toEqual([
			"a@example.com",
			"c@example.com",
			"d@example.com",
		]);
		expect(addressesIn("Jane <jane@example.com\r\nBcc: evil@example.com>")).toEqual([]);
	});

	it("echoes only a Message-ID that is one", () => {
		expect(safeMessageId(" <abc.123@mail.example.com> ")).toBe("<abc.123@mail.example.com>");
		for (const bad of [
			undefined,
			"",
			"abc@example.com",
			"<a b@example.com>",
			"<a@b>\r\nBcc: x@example.com",
			"<<a@b>>",
		]) {
			expect(safeMessageId(bad)).toBeUndefined();
		}
	});

	it("keeps the usable References, newest twenty", () => {
		expect(safeReferences("<a@x.example>  junk\r\n <b@x.example> <c d@x.example>")).toEqual([
			"<a@x.example>",
			"<b@x.example>",
		]);
		const many = Array.from({ length: 25 }, (_, i) => `<r${i}@x.example>`);
		expect(safeReferences(many.join(" "))).toEqual(many.slice(5));
		expect(safeReferences(undefined)).toEqual([]);
	});
});

describe("toRaw", () => {
	it("is base64url with no padding, and decodes back to the message", () => {
		const message = buildMessage(fields({ subject: "ÿÿÿ>>>???", body: "ÿ?>" }));
		const raw = toRaw(message);
		expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(atob(raw.replaceAll("-", "+").replaceAll("_", "/"))).toBe(message);
	});
});
