// The only place gmux builds a Gmail API request.
//
// gmux can't send mail unless its owner has switched sending on for that
// account, and that is a code-level guarantee: the OAuth grant (gmail.compose)
// can send, so the Worker is what withholds it (AGENTS.md, GMX-4, GMX-20).
// Two things hold it. gmailFetch, which every other mail request goes
// through, refuses the send endpoints outright, whatever any switch says.
// gmailSend, at the bottom of this file, is the one function that can build
// a send request, and it reads the account's "Mail: send" switch itself,
// first, every time. Every mail tool calls Gmail through one of the two and
// never calls fetch on a Gmail URL itself; test/never-send.test.ts scans the
// source for anyone who does.

import { hasScopes, MAIL_DRAFT_SCOPES, normalizeEmail } from "./accounts.js";
import { isSwitchedOn } from "./capabilities.js";
import type { Env } from "./env.js";
import type { GoogleClient } from "./google.js";

export const GMAIL_API = "https://gmail.googleapis.com";

const ALLOWED_HOSTS = new Set(["gmail.googleapis.com", "www.googleapis.com"]);

// users.messages.send and users.drafts.send, in the plain, upload and
// `:send` custom-method forms. Keep this the one spelling of the patterns.
const SEND_PATH = /(messages|drafts)[/:]send(\/|$)/;
// A batch body could carry a send that can't be seen from the path.
const BATCH_PATH = /^\/batch(\/|$)/;

/** The pathname as Gmail would resolve it: decoded until stable, lower-cased, dot segments and repeated slashes removed. */
function normalisedPath(url: URL): string {
	let path = url.pathname;
	for (let i = 0; i < 10; i++) {
		const decoded = decodeURIComponent(path);
		if (decoded === path) break;
		path = decoded;
	}
	const segments: string[] = [];
	for (const segment of path.toLowerCase().split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") segments.pop();
		else segments.push(segment);
	}
	return `/${segments.join("/")}`;
}

/** True if the URL is a send or batch endpoint. A path that can't be decoded counts as one: refuse what can't be read. */
export function looksLikeSend(url: string | URL): boolean {
	try {
		const path = normalisedPath(new URL(url));
		return SEND_PATH.test(path) || BATCH_PATH.test(path);
	} catch {
		return true;
	}
}

/** Throws for any send or batch endpoint, and for any host but Google's API hosts. */
export function assertNotSend(url: string | URL): void {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("gmux never sends: refused a request to an unparseable URL");
	}
	if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname.toLowerCase()) || looksLikeSend(parsed)) {
		throw new Error(`gmux never sends: refused request to ${parsed.hostname}${parsed.pathname}`);
	}
}

/** Thrown for a request that isn't on the allowlist below. A bug in the caller, never a reach failure. */
export class GmailGuardError extends Error {
	constructor(reason: string) {
		super(`gmux mail code refused a request: ${reason}`);
		this.name = "GmailGuardError";
	}
}

// Past the send refusal above, every request must be one of the shapes listed
// here: a method, a path, the query parameters that path takes, and for a
// write the exact body it may carry. What isn't listed never reaches fetch,
// and that is how the rest of Gmail stays out of reach: permanent deletes
// (DELETE on a message or thread, the batch-delete method), importing or
// inserting mail, and every settings path that makes Gmail send on the
// account's behalf or hands the mailbox to someone else (forwarding addresses
// and auto-forwarding, the vacation responder, delegates, creating or changing
// a send-as address, IMAP and POP). Filters and send-as addresses can be
// listed and nothing more: creating or deleting a filter needs a scope gmux
// doesn't request (GMX-26), and a filter can forward mail.

/** One path segment Gmail could have issued as an id: a message, thread, draft, label or attachment. */
const ID = "[A-Za-z0-9_-]+";
// Only the account the access token belongs to. Gmail takes an address here too, and a delegate's
// token could then reach another mailbox; gmux never needs that.
const USERS = "^/gmail/v1/users/me";
const MESSAGE_ID = /^[0-9a-f]{1,32}$/i;
const LABEL_ID = /^[A-Za-z0-9_-]{1,100}$/;
const RAW = /^[A-Za-z0-9_-]+$/;

/** Gmail takes at most this many message ids in one batchModify. */
export const BATCH_MODIFY_MAX = 1000;
/** Label ids one change may add or remove, Gmail's own limit. */
export const LABEL_CHANGE_MAX = 100;

/**
 * Labels a label change may not add: SENT would make a message look sent,
 * DRAFT isn't one a message can be given, and TRASH has its own endpoints
 * (trash and untrash), which are the only way mail moves there or back.
 */
const NEVER_ADDED = ["SENT", "DRAFT", "TRASH", "SPAM"];
/** Labels a label change may not remove: DRAFT is what keeps a draft unsent, and TRASH is undone by untrash. */
const NEVER_REMOVED = ["DRAFT", "TRASH", "SPAM"];
// SPAM is on both lists because a general label change never moves mail into or out of Spam. The two
// moves that do are exact bodies, on one message or one thread, and nothing else may name SPAM.
const SPAM_MOVES = [
	{ addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] },
	{ addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] },
];
const isSpamMove = (body: Record<string, unknown>) =>
	SPAM_MOVES.some(
		(move) =>
			Object.keys(body).length === 2 &&
			JSON.stringify(body.addLabelIds) === JSON.stringify(move.addLabelIds) &&
			JSON.stringify(body.removeLabelIds) === JSON.stringify(move.removeLabelIds),
	);
