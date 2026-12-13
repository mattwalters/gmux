// The mail draft layer: create (new, a reply inside a thread, or a forward),
// update, list, read and delete, each against one named account. A draft is
// written with drafts.create or drafts.update and nothing else: gmux never
// sends, and every request here goes through gmailFetch (src/gmail.ts), which
// refuses the send endpoints (GMX-4). This file builds no Gmail URL of its own.
//
// A draft may be plain text or HTML, carry attachments, and be written From
// one of the account's own verified send-as addresses. How a reply picks its
// target and its recipients, and how a forward is laid out, follow the
// reference project's draft_gmail_message and _forward_gmail_message_impl
// (taylorwilsdon/google_workspace_mcp, MIT).

import { DRIVE_READ_SCOPES, hasScopes, MAIL_DRAFT_SCOPES, MAIL_READ_SCOPES } from "./accounts.js";
import type { Env } from "./env.js";
import { apiError, type GoogleClient } from "./google.js";
import {
	call,
	callById,
	callOnce,
	callWrite,
	fillStoredBodies,
	GMAIL,
	isRefusal,
	isUnconfirmed,
	json,
	type MailMessage,
	PageTokenError,
	type Refusal,
	record,
	text,
	toMessage,
	type Unconfirmed,
	USER,
} from "./mail.js";
import { type AttachmentSource, carryAll, resolveAttachments } from "./mail-attach.js";
import {
	type Attachment,
	addressesIn,
	assertHeaderSafe,
	buildMessage,
	type Mailbox,
	MailInputError,
	type Priority,
	parseMailbox,
	safeMessageId,
	safeReferences,
	toRaw,
} from "./mail-mime.js";
import { bodiesOf, listAttachments } from "./mail-parts.js";
import { sendAsEntries } from "./mail-read.js";
import { cleanBody, DATE_MAX, findHeader, htmlToText, type MailPart, NAME_MAX, sanitizeOneLine } from "./mail-text.js";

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
	/** `html` makes `body` the HTML part; a plain-text alternative is derived from it. Plain when left out. */
	bodyFormat?: "plain" | "html";
	/** Files to attach, in order. */
	attachments?: AttachmentSource[];
	/** Write the draft From this send-as address of the account. It must be one Gmail lists as verified. */
	fromEmail?: string;
	/** The display name beside the From address. Defaults to the send-as address's own, when `fromEmail` is given. */
	fromName?: string;
	priority?: Priority;
	/** Append the From address's Gmail signature under the body. */
	includeSignature?: boolean;
	/** The base direction of an HTML body. `auto` leaves it to the reader's mail client. */
	direction?: "auto" | "ltr" | "rtl";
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
	if (content.fromName !== undefined) assertHeaderSafe(content.fromName, "The sender's display name");
	if (content.fromEmail !== undefined) parseMailbox(content.fromEmail, "From");
	checkHtmlBody(content);
	return {
		to: content.to.map((item) => parseMailbox(item, "To")),
		cc: content.cc.map((item) => parseMailbox(item, "Cc")),
		bcc: content.bcc.map((item) => parseMailbox(item, "Bcc")),
	};
}

/**
 * An HTML body whose markup arrived entity-escaped (`&lt;div&gt;`) would show
 * its tags to the reader as text. The reference project's
 * _reject_entity_escaped_html_body refuses it for the same reason.
 */
function checkHtmlBody(content: DraftContent): void {
	if (content.bodyFormat !== "html") return;
	if (/^\s*&lt;\/?[a-z!]/i.test(content.body) && !/<[a-z!/]/i.test(content.body)) {
		throw new MailInputError(
			"`body_format` is html but the body's markup is entity-escaped (`&lt;div&gt;`), so a reader would see the tags as text. Give real markup such as `<div>`. Nothing was written.",
		);
	}
}

export interface WrittenDraft {
	draft: Draft;
	/** The addresses the draft is addressed to, as written. */
	to: string[];
	/** The Cc addresses, as written. */
	cc: string[];
	/** The subject as written. */
	subject: string;
	/** The address the draft is From. */
	from: string;
	/** Whether the body went in as HTML with a plain-text alternative. */
	html: boolean;
	/** The files the draft carries, in order. */
	attachments: { filename: string; bytes: number }[];
	/** Whether a Gmail signature was appended. Absent when none was asked for. */
	signature?: "appended" | "none_set";
	/** Set for a new reply: the message answered and the thread the draft was asked into. */
	reply?: { messageId: string; threadId: string; quoted: boolean };
	/** Set for a forward: the message forwarded. */
	forwarded?: { messageId: string };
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
	/** A thread to reply in, answering its latest message that isn't a draft, in Trash, or a reaction. */
	replyToThread?: string;
	/** Quote the original's text under the body. Only with a reply. */
	quoteOriginal?: boolean;
	/** Address the reply to the original's sender and Cc everyone else on it. Only with a reply. */
	replyAll?: boolean;
}

