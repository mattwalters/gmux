// Sending mail (GMX-20): mail_send_draft and mail_send_message, the one function that can build a
// send request (gmailSend, src/gmail.ts), and the account's "Mail: send" switch, which ships off.
//
// The sweeps over every tool are in test/never-send.test.ts. These are the send path's own tests:
// off by default, on for one account and not another, nothing a caller passes opens it, an unknown
// outcome is never something to repeat, and the result says who the message went to.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS, withOrdinary, withSwitch } from "../src/capabilities.js";
import { GmailGuardError, gmailFetch, gmailSend, type MailSend } from "../src/gmail.js";
import mcp from "../src/mcp.js";
import {
	everyTool,
	GOOGLE_CLIENT,
	listedTools,
	readMcpJson,
	resetKv,
	saveSwitches,
	seedAccount,
	seedGoogleClient,
	switchOff,
	switchOn,
	testEnv,
} from "./helpers.js";

const WORK = "work@example.com";
const HOME = "home@example.com";
const KV = testEnv.GMUX_KV;
const SECRETS = ["ya29.secret-access-token", "1//ok-refresh", "1//ok-refresh-2"];
const SEND_DRAFT = "POST /gmail/v1/users/me/drafts/send";
const SEND_MESSAGE = "POST /gmail/v1/users/me/messages/send";
const OFF_LINE = (email: string) => `"Mail: send" is switched off for ${email}.`;

async function call(name: string, args: Record<string, unknown>) {
	const request = new Request("https://gmux.test/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
	});
	const response = await mcp.fetch(request as Parameters<typeof mcp.fetch>[0], testEnv);
	const reply = (await readMcpJson(response)) as {
		result?: { isError?: boolean; content: { text: string }[] };
		error?: { message: string };
	};
	const text = reply.result?.content[0].text ?? reply.error?.message ?? "";
	for (const secret of SECRETS) expect(text).not.toContain(secret);
	return { isError: reply.result?.isError === true || reply.error !== undefined, text, firstLine: text.split("\n")[0] };
}

interface Sent {
	line: string;
	body: Record<string, unknown> | undefined;
	authorization: string | null;
}

const DRAFT = {
	id: "r-1",
	message: {
		id: "18d0001",
		threadId: "18d0001",
		labelIds: ["DRAFT"],
		payload: {
			mimeType: "text/plain",
			headers: [
				{ name: "From", value: "Work <work@example.com>" },
				{ name: "To", value: "Jane Doe <jane@example.com>, bob@example.com" },
				{ name: "Cc", value: "carol@example.com" },
				{ name: "Bcc", value: "dave@example.com" },
				{ name: "Subject", value: "Quarterly numbers" },
			],
			body: { size: 2, data: "SGk" },
		},
	},
};

const ORIGINAL = {
	id: "18c3f2a",
	threadId: "18c3f00",
	labelIds: ["INBOX"],
	payload: {
		mimeType: "text/plain",
		headers: [
			{ name: "From", value: "Jane Doe <jane@example.com>" },
			{ name: "To", value: "work@example.com" },
			{ name: "Subject", value: "Lunch?" },
			{ name: "Message-ID", value: "<abc@mail.example.com>" },
		],
		body: { size: 2, data: "SGk" },
	},
};

/**
 * Google: a token for every exchange, the draft and the original for a read, and `send` for the
 * two send endpoints (a sent message by default). Records every request to the Gmail API.
 */
function mockGoogle(send: () => Response | Promise<Response> = () => Response.json(SENT)) {
	const requests: Sent[] = [];
	let tokens = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname === "oauth2.googleapis.com") {
			tokens++;
			return Response.json({ access_token: "ya29.secret-access-token" });
		}
		const method = (init?.method ?? "GET").toUpperCase();
		const line = `${method} ${url.pathname}`;
		requests.push({
			line,
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
			authorization: new Headers(init?.headers).get("Authorization"),
		});
		if (line === SEND_DRAFT || line === SEND_MESSAGE) return send();
		if (url.pathname.includes("/drafts/")) return Response.json(DRAFT);
		if (url.pathname.includes("/messages/") || url.pathname.includes("/threads/")) return Response.json(ORIGINAL);
		return Response.json({});
	});
	return {
		requests,
		sends: () => requests.filter((request) => request.line === SEND_DRAFT || request.line === SEND_MESSAGE),
		tokens: () => tokens,
	};
}

