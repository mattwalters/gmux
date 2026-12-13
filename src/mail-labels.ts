// The mail label layer: list an account's labels, create and rename one, and
// add or remove labels on a message or a whole thread. Archiving (remove
// INBOX), marking read or unread (UNREAD) and starring (STARRED) are label
// changes and go through here. Trash, permanent delete, filters and settings
// are out. Every request goes through gmailFetch (src/gmail.ts); this file
// builds no Gmail URL of its own.

import { hasScopes, MAIL_LABEL_WRITE_SCOPES, MAIL_READ_SCOPES } from "./accounts.js";
import type { Env } from "./env.js";
import { apiError, type GoogleClient } from "./google.js";
import { call, callWrite, GMAIL, isRefusal, json, type Refusal, record, text, toMessage, USER } from "./mail.js";

export interface MailLabel {
	id: string;
	name: string;
	/** "system" or "user" as Google reports it; empty when it didn't say. */
	type: string;
}

function toLabel(raw: unknown, requestedId = ""): MailLabel {
	const label = record(raw) ?? {};
	return { id: text(label.id) ?? requestedId, name: text(label.name) ?? "", type: text(label.type) ?? "" };
}

export interface LabelList {
	email: string;
	/** In Google's own order, at most `limit` of them. */
	labels: MailLabel[];
	/** Labels Google returned beyond `limit`, which aren't in `labels`. */
	more: number;
}

/** Subrequests one label list costs per account: a token refresh and the list. */
export const LABEL_LIST_SUBREQUESTS = 2;

/** One account's labels, system and user, up to `limit`. Gmail returns them all in one response; the cap is on what is passed on. */
export async function listLabels(env: Env, client: GoogleClient, account: string, limit: number): Promise<LabelList> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await call(accessToken, account, `${USER}/labels`);
	if (!response.ok) throw await apiError(account, response, GMAIL);
	const body = await json(response, account);
	const all = Array.isArray(body.labels) ? body.labels : [];
	return {
		email: account,
		labels: all.slice(0, limit).map((item) => toLabel(item)),
		more: Math.max(0, all.length - limit),
	};
}

/** Creates a user label, shown in the label list and the message list as Gmail's own default is. */
export async function createLabel(
	env: Env,
	client: GoogleClient,
	account: string,
	name: string,
): Promise<MailLabel | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const response = await callWrite(accessToken, account, "POST", `${USER}/labels`, {
		name,
		labelListVisibility: "labelShow",
		messageListVisibility: "show",
	});
	return isRefusal(response) ? response : toLabel(await json(response, account));
}

/** Renames a user label, leaving everything else about it alone. Gmail refuses a system label. */
export async function renameLabel(
	env: Env,
	client: GoogleClient,
	account: string,
	labelId: string,
	name: string,
): Promise<MailLabel | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const response = await callWrite(accessToken, account, "PATCH", `${USER}/labels/${encodeURIComponent(labelId)}`, {
		name,
	});
	return isRefusal(response) ? response : toLabel(await json(response, account), labelId);
}

export interface LabelChange {
	kind: "message" | "thread";
	/** The message or thread id. */
	id: string;
	add: string[];
	remove: string[];
}

export interface LabelledMessage {
	id: string;
	/** The labels now on the message, as Google returned them. */
	labelIds: string[];
	/** False when Google's answer didn't list labels for this message at all. */
	reported: boolean;
}

export interface LabelChangeResult {
	kind: "message" | "thread";
	id: string;
	/** One entry for a message; one per message Google returned for a thread. */
	messages: LabelledMessage[];
}

function toLabelled(raw: unknown, requestedId: string): LabelledMessage {
	const message = toMessage(raw, requestedId);
	return { id: message.id, labelIds: message.labelIds, reported: Array.isArray(record(raw)?.labelIds) };
}

/**
 * Adds and removes labels on one message, or on every message of one thread,
 * in a single request. Reports the labels Google says are on each message
 * afterwards.
 */
export async function modifyLabels(
	env: Env,
	client: GoogleClient,
	account: string,
	change: LabelChange,
): Promise<LabelChangeResult | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const collection = change.kind === "thread" ? "threads" : "messages";
	const response = await callWrite(
		accessToken,
		account,
		"POST",
		`${USER}/${collection}/${encodeURIComponent(change.id)}/modify`,
		{ addLabelIds: change.add, removeLabelIds: change.remove },
	);
	if (isRefusal(response)) return response;
	const body = await json(response, account);
	const messages =
		change.kind === "thread"
			? (Array.isArray(body.messages) ? body.messages : []).map((item) => toLabelled(item, ""))
			: [toLabelled(body, change.id)];
	return { kind: change.kind, id: text(body.id) ?? change.id, messages };
}
