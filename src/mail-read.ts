// The deeper mail reads: several messages or threads in one call, one
// message's whole body in any of its forms, an attachment's bytes, and the two
// settings lists gmux can see (filters and send-as addresses). Read-only, each
// against one named account, and every request goes through gmailFetch
// (src/gmail.ts). This file builds no Gmail URL of its own.
//
// Gmail has no bulk read gmux may use: its batch endpoint is refused by the
// guard, because a batch body could carry a send. So "several in one call" is
// one request per id, run together, and the ids one call takes are capped so
// the whole call stays inside a Worker's 50 subrequests.

import { hasScopes, MAIL_READ_SCOPES } from "./accounts.js";
import type { Env } from "./env.js";
import { describeError, UpstreamUnavailableError } from "./errors.js";
import { apiError, type GoogleClient } from "./google.js";
import {
	call,
	callById,
	fillStoredBodies,
	GMAIL,
	json,
	type MailMessage,
	type MailThread,
	record,
	storedBodyParts,
	text,
	toMessage,
	USER,
} from "./mail.js";
import { base64ToBytes } from "./mail-mime.js";
import { type AttachmentInfo, listAttachments } from "./mail-parts.js";

/** Message ids one batch read takes: one request each, beside the token refresh. */
export const BATCH_MESSAGES_MAX = 40;
/** Thread ids one batch read takes. */
export const BATCH_THREADS_READ_MAX = 20;

/** An attachment id or message id as it may stand in a path. Gmail's ids are base64url; anything else isn't one. */
const PATH_ID = /^[A-Za-z0-9_-]{1,4000}$/;

/** The headers a metadata read asks for, as the reference project's GMAIL_METADATA_HEADERS lists them. */
export const METADATA_HEADERS = [
	"Subject",
	"From",
	"To",
	"Cc",
	"Reply-To",
	"Message-ID",
	"In-Reply-To",
	"References",
	"Date",
	"List-Unsubscribe",
	"Precedence",
	"List-Id",
];

export type ReadMode = "full" | "metadata" | "raw";

export interface RawMessage {
	id: string;
	threadId: string;
	labelIds: string[];
	/** The whole RFC 5322 message, decoded as UTF-8 text. */
	mime: string;
}

export type BatchItem<T> =
	| { id: string; found: T }
	| { id: string; notFound: true }
	/** Google didn't answer for this one; `failed` is the sentence saying what to do. */
	| { id: string; failed: string };

/** Runs `read` for every id together. One id's upstream failure is that id's; if every id fails, the failure is the call's. */
async function each<T>(ids: string[], read: (id: string) => Promise<T | null>): Promise<BatchItem<T>[]> {
	let firstError: unknown;
	const items = await Promise.all(
		ids.map(async (id): Promise<BatchItem<T>> => {
			try {
				const found = await read(id);
				return found === null ? { id, notFound: true } : { id, found };
			} catch (error) {
				// Anything but an upstream failure (a revoked grant, a disabled API) is the whole account's.
				if (!(error instanceof UpstreamUnavailableError)) throw error;
				firstError ??= error;
				return { id, failed: describeError(error)?.sentence ?? "Google didn't answer." };
			}
		}),
	);
	if (items.length > 0 && items.every((item) => "failed" in item)) throw firstError;
	return items;
}

function messagePath(id: string, mode: ReadMode): string {
	const params = new URLSearchParams({ format: mode });
	if (mode === "metadata") for (const name of METADATA_HEADERS) params.append("metadataHeaders", name);
	return `${USER}/messages/${encodeURIComponent(id)}?${params}`;
}

/** A raw read's answer. One with no `raw` that decodes is an unreadable answer, never an empty message. */
function toRawMessage(body: Record<string, unknown>, id: string, account: string): RawMessage {
	const message = toMessage(body, id);
	const raw = text(body.raw) ?? "";
	const bytes = raw === "" ? null : base64ToBytes(raw);
	if (!bytes || bytes.length === 0) throw new UpstreamUnavailableError(account, "outage", "unreadable response");
	return {
		id: message.id,
		threadId: message.threadId,
		labelIds: message.labelIds,
		mime: new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes),
	};
}