const SENT = { id: "18e0009", threadId: "18e0009", labelIds: ["SENT"] };
const MESSAGE = { account: WORK, to: ["Jane Doe <jane@example.com>"], subject: "Hello", body: "Hi Jane" };

/** The RFC 5322 text a send request carried. */
function rawOf(sent: Sent): string {
	const raw = String(sent.body?.raw).replace(/-/g, "+").replace(/_/g, "/");
	return new TextDecoder().decode(Uint8Array.from(atob(raw), (char) => char.charCodeAt(0)));
}

beforeEach(async () => {
	await seedGoogleClient();
	await seedAccount(WORK, "1//ok-refresh");
	await seedAccount(HOME, "1//ok-refresh-2");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

describe("sending, as gmux ships", () => {
	const CALLS: [string, Record<string, unknown>][] = [
		["mail_send_draft", { account: WORK, draft_id: "r-1" }],
		["mail_send_draft", { account: "Work@Example.com", draft_id: "r-1" }],
		["mail_send_message", MESSAGE],
		["mail_send_message", { ...MESSAGE, cc: ["bob@example.com"], bcc: ["carol@example.com"], body_format: "html" }],
		["mail_send_message", { account: WORK, body: "Yes", reply_to_message_id: "18c3f2a", reply_all: true }],
		["mail_send_message", { account: WORK, body: "Yes", reply_to_thread_id: "18c3f00", quote_original: true }],
		["mail_send_message", { ...MESSAGE, attachments: [{ filename: "a.txt", text: "hello" }], include_signature: true }],
		// Arguments that are wrong in themselves still get the switch's answer when they pass the schema.
		["mail_send_message", { account: WORK, body: "" }],
		["mail_send_message", { account: WORK, body: "x", quote_original: true }],
	];

	it.each(CALLS)("%s %j is refused, naming the switch, with no request of any kind", async (name, args) => {
		const google = mockGoogle();
		const refused = await call(name, args);
		expect(refused.isError).toBe(true);
		expect(refused.firstLine).toBe(OFF_LINE(WORK));
		expect(refused.text).toContain("no request was made to Google");
		expect(refused.text).toContain("Switches page of the gmux dashboard");
		// Not Gmail, and not even the token endpoint.
		expect(google.requests).toEqual([]);
		expect(google.tokens()).toBe(0);
	});

	it("is off for an account whose switches were never saved, and for one that got the defaults at connect", async () => {
		const google = mockGoogle();
		await KV.delete(`switches:${WORK}`);
		expect((await call("mail_send_draft", { account: WORK, draft_id: "r-1" })).firstLine).toBe(OFF_LINE(WORK));
		await saveSwitches(KV, WORK, DEFAULTS);
		expect((await call("mail_send_message", MESSAGE)).firstLine).toBe(OFF_LINE(WORK));
		// Every ordinary switch on is not sending on: it is its own switch, with its own confirm step.
		await saveSwitches(
			KV,
			WORK,
			withOrdinary(DEFAULTS, () => true),
		);
		expect((await call("mail_send_message", MESSAGE)).firstLine).toBe(OFF_LINE(WORK));
		expect(google.requests).toEqual([]);
	});

	it("lists neither send tool while sending is off everywhere, and both once it is on for one account", async () => {
		const names = async () => (await listedTools()).map((tool) => tool.name);
		expect(await names()).not.toContain("mail_send_draft");
		expect(await names()).not.toContain("mail_send_message");
		await switchOn(HOME, "mail-send");
		expect(await names()).toContain("mail_send_draft");
		expect(await names()).toContain("mail_send_message");
	});

	it("says in both descriptions that it sends to other people, can't be undone, and needs the switch", async () => {
		const tools = (await everyTool()).filter((tool) => /^mail_send_/.test(tool.name));
		expect(tools.map((tool) => tool.name).sort()).toEqual(["mail_send_draft", "mail_send_message"]);
		for (const tool of tools) {
			expect(tool.description, tool.name).toContain("THIS SENDS EMAIL TO OTHER PEOPLE");
			expect(tool.description, tool.name).toContain("can't be taken back");
			expect(tool.description, tool.name).toContain('Needs the "Mail: send" switch, which ships off');
			expect(tool.description, tool.name).toContain("never retried");
			expect(tool.description, tool.name).not.toMatch(/Google (prevents|blocks|won't let)/i);
		}
	});
});

describe("sending, switched on for one account", () => {
	beforeEach(() => switchOn(WORK, "mail-send"));

	it("sends a draft as it stands, once, and says everyone it went to", async () => {
		const google = mockGoogle();
		const sent = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(sent.isError, sent.text).toBe(false);
		// The draft is read, then sent: one send, carrying the draft's id and nothing else.
		expect(google.requests.map((request) => request.line)).toEqual(["GET /gmail/v1/users/me/drafts/r-1", SEND_DRAFT]);
		expect(google.sends()[0].body).toEqual({ id: "r-1" });
		expect(google.sends()[0].authorization).toBe("Bearer ya29.secret-access-token");
		expect(sent.firstLine).toBe(`Sent from ${WORK} to 4 addresses. It can't be taken back.`);
		// GMX-20 second review: each recipient is shown as it went on the wire, display name and address
		// (was: the addresses alone).
		expect(sent.text).toContain('To: "Jane Doe" <jane@example.com>, bob@example.com');
		expect(sent.text).toContain('From: "Work" <work@example.com>');
		expect(sent.text).toContain("Cc: carol@example.com");
		expect(sent.text).toContain("Bcc: dave@example.com");
		expect(sent.text).toContain("Subject: Quarterly numbers");
		expect(sent.text).toContain("Draft r-1 was sent as it stood, and is no longer a draft.");
		expect(sent.text).toContain("Message id: 18e0009");
	});

	it("sends a new message, once, with the recipients it was given", async () => {
		const google = mockGoogle();
		const sent = await call("mail_send_message", {
			...MESSAGE,
			cc: ["bob@example.com"],
			bcc: ["carol@example.com"],
		});
		expect(sent.isError, sent.text).toBe(false);
		expect(google.requests.map((request) => request.line)).toEqual([SEND_MESSAGE]);
		const [request] = google.sends();
		expect(Object.keys(request.body ?? {})).toEqual(["raw"]);
		const raw = rawOf(request);
		expect(raw).toMatch(/^To: "?Jane Doe"? <jane@example\.com>\r$/m);
		expect(raw).toMatch(/^Cc: bob@example\.com\r$/m);
		expect(raw).toMatch(/^Bcc: carol@example\.com\r$/m);
		expect(raw).toMatch(/^Subject: Hello\r$/m);
		expect(sent.firstLine).toBe(`Sent from ${WORK} to 3 addresses. It can't be taken back.`);
		// GMX-20 second review: the recipient as it went on the wire, name and address (was: the address alone).
		expect(sent.text).toContain('To: "Jane Doe" <jane@example.com>');
		expect(sent.text).toContain("Cc: bob@example.com");
		expect(sent.text).toContain("Bcc: carol@example.com");
		expect(sent.text).toContain("Thread id: 18e0009");
	});

	it("sends a reply inside the original's thread, with the reply headers, to the original's sender", async () => {
		const google = mockGoogle();
		const sent = await call("mail_send_message", { account: WORK, body: "Yes please", reply_to_message_id: "18c3f2a" });
		expect(sent.isError, sent.text).toBe(false);
		expect(google.sends()).toHaveLength(1);
		const [request] = google.sends();
		expect(request.line).toBe(SEND_MESSAGE);
		expect(request.body?.threadId).toBe("18c3f00");
		const raw = rawOf(request);
		expect(raw).toMatch(/^In-Reply-To: <abc@mail\.example\.com>\r$/m);
		expect(raw).toMatch(/^Subject: Re: Lunch\?\r$/m);
		expect(raw).toMatch(/^To: jane@example\.com\r$/m);
		expect(sent.text).toContain("To: jane@example.com");
		expect(sent.text).toContain("In reply to: message 18c3f2a, thread 18c3f00");
	});

	it("is the account's own: on for one account sends nothing from another", async () => {
		const google = mockGoogle();
		for (const [name, args] of [
			["mail_send_draft", { account: HOME, draft_id: "r-1" }],
			["mail_send_message", { ...MESSAGE, account: HOME }],
		] as const) {
			const refused = await call(name, args);
			expect(refused.isError).toBe(true);
			expect(refused.firstLine).toBe(OFF_LINE(HOME));
		}
		expect(google.requests).toEqual([]);
		expect(google.tokens()).toBe(0);
	});

	it("refuses a message or a draft addressed to nobody before any send", async () => {
		const google = mockGoogle();
		const nobody = await call("mail_send_message", { account: WORK, subject: "Hello", body: "Hi" });
		expect(nobody.isError).toBe(true);
		expect(nobody.text).toContain("has no recipient");
		expect(nobody.text).toContain("Nothing was sent.");
		vi.restoreAllMocks();
		const empty = mockGoogle();
		vi.mocked(globalThis.fetch).mockImplementation(async (input) =>
			String(input instanceof Request ? input.url : input).includes("oauth2")
				? Response.json({ access_token: "ya29.secret-access-token" })
				: Response.json({ id: "r-1", message: { id: "m", threadId: "t", payload: { headers: [] } } }),
		);
		const draft = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(draft.isError).toBe(true);
		expect(draft.text).toBe(
			"Draft r-1 has no recipient: give at least one address in `to`, `cc` or `bcc`. Nothing was sent.",
		);
		expect(google.sends()).toEqual([]);
		expect(empty.sends()).toEqual([]);
	});

	it("says a draft or an original that isn't there isn't there, and sends nothing", async () => {
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "ya29.secret-access-token" });
			requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
			return Response.json({ error: { code: 404, message: "Not found" } }, { status: 404 });
		});
		const draft = await call("mail_send_draft", { account: WORK, draft_id: "r-404" });
		expect(draft.text).toBe(`No draft with id r-404 is visible to ${WORK}. Nothing was sent.`);
		const reply = await call("mail_send_message", { account: WORK, body: "x", reply_to_message_id: "18c3f2a" });
		expect(reply.text).toBe(`No message with id 18c3f2a is visible to ${WORK}. Nothing was sent.`);
		expect(requests.filter((line) => line.endsWith("/send"))).toEqual([]);
	});

	it("checks the switch again at the moment of sending: turned off mid-call, nothing is sent", async () => {
		// The owner switches sending off while the draft is being read.
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "ya29.secret-access-token" });
			requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
			await switchOff(WORK, "mail-send");
			return Response.json(DRAFT);
		});
		const refused = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(refused.isError).toBe(true);
		expect(refused.firstLine).toBe(OFF_LINE(WORK));
		expect(refused.text).toContain("Not sent.");
		expect(requests).toEqual(["GET /gmail/v1/users/me/drafts/r-1"]);
	});
});

