/// <reference types="vite/client" />
// The Chat guard (src/chat-api.ts): the one file every Chat request is built
// in. These tests hold four lines: a caller-supplied name can't reach another
// endpoint; a request carries only the methods, parameters and fields gmux
// uses; the two requests that create something (a message, a reaction) are
// built by one function that refuses while the capability is off, which is
// how it ships; and no other source file talks to Chat.

import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS, withSwitch } from "../src/capabilities.js";
import {
	buildChatMedia,
	buildChatRead,
	buildChatWrite,
	type ChatEndpoint,
	ChatGuardError,
	type ChatRead,
	ChatSendDisabledError,
	type ChatWrite,
	chatDownload,
	chatFetch,
	chatSend,
	chatSendCapability,
	chatSendCapabilityForTests,
	isChatSendCapability,
	isMediaName,
	isMessageName,
	isSpaceName,
	isThreadName,
	MESSAGE_TEXT_MAX_BYTES,
	spaceOf,
	THREAD_KEY_MAX,
} from "../src/chat-api.js";
import { resetKv, saveSwitches, staysOff, testEnv, writeDefaultSwitches } from "./helpers.js";

const ROOT = "https://chat.googleapis.com/v1";
const SPACE = "spaces/AAAAMpdlehY";
const MESSAGE = `${SPACE}/messages/abc.def-1_2`;
const THREAD = `${SPACE}/threads/t-1`;
/** The capability a switched-off account is refused, made through the seam only tests may use. */
const ON = chatSendCapabilityForTests();

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

/** Asserts the read is refused and that fetch never runs. */
async function refusedRead(read: ChatRead) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildChatRead("token", read)).toThrow(ChatGuardError);
	await expect(chatFetch("token", read)).rejects.toThrow("gmux Chat code refused");
	expect(fetchSpy).not.toHaveBeenCalled();
}

/** Asserts the write is refused even with the capability on, and that fetch never runs. */
async function refusedWrite(write: ChatWrite) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildChatWrite("token", write, ON)).toThrow(ChatGuardError);
	expect(() => buildChatWrite("token", write, ON)).not.toThrow(ChatSendDisabledError);
	await expect(chatSend("token", write, ON)).rejects.toThrow("gmux Chat code refused");
	expect(fetchSpy).not.toHaveBeenCalled();
}