interface Sender {
	address: string;
	name?: string;
	/** The signature's HTML; empty when none applies. */
	signature: string;
	/** Whether a signature was asked for. */
	asked: boolean;
}

/**
 * Who the draft is From. Without `fromEmail` or a signature it is the account
 * itself and costs no request. Otherwise the account's send-as list is read:
 * `fromEmail` must be on it and verified, because Gmail quietly swaps an
 * address it doesn't know for the default one (the reference project's
 * _get_send_as_identity_and_signature refuses it for that reason).
 */
async function resolveSender(
	accessToken: string,
	account: string,
	content: DraftContent,
	lenient = false,
): Promise<Sender> {
	const asked = content.includeSignature === true;
	if (content.fromEmail === undefined && !asked)
		return { address: account, name: content.fromName, signature: "", asked };
	const entries = await sendAsEntries(accessToken, account);
	const wanted = (content.fromEmail ?? account).trim().toLowerCase();
	const entry = entries.find((candidate) => candidate.email.trim().toLowerCase() === wanted);
	if (content.fromEmail === undefined) {
		const own = entry ?? entries.find((candidate) => candidate.isPrimary);
		return { address: account, name: content.fromName, signature: own?.signature ?? "", asked };
	}
	if ((!entry || entry.verificationStatus === "pending") && lenient) {
		// The From an existing draft already had, which Gmail no longer lists: the account's own address is what Gmail would write.
		return { address: account, name: content.fromName, signature: "", asked };
	}
	if (!entry || entry.verificationStatus === "pending") {
		const accepted = entries
			.filter((candidate) => candidate.verificationStatus !== "pending")
			.map((candidate) => sanitizeOneLine(candidate.email, 254))
			.join(", ");
		throw new MailInputError(
			`${sanitizeOneLine(content.fromEmail, 254)} isn't a verified "Send mail as" address of ${account}, and Gmail would write the draft from the default address instead. Addresses it has: ${accepted || "none listed"}. Nothing was written.`,
		);
	}
	return {
		address: entry.email.trim(),
		name: content.fromName ?? (inherited(entry.displayName, 100) || undefined),
		signature: asked ? entry.signature : "",
		asked,
	};
}

const escapeHtml = (value: string) =>
	value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * A caller's HTML with bare newlines turned into `<br>`, when it has no block
 * markup of its own: a model often sends paragraphs separated by newlines,
 * which a mail client would run together. A simpler rule than the reference
 * project's html_newlines_to_br: a body with any block tag or `<br>` is left
 * exactly as given.
 */
function htmlLineBreaks(html: string): string {
	if (/<(br|p|div|table|ul|ol|li|h[1-6]|blockquote|pre|style|script|textarea)\b/i.test(html)) return html;
	return html.replace(/\r\n?/g, "\n").replace(/\n/g, "<br>\n");
}

interface Quote {
	/** `On <date>, <sender> wrote:`. */
	attribution: string;
	lines: string[];
}

interface Composed {
	body: string;
	html?: string;
	signature?: "appended" | "none_set";
}

/** The body as it is written: the caller's text, then the signature, then the quoted original, as plain text and (for HTML) as HTML too. */
function compose(content: DraftContent, sender: Sender, quote?: Quote): Composed {
	const signatureText = sender.signature ? htmlToText(sender.signature) : "";
	const signature = sender.asked ? (signatureText ? "appended" : "none_set") : undefined;
	if (content.bodyFormat !== "html") {
		const parts = [content.body];
		if (signatureText) parts.push("", signatureText);
		if (quote) parts.push("", quote.attribution, ...quote.lines.map((line) => (line === "" ? ">" : `> ${line}`)));
		return { body: parts.join("\n"), signature };
	}
	let html = htmlLineBreaks(content.body);
	if (content.direction === "ltr" || content.direction === "rtl")
		html = `<div dir="${content.direction}">${html}</div>`;
	const plain = [htmlToText(html)];
	if (signatureText) {
		html += `<br><br><div class="gmail_signature">${sender.signature}</div>`;
		plain.push("", signatureText);
	}
	if (quote) {
		// The original goes in as escaped text, never as its own markup: it is someone else's HTML.
		html += `<br><br><div class="gmail_quote"><span>${escapeHtml(quote.attribution)}</span><br><blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex"><div style="white-space:pre-wrap">${escapeHtml(quote.lines.join("\n"))}</div></blockquote></div>`;
		plain.push("", quote.attribution, ...quote.lines.map((line) => (line === "" ? ">" : `> ${line}`)));
	}
	return { body: plain.join("\n"), html, signature };
}

