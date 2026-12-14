// The mail read layer: search, one message, one thread. Read-only, and every
// request goes through gmailFetch (src/gmail.ts), which refuses the send and
// batch endpoints (GMX-4). This file builds no Gmail URL of its own: its paths
// are relative, and the origin lives in src/gmail.ts alone. The request
// helpers here are shared with the write layers (src/mail-drafts.ts,
// src/mail-labels.ts), so there is one way to call Gmail and map its failures.
//
// Gmail's list endpoint returns only ids, so each search hit costs one more
// request for its headers. A Worker on the free plan may make 50 subrequests
// per invocation, and a "too many subrequests" throw would read as a Google
// outage, so a search takes an explicit budget (metadataBudget) and says
// honestly when it cut a result short.

import { hasScopes, MAIL_READ_SCOPES } from "./accounts.js";
import { json, type Refusal, record, rejection, text } from "./api-shapes.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { GmailGuardError, gmailFetch } from "./gmail.js";
import { apiError, errorReasonsOf, type GoogleClient } from "./google.js";
import { MAX_PART_DEPTH, type MailHeader, type MailPart, sanitizeOneLine } from "./mail-text.js";

// Re-exported so the mail write layers keep one import for calling Gmail.
export { isRefusal, json, type Refusal, record, text } from "./api-shapes.js";

export const GMAIL = "Gmail API";
export const USER = "/gmail/v1/users/me";

/** Subrequests one search may spend across every account, under the free plan's 50 with margin. */
export const SEARCH_SUBREQUEST_BUDGET = 45;

/**
 * How many hits per account get their headers fetched. Each account spends two
 * subrequests before any hit (a token refresh and the list), so the rest of
 * the budget is shared out evenly. At least one, and never more than `limit`.
 */
export function metadataBudget(accountCount: number, limit: number): number {
	if (accountCount < 1) return limit;
	const share = Math.floor((SEARCH_SUBREQUEST_BUDGET - 2 * accountCount) / accountCount);
	return Math.max(1, Math.min(limit, share));
}