describe("the reads it builds", () => {
	it.each<[ChatRead, string]>([
		[{ endpoint: { kind: "spaces" } }, `${ROOT}/spaces`],
		[
			{
				endpoint: { kind: "spaces" },
				query: new URLSearchParams({ pageSize: "100", filter: 'spaceType = "SPACE"', pageToken: "p1" }),
			},
			`${ROOT}/spaces?pageSize=100&filter=spaceType+%3D+%22SPACE%22&pageToken=p1`,
		],
		[{ endpoint: { kind: "space", space: SPACE } }, `${ROOT}/${SPACE}`],
		[
			{
				endpoint: { kind: "members", space: SPACE },
				query: new URLSearchParams({ pageSize: "25", showInvited: "true", showGroups: "true" }),
			},
			`${ROOT}/${SPACE}/members?pageSize=25&showInvited=true&showGroups=true`,
		],
		[
			{
				endpoint: { kind: "messages", space: SPACE },
				query: new URLSearchParams({ pageSize: "50", orderBy: "createTime DESC", showDeleted: "true" }),
			},
			`${ROOT}/${SPACE}/messages?pageSize=50&orderBy=createTime+DESC&showDeleted=true`,
		],
		[{ endpoint: { kind: "message", message: MESSAGE } }, `${ROOT}/${MESSAGE}`],
	])("builds %j", async (read, expected) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await chatFetch("ya29.token", read);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe("GET");
		expect((init as RequestInit).body).toBeUndefined();
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
	});

	it("allows only the query parameters each list takes, once each", async () => {
		await refusedRead({ endpoint: { kind: "spaces" }, query: new URLSearchParams({ orderBy: "createTime ASC" }) });
		await refusedRead({
			endpoint: { kind: "members", space: SPACE },
			query: new URLSearchParams({ filter: 'spaceType = "SPACE"' }),
		});
		await refusedRead({
			endpoint: { kind: "members", space: SPACE },
			query: new URLSearchParams({ useAdminAccess: "true" }),
		});
		await refusedRead({
			endpoint: { kind: "messages", space: SPACE },
			query: new URLSearchParams({ messageReplyOption: "x" }),
		});
		await refusedRead({ endpoint: { kind: "messages", space: SPACE }, query: new URLSearchParams({ alt: "media" }) });
		await refusedRead({ endpoint: { kind: "messages", space: SPACE }, query: new URLSearchParams({ key: "k" }) });
		await refusedRead({
			endpoint: { kind: "messages", space: SPACE },
			query: new URLSearchParams("pageSize=1&pageSize=2"),
		});
		// A read of one space or one message takes no query at all.
		await refusedRead({ endpoint: { kind: "space", space: SPACE }, query: new URLSearchParams({ pageSize: "1" }) });
		await refusedRead({
			endpoint: { kind: "message", message: MESSAGE },
			query: new URLSearchParams({ pageSize: "1" }),
		});
	});

	const AFTER = 'createTime > "2026-12-01T00:00:00Z"';
	const BEFORE = 'createTime < "2026-12-14T09:00:00.5-05:00"';
	const IN_THREAD = `thread.name = ${THREAD}`;

	it.each([AFTER, BEFORE, IN_THREAD, `${AFTER} AND ${BEFORE}`, `${AFTER} AND ${BEFORE} AND ${IN_THREAD}`])(
		"takes the message filter %j",
		(filter) => {
			const read: ChatRead = { endpoint: { kind: "messages", space: SPACE }, query: new URLSearchParams({ filter }) };
			expect(buildChatRead("token", read).url.searchParams.get("filter")).toBe(filter);
		},
	);

	it.each([
		"",
		"x",
		'spaceType = "SPACE"',
		`${AFTER} OR ${BEFORE}`,
		`${AFTER} AND ${AFTER}`,
		`${IN_THREAD} AND ${IN_THREAD}`,
		`${AFTER} AND `,
		`${AFTER}  AND ${BEFORE}`,
		`(${AFTER})`,
		'createTime > "yesterday"',
		'createTime >= "2026-12-01T00:00:00Z"',
		"createTime > 2026-12-01T00:00:00Z",
		'createTime > "2026-12-01T00:00:00Z" AND sender.name = "users/1"',
		'createTime > "2026-12-01T00:00:00Z"" OR text:"x',
		// A thread of another space, and a thread name that isn't one.
		"thread.name = spaces/OTHER/threads/t-1",
		`thread.name = ${THREAD} OR x`,
		`thread.name = "${THREAD}"`,
		"thread.name = spaces/../threads/t",
	])("refuses the message filter %j", async (filter) => {
		await refusedRead({ endpoint: { kind: "messages", space: SPACE }, query: new URLSearchParams({ filter }) });
	});

	it("holds a spaces filter to one kind of space, and an order to the two gmux asks for", async () => {
		for (const kind of ["SPACE", "GROUP_CHAT", "DIRECT_MESSAGE"]) {
			const query = new URLSearchParams({ filter: `spaceType = "${kind}"` });
			expect(() => buildChatRead("token", { endpoint: { kind: "spaces" }, query })).not.toThrow();
		}
		for (const filter of ["", 'spaceType = "ROOM"', 'spaceType = "SPACE" OR spaceType = "GROUP_CHAT"', AFTER]) {
			await refusedRead({ endpoint: { kind: "spaces" }, query: new URLSearchParams({ filter }) });
		}
		for (const orderBy of ["", "createTime", "createTime desc", "name ASC", "createTime DESC, name"]) {
			await refusedRead({ endpoint: { kind: "messages", space: SPACE }, query: new URLSearchParams({ orderBy }) });
		}
	});

	it("refuses an endpoint kind it doesn't know, and a write's kind passed as a read", async () => {
		await refusedRead({ endpoint: { kind: "reactions", message: MESSAGE } as unknown as ChatEndpoint });
		await refusedRead({ endpoint: { kind: "createMessage", space: SPACE } as unknown as ChatEndpoint });
		await refusedRead({ endpoint: { kind: "media", space: SPACE } as unknown as ChatEndpoint });
		await refusedRead({ endpoint: { kind: "constructor" } as unknown as ChatEndpoint });
	});
});

