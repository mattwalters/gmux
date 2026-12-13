// Sending mail (GMX-20): an existing draft, or a new message or reply built
// here. Both go out through gmailSend (src/gmail.ts) and nothing else: that
// function reads the account's "Mail: send" switch itself and is the only
// one that can build a send request. This file builds no Gmail URL of its
// own, and passes nothing that says sending is allowed.
//
// A send can't be taken back and isn't safe to repeat. So nothing here is
// ever retried, and an outcome Gmail didn't confirm (no answer, a server
// error, an answer that can't be read) comes back as Unconfirmed: the message
// may or may not have been sent, and the caller is told to look in Sent
// before doing anything else.
//
// How a message is built (recipients, reply headers, quote, signature,
// attachments) is the draft layer's composeMessage, shared with
// mail_create_draft. The reference project's send_gmail_message
// (taylorwilsdon/google_workspace_mcp, MIT) sends the same way: the raw
// message, and for a reply the thread it belongs in.

import type { Env } from "./env.js";
import { gmailSend, type SendOutcome } from "./gmail.js";
import { apiError, type GoogleClient } from "./google.js";
import { GMAIL, isRefusal, isUnconfirmed, type Refusal, settleOnce, text, type Unconfirmed } from "./mail.js";
import { type CreateDraftOptions, composeMessage, readDraft, type WrittenDraft } from "./mail-drafts.js";
import { addressesIn, displayNamesIn, MailInputError, misleadingName, parseMailbox } from "./mail-mime.js";
import { listAttachments } from "./mail-parts.js";
import { findHeader, sanitizeOneLine } from "./mail-text.js";

/** The account's "Mail: send" switch is off: nothing was sent, and nothing was asked of Google by the send. */
export interface SendSwitchedOff {
	switchedOff: "mail-send";
}

export function isSendSwitchedOff(value: object): value is SendSwitchedOff {
	return "switchedOff" in value;
}

/** A message Gmail confirmed it sent. */
export interface SentMail {
	/** The sent message's id and thread, as Gmail reported them. Empty when it didn't say. */
	messageId: string;
	threadId: string;
	/** Everyone it was addressed to, as written: To, Cc and Bcc. */
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	from: string;
	attachments: { filename: string; bytes: number }[];
	/** Set for a message built here: what else the draft layer reports of it. */
	written?: Omit<WrittenDraft, "draft">;
	/** Set for a sent draft: its id, which no longer names a draft. */
	draftId?: string;
}

type SendResult = SentMail | Refusal | Unconfirmed | SendSwitchedOff;

/** What Gmail's answer to a send means. Never a retry: see the top of this file. */
async function settle(
	account: string,
	outcome: SendOutcome,
): Promise<Record<string, unknown> | Refusal | Unconfirmed | SendSwitchedOff> {
	if ("switchedOff" in outcome) return { switchedOff: outcome.switchedOff };
	if ("noAnswer" in outcome) return { unconfirmed: "no_answer" };
	// A 401, 403 or 429 is Gmail turning the send down before doing anything, and keeps its error class.
	const { answer } = outcome;
	if (!answer.ok && answer.status < 500 && ![400, 404, 409].includes(answer.status)) {
		throw await apiError(account, answer, GMAIL);
	}
	return settleOnce(account, answer);
}

/**
 * Refuses a send whose display names could be read as addresses. `names` are
 * as a mail client would show them. Thrown before anything is sent.
 */
function refuseMisleadingNames(names: (string | undefined)[], what: string): void {
	const bad = names.find((name) => name !== undefined && misleadingName(name));
	if (bad !== undefined) {
		throw new MailInputError(
			`${what} carries the display name "${sanitizeOneLine(bad, 100)}", and gmux doesn't send a name containing <, >, a comma or a double quote: it can read as a different recipient, or as two. Use a plain name, or the address alone. Nothing was sent.`,
		);
	}
}

const NOBODY = "has no recipient: give at least one address in `to`, `cc` or `bcc`. Nothing was sent.";

/**
 * Sends a new message or a reply from one account, built exactly as
 * mail_create_draft would build the draft. Refuses a message addressed to
 * nobody before anything is asked of Gmail's send.
 */
export async function sendMessage(
	env: Env,
	client: GoogleClient,
	account: string,
	options: CreateDraftOptions,
): Promise<SendResult> {
	// Before anything is read or built: every name the caller gave, the sender's and each recipient's.
	refuseMisleadingNames(
		[
			options.fromName,
			...[...(options.to ?? []), ...(options.cc ?? []), ...(options.bcc ?? [])].map(
				(recipient) => parseMailbox(recipient, "A recipient").name,
			),
		],
		"The message",
	);
	const built = await composeMessage(env, client, account, options);
	if (isRefusal(built)) return built;
	const { written, bcc } = built;
	if (written.to.length + written.cc.length + bcc.length === 0) throw new MailInputError(`The message ${NOBODY}`);
	const sent = await settle(account, await gmailSend(env, client, account, { kind: "message", ...built.message }));
	if (isSendSwitchedOff(sent) || isUnconfirmed(sent)) return sent;
	if (isRefusal(sent)) return { refused: "rejected", detail: sent.detail };
	return {
		messageId: text(sent.id) ?? "",
		threadId: text(sent.threadId) ?? "",
		to: written.to,
		cc: written.cc,
		bcc,
		subject: written.subject,
		from: written.from,
		attachments: written.attachments,
		written,
	};
}

/**
 * Sends a draft the account already holds, as it stands. The draft is read
 * first, so the result can say who it went to, and so one addressed to
 * nobody is refused here and not by Gmail. `{ refused: "not_found" }` is the
 * account having no draft with that id.
 */
export async function sendDraft(env: Env, client: GoogleClient, account: string, draftId: string): Promise<SendResult> {
	const draft = await readDraft(env, client, account, draftId);
	if (!draft) return { refused: "not_found" };
	const headers = draft.message.payload?.headers ?? [];
	const addresses = (name: string) => addressesIn(findHeader(headers, name) ?? "");
	const [to, cc, bcc] = [addresses("To"), addresses("Cc"), addresses("Bcc")];
	if (to.length + cc.length + bcc.length === 0) throw new MailInputError(`Draft ${draftId} ${NOBODY}`);
	refuseMisleadingNames(
		["From", "To", "Cc", "Bcc"].flatMap((name) => displayNamesIn(findHeader(headers, name) ?? "")),
		`Draft ${draftId}`,
	);
	const sent = await settle(account, await gmailSend(env, client, account, { kind: "draft", draftId }));
	if (isSendSwitchedOff(sent) || isUnconfirmed(sent)) return sent;
	if (isRefusal(sent)) return sent.refused === "not_found" ? sent : { refused: "rejected", detail: sent.detail };
	return {
		messageId: text(sent.id) ?? "",
		threadId: text(sent.threadId) ?? "",
		to,
		cc,
		bcc,
		subject: findHeader(headers, "Subject") ?? "",
		from: addresses("From")[0] ?? account,
		attachments: listAttachments(draft.message.payload).map((file) => ({ filename: file.filename, bytes: file.size })),
		draftId,
	};
}
