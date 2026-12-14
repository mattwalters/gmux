// The mail draft layer: create (new, or a reply inside a thread), update,
// list, read and delete, each against one named account. A draft is written
// with drafts.create or drafts.update and nothing else: gmux never sends, and
// every request here goes through gmailFetch (src/gmail.ts), which refuses the
// send endpoints (GMX-4). This file builds no Gmail URL of its own.
//
// Plain-text drafts only, with no attachments: both are left for a follow-up.

import { hasScopes, MAIL_DRAFT_SCOPES, MAIL_READ_SCOPES } from "./accounts.js";
import type { Env } from "./env.js";
import { apiError, type GoogleClient } from "./google.js";
import {
	call,
	callById,
	callWrite,
	GMAIL,
	isRefusal,
	json,
	type MailMessage,
	type Refusal,
	record,
	text,
	toMessage,
	USER,
} from "./mail.js";
import {
	addressesIn,
	assertHeaderSafe,
	buildMessage,
	type Mailbox,
	MailInputError,
	parseMailbox,
	safeMessageId,
	safeReferences,
	toRaw,
} from "./mail-mime.js";
import { cleanBody, DATE_MAX, findHeader, NAME_MAX, sanitizeOneLine } from "./mail-text.js";

/** The original's text quoted into a reply is cut to this many characters, and the quote says so. */
const QUOTE_LIMIT = 20_000;
/** A subject taken from the original message is capped like any other untrusted one-line field. */
const REPLY_SUBJECT_MAX = 200;

/**
 * A header value inherited from the original message, made fit to write: one
 * line, capped, and with C1 control characters blanked as well as the C0 ones
 * sanitizeOneLine handles. The caller never typed it, so it is cleaned, where
 * a caller's own value carrying one is refused.
 */
function inherited(value: string, max: number): string {
	return sanitizeOneLine(value.replace(/[\x80-\x9f]/g, " "), max);
}

export interface DraftContent {
	/** Each `address` or `Name <address>`, one recipient per item. */
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	body: string;
}

export interface Draft {
	/** Empty when Google didn't say. */
	id: string;
	message: MailMessage;
}

function toDraft(raw: Record<string, unknown>, requestedId: string): Draft {
	return { id: text(raw.id) ?? requestedId, message: toMessage(raw.message, "") };
}

interface Recipients {
	to: Mailbox[];
	cc: Mailbox[];
	bcc: Mailbox[];
}

/** Checks the subject and parses every recipient before anything reaches Google, so a bad one costs no request and writes nothing. */
function parseRecipients(content: DraftContent): Recipients {
	assertHeaderSafe(content.subject, "The subject");
	return {
		to: content.to.map((item) => parseMailbox(item, "To")),
		cc: content.cc.map((item) => parseMailbox(item, "Cc")),
		bcc: content.bcc.map((item) => parseMailbox(item, "Bcc")),
	};
}

export interface WrittenDraft {
	draft: Draft;
	/** The addresses the draft is addressed to, as written. */
	to: string[];
	/** The subject as written. */
	subject: string;
	/** Set for a new reply: the message answered and the thread the draft was asked into. */
	reply?: { messageId: string; threadId: string; quoted: boolean };
	/**
	 * Set for an update: the thread the draft was kept in (empty when it had
	 * none), and what became of its reply headers. "carried" is a reply that is
	 * still one, "none" a draft that never was one, and "unusable" a reply whose
	 * In-Reply-To couldn't be written back, which the result must say.
	 */
	kept?: { threadId: string; replyHeaders: "carried" | "none" | "unusable" };
}

export interface CreateDraftOptions extends DraftContent {
	/** The Gmail id of the message to reply to. */
	replyTo?: string;
	/** Quote the original's text under the body. Only with replyTo. */
	quoteOriginal?: boolean;
}

/**
 * Creates a draft in one account. With `replyTo` it is a reply: In-Reply-To is
 * the original's Message-ID, References is the original's chain plus that id,
 * and the draft is asked into the original's thread. A reply with no `to`
 * goes to the original's Reply-To, or its From, or (when that is the account
 * itself, replying to its own sent mail) the original's To; one with no
 * subject gets "Re: " and the original's. Never sent.
 */