// Names a caller could supply to try to reach somewhere else. None is a space, a message or a thread.
const HOSTILE = [
	"",
	"spaces",
	"spaces/",
	"spaces/.",
	"spaces/..",
	"spaces/...",
	"spaces/AAAA/",
	"spaces//AAAA",
	"/spaces/AAAA",
	"spaces/AAAA/..",
	"spaces/AAAA/../BBBB",
	"spaces/../spaces/AAAA",
	"spaces/AAAA?pageSize=1",
	"spaces/AAAA#frag",
	"spaces/AAAA%2F..",
	"spaces/AAAA%2Fmessages",
	"spaces/AA AA",
	"spaces/AAAA\n",
	"spaces/AAAA\\..\\x",
	"spaces/AAAA;x",
	"spaces/AAAA:search",
	"spaces/AAAA@evil.example.com",
	"Spaces/AAAA",
	"users/123",
	"rooms/AAAA",
	"https://evil.example.com/v1/spaces/AAAA",
	"//evil.example.com/v1/spaces/AAAA",
	`spaces/${"A".repeat(201)}`,
	`spaces/AAAA${String.fromCharCode(0x202e)}`,
	`spaces/AAAA${String.fromCharCode(0xe9)}`,
];

describe("resource names", () => {
	it("takes the names Google writes", () => {
		for (const name of [SPACE, "spaces/AAAA", "spaces/a.b_c-d", "spaces/0"]) expect(isSpaceName(name), name).toBe(true);
		for (const name of [MESSAGE, "spaces/AAAA/messages/client-custom-id", "spaces/AAAA/messages/a.b"]) {
			expect(isMessageName(name), name).toBe(true);
		}
		expect(isThreadName(THREAD)).toBe(true);
		expect(spaceOf(MESSAGE)).toBe(SPACE);
		expect(spaceOf(THREAD)).toBe(SPACE);
		expect(spaceOf(SPACE)).toBeUndefined();
	});

	it.each(HOSTILE)("refuses %j as a space, and builds no request with it", async (name) => {
		expect(isSpaceName(name)).toBe(false);
		await refusedRead({ endpoint: { kind: "space", space: name } });
		await refusedRead({ endpoint: { kind: "members", space: name } });
		await refusedRead({ endpoint: { kind: "messages", space: name } });
		await refusedWrite({ kind: "createMessage", space: name, text: "hello" });
	});

	it.each([
		...HOSTILE,
		SPACE,
		`${SPACE}/messages`,
		`${SPACE}/messages/`,
		`${SPACE}/messages/..`,
		`${SPACE}/messages/m1/reactions`,
		`${SPACE}/messages/m1/reactions/r1`,
		`${SPACE}/messages/m1/attachments/a1`,
		`${SPACE}/messages/m1?x=1`,
		`${SPACE}/messages/m1%2Freactions`,
		`${SPACE}/members/m1`,
		`${SPACE}/threads/t1`,
		`${SPACE}/messages/m1/..`,
		`${SPACE}/messages/../members`,
		"spaces/../messages/m1",
	])("refuses %j as a message, and builds no request with it", async (name) => {
		expect(isMessageName(name)).toBe(false);
		await refusedRead({ endpoint: { kind: "message", message: name } });
		await refusedWrite({ kind: "createReaction", message: name, emoji: "+" });
	});

	it.each([...HOSTILE, SPACE, MESSAGE, `${SPACE}/threads/`, `${SPACE}/threads/..`, `${SPACE}/threads/t1/x`])(
		"refuses %j as a thread",
		async (name) => {
			expect(isThreadName(name)).toBe(false);
			await refusedWrite({ kind: "createMessage", space: SPACE, text: "hello", thread: { name } });
		},
	);

	it("refuses a name that isn't a string at all", async () => {
		for (const name of [undefined, null, 7, {}, ["spaces", "AAAA"]]) {
			expect(isSpaceName(name as unknown as string)).toBe(false);
			expect(isMessageName(name as unknown as string)).toBe(false);
			expect(isMediaName(name as unknown as string)).toBe(false);
		}
	});
});