/** A change to one message or one thread: a general label change, or one of the two Spam moves. */
const singleChange: BodyCheck = (body) => (isSpamMove(body) ? undefined : labelChange(body));

type BodyCheck = (body: Record<string, unknown>) => string | undefined;

const onlyKeys = (body: Record<string, unknown>, allowed: readonly string[]) =>
	Object.keys(body).find((key) => !allowed.includes(key));

function labelIds(value: unknown, forbidden: readonly string[], field: string): string | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > LABEL_CHANGE_MAX) return `${field} must list at most 100 label ids`;
	for (const id of value) {
		if (typeof id !== "string" || !LABEL_ID.test(id)) return `${field} holds something that isn't a label id`;
		if (forbidden.includes(id.toUpperCase())) return `${field} may not include ${id.toUpperCase()}`;
	}
	return undefined;
}

function labelChange(body: Record<string, unknown>, extra: readonly string[] = []): string | undefined {
	const stray = onlyKeys(body, ["addLabelIds", "removeLabelIds", ...extra]);
	if (stray !== undefined) return `a label change takes no "${stray}" field`;
	return (
		labelIds(body.addLabelIds, NEVER_ADDED, "addLabelIds") ??
		labelIds(body.removeLabelIds, NEVER_REMOVED, "removeLabelIds")
	);
}

const batchChange: BodyCheck = (body) => {
	const { ids } = body;
	if (!Array.isArray(ids) || ids.length < 1 || ids.length > BATCH_MODIFY_MAX) {
		return `ids must list 1 to ${BATCH_MODIFY_MAX} message ids`;
	}
	if (!ids.every((id) => typeof id === "string" && MESSAGE_ID.test(id)))
		return "ids holds something that isn't a message id";
	return labelChange(body, ["ids"]);
};

/** A draft's body: the message as base64url RFC 5322 text, and the thread it belongs in. Nothing else. */
const draftBody: BodyCheck = (body) => {
	const stray = onlyKeys(body, ["message"]);
	if (stray !== undefined) return `a draft takes no "${stray}" field`;
	const { message } = body;
	if (typeof message !== "object" || message === null || Array.isArray(message)) return "a draft needs a message";
	const fields = message as Record<string, unknown>;
	const strayField = onlyKeys(fields, ["raw", "threadId"]);
	if (strayField !== undefined) return `a draft's message takes no "${strayField}" field`;
	if (typeof fields.raw !== "string" || !RAW.test(fields.raw)) return "a draft's message needs base64url raw text";
	if (fields.threadId !== undefined && (typeof fields.threadId !== "string" || !MESSAGE_ID.test(fields.threadId))) {
		return "a draft's threadId isn't a thread id";
	}
	return undefined;
};

const labelResource: BodyCheck = (body) => {
	const stray = onlyKeys(body, ["id", "name", "labelListVisibility", "messageListVisibility", "color"]);
	return stray === undefined ? undefined : `a label takes no "${stray}" field`;
};

interface Rule {
	method: string;
	/** What the pathname must look like, as the URL parser resolved it and before any decoding. */
	shape: RegExp;
	query: readonly string[];
	/** Set for a request that carries a JSON body. Without it, the request must carry none. */
	body?: BodyCheck;
}

const rule = (method: string, path: string, query: readonly string[] = [], body?: BodyCheck): Rule => ({
	method,
	shape: new RegExp(`${USERS}/${path}$`),
	query,
	body,
});

const MESSAGE_READ = ["format", "metadataHeaders"];
const FORMATS = ["minimal", "metadata", "full", "raw"];

/** Every request gmux may make to Gmail. */
const RULES: readonly Rule[] = [
	rule("GET", "messages", ["q", "maxResults", "pageToken"]),
	rule("GET", `messages/${ID}`, MESSAGE_READ),
	rule("GET", `messages/${ID}/attachments/${ID}`),
	rule("POST", `messages/${ID}/modify`, [], singleChange),
	rule("POST", `messages/${ID}/(trash|untrash)`),
	rule("POST", "messages/batchModify", [], batchChange),
	rule("GET", `threads/${ID}`, MESSAGE_READ),
	rule("POST", `threads/${ID}/modify`, [], singleChange),
	rule("POST", `threads/${ID}/(trash|untrash)`),
	rule("GET", "labels"),
	rule("POST", "labels", [], labelResource),
	rule("GET", `labels/${ID}`),
	rule("PATCH", `labels/${ID}`, [], labelResource),
	rule("PUT", `labels/${ID}`, [], labelResource),
	rule("DELETE", `labels/${ID}`),
	rule("GET", "drafts", ["q", "maxResults", "pageToken"]),
	rule("POST", "drafts", [], draftBody),
	rule("GET", `drafts/${ID}`, ["format"]),
	rule("PUT", `drafts/${ID}`, [], draftBody),
	rule("DELETE", `drafts/${ID}`),
	rule("GET", "settings/filters"),
	rule("GET", "settings/sendAs"),
];