export async function createDraft(
	env: Env,
	client: GoogleClient,
	account: string,
	options: CreateDraftOptions,
): Promise<WrittenDraft | Refusal> {
	const recipients = parseRecipients(options);
	let subject = options.subject.trim();
	let body = options.body;
	let inReplyTo: string | undefined;
	let references: string[] | undefined;
	let reply: WrittenDraft["reply"];

	const accessToken = await hasScopes(env, client, account, MAIL_DRAFT_SCOPES);

	if (options.replyTo !== undefined) {
		const params = new URLSearchParams({ format: options.quoteOriginal ? "full" : "metadata" });
		if (!options.quoteOriginal) {
			for (const name of ["Message-ID", "References", "Subject", "From", "Reply-To", "To"]) {
				params.append("metadataHeaders", name);
			}
		}
		const response = await callById(
			accessToken,
			account,
			`${USER}/messages/${encodeURIComponent(options.replyTo)}?${params}`,
		);
		if (!response) return { refused: "not_found" };
		const original = toMessage(await json(response, account), options.replyTo);
		const headers = original.payload?.headers ?? [];

		inReplyTo = safeMessageId(findHeader(headers, "Message-ID"));
		if (inReplyTo === undefined || original.threadId === "") {
			throw new MailInputError(
				`Message ${options.replyTo} has no usable Message-ID or thread, so a reply can't be threaded to it. Nothing was written.`,
			);
		}
		references = [...safeReferences(findHeader(headers, "References")), inReplyTo];

		if (recipients.to.length === 0) {
			const replyTo = addressesIn(findHeader(headers, "Reply-To") ?? "");
			let addresses = replyTo.length > 0 ? replyTo : addressesIn(findHeader(headers, "From") ?? "");
			const isOwn = (address: string) => address.toLowerCase() === account.toLowerCase();
			if (addresses.length > 0 && addresses.every(isOwn)) {
				// The account's own sent message: the reply continues to the people it was sent to.
				const others = addressesIn(findHeader(headers, "To") ?? "").filter((address) => !isOwn(address));
				if (others.length > 0) addresses = others;
			}
			recipients.to = addresses.map((address) => ({ name: "", address }));
		}
		if (subject === "") {
			const theirs = inherited(findHeader(headers, "Subject") ?? "", REPLY_SUBJECT_MAX);
			subject = /^re:/i.test(theirs) ? theirs : `Re: ${theirs}`.trim();
		}

		let quoted = false;
		if (options.quoteOriginal) {
			const cleaned = cleanBody(original.payload, QUOTE_LIMIT);
			if (cleaned && cleaned.text.length > 0) {
				const from = sanitizeOneLine(findHeader(headers, "From") ?? "", NAME_MAX + 80) || "the sender";
				const date = sanitizeOneLine(findHeader(headers, "Date") ?? "", DATE_MAX);
				const quotedLines = [...cleaned.text.split("\n"), ...(cleaned.note ? [cleaned.note] : [])];
				body = [
					body,
					"",
					date ? `On ${date}, ${from} wrote:` : `${from} wrote:`,
					...quotedLines.map((line) => (line === "" ? ">" : `> ${line}`)),
				].join("\n");
				quoted = true;
			}
		}
		reply = { messageId: original.id, threadId: original.threadId, quoted };
	}

	const raw = toRaw(buildMessage({ from: account, ...recipients, subject, body, inReplyTo, references }));
	const message = reply ? { raw, threadId: reply.threadId } : { raw };
	const created = await callWrite(accessToken, account, "POST", `${USER}/drafts`, { message });
	// A 404 here isn't the original going missing (that was the GET above): it is Gmail refusing the create.
	if (isRefusal(created)) {
		return {
			refused: "rejected",
			detail: created.detail ?? (created.refused === "not_found" ? "404 Not Found" : undefined),
		};
	}
	return {
		draft: toDraft(await json(created, account), ""),
		to: recipients.to.map((mailbox) => mailbox.address),
		subject,
		reply,
	};
}

/**
 * Replaces a draft's recipients, subject and body with `content`: what is left
 * out is cleared, as Gmail's own update does. The draft stays in its thread,
 * and a reply draft stays a reply: its In-Reply-To and References are read
 * from the existing draft and carried over. An In-Reply-To that can't be
 * written back is reported in `kept`, never dropped silently, and a draft
 * whose headers Gmail didn't return is refused rather than overwritten blind.
 * Never sent.
 */