const REACTION = "text/vnd.google.email-reaction+json";

function isReaction(part: MailPart | undefined): boolean {
	return part !== undefined && (part.mimeType === REACTION || part.parts.some(isReaction));
}

const REPLY_HEADERS = ["Message-ID", "References", "Subject", "From", "Reply-To", "To", "Cc", "Date"];

/**
 * The message a reply answers. By message id it is that message. By thread id
 * it is the thread's latest message that has a Message-ID and isn't a draft,
 * in Trash, or an emoji reaction, which Gmail shows as a chip on its parent so
 * a reply to one would be hidden (the reference project's
 * _fetch_thread_reply_context). Null when Gmail has no such message or thread.
 */
async function replyTarget(
	accessToken: string,
	account: string,
	options: CreateDraftOptions,
): Promise<MailMessage | null> {
	if (options.replyTo !== undefined) {
		const params = new URLSearchParams({ format: options.quoteOriginal ? "full" : "metadata" });
		if (!options.quoteOriginal) for (const name of REPLY_HEADERS) params.append("metadataHeaders", name);
		const response = await callById(
			accessToken,
			account,
			`${USER}/messages/${encodeURIComponent(options.replyTo)}?${params}`,
		);
		return response ? toMessage(await json(response, account), options.replyTo) : null;
	}
	const threadId = options.replyToThread as string;
	// In full, since only the MIME types say which messages are reactions.
	const response = await callById(accessToken, account, `${USER}/threads/${encodeURIComponent(threadId)}?format=full`);
	if (!response) return null;
	const body = await json(response, account);
	const eligible = (Array.isArray(body.messages) ? body.messages : [])
		.map((item, index) => ({ message: toMessage(item, ""), index }))
		.sort((a, b) => (a.message.internalDate ?? 0) - (b.message.internalDate ?? 0) || a.index - b.index)
		.map(({ message }) => message)
		.filter(
			(message) =>
				safeMessageId(findHeader(message.payload?.headers ?? [], "Message-ID")) !== undefined &&
				!message.labelIds.includes("DRAFT") &&
				!message.labelIds.includes("TRASH") &&
				!isReaction(message.payload),
		);
	const target = eligible.at(-1);
	if (!target) {
		throw new MailInputError(
			`Thread ${threadId} has no message a reply can be threaded to (every one is a draft, in Trash, or has no Message-ID). Nothing was written.`,
		);
	}
	return { ...target, threadId: target.threadId || (text(body.id) ?? threadId) };
}

type Scopes = Parameters<typeof hasScopes>[3];

/** A draft write's scopes: the draft's own, and Drive's when a file comes from there. */
function draftScopes(content: DraftContent): Scopes {
	const drive = (content.attachments ?? []).some((source) => "driveFileId" in source);
	return drive ? [...MAIL_DRAFT_SCOPES, ...DRIVE_READ_SCOPES] : MAIL_DRAFT_SCOPES;
}

const fileList = (files: Attachment[]) => files.map((file) => ({ filename: file.filename, bytes: file.bytes.length }));

/**
 * Creates a draft in one account. With `replyTo` or `replyToThread` it is a
 * reply: In-Reply-To is the original's Message-ID, References is the
 * original's chain plus that id, and the draft is asked into the original's
 * thread. A reply with no `to` goes to the original's Reply-To, or its From,
 * or (when that is the account itself, replying to its own sent mail) the
 * original's To; `replyAll` also copies everyone else on the original; one
 * with no subject gets "Re: " and the original's. Never sent. Creating isn't
 * safe to repeat, so an outcome Gmail didn't confirm comes back as
 * Unconfirmed, not as a failure to retry.
 */
