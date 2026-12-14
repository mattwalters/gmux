// The only place gmux builds a Google Chat API request. A caller describes the
// request, never a path, and this file builds the URL itself from an
// allowlist: one host, seven path shapes, and the one method each may be
// called with. A space, message, thread or attachment is named by its resource
// name (`spaces/AAAA`, `spaces/AAAA/messages/BBBB`), which is checked against
// a strict pattern, taken apart and put back together one encoded segment at
// a time, so a caller-supplied name can't reach a different endpoint, or
// another API.
//
// Reads (chatFetch) are GETs with an allowlisted query. Attachment bytes
// (chatDownload) come only from the media path, and are read under a size cap
// that is enforced while the body streams.
//
// SENDING. Posting a message and adding a reaction are the only two writes,
// and both are built in one function, buildChatWrite, which checks a
// capability before anything else. Nothing else in this file can make a POST.
// The capability is not a boolean: it is an object this file made, and
// chatSendCapability makes one only while CHAT_SEND_ENABLED is on. That
// constant ships off, so no message and no reaction is created by gmux today,
// and a `true` passed anywhere in src enables nothing. There is no DELETE, PATCH
// or PUT here at all: gmux doesn't edit or delete messages, and doesn't
// create, change or delete spaces or memberships. test/chat-api.test.ts scans
// the source for anyone who talks to Chat another way.

const ORIGIN = "https://chat.googleapis.com";
const BASE = "/v1";

/**
 * Whether gmux may post Chat messages and add reactions. OFF: posting a Chat
 * message is sending, and nothing gmux does may notify another person unless
 * its owner has switched that on.
 *
 * GMX-20 turns this into a per-account switch in the admin, which ships off:
 * chatSendCapability below then takes the account's switch and decides by it,
 * and the two tool handlers in src/chat-tools.ts that call it pass the
 * account. Every layer under them already takes the capability as a
 * parameter.
 */
export const CHAT_SEND_ENABLED = false as boolean;

/**
 * Leave to post a Chat message or add a reaction. Only an object made in this
 * file counts: buildChatWrite looks it up, so `true`, or an object that
 * merely looks like one, is refused.
 */
export interface ChatSendCapability {
	readonly capability: "chat-send";
}

const MINTED = new WeakSet<object>();

function mint(): ChatSendCapability {
	const capability: ChatSendCapability = Object.freeze({ capability: "chat-send" });
	MINTED.add(capability);
	return capability;
}

/** The capability, while sending is switched on; null while it is off, which is how gmux ships. */
export function chatSendCapability(): ChatSendCapability | null {
	return CHAT_SEND_ENABLED === true ? mint() : null;
}

/**
 * A capability whatever the switch says, so the tests can run the path that
 * ships off. Nothing in src may call this: test/chat-api.test.ts fails if
 * anything does.
 */
export function chatSendCapabilityForTests(): ChatSendCapability {
	return mint();
}