/** Several messages from one account, in the order asked, each in full or as headers only. */
export async function readMessages(
	env: Env,
	client: GoogleClient,
	account: string,
	ids: string[],
	mode: "full" | "metadata",
): Promise<BatchItem<MailMessage>[]> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	return each(ids, async (id) => {
		const response = await callById(accessToken, account, messagePath(id, mode));
		return response ? toMessage(await json(response, account), id) : null;
	});
}

/** Several messages from one account as raw RFC 5322 text. */
export async function readRawMessages(
	env: Env,
	client: GoogleClient,
	account: string,
	ids: string[],
): Promise<BatchItem<RawMessage>[]> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	return each(ids, async (id) => {
		const response = await callById(accessToken, account, messagePath(id, "raw"));
		return response ? toRawMessage(await json(response, account), id, account) : null;
	});
}

/** Several threads from one account, each with its messages oldest first. */
export async function readThreads(
	env: Env,
	client: GoogleClient,
	account: string,
	ids: string[],
): Promise<BatchItem<MailThread>[]> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	return each(ids, async (id) => {
		const response = await callById(accessToken, account, `${USER}/threads/${encodeURIComponent(id)}?format=full`);
		if (!response) return null;
		const body = await json(response, account);
		const messages = (Array.isArray(body.messages) ? body.messages : [])
			.map((item, index) => ({ message: toMessage(item, ""), index }))
			.sort((a, b) => (a.message.internalDate ?? 0) - (b.message.internalDate ?? 0) || a.index - b.index)
			.map(({ message }) => message);
		return { id: text(body.id) ?? id, messages };
	});
}

/** True when the message has body text Gmail left out of it, which only a single-message read fetches. */
export function hasStoredBody(message: MailMessage): boolean {
	return storedBodyParts(message.payload).length > 0;
}

export type WholeMessage =
	| { notFound: true }
	| { notFound?: false; message: MailMessage; problems: string[] }
	| { notFound?: false; raw: RawMessage };

/**
 * One message for a whole-body read: in full with any body Gmail stores apart
 * fetched too (`problems` names one that couldn't be), or as raw RFC 5322
 * text.
 */
export async function readWholeMessage(
	env: Env,
	client: GoogleClient,
	account: string,
	id: string,
	mode: "full" | "raw",
): Promise<WholeMessage> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await callById(accessToken, account, messagePath(id, mode));
	if (!response) return { notFound: true };
	const body = await json(response, account);
	if (mode === "raw") return { raw: toRawMessage(body, id, account) };
	const message = toMessage(body, id);
	return { message, problems: await fillStoredBodies(accessToken, account, message) };
}

/** The largest attachment gmux downloads. Gmail returns one whole, as base64 inside JSON, so this bounds Worker memory. */
export const ATTACHMENT_MAX_BYTES = 10_000_000;

export type AttachmentBytes =
	| { bytes: Uint8Array }
	/** Over ATTACHMENT_MAX_BYTES; nothing was downloaded. */
	| { tooLarge: number }
	/** Gmail has no such attachment now, or returned no bytes for it. */
	| { gone: true };

/**
 * One attachment's bytes. The size the message declares is checked before
 * the download and the size Gmail reports with the bytes after it, since
 * attachments.get returns the whole file in one answer and can't be stopped
 * partway.
 */
export async function fetchAttachment(
	accessToken: string,
	account: string,
	messageId: string,
	info: AttachmentInfo,
): Promise<AttachmentBytes> {
	if (info.size > ATTACHMENT_MAX_BYTES) return { tooLarge: info.size };
	let data = info.data;
	if (info.attachmentId !== undefined) {
		if (!PATH_ID.test(info.attachmentId) || !PATH_ID.test(messageId)) return { gone: true };
		const path = `${USER}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(info.attachmentId)}`;
		const response = await callById(accessToken, account, path);
		if (!response) return { gone: true };
		const body = await json(response, account);
		if (typeof body.size === "number" && body.size > ATTACHMENT_MAX_BYTES) return { tooLarge: body.size };
		data = text(body.data);
	}
	const bytes = data === undefined ? undefined : base64ToBytes(data);
	if (!bytes || (bytes.length === 0 && info.size > 0)) return { gone: true };
	if (bytes.length > ATTACHMENT_MAX_BYTES) return { tooLarge: bytes.length };
	return { bytes };
}

export type MessageAttachments =
	| { notFound: true }
	| { notFound?: false; message: MailMessage; attachments: AttachmentInfo[] };