export async function createDraft(
	env: Env,
	client: GoogleClient,
	account: string,
	options: CreateDraftOptions,
): Promise<WrittenDraft | Refusal | Unconfirmed> {
	const recipients = parseRecipients(options);
	let subject = options.subject.trim();
	let inReplyTo: string | undefined;
	let references: string[] | undefined;
	let reply: WrittenDraft["reply"];
	let quote: Quote | undefined;

	const accessToken = await hasScopes(env, client, account, draftScopes(options));
	const sender = await resolveSender(accessToken, account, options);

	if (options.replyTo !== undefined || options.replyToThread !== undefined) {
		const original = await replyTarget(accessToken, account, options);
		if (!original) return { refused: "not_found" };
		const headers = original.payload?.headers ?? [];

		inReplyTo = safeMessageId(findHeader(headers, "Message-ID"));
		if (inReplyTo === undefined || original.threadId === "") {
			throw new MailInputError(
				`Message ${original.id || options.replyTo} has no usable Message-ID or thread, so a reply can't be threaded to it. Nothing was written.`,
			);
		}
		references = [...safeReferences(findHeader(headers, "References")), inReplyTo];

		const own = new Set([account.toLowerCase(), sender.address.toLowerCase()]);
		const isOwn = (address: string) => own.has(address.toLowerCase());
		const replyTo = addressesIn(findHeader(headers, "Reply-To") ?? "");
		const senders = replyTo.length > 0 ? replyTo : addressesIn(findHeader(headers, "From") ?? "");
		const originalTo = addressesIn(findHeader(headers, "To") ?? "");
		if (recipients.to.length === 0) {
			let addresses = senders;
			if (addresses.length > 0 && addresses.every(isOwn)) {
				// The account's own sent message: the reply continues to the people it was sent to.
				const others = originalTo.filter((address) => !isOwn(address));
				if (others.length > 0) addresses = others;
			}
			recipients.to = addresses.map((address) => ({ name: "", address }));
		}
		if (options.replyAll && recipients.cc.length === 0) {
			// Everyone else on the original, the sender first so a reply redirected with `to` still keeps them on it.
			const seen = new Set(recipients.to.map((mailbox) => mailbox.address.toLowerCase()));
			const everyone = [...senders, ...originalTo, ...addressesIn(findHeader(headers, "Cc") ?? "")];
			for (const address of everyone) {
				if (isOwn(address) || seen.has(address.toLowerCase())) continue;
				seen.add(address.toLowerCase());
				recipients.cc.push({ name: "", address });
			}
		}
		if (subject === "") {
			const theirs = inherited(findHeader(headers, "Subject") ?? "", REPLY_SUBJECT_MAX);
			subject = /^re:/i.test(theirs) ? theirs : `Re: ${theirs}`.trim();
		}

		if (options.quoteOriginal) {
			const cleaned = cleanBody(original.payload, QUOTE_LIMIT);
			if (cleaned && cleaned.text.length > 0) {
				const from = sanitizeOneLine(findHeader(headers, "From") ?? "", NAME_MAX + 80) || "the sender";
				const date = sanitizeOneLine(findHeader(headers, "Date") ?? "", DATE_MAX);
				quote = {
					attribution: date ? `On ${date}, ${from} wrote:` : `${from} wrote:`,
					lines: [...cleaned.text.split("\n"), ...(cleaned.note ? [cleaned.note] : [])],
				};
			}
		}
		reply = { messageId: original.id, threadId: original.threadId, quoted: quote !== undefined };
	}

	const attachments = await resolveAttachments(accessToken, account, options.attachments ?? []);
	const composed = compose(options, sender, quote);
	const raw = toRaw(
		buildMessage({
			from: sender.address,
			fromName: sender.name,
			...recipients,
			subject,
			body: composed.body,
			html: composed.html,
			attachments,
			priority: options.priority,
			inReplyTo,
			references,
		}),
	);
	const message = reply ? { raw, threadId: reply.threadId } : { raw };
	const created = await callOnce(accessToken, account, "POST", `${USER}/drafts`, { message });
	if (isUnconfirmed(created)) return created;
	// A 404 here isn't the original going missing (that was the GET above): it is Gmail refusing the create.
	if (isRefusal(created)) {
		return {
			refused: "rejected",
			detail: created.detail ?? (created.refused === "not_found" ? "404 Not Found" : undefined),
		};
	}
	return {
		draft: toDraft(created, ""),
		to: recipients.to.map((mailbox) => mailbox.address),
		cc: recipients.cc.map((mailbox) => mailbox.address),
		subject,
		from: sender.address,
		html: composed.html !== undefined,
		attachments: fileList(attachments),
		signature: composed.signature,
		reply,
	};
}

export interface ForwardOptions extends DraftContent {
	/** The Gmail id of the message to forward. */
	messageId: string;
	/** Carry the original's attachments over. */
	includeAttachments: boolean;
}