describe("creating a message or a reaction", () => {
	const WRITES: ChatWrite[] = [
		{ kind: "createMessage", space: SPACE, text: "Hello" },
		{ kind: "createMessage", space: SPACE, text: "Hello", thread: { name: THREAD } },
		{ kind: "createMessage", space: SPACE, text: "Hello", thread: { threadKey: "standup" } },
		{ kind: "createReaction", message: MESSAGE, emoji: "+" },
		// Ones it would refuse anyway: the switch still answers first.
		{ kind: "createMessage", space: "spaces/..", text: "" },
		{ kind: "createReaction", message: "nope", emoji: "" },
		{ kind: "deleteMessage" } as unknown as ChatWrite,
	];

	// GMX-20: the compile-time constant is gone. The switch is the account's own, stored, and off unless its owner saved it on.
	it("ships with the capability off: with no switch saved, and with the defaults, the one function that hands it out gives null", async () => {
		expect(await chatSendCapability(testEnv, "work@example.com")).toBeNull();
		await writeDefaultSwitches(testEnv.GMUX_KV, "work@example.com");
		expect(await chatSendCapability(testEnv, "work@example.com")).toBeNull();
		expect(isChatSendCapability(await chatSendCapability(testEnv, "work@example.com"))).toBe(false);
		expect(isChatSendCapability(ON)).toBe(true);
	});

	it("hands the capability out for the account whose owner switched sending on, and for no other", async () => {
		await saveSwitches(testEnv.GMUX_KV, "work@example.com", withSwitch(DEFAULTS, "chat-send", true));
		await saveSwitches(testEnv.GMUX_KV, "home@example.com", withSwitch(DEFAULTS, "mail-send", true));
		expect(isChatSendCapability(await chatSendCapability(testEnv, "work@example.com"))).toBe(true);
		expect(await chatSendCapability(testEnv, "home@example.com")).toBeNull();
		expect(await chatSendCapability(testEnv, "nobody@example.com")).toBeNull();
		// GMX-20 review: the switch has a key of its own. Nothing but that key holding this gmux's own "on" opens
		// it: not the ordinary record naming it, and not a value that only looks like on.
		expect(
			await staysOff(
				"work@example.com",
				"chat-send",
				async () => (await chatSendCapability(testEnv, "work@example.com")) !== null,
			),
		).toEqual([]);
	});

	// Everything that isn't a capability this file made: `true` above all, and objects made to look like one.
	const NOT_A_CAPABILITY: unknown[] = [
		true,
		false,
		undefined,
		0,
		1,
		"",
		"true",
		"chat-send",
		null,
		{},
		{ capability: "chat-send" },
		Object.freeze({ capability: "chat-send" }),
		{ ...ON },
		JSON.parse(JSON.stringify(ON)),
		Object.create(ON),
		[ON],
	];

	it.each(WRITES)("builds nothing for %j without the capability, a stray true included", async (write) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		for (const off of NOT_A_CAPABILITY) {
			expect(isChatSendCapability(off)).toBe(false);
			expect(() => buildChatWrite("token", write, off as null)).toThrow(ChatSendDisabledError);
			await expect(chatSend("token", write, off as null)).rejects.toThrow("sending Chat messages is switched off");
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each<[ChatWrite, string, unknown]>([
		[{ kind: "createMessage", space: SPACE, text: "Hello" }, `${ROOT}/${SPACE}/messages`, { text: "Hello" }],
		[
			{ kind: "createMessage", space: SPACE, text: "Hello", thread: { name: THREAD } },
			`${ROOT}/${SPACE}/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`,
			{ text: "Hello", thread: { name: THREAD } },
		],
		[
			{ kind: "createMessage", space: SPACE, text: "Hello", thread: { threadKey: "standup" } },
			`${ROOT}/${SPACE}/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`,
			{ text: "Hello", thread: { threadKey: "standup" } },
		],
		[
			{ kind: "createReaction", message: MESSAGE, emoji: String.fromCodePoint(0x1f44d) },
			`${ROOT}/${MESSAGE}/reactions`,
			{ emoji: { unicode: String.fromCodePoint(0x1f44d) } },
		],
	])("with the capability on, builds %j", async (write, expected, body) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await chatSend("ya29.token", write, ON);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe("POST");
		expect(JSON.parse((init as RequestInit).body as string)).toEqual(body);
		const headers = new Headers((init as RequestInit).headers);
		expect(headers.get("Authorization")).toBe("Bearer ya29.token");
		expect(headers.get("Content-Type")).toBe("application/json");
	});

	it("carries only the fields of a message or a reaction", async () => {
		const extra = (fields: Record<string, unknown>) =>
			({ kind: "createMessage", space: SPACE, text: "Hello", ...fields }) as unknown as ChatWrite;
		await refusedWrite(extra({ cardsV2: [] }));
		await refusedWrite(extra({ attachment: [] }));
		await refusedWrite(extra({ privateMessageViewer: { name: "users/1" } }));
		await refusedWrite(extra({ messageId: "client-x" }));
		await refusedWrite(extra({ thread: { name: THREAD, threadKey: "k" } }));
		await refusedWrite(extra({ thread: {} }));
		await refusedWrite(extra({ thread: { name: THREAD, extra: 1 } }));
		await refusedWrite(extra({ thread: { threadKey: "" } }));
		await refusedWrite(extra({ thread: { threadKey: "k".repeat(THREAD_KEY_MAX + 1) } }));
		await refusedWrite(extra({ thread: { threadKey: 7 } }));
		await refusedWrite({ kind: "createReaction", message: MESSAGE, emoji: "+", extra: 1 } as unknown as ChatWrite);
		await refusedWrite({ kind: "updateMessage", message: MESSAGE, text: "x" } as unknown as ChatWrite);
		await refusedWrite({ kind: "deleteMessage", message: MESSAGE } as unknown as ChatWrite);
	});

	it("refuses a reply addressed to another space's thread", async () => {
		await refusedWrite({
			kind: "createMessage",
			space: SPACE,
			text: "Hello",
			thread: { name: "spaces/OTHER/threads/t-1" },
		});
	});

	it("refuses text that is empty, not text, or over Google's limit", async () => {
		await refusedWrite({ kind: "createMessage", space: SPACE, text: "" });
		await refusedWrite({ kind: "createMessage", space: SPACE, text: "   \n" });
		await refusedWrite({ kind: "createMessage", space: SPACE, text: 7 as unknown as string });
		await refusedWrite({ kind: "createMessage", space: SPACE, text: "a".repeat(MESSAGE_TEXT_MAX_BYTES + 1) });
		// The limit is bytes, not characters: a two-byte character counts twice.
		await refusedWrite({
			kind: "createMessage",
			space: SPACE,
			text: String.fromCharCode(0xe9).repeat(MESSAGE_TEXT_MAX_BYTES / 2 + 1),
		});
		expect(() =>
			buildChatWrite("t", { kind: "createMessage", space: SPACE, text: "a".repeat(MESSAGE_TEXT_MAX_BYTES) }, ON),
		).not.toThrow();
	});

	it("refuses an emoji that is empty, too long, or carries a control character", async () => {
		await refusedWrite({ kind: "createReaction", message: MESSAGE, emoji: "" });
		await refusedWrite({ kind: "createReaction", message: MESSAGE, emoji: "x".repeat(65) });
		await refusedWrite({ kind: "createReaction", message: MESSAGE, emoji: "a\nb" });
		await refusedWrite({ kind: "createReaction", message: MESSAGE, emoji: 7 as unknown as string });
	});
});

describe("an attachment's bytes", () => {
	const MEDIA = "ClxzcGFjZXMvQUFBQS9tZXNzYWdlcy9CQkJC-_=";

	it("come only from the media path, by GET", async () => {
		const { url, init } = buildChatMedia("ya29.token", MEDIA);
		expect(String(url)).toBe(`${ROOT}/media/${encodeURIComponent(MEDIA)}?alt=media`);
		expect(init.method).toBe("GET");
		expect(init.body).toBeUndefined();
		// A redirect would take the request, and its token, to another host: it is not followed.
		expect(init.redirect).toBe("manual");
		const nested = buildChatMedia("t", "spaces/AAAA/attachments/a+b=").url;
		expect(nested.pathname).toBe("/v1/media/spaces/AAAA/attachments/a%2Bb%3D");
		expect(nested.search).toBe("?alt=media");
	});

	it.each([
		"",
		".",
		"..",
		"a/../b",
		"../spaces/AAAA/messages",
		"a/./b",
		"a//b",
		"/a",
		"a/",
		"a?alt=json",
		"a#b",
		"a%2F..%2Fspaces",
		"a b",
		"a\nb",
		"a\\b",
		"a:b",
		"a@b",
		"https://evil.example.com/x",
		"a/b/c/d/e/f/g/h/i",
		"a".repeat(2049),
	])("refuses the media name %j", async (name) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		expect(isMediaName(name)).toBe(false);
		expect(() => buildChatMedia("token", name)).toThrow(ChatGuardError);
		await expect(chatDownload("token", name, 10)).rejects.toThrow("gmux Chat code refused");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("are returned whole when they fit", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array([1, 2, 3, 4])));
		const download = await chatDownload("token", MEDIA, 4);
		expect(download).toEqual({ outcome: "bytes", bytes: new Uint8Array([1, 2, 3, 4]) });
	});

	it("are not read at all when Google declares more than the cap", async () => {
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new Uint8Array(1024));
			},
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { headers: { "Content-Length": "5000" } }));
		expect(await chatDownload("token", MEDIA, 4096)).toEqual({ outcome: "too_large", declaredBytes: 5000 });
		expect(pulled).toBeLessThanOrEqual(1);
	});

	it("are abandoned as soon as an undeclared body passes the cap", async () => {
		let pulled = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulled++;
					controller.enqueue(new Uint8Array(1024));
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
		expect(await chatDownload("token", MEDIA, 4096)).toEqual({ outcome: "too_large" });
		// Five chunks pass 4096 bytes; the endless body was not read on.
		expect(pulled).toBeLessThanOrEqual(6);
		expect(cancelled).toBe(true);
	});

	it.each([301, 302, 303, 307, 308])("reports a %i redirect and does not follow it", async (status) => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status, headers: { Location: "https://evil.example.com/bytes" } }));
		expect(await chatDownload("token", MEDIA, 10)).toEqual({ outcome: "redirected", status });
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect((fetchSpy.mock.calls[0][1] as RequestInit).redirect).toBe("manual");
	});

	it("hands back Google's own answer when it isn't the bytes", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: { code: 404 } }, { status: 404 }));
		const download = await chatDownload("token", MEDIA, 10);
		expect(download.outcome).toBe("failed");
		if (download.outcome === "failed") expect(download.response.status).toBe(404);
	});
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("the source", () => {
	const API_SRC = "../src/chat-api.ts";
	const LAYERS = ["../src/chat.ts", "../src/chat-tools.ts"];
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);
	const code = (text: string) => text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		expect(Object.keys(sources)).toContain(API_SRC);
		for (const path of LAYERS) expect(Object.keys(sources)).toContain(path);
	});

	// Chat's own spellings only, so no other API's module can trip this and this trips no other's.
	it("spells no Chat host, path or send option outside src/chat-api.ts", () => {
		const needles = [
			"chat.googleapis.com",
			"googleapis.com/chat",
			"/v1/spaces",
			"/v1/media",
			"messagereplyoption",
			"reply_message_fallback",
			"/reactions",
			"spaces:search",
			"findDirectMessage".toLowerCase(),
		];
		for (const [path, text] of others) {
			for (const needle of needles) expect(text.toLowerCase(), `${path} contains ${needle}`).not.toContain(needle);
		}
	});

	it("calls fetch on Chat in one place only", () => {
		const api = sources[API_SRC] ?? "";
		expect(api.match(/\bfetch\(/g)).toHaveLength(1);
		for (const path of LAYERS) expect(sources[path], path).not.toMatch(/\bfetch\(/);
	});

	it("names one host, GET and POST, and no method that changes or deletes", () => {
		const api = code(sources[API_SRC] ?? "");
		expect(sources[API_SRC]).toContain('const ORIGIN = "https://chat.googleapis.com";');
		expect((sources[API_SRC] ?? "").match(/https?:\/\//g)).toHaveLength(1);
		for (const needle of ["DELETE", "PATCH", "PUT", "updateMask", "upload", "/members/", ":search", ":setup"]) {
			expect(api, needle).not.toContain(needle);
		}
	});

	it("can POST from one function only, which checks the capability first", () => {
		const api = code(sources[API_SRC] ?? "");
		expect(api.match(/"POST"/g)).toHaveLength(1);
		expect(api.match(/\/reactions`/g)).toHaveLength(1);
		const start = api.indexOf("export function buildChatWrite(");
		const end = api.indexOf("\n}\n", start);
		const body = api.slice(start, end);
		expect(start).toBeGreaterThan(-1);
		expect(body).toContain('"POST"');
		expect(body).toContain("/reactions`");
		// Its first statement is the switch.
		const firstStatement = body
			.slice(body.indexOf("{\n") + 2)
			.trim()
			.split("\n")[0]
			.trim();
		expect(firstStatement).toBe("if (!isChatSendCapability(capability)) throw new ChatSendDisabledError();");
		// Nothing builds a request init by hand elsewhere.
		expect(api.match(/method: /g)).toHaveLength(3);
	});

	it("makes a capability in one place, hands it out only for an account whose stored switch is on, and keeps the test seam out of src", () => {
		const raw = sources[API_SRC] ?? "";
		const api = code(raw);
		// GMX-20: no constant decides any more, anywhere in src.
		const everything = Object.values(sources).map(code).join("\n");
		expect(everything).not.toContain("CHAT_SEND_ENABLED");
		// One set of made capabilities, added to in one function, which two functions call.
		expect(api.match(/MINTED/g)).toHaveLength(3);
		expect(api.match(/MINTED\.add\(/g)).toHaveLength(1);
		expect(api.match(/MINTED\.has\(/g)).toHaveLength(1);
		expect(api.match(/\bmint\(/g)).toHaveLength(3);
		expect(api).toContain(
			'export async function chatSendCapability(env: Env, account: string): Promise<ChatSendCapability | null> {\n\treturn (await isSwitchedOn(env.GMUX_KV, account, "chat-send")) ? mint() : null;\n}',
		);
		expect(api).toContain("export function chatSendCapabilityForTests(): ChatSendCapability {\n\treturn mint();\n}");
		// The seam is spelled once in all of src: where it is defined.
		expect(everything.match(/chatSendCapabilityForTests/g)).toHaveLength(1);
		expect(code(sources["../src/chat.ts"] ?? "")).not.toContain("isSwitchedOn");
	});

	// Every call of the six functions on the way to a write, across all of src:
	// each is called from its one known caller, and what is passed as the
	// capability is the caller's own `capability` parameter, or, at the two
	// tool registrations, the function that hands it out. `true`, `!0`,
	// `Boolean(1)`, a local variable: none of them is either spelling.
	it("accounts for every call on the way to a write, and what each passes as the capability", () => {
		const CALLS: Record<string, { in: string; passes: string[] }> = {
			chatSendCapability: { in: "../src/chat-tools.ts", passes: ["account.email"] },
			buildChatWrite: { in: API_SRC, passes: ["capability"] },
			chatSend: { in: "../src/chat.ts", passes: ["capability"] },
			postMessage: { in: "../src/chat-tools.ts", passes: ["capability"] },
			addReaction: { in: "../src/chat-tools.ts", passes: ["capability"] },
			// GMX-20: the two tools take no capability. Each asks for its account's, inside, once resolved.
			postMessageTool: { in: "../src/chat-tools.ts", passes: ["args"] },
			addReactionTool: { in: "../src/chat-tools.ts", passes: ["args"] },
		};
		// How many times each is called. `create` in src/chat.ts stands between the two layer functions and chatSend.
		const TIMES: Record<string, number> = { chatSendCapability: 2 };
		for (const [name, expected] of Object.entries(CALLS)) {
			const found: { path: string; last: string }[] = [];
			for (const [path, text] of Object.entries(sources)) {
				const source = code(text);
				const pattern = new RegExp(`(?<![A-Za-z0-9_$.])${name}\\(`, "g");
				for (const match of source.matchAll(pattern)) {
					const before = source.slice(Math.max(0, match.index - 40), match.index);
					if (/function\s+$/.test(before)) continue;
					// The argument list, to its matching bracket.
					let depth = 0;
					let end = match.index + match[0].length - 1;
					for (; end < source.length; end++) {
						if (source[end] === "(") depth++;
						else if (source[end] === ")" && --depth === 0) break;
					}
					const args = source.slice(match.index + match[0].length, end);
					// Split on top-level commas only.
					const parts: string[] = [];
					let level = 0;
					let current = "";
					for (const char of args) {
						if ("([{".includes(char)) level++;
						if (")]}".includes(char)) level--;
						if (char === "," && level === 0) {
							parts.push(current.trim());
							current = "";
						} else current += char;
					}
					if (current.trim() !== "") parts.push(current.trim());
					found.push({ path, last: parts.at(-1) ?? "" });
				}
			}
			expect(found, `calls of ${name}`).toHaveLength(TIMES[name] ?? 1);
			for (const call of found) {
				expect(call.path, `${name} is called from ${call.path}`).toBe(expected.in);
				if (expected.passes.length > 0) expect(expected.passes, `${name} is passed ${call.last}`).toContain(call.last);
			}
		}
		// `create` is the one thing between the layer's two functions and chatSend, and passes the same parameter on.
		const layer = code(sources["../src/chat.ts"] ?? "");
		expect(layer).toContain("return create(grant.accessToken, account, write, capability, toMessage);");
		expect(layer).toMatch(/emoji: reaction\.emoji \},\n\t\tcapability,\n/);
		expect(layer.match(/\bcreate\(/g)).toHaveLength(2);
		// No source spells a boolean, or anything that makes one, next to these names.
		for (const [path, text] of Object.entries(sources)) {
			expect(code(text), path).not.toMatch(/as (unknown as )?ChatSendCapability\b/);
		}
	});
});