// GMX-20 review, narrowed by the second review: ordinary names are sent, commas and quotes included, and the
// encoder quotes them. What isn't sent is a display name that LOOKS like an address or a second recipient: one
// containing < or >, or an email address. A draft may carry one for its owner to look at; a send has nobody to look.
describe("a display name that could be read as an address", () => {
	beforeEach(() => switchOn(WORK, "mail-send"));

	const REFUSAL = "gmux doesn't send a display name that contains < or >, or an email address";
	const draftWith = (google: ReturnType<typeof mockGoogle>, header: string, value: string) => {
		const headers = DRAFT.message.payload.headers.map((one) => (one.name === header ? { ...one, value } : one));
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const line = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
			if (url.hostname !== "oauth2.googleapis.com")
				google.requests.push({ line, body: undefined, authorization: null });
			if (line === SEND_DRAFT) return Response.json(SENT);
			return Response.json({
				access_token: "ya29.secret-access-token",
				...DRAFT,
				message: { ...DRAFT.message, payload: { ...DRAFT.message.payload, headers } },
			});
		});
	};

	const LOOKALIKES = [
		'"boss@example.com" <jane@example.com>',
		'"The Boss boss@example.com" <jane@example.com>',
		'"Boss (boss@example.com)" <jane@example.com>',
		'"boss@example.com <boss@example.com>" <jane@example.com>',
		'"Jane > Doe" <jane@example.com>',
		'"<Jane>" <jane@example.com>',
	];

	it.each(LOOKALIKES)("isn't sent to: %s", async (recipient) => {
		const google = mockGoogle();
		for (const field of ["to", "cc", "bcc"]) {
			const sent = await call("mail_send_message", { ...MESSAGE, to: ["bob@example.com"], [field]: [recipient] });
			expect(sent.isError, field).toBe(true);
			expect(sent.text, field).toContain(REFUSAL);
			expect(sent.text, field).toContain("Nothing was sent.");
		}
		// Refused before anything was asked of Google: no token, no read, no send.
		expect(google.requests).toEqual([]);
		expect(google.tokens()).toBe(0);
	});

	it.each(["ceo@example.com", "Work <ceo@example.com>", "The CEO (ceo@example.com)"])(
		"isn't sent from: %s",
		async (from_name) => {
			const google = mockGoogle();
			const sent = await call("mail_send_message", { ...MESSAGE, to: ["jane@example.com"], from_name });
			expect(sent.isError).toBe(true);
			expect(sent.text).toContain(REFUSAL);
			expect(google.requests).toEqual([]);
		},
	);

	it.each([
		["To", '"boss@example.com" <jane@example.com>'],
		["Cc", '"jane@example.com <x@example.com>" <carol@example.com>'],
		["From", '"ceo@example.com" <work@example.com>'],
		["Bcc", '"Dave <dave@example.com>" <x@example.com>'],
		// Encoded, as Gmail stores a name it had to encode: the name is `boss@example.com`.
		["To", `=?UTF-8?B?${btoa("boss@example.com")}?= <jane@example.com>`],
		["To", "=?utf-8?Q?boss=40example.com?= <jane@example.com>"],
		// And split across two encoded words, which a mail client joins.
		["To", `=?UTF-8?B?${btoa("boss@exa")}?= =?UTF-8?B?${btoa("mple.com")}?= <jane@example.com>`],
	])("a draft carrying one in %s is read and not sent: %s", async (header, value) => {
		const google = mockGoogle();
		draftWith(google, header, value);
		const sent = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(sent.isError).toBe(true);
		expect(sent.text).toContain("Draft r-1 carries the display name");
		expect(sent.text).toContain(REFUSAL);
		expect(sent.text).toContain("Nothing was sent.");
		expect(google.sends()).toEqual([]);
	});

	// Ordinary names, as people have them. Each goes out, correctly quoted, and is shown in the result as sent.
	it.each([
		['"Doe, Jane" <jane@example.com>', '"Doe, Jane" <jane@example.com>', '"Doe, Jane" <jane@example.com>'],
		[
			'"Jane \\"JJ\\" Doe" <jane@example.com>',
			'"Jane \\"JJ\\" Doe" <jane@example.com>',
			'"Jane "JJ" Doe" <jane@example.com>',
		],
		["Jane O'Doe-Smith (work) <jane@example.com>", `"Jane O'Doe-Smith (work)" <jane@example.com>`, undefined],
		['"Jane @ Work" <jane@example.com>', '"Jane @ Work" <jane@example.com>', undefined],
		["jane@example.com", "jane@example.com", "jane@example.com"],
	])("sends to %s, with the header %s", async (recipient, header, shown) => {
		const google = mockGoogle();
		const sent = await call("mail_send_message", { ...MESSAGE, to: [recipient], cc: [recipient], bcc: [recipient] });
		expect(sent.isError, sent.text).toBe(false);
		expect(google.sends()).toHaveLength(1);
		const raw = rawOf(google.sends()[0]);
		for (const field of ["To", "Cc", "Bcc"]) expect(raw.split("\r\n")).toContain(`${field}: ${header}`);
		// The result shows the name and the address, as they went.
		for (const field of ["To", "Cc", "Bcc"]) expect(sent.text.split("\n")).toContain(`${field}: ${shown ?? header}`);
	});

	it.each(["Doe, Jane", 'Jane "JJ" Doe', "Work, Inc."])(
		"sends from the name %s, quoted on the wire",
		async (from_name) => {
			const google = mockGoogle();
			const sent = await call("mail_send_message", { ...MESSAGE, from_name });
			expect(sent.isError, sent.text).toBe(false);
			const quoted = `"${from_name.replace(/"/g, '\\"')}" <${WORK}>`;
			expect(rawOf(google.sends()[0]).split("\r\n")).toContain(`From: ${quoted}`);
			expect(sent.text.split("\n")).toContain(`From: "${from_name}" <${WORK}>`);
		},
	);

	it("encodes a name that isn't ASCII, comma and all, and shows it decoded", async () => {
		const google = mockGoogle();
		const sent = await call("mail_send_message", { ...MESSAGE, to: ['"Dvořák, Antonín" <jane@example.com>'] });
		expect(sent.isError, sent.text).toBe(false);
		const to = rawOf(google.sends()[0])
			.split("\r\n")
			.find((line) => line.startsWith("To: "));
		expect(to).toMatch(/^To: (=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= )+<jane@example\.com>$/);
		expect(to).not.toContain(",");
		expect(sent.text.split("\n")).toContain('To: "Dvořák, Antonín" <jane@example.com>');
	});

	it.each([
		["To", '"Doe, Jane" <jane@example.com>, bob@example.com', 'To: "Doe, Jane" <jane@example.com>, bob@example.com'],
		["To", '"Jane \\"JJ\\" Doe" <jane@example.com>', 'To: "Jane "JJ" Doe" <jane@example.com>'],
		["From", '"Work, Inc." <work@example.com>', 'From: "Work, Inc." <work@example.com>'],
		["From", 'The "real" Work <work@example.com>', 'From: "The real Work" <work@example.com>'],
		["Cc", `=?UTF-8?B?${btoa("Doe, Jane")}?= <carol@example.com>`, 'Cc: "Doe, Jane" <carol@example.com>'],
	])("sends a draft whose %s is %s, and shows it as it went", async (header, value, line) => {
		const google = mockGoogle();
		draftWith(google, header, value);
		const sent = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(sent.isError, sent.text).toBe(false);
		expect(google.sends()).toHaveLength(1);
		expect(sent.text.split("\n")).toContain(line);
	});

	it("a draft may still carry a name gmux wouldn't send", async () => {
		mockGoogle();
		const draft = await call("mail_create_draft", { ...MESSAGE, to: ['"boss@example.com" <jane@example.com>'] });
		expect(draft.isError, draft.text).toBe(false);
	});
});