const FORWARD_SEPARATOR = "---------- Forwarded message ---------";
const FORWARD_HEADER_MAX = 1000;

/**
 * Creates a draft that forwards one message: `body` is an optional note above
 * it, then Gmail's own "Forwarded message" block (From, Date, Subject, To) and
 * the original's body. The original's attachments come along unless told
 * otherwise, inline images included. When the original has an HTML body the
 * draft carries it as HTML, as Gmail's own forward does; the plain-text part
 * always carries the original as text. The subject defaults to "Fwd: " and
 * the original's. The draft is a new conversation, not part of the
 * original's thread. Never sent.
 */
export async function createForwardDraft(
	env: Env,
	client: GoogleClient,
	account: string,
	options: ForwardOptions,
): Promise<WrittenDraft | Refusal | Unconfirmed> {
	const recipients = parseRecipients(options);
	const accessToken = await hasScopes(env, client, account, draftScopes(options));
	const sender = await resolveSender(accessToken, account, options);

	const response = await callById(
		accessToken,
		account,
		`${USER}/messages/${encodeURIComponent(options.messageId)}?format=full`,
	);
	if (!response) return { refused: "not_found" };
	const original = toMessage(await json(response, account), options.messageId);
	const problems = await fillStoredBodies(accessToken, account, original);
	if (problems.length > 0) {
		throw new MailInputError(
			`Message ${options.messageId} can't be forwarded whole: ${problems.join("; ")}. Nothing was written.`,
		);
	}
	const headers = original.payload?.headers ?? [];
	const header = (name: string) => inherited(findHeader(headers, name) ?? "", FORWARD_HEADER_MAX);
	const theirSubject = header("Subject");
	let subject = options.subject.trim();
	if (subject === "") {
		const capped = inherited(theirSubject, REPLY_SUBJECT_MAX);
		subject = /^\s*fwd?:/i.test(capped) ? capped : `Fwd: ${capped || "(no subject)"}`;
	}

	// Files inside a wrapped message travel with that message when it is itself a file; otherwise they are carried on their own.
	const listed = listAttachments(original.payload);
	const wrapperListed = listed.some(
		(info) => info.mimeType.toLowerCase() === "message/rfc822" && !info.inAttachedMessage,
	);
	const kept = options.includeAttachments ? listed.filter((info) => !info.inAttachedMessage || !wrapperListed) : [];
	const files = await carryAll(
		accessToken,
		account,
		options.messageId,
		kept,
		"Pass `include_attachments: false` and name the ones to carry in `attachments`, by `message_id` and `attachment_index`.",
	);
	const attachments = await resolveAttachments(accessToken, account, options.attachments ?? [], files);

	const bodies = bodiesOf(original.payload);
	const block = [
		FORWARD_SEPARATOR,
		`From: ${header("From") || "(unknown sender)"}`,
		`Date: ${header("Date") || "(unknown date)"}`,
		`Subject: ${theirSubject || "(no subject)"}`,
		`To: ${header("To")}`,
	];
	const note = compose(options, sender);
	const originalText = bodies.text || htmlToText(bodies.html);
	const body = [...(note.body.trim() === "" ? [] : [note.body, ""]), ...block, "", originalText].join("\n");
	let html: string | undefined;
	if (bodies.html !== "" || note.html !== undefined) {
		const noteHtml =
			note.html ?? (note.body.trim() === "" ? "" : `<div style="white-space:pre-wrap">${escapeHtml(note.body)}</div>`);
		const originalHtml = bodies.html || `<div style="white-space:pre-wrap">${escapeHtml(bodies.text)}</div>`;
		html = `${noteHtml}${noteHtml ? "<br><br>" : ""}<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">${block.map(escapeHtml).join("<br>")}<br></div>${originalHtml}</div>`;
	}

	const raw = toRaw(
		buildMessage({
			from: sender.address,
			fromName: sender.name,
			...recipients,
			subject,
			body,
			html,
			attachments,
			priority: options.priority,
		}),
	);
	const created = await callOnce(accessToken, account, "POST", `${USER}/drafts`, { message: { raw } });
	if (isUnconfirmed(created)) return created;
	if (isRefusal(created)) {
		return {
			refused: "rejected",
			detail: created.detail ?? (created.refused === "not_found" ? "404 Not Found" : undefined),
		};
	}
	return {
		draft: toDraft(created, ""),
		to: recipients.to.map((mailbox) => mailbox.address),
		cc: recipients.cc.map((mailbox) => mailbox.address),
		subject,
		from: sender.address,
		html: html !== undefined,
		attachments: fileList(attachments),
		signature: note.signature,
		forwarded: { messageId: original.id },
	};
}