/** Whether `value` is a capability this file made. */
export function isChatSendCapability(value: unknown): value is ChatSendCapability {
	return typeof value === "object" && value !== null && MINTED.has(value);
}

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class ChatGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Chat code refused a request: ${reason}`);
		this.name = "ChatGuardError";
	}
}

/** Thrown when a write is asked for while the capability is off. Nothing was built and nothing was sent. */
export class ChatSendDisabledError extends ChatGuardError {
	constructor() {
		super("sending Chat messages is switched off");
		this.name = "ChatSendDisabledError";
	}
}

/** The most bytes of text one Chat message may hold, Google's own limit. */
export const MESSAGE_TEXT_MAX_BYTES = 32_000;
/** The longest thread key Google takes. */
export const THREAD_KEY_MAX = 4_000;
const EMOJI_MAX = 64;
const SEGMENT_MAX = 200;
const MEDIA_NAME_MAX = 2_048;
const MEDIA_SEGMENTS_MAX = 8;

/** One id inside a resource name: letters, digits, `.`, `_` and `-`, and not made of dots alone. */
function isSegment(value: string): boolean {
	return value.length <= SEGMENT_MAX && /^[A-Za-z0-9._-]+$/.test(value) && !/^\.+$/.test(value);
}

/** The ids in `name` when it is `<first>/<id>` or `<first>/<id>/<second>/<id>`, exactly. */
function idsOf(name: string, first: string, second?: string): string[] | undefined {
	if (typeof name !== "string") return undefined;
	const parts = name.split("/");
	const wanted = second === undefined ? [first] : [first, second];
	if (parts.length !== wanted.length * 2) return undefined;
	const ids: string[] = [];
	for (let i = 0; i < wanted.length; i++) {
		if (parts[i * 2] !== wanted[i] || !isSegment(parts[i * 2 + 1])) return undefined;
		ids.push(parts[i * 2 + 1]);
	}
	return ids;
}

/** A space's resource name: `spaces/AAAA`. */
export function isSpaceName(name: string): boolean {
	return idsOf(name, "spaces") !== undefined;
}

/** A message's resource name: `spaces/AAAA/messages/BBBB`. */
export function isMessageName(name: string): boolean {
	return idsOf(name, "spaces", "messages") !== undefined;
}

/** A thread's resource name: `spaces/AAAA/threads/CCCC`. */
export function isThreadName(name: string): boolean {
	return idsOf(name, "spaces", "threads") !== undefined;
}

/** The space a message or thread name belongs to, as `spaces/AAAA`; undefined when it is neither. */
export function spaceOf(name: string): string | undefined {
	const ids = idsOf(name, "spaces", "messages") ?? idsOf(name, "spaces", "threads");
	return ids ? `spaces/${ids[0]}` : undefined;
}

/**
 * The name the media endpoint takes for an attachment's bytes: what Google
 * put in the attachment's `attachmentDataRef.resourceName`. Google doesn't
 * promise its shape, so it is held to segments of URL-safe and base64
 * characters, none of them `.` or `..`.
 */
export function isMediaName(name: string): boolean {
	if (typeof name !== "string" || name.length === 0 || name.length > MEDIA_NAME_MAX) return false;
	const parts = name.split("/");
	if (parts.length > MEDIA_SEGMENTS_MAX) return false;
	return parts.every((part) => /^[A-Za-z0-9._~=+-]+$/.test(part) && !/^\.+$/.test(part));
}

function spacePath(name: string): string {
	const ids = idsOf(name, "spaces");
	if (!ids) throw new ChatGuardError("not a space name");
	return `${BASE}/spaces/${encodeURIComponent(ids[0])}`;
}

function messagePath(name: string): string {
	const ids = idsOf(name, "spaces", "messages");
	if (!ids) throw new ChatGuardError("not a message name");
	return `${BASE}/spaces/${encodeURIComponent(ids[0])}/messages/${encodeURIComponent(ids[1])}`;
}

function mediaPath(name: string): string {
	if (!isMediaName(name)) throw new ChatGuardError("not an attachment's media name");
	return `${BASE}/media/${name.split("/").map(encodeURIComponent).join("/")}`;
}

/** What gmux reads from Chat. Each is a GET. */
export type ChatEndpoint =
	| { kind: "spaces" }
	| { kind: "space"; space: string }
	| { kind: "members"; space: string }
	| { kind: "messages"; space: string }
	| { kind: "message"; message: string };

export interface ChatRead {
	endpoint: ChatEndpoint;
	/** Query parameters, for a list only. */
	query?: URLSearchParams;
}

/** The two things gmux could write to Chat, once the capability is on. Each is a POST that creates. */
export type ChatWrite =
	| {
			kind: "createMessage";
			space: string;
			text: string;
			/** Reply in this thread: by its resource name, or by a key the caller chose earlier. */
			thread?: { name: string } | { threadKey: string };
	  }
	| { kind: "createReaction"; message: string; emoji: string };

type Shape = ChatEndpoint["kind"] | ChatWrite["kind"] | "media";

/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<Shape, RegExp> = {
	spaces: /^\/v1\/spaces$/,
	space: /^\/v1\/spaces\/[^/]+$/,
	members: /^\/v1\/spaces\/[^/]+\/members$/,
	messages: /^\/v1\/spaces\/[^/]+\/messages$/,
	message: /^\/v1\/spaces\/[^/]+\/messages\/[^/]+$/,
	media: /^\/v1\/media(\/[^/]+)+$/,
	createMessage: /^\/v1\/spaces\/[^/]+\/messages$/,
	createReaction: /^\/v1\/spaces\/[^/]+\/messages\/[^/]+\/reactions$/,
};

/** The query parameters a list may carry. A read of one space or one message takes none. */
const READ_PARAMS: Partial<Record<ChatEndpoint["kind"], ReadonlySet<string>>> = {
	spaces: new Set(["pageSize", "pageToken", "filter"]),
	members: new Set(["pageSize", "pageToken", "showInvited", "showGroups"]),
	messages: new Set(["pageSize", "pageToken", "filter", "orderBy", "showDeleted"]),
};

interface Built {
	url: URL;
	init: RequestInit;
}

const TIME = String.raw`"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})"`;
const SPACES_FILTER = /^spaceType = "(SPACE|GROUP_CHAT|DIRECT_MESSAGE)"$/;
const CREATED_AFTER = new RegExp(`^createTime > ${TIME}$`);
const CREATED_BEFORE = new RegExp(`^createTime < ${TIME}$`);
const THREAD_FILTER = "thread.name = ";
const ORDERS = ["createTime ASC", "createTime DESC"];

/**
 * Whether a list's `filter` is one this file's callers build: one kind of
 * space; or, for messages, at most one each of created-after, created-before
 * and a thread of the space listed, joined with AND. Anything else in a
 * filter would be Google's query language written by a caller.
 */
function isFilter(endpoint: ChatEndpoint, filter: string): boolean {
	if (endpoint.kind === "spaces") return SPACES_FILTER.test(filter);
	if (endpoint.kind !== "messages") return false;
	const seen = new Set<string>();
	for (const part of filter.split(" AND ")) {
		let kind: string;
		if (CREATED_AFTER.test(part)) kind = "after";
		else if (CREATED_BEFORE.test(part)) kind = "before";
		else if (part.startsWith(THREAD_FILTER)) {
			const thread = part.slice(THREAD_FILTER.length);
			if (!isThreadName(thread) || spaceOf(thread) !== endpoint.space) return false;
			kind = "thread";
		} else return false;
		if (seen.has(kind)) return false;
		seen.add(kind);
	}
	return true;
}

function checked(path: string, shape: Shape): URL {
	const url = new URL(path, ORIGIN);
	if (url.origin !== ORIGIN || !PATH_SHAPE[shape].test(url.pathname) || url.search !== "" || url.hash !== "") {
		throw new ChatGuardError(`${url.hostname}${url.pathname} is not a Chat path gmux uses`);
	}
	return url;
}

function readPath(endpoint: ChatEndpoint): string {
	switch (endpoint.kind) {
		case "spaces":
			return `${BASE}/spaces`;
		case "space":
			return spacePath(endpoint.space);
		case "members":
			return `${spacePath(endpoint.space)}/members`;
		case "messages":
			return `${spacePath(endpoint.space)}/messages`;
		case "message":
			return messagePath(endpoint.message);
		default:
			throw new ChatGuardError("unknown endpoint");
	}
}

/**
 * The exact URL and init for a Chat read, or a ChatGuardError. Exported so
 * the tests can see what would be sent without sending it.
 */
export function buildChatRead(accessToken: string, read: ChatRead): Built {
	const { endpoint } = read;
	const url = checked(readPath(endpoint), endpoint.kind);
	if (read.query) {
		const allowed = READ_PARAMS[endpoint.kind];
		if (!allowed) throw new ChatGuardError(`a read of ${endpoint.kind} takes no query`);
		const seen = new Set<string>();
		for (const name of read.query.keys()) {
			if (!allowed.has(name)) throw new ChatGuardError(`a read may not carry "${name}"`);
			if (seen.has(name)) throw new ChatGuardError(`"${name}" was given twice`);
			seen.add(name);
		}
		const filter = read.query.get("filter");
		if (filter !== null && !isFilter(endpoint, filter)) throw new ChatGuardError("not a filter gmux builds");
		const orderBy = read.query.get("orderBy");
		if (orderBy !== null && !ORDERS.includes(orderBy)) throw new ChatGuardError("not an order gmux asks for");
		url.search = read.query.toString();
	}
	return { url, init: { method: "GET", headers: new Headers({ Authorization: `Bearer ${accessToken}` }) } };
}

/**
 * The URL and init for an attachment's bytes: a GET on the media path, and
 * nothing else. A redirect is not followed: the token goes to this host only,
 * and wherever Google points is reported, not fetched.
 */
export function buildChatMedia(accessToken: string, mediaName: string): Built {
	const url = checked(mediaPath(mediaName), "media");
	url.search = "?alt=media";
	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	return { url, init: { method: "GET", headers, redirect: "manual" } };
}

function onlyKeys(value: object, allowed: readonly string[], what: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw new ChatGuardError(`${what} may not carry "${key}"`);
	}
}

function messageBody(write: Extract<ChatWrite, { kind: "createMessage" }>): { body: object; reply: boolean } {
	onlyKeys(write, ["kind", "space", "text", "thread"], "a message");
	if (typeof write.text !== "string" || write.text.trim() === "") throw new ChatGuardError("a message needs text");
	if (new TextEncoder().encode(write.text).length > MESSAGE_TEXT_MAX_BYTES) {
		throw new ChatGuardError("the message text is too long");
	}
	if (write.thread === undefined) return { body: { text: write.text }, reply: false };
	const thread = write.thread as { name?: unknown; threadKey?: unknown };
	onlyKeys(thread, ["name", "threadKey"], "a thread");
	if (typeof thread.name === "string" && thread.threadKey === undefined) {
		// A thread lives in one space: a reply can't be addressed to another space's thread.
		if (!isThreadName(thread.name) || spaceOf(thread.name) !== write.space) {
			throw new ChatGuardError("not a thread of this space");
		}
		return { body: { text: write.text, thread: { name: thread.name } }, reply: true };
	}
	if (typeof thread.threadKey === "string" && thread.name === undefined) {
		if (thread.threadKey === "" || thread.threadKey.length > THREAD_KEY_MAX) {
			throw new ChatGuardError("not a thread key");
		}
		return { body: { text: write.text, thread: { threadKey: thread.threadKey } }, reply: true };
	}
	throw new ChatGuardError("a thread is named by its name or by a key, one of them");
}

/** A reaction's emoji as gmux takes it: short, and with no control character in it. Google decides whether it is an emoji. */
export function isEmojiText(emoji: string): boolean {
	if (typeof emoji !== "string" || emoji.length === 0 || emoji.length > EMOJI_MAX) return false;
	for (let i = 0; i < emoji.length; i++) {
		const code = emoji.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return false;
	}
	return true;
}

function reactionBody(write: Extract<ChatWrite, { kind: "createReaction" }>): object {
	onlyKeys(write, ["kind", "message", "emoji"], "a reaction");
	if (!isEmojiText(write.emoji)) throw new ChatGuardError("not an emoji");
	return { emoji: { unicode: write.emoji } };
}

/**
 * The one function that builds a request creating a Chat message or a
 * reaction. The capability is checked before anything else: handed anything
 * but one this file made, this throws ChatSendDisabledError whatever it is
 * asked to build. Exported so the tests can see what would be sent.
 *
 * A reply (a message with a thread) asks Google to start a new thread when
 * the one named isn't there, which is what Google's own clients do.
 */
export function buildChatWrite(accessToken: string, write: ChatWrite, capability: ChatSendCapability | null): Built {
	if (!isChatSendCapability(capability)) throw new ChatSendDisabledError();
	let url: URL;
	let body: object;
	if (write.kind === "createMessage") {
		const message = messageBody(write);
		url = checked(`${spacePath(write.space)}/messages`, "createMessage");
		if (message.reply) url.search = "?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
		body = message.body;
	} else if (write.kind === "createReaction") {
		body = reactionBody(write);
		url = checked(`${messagePath(write.message)}/reactions`, "createReaction");
	} else {
		throw new ChatGuardError("unknown write");
	}
	const headers = new Headers({ Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" });
	return { url, init: { method: "POST", headers, body: JSON.stringify(body) } };
}

/** The one place a request leaves for Chat. Only ever handed what the three builders above made. */
function send(built: Built): Promise<Response> {
	return fetch(built.url, built.init);
}

/** Reads from the Chat API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function chatFetch(accessToken: string, read: ChatRead): Promise<Response> {
	return send(buildChatRead(accessToken, read));
}

/**
 * Creates a message or a reaction, when handed the capability. Without it,
 * this throws ChatSendDisabledError and fetch never runs.
 */
export async function chatSend(
	accessToken: string,
	write: ChatWrite,
	capability: ChatSendCapability | null,
): Promise<Response> {
	return send(buildChatWrite(accessToken, write, capability));
}

/**
 * What a download came to: the bytes, a body over the cap (not kept), a
 * redirect (not followed), or Google's other non-2xx answer.
 */
export type ChatDownload =
	| { outcome: "bytes"; bytes: Uint8Array }
	| { outcome: "too_large"; declaredBytes?: number }
	| { outcome: "redirected"; status: number }
	| { outcome: "failed"; response: Response };

/**
 * Downloads one attachment's bytes from the media path, keeping at most
 * `maxBytes`. A body Google declares larger is not read at all; one that
 * turns out larger is abandoned as soon as it passes the cap. Either way the
 * answer is `too_large`, never a cut-off file.
 */
export async function chatDownload(accessToken: string, mediaName: string, maxBytes: number): Promise<ChatDownload> {
	const response = await send(buildChatMedia(accessToken, mediaName));
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel();
		return { outcome: "redirected", status: response.status };
	}
	if (!response.ok) return { outcome: "failed", response };
	const declared = Number(response.headers.get("Content-Length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel();
		return { outcome: "too_large", declaredBytes: declared };
	}
	const reader = response.body?.getReader();
	if (!reader) return { outcome: "bytes", bytes: new Uint8Array(0) };
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.length;
		if (total > maxBytes) {
			await reader.cancel();
			return { outcome: "too_large" };
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return { outcome: "bytes", bytes };
}