/** One message's attachments, each with its index. */
export async function listMessageAttachments(
	env: Env,
	client: GoogleClient,
	account: string,
	messageId: string,
): Promise<MessageAttachments> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await callById(accessToken, account, messagePath(messageId, "full"));
	if (!response) return { notFound: true };
	const message = toMessage(await json(response, account), messageId);
	return { message, attachments: listAttachments(message.payload) };
}

export type ReadAttachment =
	| { notFound: true }
	/** The message has no attachment at that index or with that id. */
	| { noSuch: true; attachments: AttachmentInfo[] }
	| { info: AttachmentInfo; content: AttachmentBytes };

/**
 * One attachment of one message, picked by its index or by an attachment id.
 * The message is always read first: Gmail issues new attachment ids on every
 * read of a message (the reference project's get_gmail_attachment_content
 * records this), so an id from an earlier read may match nothing. The index
 * is what stays put; an id that no longer matches still finds the file when
 * the message has only one.
 */
export async function readAttachment(
	env: Env,
	client: GoogleClient,
	account: string,
	messageId: string,
	pick: { index?: number; attachmentId?: string },
): Promise<ReadAttachment> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await callById(accessToken, account, messagePath(messageId, "full"));
	if (!response) return { notFound: true };
	const attachments = listAttachments(toMessage(await json(response, account), messageId).payload);
	const info =
		pick.index !== undefined
			? attachments[pick.index]
			: (attachments.find((attachment) => attachment.attachmentId === pick.attachmentId) ??
				(attachments.length === 1 ? attachments[0] : undefined));
	if (!info) return { noSuch: true, attachments };
	return { info, content: await fetchAttachment(accessToken, account, messageId, info) };
}

export interface MailFilter {
	id: string;
	/** What mail the filter matches, as Gmail stores it: from, to, subject, query, negatedQuery, hasAttachment, excludeChats, size, sizeComparison. */
	criteria: Record<string, unknown>;
	/** What it does to that mail: addLabelIds, removeLabelIds, forward. */
	action: Record<string, unknown>;
}

/** Subrequests a settings list costs per account: a token refresh and the list. */
export const SETTINGS_LIST_SUBREQUESTS = 2;

/** Every filter in one account. Gmail returns them all in one answer. */
export async function listFilters(env: Env, client: GoogleClient, account: string): Promise<MailFilter[]> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await call(accessToken, account, `${USER}/settings/filters`);
	if (!response.ok) throw await apiError(account, response, GMAIL);
	const body = await json(response, account);
	// The API spells the list `filter`; the reference project also accepts `filters`.
	const list = Array.isArray(body.filter) ? body.filter : Array.isArray(body.filters) ? body.filters : [];
	return list.map((item) => {
		const filter = record(item) ?? {};
		return { id: text(filter.id) ?? "", criteria: record(filter.criteria) ?? {}, action: record(filter.action) ?? {} };
	});
}

export interface SendAs {
	email: string;
	displayName: string;
	replyTo: string;
	isPrimary: boolean;
	isDefault: boolean;
	/** "accepted" or "pending" as Gmail reports it; empty for the primary address, which has none. */
	verificationStatus: string;
	/** The address's signature, as HTML. */
	signature: string;
}

function toSendAs(raw: unknown): SendAs {
	const entry = record(raw) ?? {};
	return {
		email: text(entry.sendAsEmail) ?? "",
		displayName: text(entry.displayName) ?? "",
		replyTo: text(entry.replyToAddress) ?? "",
		isPrimary: entry.isPrimary === true,
		isDefault: entry.isDefault === true,
		verificationStatus: text(entry.verificationStatus) ?? "",
		signature: text(entry.signature) ?? "",
	};
}

/** The addresses one account can write mail as, with a token already in hand. */
export async function sendAsEntries(accessToken: string, account: string): Promise<SendAs[]> {
	const response = await call(accessToken, account, `${USER}/settings/sendAs`);
	if (!response.ok) throw await apiError(account, response, GMAIL);
	const body = await json(response, account);
	return (Array.isArray(body.sendAs) ? body.sendAs : []).map(toSendAs);
}

/** The addresses one account can write mail as: its own, and any alias set up under "Send mail as". */
export async function listSendAs(env: Env, client: GoogleClient, account: string): Promise<SendAs[]> {
	return sendAsEntries(await hasScopes(env, client, account, MAIL_READ_SCOPES), account);
}