describe("a send whose outcome isn't known", () => {
	beforeEach(() => switchOn(WORK, "mail-send"));

	const UNKNOWN: [string, () => Response | Promise<Response>, string][] = [
		["a 503", () => new Response("backend error", { status: 503 }), "the message may or may not have been sent"],
		[
			"a 500",
			() => Response.json({ error: { code: 500 } }, { status: 500 }),
			"the message may or may not have been sent",
		],
		[
			"no answer",
			() => Promise.reject(new TypeError("network connection lost")),
			"the message may or may not have been sent",
		],
		["an answer that can't be read", () => new Response("<html>", { status: 200 }), "The message was probably sent"],
	];

	it.each(UNKNOWN)(
		"after %s: says it may have been sent and to check Sent, never to try again, and sends once",
		async (_, answer, says) => {
			for (const [name, args] of [
				["mail_send_draft", { account: WORK, draft_id: "r-1" }],
				["mail_send_message", MESSAGE],
			] as const) {
				vi.restoreAllMocks();
				const google = mockGoogle(answer);
				const result = await call(name, args);
				expect(result.isError).toBe(true);
				expect(result.text).toContain(says);
				expect(result.text).toContain("Check the account's Sent mail before doing anything else");
				expect(result.text).toContain("Don't send it again without looking");
				expect(result.text).not.toMatch(/try(ing)? again|retry|safe to repeat/i);
				// Not an outage that reads as "nothing happened".
				expect(result.text).not.toMatch(/^upstream_unavailable/);
				// One send, never a second.
				expect(google.sends()).toHaveLength(1);
			}
		},
	);

	it("keeps Google's own refusals apart: a 400 sent nothing, and a 401 and a 429 keep their error class", async () => {
		const refused = mockGoogle(() =>
			Response.json({ error: { code: 400, message: "Recipient address required" } }, { status: 400 }),
		);
		const bad = await call("mail_send_message", MESSAGE);
		expect(bad.isError).toBe(true);
		expect(bad.text).toBe(
			`Gmail refused to send this from ${WORK}, and nothing was sent. Google said: Recipient address required`,
		);
		expect(refused.sends()).toHaveLength(1);

		vi.restoreAllMocks();
		const expired = mockGoogle(() => Response.json({ error: { code: 401 } }, { status: 401 }));
		const reauth = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(reauth.firstLine).toBe(`reauth_required: ${WORK}`);
		expect(expired.sends()).toHaveLength(1);

		vi.restoreAllMocks();
		const limited = mockGoogle(() =>
			Response.json({ error: { code: 429, errors: [{ reason: "rateLimitExceeded" }] } }, { status: 429 }),
		);
		const later = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(later.firstLine).toBe(`upstream_unavailable: ${WORK}`);
		expect(later.text).not.toContain("may or may not have been sent");
		expect(limited.sends()).toHaveLength(1);
	});

	it("says the draft Gmail no longer has, when the send itself answers 404", async () => {
		const google = mockGoogle(() => Response.json({ error: { code: 404 } }, { status: 404 }));
		const gone = await call("mail_send_draft", { account: WORK, draft_id: "r-1" });
		expect(gone.text).toBe(`No draft with id r-1 is visible to ${WORK}. Nothing was sent.`);
		expect(google.sends()).toHaveLength(1);
	});
});