/** Throws GmailGuardError unless the request is one of RULES, body included. */
export function assertGmailRequest(method: string, url: URL, body?: unknown): void {
	const found = RULES.find((candidate) => candidate.method === method && candidate.shape.test(url.pathname));
	if (!found) throw new GmailGuardError(`${method} ${url.pathname} is not a Gmail request gmux makes`);
	for (const [name, value] of url.searchParams) {
		if (!found.query.includes(name)) throw new GmailGuardError(`${url.pathname} takes no "${name}" parameter`);
		if (name === "format" && !FORMATS.includes(value)) throw new GmailGuardError("not a message format");
	}
	if (!found.body) {
		if (body !== undefined && body !== null) throw new GmailGuardError(`${method} ${url.pathname} takes no body`);
		return;
	}
	let parsed: unknown;
	try {
		parsed = typeof body === "string" ? JSON.parse(body) : undefined;
	} catch {
		parsed = undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new GmailGuardError(`${method} ${url.pathname} needs a JSON body`);
	}
	const problem = found.body(parsed as Record<string, unknown>);
	if (problem) throw new GmailGuardError(problem);
}

/**
 * Calls the Gmail API with `accessToken`, after refusing the send endpoints
 * and anything else that isn't on the allowlist. `path` is relative to the API
 * origin.
 */
export async function gmailFetch(accessToken: string, path: string, init: RequestInit = {}): Promise<Response> {
	const url = new URL(path, GMAIL_API);
	assertNotSend(url);
	assertGmailRequest((init.method ?? "GET").toUpperCase(), url, init.body);
	const headers = new Headers(init.headers);
	// The method checked above is the method Gmail must see. A header such as X-HTTP-Method-Override
	// would have Google treat a POST as something else, so no header but the body's type gets through.
	for (const [name, value] of headers) {
		if (name !== "content-type" || value.toLowerCase() !== "application/json") {
			throw new GmailGuardError(`a Gmail request carries no "${name}" header`);
		}
	}
	headers.set("Authorization", `Bearer ${accessToken}`);
	return fetch(url, { ...init, headers });
}

// --- Sending -----------------------------------------------------------------

/** What gmux can send: a draft the account already holds, or a message built here. Nothing else. */
export type MailSend = { kind: "draft"; draftId: string } | { kind: "message"; raw: string; threadId?: string };

/**
 * What became of a send. `switchedOff`: the account's switch is off, and
 * nothing was asked of Google. `noAnswer`: the request went out and nothing
 * came back, so the message may or may not have been sent. `answer`: what
 * Gmail said.
 */
export type SendOutcome = { switchedOff: "mail-send" } | { noAnswer: true } | { answer: Response };

const DRAFT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The body of a send request, or a GmailGuardError for anything that isn't exactly one of the two shapes. */
function sendBody(send: MailSend): Record<string, unknown> {
	if (send.kind === "draft") {
		if (typeof send.draftId !== "string" || !DRAFT_ID.test(send.draftId)) {
			throw new GmailGuardError("a draft to send needs a draft id");
		}
		return { id: send.draftId };
	}
	if (send.kind !== "message" || typeof send.raw !== "string" || !RAW.test(send.raw)) {
		throw new GmailGuardError("a message to send needs base64url raw text");
	}
	if (send.threadId === undefined) return { raw: send.raw };
	if (typeof send.threadId !== "string" || !MESSAGE_ID.test(send.threadId)) {
		throw new GmailGuardError("a message's threadId isn't a thread id");
	}
	return { raw: send.raw, threadId: send.threadId };
}

/**
 * Sends mail from one account: the only function in gmux that can.
 *
 * It takes no word from its caller that sending is allowed. It reads the
 * account's "Mail: send" switch from the store itself, before anything else,
 * and answers `switchedOff` unless the owner has switched it on for exactly
 * this account. Only then does it fetch that same account's access token and
 * build the request, so the switch that was read and the mailbox that sends
 * are always the same account's.
 *
 * Never retried, here or by any caller: a send that may have gone out is
 * reported as that, not tried again.
 */
export async function gmailSend(env: Env, client: GoogleClient, named: string, send: MailSend): Promise<SendOutcome> {
	// Normalised once, here, and that one value is used for both: the switch that is read and the token that
	// sends can't be two spellings of an address.
	const account = normalizeEmail(named);
	if (!(await isSwitchedOn(env.GMUX_KV, account, "mail-send"))) return { switchedOff: "mail-send" };
	const body = JSON.stringify(sendBody(send));
	const accessToken = await hasScopes(env, client, account, MAIL_DRAFT_SCOPES);
	const url = new URL(`/gmail/v1/users/me/${send.kind === "draft" ? "drafts/send" : "messages/send"}`, GMAIL_API);
	try {
		const answer = await fetch(url, {
			method: "POST",
			headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
			body,
		});
		return { answer };
	} catch {
		return { noAnswer: true };
	}
}
