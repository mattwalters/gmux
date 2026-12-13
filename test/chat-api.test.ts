/// <reference types="vite/client" />
// The Chat guard (src/chat-api.ts): the one file every Chat request is built
// in. These tests hold four lines: a caller-supplied name can't reach another
// endpoint; a request carries only the methods, parameters and fields gmux
// uses; the two requests that create something (a message, a reaction) are
// built by one function that refuses while the capability is off, which is
// how it ships; and no other source file talks to Chat.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildChatMedia,
	buildChatRead,
	buildChatWrite,
	CHAT_SEND_ENABLED,
	type ChatEndpoint,
	ChatGuardError,
	type ChatRead,
	ChatSendDisabledError,
	type ChatWrite,
	chatDownload,
	chatFetch,
	chatSend,
	isMediaName,
	isMessageName,
	isSpaceName,
	isThreadName,
	MESSAGE_TEXT_MAX_BYTES,
	spaceOf,
	THREAD_KEY_MAX,
} from "../src/chat-api.js";

const ROOT = "https://chat.googleapis.com/v1";
const SPACE = "spaces/AAAAMpdlehY";
const MESSAGE = `${SPACE}/messages/abc.def-1_2`;
const THREAD = `${SPACE}/threads/t-1`;

afterEach(() => {
	vi.restoreAllMocks();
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
	expect(() => buildChatWrite("token", write, true)).toThrow(ChatGuardError);
	expect(() => buildChatWrite("token", write, true)).not.toThrow(ChatSendDisabledError);
	await expect(chatSend("token", write, true)).rejects.toThrow("gmux Chat code refused");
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
		await refusedRead({ endpoint: { kind: "spaces" }, query: new URLSearchParams({ orderBy: "x" }) });
		await refusedRead({ endpoint: { kind: "members", space: SPACE }, query: new URLSearchParams({ filter: "x" }) });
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

	it("ships with the capability off", () => {
		expect(CHAT_SEND_ENABLED).toBe(false);
	});

	it.each(WRITES)("builds nothing for %j while the capability is off", async (write) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		for (const off of [CHAT_SEND_ENABLED, false, undefined, 0, "", null, "true", 1, {}]) {
			expect(() => buildChatWrite("token", write, off as boolean)).toThrow(ChatSendDisabledError);
			await expect(chatSend("token", write, off as boolean)).rejects.toThrow("sending Chat messages is switched off");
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
		await chatSend("ya29.token", write, true);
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
			buildChatWrite("t", { kind: "createMessage", space: SPACE, text: "a".repeat(MESSAGE_TEXT_MAX_BYTES) }, true),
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
		expect(firstStatement).toBe("if (enabled !== true) throw new ChatSendDisabledError();");
		// Nothing else reaches the write builder, and nothing builds a request init by hand elsewhere.
		expect(api.match(/buildChatWrite\(/g)).toHaveLength(2);
		expect(api.match(/method: /g)).toHaveLength(3);
	});

	it("ships the capability off, as one marked constant, handed over in exactly two places", () => {
		expect(sources[API_SRC]).toContain("export const CHAT_SEND_ENABLED = false as boolean;");
		const tools = code(sources["../src/chat-tools.ts"] ?? "");
		expect(tools.match(/postMessageTool\(env, args, CHAT_SEND_ENABLED\)/g)).toHaveLength(1);
		expect(tools.match(/addReactionTool\(env, args, CHAT_SEND_ENABLED\)/g)).toHaveLength(1);
		// The layer in between takes the capability as an argument and never decides it.
		expect(code(sources["../src/chat.ts"] ?? "")).not.toContain("CHAT_SEND_ENABLED");
		// And no source spells a literal `true` for it.
		for (const [path, text] of Object.entries(sources)) {
			expect(text, path).not.toMatch(
				/(chatSend|buildChatWrite|postMessage|addReaction|postMessageTool|addReactionTool)\([^)]*\btrue\)/,
			);
		}
	});
});