describe("gmailSend, the one function that can send", () => {
	const DRAFT_SEND: MailSend = { kind: "draft", draftId: "r-1" };
	const send = (account: string, what: MailSend = DRAFT_SEND, ...more: unknown[]) =>
		(gmailSend as (...args: unknown[]) => ReturnType<typeof gmailSend>)(testEnv, GOOGLE_CLIENT, account, what, ...more);

	it("answers switched off, and asks Google nothing, unless the account's own switch is on", async () => {
		const google = mockGoogle();
		expect(await send(WORK)).toEqual({ switchedOff: "mail-send" });
		await switchOn(HOME, "mail-send");
		expect(await send(WORK)).toEqual({ switchedOff: "mail-send" });
		expect(google.requests).toEqual([]);
		expect(google.tokens()).toBe(0);
		const sent = await send(HOME);
		expect("answer" in sent && sent.answer.ok).toBe(true);
		expect(google.sends().map((request) => request.line)).toEqual([SEND_DRAFT]);
	});

	it("takes nothing from its caller that opens it: no flag, no look-alike capability, no extra argument", async () => {
		const google = mockGoogle();
		expect(gmailSend).toHaveLength(4);
		const lookalikes: unknown[] = [
			true,
			{ capability: "mail-send" },
			Object.freeze({ capability: "mail-send" }),
			{ switchedOn: true },
			{ "mail-send": true },
			"mail-send",
		];
		for (const given of lookalikes) {
			expect(await send(WORK, DRAFT_SEND, given)).toEqual({ switchedOff: "mail-send" });
			// Nor in the request's own place: a send that claims to be allowed is still just a send.
			const dressed = { ...DRAFT_SEND, allow: given, capability: given, switchedOn: true } as MailSend;
			expect(await send(WORK, dressed)).toEqual({ switchedOff: "mail-send" });
		}
		expect(google.requests).toEqual([]);
	});

	const RECORDS: [string, unknown][] = [
		["a bare map that says it is on", { "mail-send": true }],
		["true", true],
		[
			"a record with the switch outside its switches",
			{ version: 1, savedBy: "owner", switches: {}, "mail-send": true },
		],
		[
			"a record whose extra keys say everything is on",
			{
				version: 1,
				savedBy: "owner",
				switches: { send: true, mail: true, all: true, "mail-send-all": true },
				all: true,
			},
		],
		["a record with the switch as a string", { version: 1, savedBy: "owner", switches: { "mail-send": "true" } }],
		["a record saved by nobody gmux knows", { version: 1, savedBy: "client", switches: { "mail-send": true } }],
		["another version's record", { version: 2, savedBy: "owner", switches: { "mail-send": true } }],
	];

	it.each(RECORDS)("stays shut for %s", async (_, record) => {
		const google = mockGoogle();
		await KV.put(`switches:${WORK}`, JSON.stringify(record));
		expect(await send(WORK)).toEqual({ switchedOff: "mail-send" });
		expect(await send(WORK, { kind: "message", raw: "SGk" })).toEqual({ switchedOff: "mail-send" });
		expect((await call("mail_send_draft", { account: WORK, draft_id: "r-1" })).isError).toBe(true);
		expect(google.sends()).toEqual([]);
	});

	// GMX-20 second review: the switch's own key says on, in the exact shape gmux writes, and the account's
	// record is there but can't be read. Asked directly, with no guard in front of it, gmailSend makes no request.
	it.each([
		"not json",
		"{}",
		"[]",
		JSON.stringify({ version: 2, savedBy: "owner", switches: {} }),
		JSON.stringify({ version: 1, savedBy: "owner", switches: { "mail-drafts": "yes" } }),
	])("can't send, asked directly, for an account whose record can't be read: %s", async (garbage) => {
		const google = mockGoogle();
		await switchOn(WORK, "mail-send");
		await KV.put(`switches:${WORK}`, garbage);
		expect(await send(WORK)).toEqual({ switchedOff: "mail-send" });
		expect(await send(WORK, { kind: "message", raw: "SGk" })).toEqual({ switchedOff: "mail-send" });
		expect(google.requests).toEqual([]);
		expect(google.tokens()).toBe(0);
		// With no record at all the account is on the defaults, and its own key decides.
		await KV.delete(`switches:${WORK}`);
		const sent = await send(WORK);
		expect("answer" in sent && sent.answer.ok).toBe(true);
	});

	it("builds exactly two requests, and refuses anything else it is handed", async () => {
		await saveSwitches(KV, WORK, withSwitch(DEFAULTS, "mail-send", true));
		const google = mockGoogle();
		await send(WORK, { kind: "message", raw: "SGk", threadId: "18c3f00" });
		await send(WORK, { kind: "message", raw: "SGk" });
		await send(WORK, DRAFT_SEND);
		expect(google.sends().map((request) => [request.line, request.body])).toEqual([
			[SEND_MESSAGE, { raw: "SGk", threadId: "18c3f00" }],
			[SEND_MESSAGE, { raw: "SGk" }],
			[SEND_DRAFT, { id: "r-1" }],
		]);
		const before = google.requests.length;
		const BAD: unknown[] = [
			{ kind: "draft", draftId: "../messages" },
			{ kind: "draft", draftId: "" },
			{ kind: "draft" },
			{ kind: "message", raw: "not base64url!" },
			{ kind: "message", raw: "SGk", threadId: "../x" },
			{ kind: "message" },
			{ kind: "batch", raw: "SGk" },
			{ kind: "message", raw: 5 },
		];
		for (const bad of BAD)
			await expect(send(WORK, bad as MailSend), JSON.stringify(bad)).rejects.toThrow(GmailGuardError);
		expect(google.requests.length).toBe(before);
	});

	it("leaves gmailFetch as it was: it refuses every send path, whatever the switches say", async () => {
		await switchOn(WORK, "mail-send");
		await switchOn(HOME, "mail-send");
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		for (const path of [
			"/gmail/v1/users/me/messages/send",
			"/gmail/v1/users/me/drafts/send",
			"/upload/gmail/v1/users/me/messages/send",
			"/gmail/v1/users/me/drafts:send",
			"/gmail/v1/users/me/messages/SEND",
		]) {
			await expect(gmailFetch("token", path, { method: "POST" })).rejects.toThrow("gmux never sends");
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