export interface UpdateDraftContent extends DraftContent {
	/** Keep the files the draft already carries. On unless turned off. */
	keepAttachments?: boolean;
}

/**
 * Replaces a draft's recipients, subject and body with `content`: what is left
 * out is cleared, as Gmail's own update does. The draft stays in its thread,
 * and a reply draft stays a reply: its In-Reply-To and References are read
 * from the existing draft and carried over. An In-Reply-To that can't be
 * written back is reported in `kept`, never dropped silently, and a draft
 * whose headers Gmail didn't return is refused rather than overwritten blind.
 * The files it carries are downloaded and attached again unless
 * `keepAttachments` is off, since drafts.update replaces the whole message;
 * one that can't be fetched stops the update. Never sent.
 */
export async function updateDraft(
	env: Env,
	client: GoogleClient,
	account: string,
	draftId: string,
	content: UpdateDraftContent,
): Promise<WrittenDraft | Refusal> {
	const recipients = parseRecipients(content);
	const subject = content.subject.trim();
	const accessToken = await hasScopes(env, client, account, draftScopes(content));
	const path = `${USER}/drafts/${encodeURIComponent(draftId)}`;

	// In full: the headers say whether it is a reply, and the parts say which files it carries.
	const existing = await callById(accessToken, account, `${path}?format=full`);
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

	// A draft written From a send-as address stays From it unless the caller names another.
	const [storedFrom] = addressesIn(findHeader(headers, "From") ?? "");
	const inheritFrom =
		content.fromEmail === undefined && storedFrom !== undefined && storedFrom.toLowerCase() !== account.toLowerCase();
	const sender = await resolveSender(
		accessToken,
		account,
		inheritFrom ? { ...content, fromEmail: storedFrom } : content,
		inheritFrom,
	);

	const stored =
		content.keepAttachments === false ? [] : listAttachments(before.payload).filter((info) => !info.inAttachedMessage);
	const files = await carryAll(
		accessToken,
		account,
		before.id,
		stored,
		"Pass `keep_attachments: false` and give the files the draft should carry in `attachments`.",
	);
	const attachments = await resolveAttachments(accessToken, account, content.attachments ?? [], files);

	const composed = compose(content, sender);
	const raw = toRaw(
		buildMessage({
			from: sender.address,
			fromName: sender.name,
			...recipients,
			subject,
			body: composed.body,
			html: composed.html,
			attachments,
			priority: content.priority,
			inReplyTo,
			references,
		}),
	);
	// The thread is kept whatever became of the headers, so an update never moves a draft out of its conversation.
	const message = before.threadId === "" ? { raw } : { raw, threadId: before.threadId };
	const updated = await callWrite(accessToken, account, "PUT", path, { message });
	if (isRefusal(updated)) return updated;
	return {
		draft: toDraft(await json(updated, account), draftId),
		to: recipients.to.map((mailbox) => mailbox.address),
		cc: recipients.cc.map((mailbox) => mailbox.address),
		subject,
		from: sender.address,
		html: composed.html !== undefined,
		attachments: fileList(attachments),
		signature: composed.signature,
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
	/** Gmail's cursor for the next page, when it has one. */
	nextPageToken?: string;
}

export interface DraftListOptions {
	limit: number;
	/** Gmail search syntax, as in the search box: only drafts matching it. */
	query?: string;
	/** The cursor an earlier list returned. */
	pageToken?: string;
}

/**
 * One account's drafts, in Gmail's own order. The list endpoint returns only
 * ids, so each draft costs one more request for its headers: `limit` is what
 * keeps a call inside the free plan's 50 subrequests.
 */
export async function listDrafts(
	env: Env,
	client: GoogleClient,
	account: string,
	options: DraftListOptions,
): Promise<DraftList> {
	const { limit } = options;
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const params = new URLSearchParams({ maxResults: String(limit) });
	if (options.query) params.set("q", options.query);
	if (options.pageToken) params.set("pageToken", options.pageToken);
	const listed = await call(accessToken, account, `${USER}/drafts?${params}`);
	// A cursor Gmail doesn't recognise is the caller's to fix, not an outage.
	if (options.pageToken && listed.status === 400) throw new PageTokenError();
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
		nextPageToken: fetched.length === ids.length ? text(body.nextPageToken) || undefined : undefined,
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