export async function updateDraft(
	env: Env,
	client: GoogleClient,
	account: string,
	draftId: string,
	content: DraftContent,
): Promise<WrittenDraft | Refusal> {
	const recipients = parseRecipients(content);
	const subject = content.subject.trim();
	const accessToken = await hasScopes(env, client, account, MAIL_DRAFT_SCOPES);
	const path = `${USER}/drafts/${encodeURIComponent(draftId)}`;

	// drafts.get takes `format` only: unlike messages.get it has no header filter, so every header comes back.
	const existing = await callById(accessToken, account, `${path}?format=metadata`);
	if (!existing) return { refused: "not_found" };
	const before = toDraft(await json(existing, account), draftId).message;
	const headers = before.payload?.headers ?? [];
	if (headers.length === 0) {
		throw new MailInputError(
			`Gmail didn't return draft ${draftId}'s headers, so gmux can't tell whether it is a reply and won't overwrite it blind. Nothing was changed.`,
		);
	}
	// In-Reply-To may hold several Message-IDs; keep every usable one.
	const theirInReplyTo = findHeader(headers, "In-Reply-To");
	const inReplyToIds = safeReferences(theirInReplyTo);
	const inReplyTo = inReplyToIds.length > 0 ? inReplyToIds.join(" ") : undefined;
	const references = safeReferences(findHeader(headers, "References"));
	const replyHeaders = inReplyTo !== undefined ? "carried" : (theirInReplyTo ?? "").trim() === "" ? "none" : "unusable";

	const raw = toRaw(buildMessage({ from: account, ...recipients, subject, body: content.body, inReplyTo, references }));
	// The thread is kept whatever became of the headers, so an update never moves a draft out of its conversation.
	const message = before.threadId === "" ? { raw } : { raw, threadId: before.threadId };
	const updated = await callWrite(accessToken, account, "PUT", path, { message });
	if (isRefusal(updated)) return updated;
	return {
		draft: toDraft(await json(updated, account), draftId),
		to: recipients.to.map((mailbox) => mailbox.address),
		subject,
		kept: { threadId: before.threadId, replyHeaders },
	};
}

export interface DraftSummary {
	id: string;
	messageId: string;
	threadId: string;
	to: string;
	subject: string;
	snippet: string;
	internalDate?: number;
}

export interface DraftList {
	drafts: DraftSummary[];
	/** More drafts exist than were returned. */
	truncated: boolean;
	/** Listed drafts that were gone by the time their headers were fetched. */
	vanished: number;
}

/**
 * One account's drafts, in Gmail's own order. The list endpoint returns only
 * ids, so each draft costs one more request for its headers: `limit` is what
 * keeps a call inside the free plan's 50 subrequests.
 */
export async function listDrafts(env: Env, client: GoogleClient, account: string, limit: number): Promise<DraftList> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const listed = await call(accessToken, account, `${USER}/drafts?maxResults=${limit}`);
	if (!listed.ok) throw await apiError(account, listed, GMAIL);
	const body = await json(listed, account);
	const ids = (Array.isArray(body.drafts) ? body.drafts : []).flatMap((item) => {
		const id = text(record(item)?.id);
		return id ? [id] : [];
	});
	const fetched = ids.slice(0, limit);
	const truncated =
		fetched.length < ids.length || (typeof body.nextPageToken === "string" && body.nextPageToken.length > 0);

	const drafts = await Promise.all(
		fetched.map(async (id) => {
			const response = await callById(accessToken, account, `${USER}/drafts/${encodeURIComponent(id)}?format=metadata`);
			return response ? toDraft(await json(response, account), id) : null;
		}),
	);
	const found = drafts.filter((draft): draft is Draft => draft !== null);
	return {
		drafts: found.map(({ id, message }) => ({
			id,
			messageId: message.id,
			threadId: message.threadId,
			to: findHeader(message.payload?.headers ?? [], "To") ?? "",
			subject: findHeader(message.payload?.headers ?? [], "Subject") ?? "",
			snippet: message.snippet,
			internalDate: message.internalDate,
		})),
		truncated,
		vanished: drafts.length - found.length,
	};
}

/** One draft in full from one account, or null when the account has no draft with that id. */
export async function readDraft(
	env: Env,
	client: GoogleClient,
	account: string,
	draftId: string,
): Promise<Draft | null> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await callById(accessToken, account, `${USER}/drafts/${encodeURIComponent(draftId)}?format=full`);
	return response ? toDraft(await json(response, account), draftId) : null;
}

/** Deletes one draft for good (Gmail doesn't move it to Trash). Only ever a draft: the path is the drafts collection. */
export async function deleteDraft(
	env: Env,
	client: GoogleClient,
	account: string,
	draftId: string,
): Promise<{ deleted: true } | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_DRAFT_SCOPES);
	const response = await callWrite(accessToken, account, "DELETE", `${USER}/drafts/${encodeURIComponent(draftId)}`);
	return isRefusal(response) ? response : { deleted: true };
}