/** A request to Gmail (a GET unless `init` says otherwise), with a network throw mapped to the upstream class. */
export async function call(accessToken: string, account: string, path: string, init?: RequestInit): Promise<Response> {
	try {
		return await gmailFetch(accessToken, path, init);
	} catch (error) {
		// gmailFetch's own refusal is a bug in this file, not a reach failure.
		if (isGuardRefusal(error)) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/** True for the guard's own refusals (src/gmail.ts): a request gmux must not make, which is a bug here and never Google's failure. */
function isGuardRefusal(error: unknown): boolean {
	return error instanceof GmailGuardError || (error instanceof Error && error.message.startsWith("gmux never sends"));
}

/** A 400 with this reason is Gmail not understanding the id it was given, which is as good as not finding it. */
const INVALID_ARGUMENT = ["invalidArgument", "INVALID_ARGUMENT"];

/**
 * `call` for a by-id read. Gmail's own answer that the id isn't there (404, or
 * 400 invalidArgument for a malformed one) comes back as null, since it isn't
 * a reach failure. Every other failure is mapped by apiError.
 */
export async function callById(accessToken: string, account: string, path: string): Promise<Response | null> {
	const response = await call(accessToken, account, path);
	if (response.ok) return response;
	if (response.status === 404) return null;
	if (response.status === 400) {
		const reasons = await errorReasonsOf(response);
		if (reasons.some((reason) => INVALID_ARGUMENT.includes(reason))) return null;
	}
	throw await apiError(account, response, GMAIL);
}

/**
 * A write to Gmail with a JSON body (or none). A 404 is the id in the path not
 * being there; a 400 or 409 is Gmail rejecting the request itself (an unknown
 * label id, a label name already taken, a system label that can't be renamed).
 * Both come back as a Refusal. Every other failure is mapped by apiError.
 */
export async function callWrite(
	accessToken: string,
	account: string,
	method: "POST" | "PUT" | "PATCH" | "DELETE",
	path: string,
	body?: unknown,
): Promise<Response | Refusal> {
	const init: RequestInit =
		body === undefined
			? { method }
			: { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
	let response: Response;
	try {
		response = await call(accessToken, account, path, init);
	} catch (error) {
		// The request went out and nothing came back: it may have been carried out.
		if (error instanceof UpstreamUnavailableError) UNKNOWN_OUTCOME.add(error);
		throw error;
	}
	if (response.ok) return response;
	if (response.status === 404) return { ...(await rejection(response)), refused: "not_found" };
	if (response.status === 400 || response.status === 409) return rejection(response);
	const error = await apiError(account, response, GMAIL);
	// A server error can come after Gmail did what was asked. A 4xx (rate limit, permission) is a plain no.
	if (response.status >= 500) UNKNOWN_OUTCOME.add(error);
	throw error;
}

const UNKNOWN_OUTCOME = new WeakSet<object>();

/**
 * Whether `error` is a write that failed without saying what became of it: no
 * answer, or a server error. It is still an UpstreamUnavailableError and reads
 * as one; this is what lets a tool add that the change may have been made.
 * Every write that goes through callWrite sets labels or replaces a whole
 * resource, so repeating it is safe either way.
 */
export function outcomeUnknown(error: unknown): boolean {
	return typeof error === "object" && error !== null && UNKNOWN_OUTCOME.has(error);
}

/** The sentence a tool adds to such a failure. */
export const OUTCOME_UNKNOWN =
	"The request had already gone out, so the outcome isn't known: the change may or may not have been made. It is safe to repeat.";

/**
 * A write whose outcome isn't known, as the Drive and Sheets layers have it.
 * `unreadable_answer`: Gmail accepted it (2xx) but its answer couldn't be
 * read, so it probably happened. `no_answer`: the request went out and nothing
 * came back. `error_answer`: Gmail answered with a server error (`status`),
 * which it can send after doing what was asked. None is a failure to retry
 * blind.
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer" | "error_answer";
	status?: number;
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/**
 * A write that isn't safe to repeat (creating a draft makes another draft
 * each time). Once the request is on its way, a network failure, a 5xx or an
 * unreadable 2xx is Unconfirmed, never an outage that says to try again. What
 * Gmail turned down before doing anything keeps its meaning: a Refusal for a
 * 404, 400 or 409, and through apiError a 401, a 403 and a 429.
 */
export async function callOnce(
	accessToken: string,
	account: string,
	method: "POST",
	path: string,
	body: unknown,
): Promise<Record<string, unknown> | Refusal | Unconfirmed> {
	let response: Response;
	try {
		response = await gmailFetch(accessToken, path, {
			method,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	} catch (error) {
		if (isGuardRefusal(error)) throw error;
		return { unconfirmed: "no_answer" };
	}
	return settleOnce(account, response);
}

/**
 * What Gmail's answer to a write that isn't safe to repeat means, as callOnce
 * documents. Shared with sending (src/mail-send.ts), which makes its request
 * through gmailSend and not through gmailFetch.
 */
export async function settleOnce(
	account: string,
	response: Response,
): Promise<Record<string, unknown> | Refusal | Unconfirmed> {
	if (response.ok) {
		try {
			const parsed: unknown = await response.json();
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// fall through: the write was accepted, its answer just can't be read
		}
		return { unconfirmed: "unreadable_answer" };
	}
	if (response.status === 404) return { ...(await rejection(response)), refused: "not_found" };
	if (response.status === 400 || response.status === 409) return rejection(response);
	if (response.status >= 500) return { unconfirmed: "error_answer", status: response.status };
	throw await apiError(account, response, GMAIL);
}

function toHeaders(raw: unknown): MailHeader[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		const header = record(item);
		const name = text(header?.name);
		const value = text(header?.value);
		return name !== undefined && value !== undefined ? [{ name, value }] : [];
	});
}

function toPart(raw: unknown, depth = 0): MailPart | undefined {
	const part = record(raw);
	if (!part) return undefined;
	const body = record(part.body);
	return {
		mimeType: text(part.mimeType),
		filename: text(part.filename),
		headers: toHeaders(part.headers),
		body: body
			? {
					size: typeof body.size === "number" ? body.size : undefined,
					data: text(body.data),
					attachmentId: text(body.attachmentId),
				}
			: undefined,
		parts:
			depth >= MAX_PART_DEPTH || !Array.isArray(part.parts)
				? []
				: part.parts.flatMap((child) => toPart(child, depth + 1) ?? []),
	};
}

export interface MailMessage {
	id: string;
	/** Empty when Google didn't say. */
	threadId: string;
	unread: boolean;
	/** The label ids on the message, as Google listed them. Empty when Google didn't say. */
	labelIds: string[];
	snippet: string;
	/** Milliseconds since the epoch, when Google said. */
	internalDate?: number;
	payload?: MailPart;
}

/** Lenient, as Drive's toFile is: a field Google left out falls back, it doesn't throw. */
export function toMessage(raw: unknown, requestedId: string): MailMessage {
	const message = record(raw) ?? {};
	const date = Number(text(message.internalDate));
	const labelIds = Array.isArray(message.labelIds)
		? message.labelIds.filter((id): id is string => typeof id === "string")
		: [];
	return {
		id: text(message.id) ?? requestedId,
		threadId: text(message.threadId) ?? "",
		unread: labelIds.includes("UNREAD"),
		labelIds,
		snippet: text(message.snippet) ?? "",
		internalDate: Number.isFinite(date) && date > 0 ? date : undefined,
		payload: toPart(message.payload),
	};
}

/**
 * Gmail answered 400 to a list that carried a page token. Gmail doesn't say
 * which of the two it disliked, so neither does this: the token may be stale
 * or from another query or account, or the query itself may be malformed.
 * Google's own words are quoted when it gave any.
 */
export class PageTokenError extends Error {
	constructor(detail?: string) {
		const said = detail ? ` Google said: "${sanitizeOneLine(detail, 300)}".` : "";
		super(
			`Gmail refused the request.${said} If you passed a page token it may be stale, or from another query or account; or the query may be malformed. A page token only works with the same query in the same account.`,
		);
		this.name = "PageTokenError";
	}
}

/** The PageTokenError for a 400 answer, carrying Google's message. Consumes the body. */
export async function pageTokenError(response: Response): Promise<PageTokenError> {
	return new PageTokenError((await rejection(response)).detail);
}

export interface SearchOptions {
	/** Gmail's own search syntax, passed through as given. */
	query: string;
	/** The most message ids to ask Gmail for. */
	limit: number;
	/** The most hits to fetch headers for; see metadataBudget. */
	metadataBudget: number;
	/** Gmail's cursor for the next page of this same query in this same account. */
	pageToken?: string;
}

export interface SearchHit {
	id: string;
	threadId: string;
	from: string;
	subject: string;
	snippet: string;
	internalDate?: number;
	unread: boolean;
}

export interface SearchResult {
	email: string;
	hits: SearchHit[];
	/** More messages match than the hits returned: Gmail had another page, or the subrequest budget cut it short. */
	truncated: boolean;
	/** Listed messages that were gone (404) by the time their headers were fetched. */
	vanished: number;
	/** Gmail's cursor for the page after this one, when it has one and every listed hit was fetched. */
	nextPageToken?: string;
}

function toHit(message: MailMessage): SearchHit {
	const headers = message.payload?.headers ?? [];
	const header = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";
	return {
		id: message.id,
		threadId: message.threadId,
		from: header("from"),
		subject: header("subject"),
		snippet: message.snippet,
		internalDate: message.internalDate,
		unread: message.unread,
	};
}

/** Searches one account's mail, newest first as Gmail orders it. */
export async function searchMail(
	env: Env,
	client: GoogleClient,
	account: string,
	options: SearchOptions,
): Promise<SearchResult> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const list = new URLSearchParams({ maxResults: String(options.limit) });
	if (options.query) list.set("q", options.query);
	if (options.pageToken) list.set("pageToken", options.pageToken);
	const listed = await call(accessToken, account, `${USER}/messages?${list}`);
	// A cursor Gmail doesn't recognise is the caller's to fix, not an outage.
	if (options.pageToken && listed.status === 400) throw await pageTokenError(listed);
	if (!listed.ok) throw await apiError(account, listed, GMAIL);
	const body = await json(listed, account);

	const ids = (Array.isArray(body.messages) ? body.messages : []).flatMap((item) => {
		const id = text(record(item)?.id);
		return id ? [id] : [];
	});
	const fetched = ids.slice(0, options.metadataBudget);
	const truncated =
		fetched.length < ids.length || (typeof body.nextPageToken === "string" && body.nextPageToken.length > 0);

	const metadata = new URLSearchParams({ format: "metadata" });
	for (const name of ["From", "To", "Subject"]) metadata.append("metadataHeaders", name);
	const messages = await Promise.all(
		fetched.map(async (id) => {
			const response = await callById(accessToken, account, `${USER}/messages/${encodeURIComponent(id)}?${metadata}`);
			return response ? toMessage(await json(response, account), id) : null;
		}),
	);
	const found = messages.filter((message): message is MailMessage => message !== null);
	const next = text(body.nextPageToken);
	return {
		email: account,
		hits: found.map(toHit),
		truncated,
		vanished: messages.length - found.length,
		// Only when nothing listed was left unfetched: the cursor would skip those.
		nextPageToken: next && fetched.length === ids.length ? next : undefined,
	};
}

export type ReadMessageResult =
	| { notFound: true }
	/** `problems` names any body Gmail stores apart from the message that couldn't be fetched. */
	| { notFound?: false; message: MailMessage; problems: string[] };

/** One message in full from one account. A 404 is Gmail's answer, not a reach failure. */
export async function readMessage(
	env: Env,
	client: GoogleClient,
	account: string,
	id: string,
): Promise<ReadMessageResult> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await callById(accessToken, account, `${USER}/messages/${encodeURIComponent(id)}?format=full`);
	if (!response) return { notFound: true };
	const message = toMessage(await json(response, account), id);
	return { message, problems: await fillStoredBodies(accessToken, account, message) };
}

/** The largest body gmux fetches when Gmail stores it apart from the message. */
export const STORED_BODY_MAX_BYTES = 5_000_000;

const STORED_ID = /^[A-Za-z0-9_-]{1,4000}$/;

/** A part that is body text, not a file: text/plain or text/html with no file name. */
function isBodyText(part: MailPart): boolean {
	const type = part.mimeType?.toLowerCase() ?? "";
	return (type.startsWith("text/plain") || type.startsWith("text/html")) && !part.filename;
}

/** The body-text parts whose bytes Gmail left out of the message, in tree order, within multipart containers only. */
export function storedBodyParts(part: MailPart | undefined, depth = 0, found: MailPart[] = []): MailPart[] {
	if (!part || depth > MAX_PART_DEPTH) return found;
	if (isBodyText(part) && !part.body?.data && part.body?.attachmentId) found.push(part);
	if (part.mimeType?.toLowerCase().startsWith("multipart/")) {
		for (const child of part.parts) storedBodyParts(child, depth + 1, found);
	}
	return found;
}

/**
 * Gmail keeps a large text body apart from the message, behind an attachment
 * id, and messages.get returns the part with no data (the reference project's
 * fetch_attachment_backed_bodies records this). Fetches the first such plain
 * part and the first such HTML part, at most two requests, and puts each
 * one's data where a read expects it. A body over STORED_BODY_MAX_BYTES, or
 * one that is gone, is left as it is and named in the returned list.
 */
export async function fillStoredBodies(accessToken: string, account: string, message: MailMessage): Promise<string[]> {
	const problems: string[] = [];
	const wanted = new Set(["text/plain", "text/html"]);
	for (const part of storedBodyParts(message.payload)) {
		const type = part.mimeType?.toLowerCase().startsWith("text/html") ? "text/html" : "text/plain";
		if (!wanted.delete(type) || !part.body?.attachmentId) continue;
		// An id that couldn't stand in a path isn't one Gmail issued.
		if (!STORED_ID.test(part.body.attachmentId) || !STORED_ID.test(message.id)) {
			problems.push(`its ${type} body is stored apart from the message and Gmail didn't return it`);
			continue;
		}
		const size = part.body.size ?? 0;
		if (size > STORED_BODY_MAX_BYTES) {
			problems.push(
				`its ${type} body is ${size} bytes, over the ${STORED_BODY_MAX_BYTES} byte limit, and wasn't fetched`,
			);
			continue;
		}
		const response = await callById(
			accessToken,
			account,
			`${USER}/messages/${encodeURIComponent(message.id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
		);
		const data = response ? text((await json(response, account)).data) : undefined;
		if (data) part.body.data = data;
		else problems.push(`its ${type} body is stored apart from the message and Gmail didn't return it`);
	}
	return problems;
}

export interface MailThread {
	id: string;
	/** Oldest first. */
	messages: MailMessage[];
}

export type ReadThreadResult = { notFound: true } | { notFound?: false; thread: MailThread };

/** One thread in full from one account, messages oldest first whatever order Gmail sent them in. */
export async function readThread(
	env: Env,
	client: GoogleClient,
	account: string,
	id: string,
): Promise<ReadThreadResult> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await callById(accessToken, account, `${USER}/threads/${encodeURIComponent(id)}?format=full`);
	if (!response) return { notFound: true };
	const body = await json(response, account);
	const raw = Array.isArray(body.messages) ? body.messages : [];
	const messages = raw
		.map((item, index) => ({ message: toMessage(item, ""), index }))
		.sort((a, b) => (a.message.internalDate ?? 0) - (b.message.internalDate ?? 0) || a.index - b.index)
		.map(({ message }) => message);
	return { thread: { id: text(body.id) ?? id, messages } };
}
