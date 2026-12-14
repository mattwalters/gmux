// The mail label layer: list an account's labels, create, change and delete
// one, and add or remove labels on a message, a whole thread, or many of
// either. Archiving (remove INBOX), marking read or unread (UNREAD) and
// starring (STARRED) are label changes and go through here. So do the moves
// Gmail spells as their own actions: to Trash and back (its trash and untrash
// endpoints), and to Spam and back (the SPAM label). Nothing is ever deleted
// for good. Every request goes through gmailFetch (src/gmail.ts); this file
// builds no Gmail URL of its own.

import { hasScopes, MAIL_LABEL_WRITE_SCOPES, MAIL_READ_SCOPES } from "./accounts.js";
import type { Env } from "./env.js";
import { describeError, UpstreamUnavailableError } from "./errors.js";
import { apiError, type GoogleClient } from "./google.js";
import {
	call,
	callById,
	callWrite,
	GMAIL,
	isRefusal,
	json,
	outcomeUnknown,
	type Refusal,
	record,
	SEARCH_SUBREQUEST_BUDGET,
	text,
	toMessage,
	USER,
} from "./mail.js";

export interface LabelColor {
	backgroundColor: string;
	textColor: string;
}

export interface MailLabel {
	id: string;
	name: string;
	/** "system" or "user" as Google reports it; empty when it didn't say. */
	type: string;
	/** Whether the label shows in the label list, as Google reports it. */
	labelListVisibility?: string;
	/** Whether its messages show in the message list. */
	messageListVisibility?: string;
	color?: LabelColor;
}

function toColor(raw: unknown): LabelColor | undefined {
	const color = record(raw);
	const backgroundColor = text(color?.backgroundColor);
	const textColor = text(color?.textColor);
	return backgroundColor !== undefined && textColor !== undefined ? { backgroundColor, textColor } : undefined;
}

function toLabel(raw: unknown, requestedId = ""): MailLabel {
	const label = record(raw) ?? {};
	return {
		id: text(label.id) ?? requestedId,
		name: text(label.name) ?? "",
		type: text(label.type) ?? "",
		labelListVisibility: text(label.labelListVisibility),
		messageListVisibility: text(label.messageListVisibility),
		color: toColor(label.color),
	};
}

export type LabelListVisibility = "labelShow" | "labelShowIfUnread" | "labelHide";
export type MessageListVisibility = "show" | "hide";

/** What a create or an update may set besides the name. `color: null` clears the colour on an update. */
export interface LabelSettings {
	labelListVisibility?: LabelListVisibility;
	messageListVisibility?: MessageListVisibility;
	color?: LabelColor | null;
}

/**
 * The only colours Gmail takes for a label, background or text; it answers
 * anything else with a bare 400. From the reference project's
 * GMAIL_LABEL_COLORS (taylorwilsdon/google_workspace_mcp, MIT), which tracks
 * Gmail's discovery document.
 */
export const LABEL_COLORS: ReadonlySet<string> = new Set(
	(
		"000000 007286 04502e 076239 083018 094228 0b4f30 0b804b 0d3472 0d3b44 149e60 16a765 16a766 1a764d 1c4587 " +
		"1e53b8 202124 285bac 2a9c68 2da2bb 3c78d8 3d188e 3dc789 41236d 42d692 434343 43d692 44b984 464646 4986e7 " +
		"4a86e8 521d28 54240e 594c05 633e04 653e9b 662e37 666666 684e07 68dfa9 6d9eeb 711a36 757575 7858c3 7a2e0b " +
		"7a4706 822111 83334c 89d3b2 8a1c0a 8e63ce 98d7e4 994a64 999999 a0eac9 a2dcc1 a46a21 a479e2 a4c2f4 aa8831 " +
		"ac2b16 b3efd3 b65775 b694e8 b6cff5 b99aff b9e4d0 c2185b c2c2c2 c6f3de c9daf8 cc3a21 cca6ac cccccc cf8933 " +
		"d0bcf1 d5ae49 d93025 e07798 e3d7ff e4d7f5 e66550 e7e7e7 eaa041 ebdbde efa093 efefef f2b2a8 f2c960 f3f3f3 " +
		"f691b2 f691b3 f6c5be f7a7c0 fad165 fb4c2f fbc8d9 fbd3e0 fbe983 fcda83 fcdee8 fce8b3 fdedc1 fef1d1 ff7537 " +
		"ffad46 ffad47 ffbc6b ffc8af ffd6a2 ffdeb5 ffe6c7 ffffff"
	)
		.split(" ")
		.map((hex) => `#${hex}`),
);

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
export async function listLabels(
	env: Env,
	client: GoogleClient,
	account: string,
	limit: number,
	only: { prefix?: string; includeSystem?: boolean } = {},
): Promise<LabelList> {
	const accessToken = await hasScopes(env, client, account, MAIL_READ_SCOPES);
	const response = await call(accessToken, account, `${USER}/labels`);
	if (!response.ok) throw await apiError(account, response, GMAIL);
	const body = await json(response, account);
	const prefix = only.prefix?.toLowerCase();
	const all = (Array.isArray(body.labels) ? body.labels : [])
		.map((item) => toLabel(item))
		.filter((label) => only.includeSystem !== false || label.type !== "system")
		.filter((label) => prefix === undefined || label.name.toLowerCase().startsWith(prefix));
	return { email: account, labels: all.slice(0, limit), more: Math.max(0, all.length - limit) };
}

/** Creates a user label, shown in the label list and the message list as Gmail's own default is. */
export async function createLabel(
	env: Env,
	client: GoogleClient,
	account: string,
	name: string,
	settings: LabelSettings = {},
): Promise<MailLabel | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const response = await callWrite(accessToken, account, "POST", `${USER}/labels`, {
		name,
		labelListVisibility: settings.labelListVisibility ?? "labelShow",
		messageListVisibility: settings.messageListVisibility ?? "show",
		...(settings.color ? { color: settings.color } : {}),
	});
	return isRefusal(response) ? response : toLabel(await json(response, account));
}

/**
 * Changes a label's name, visibility or colour, leaving the rest as it is. As
 * the reference project does, it reads the label and writes it back whole
 * with labels.update: that is the one way to clear a colour, since a PUT
 * replaces the label and a colour left out is a colour removed.
 */
export async function updateLabel(
	env: Env,
	client: GoogleClient,
	account: string,
	labelId: string,
	changes: LabelSettings & { name?: string },
): Promise<MailLabel | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const path = `${USER}/labels/${encodeURIComponent(labelId)}`;
	const existing = await callById(accessToken, account, path);
	if (!existing) return { refused: "not_found" };
	const current = toLabel(await json(existing, account), labelId);
	const color = changes.color === null ? undefined : (changes.color ?? current.color);
	const response = await callWrite(accessToken, account, "PUT", path, {
		id: labelId,
		name: changes.name ?? current.name,
		labelListVisibility: changes.labelListVisibility ?? current.labelListVisibility ?? "labelShow",
		messageListVisibility: changes.messageListVisibility ?? current.messageListVisibility ?? "show",
		...(color ? { color } : {}),
	});
	return isRefusal(response) ? response : toLabel(await json(response, account), labelId);
}

/**
 * Deletes a label for good and takes it off every message that had it. The
 * mail itself stays. The label is read first, so the result can name what was
 * deleted. Gmail refuses a system label.
 */
export async function deleteLabel(
	env: Env,
	client: GoogleClient,
	account: string,
	labelId: string,
): Promise<{ deleted: MailLabel } | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const path = `${USER}/labels/${encodeURIComponent(labelId)}`;
	const existing = await callById(accessToken, account, path);
	if (!existing) return { refused: "not_found" };
	const label = toLabel(await json(existing, account), labelId);
	const response = await callWrite(accessToken, account, "DELETE", path);
	return isRefusal(response) ? response : { deleted: label };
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

export type Move = "trash" | "untrash" | "spam" | "not_spam";

/** What each move does to a message's labels, as Gmail's own web client does it. */
const SPAM_CHANGE = { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] };
const NOT_SPAM_CHANGE = { addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] };

/**
 * Moves one message, or every message of one thread, to Trash or Spam, or
 * back. Trash and untrash are Gmail's own endpoints; Spam is the SPAM label,
 * swapped with INBOX. Each can be undone with its opposite, and Gmail deletes
 * what sits in Trash or Spam after 30 days. Nothing here deletes anything
 * itself. Reports the labels Google says are on each message afterwards.
 */
export async function moveMail(
	env: Env,
	client: GoogleClient,
	account: string,
	target: { kind: "message" | "thread"; id: string; move: Move },
): Promise<LabelChangeResult | Refusal> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const collection = target.kind === "thread" ? "threads" : "messages";
	const base = `${USER}/${collection}/${encodeURIComponent(target.id)}`;
	const response =
		target.move === "trash" || target.move === "untrash"
			? await callWrite(accessToken, account, "POST", `${base}/${target.move}`)
			: await callWrite(
					accessToken,
					account,
					"POST",
					`${base}/modify`,
					target.move === "spam" ? SPAM_CHANGE : NOT_SPAM_CHANGE,
				);
	if (isRefusal(response)) return response;
	const body = await json(response, account);
	const messages =
		target.kind === "thread"
			? (Array.isArray(body.messages) ? body.messages : []).map((item) => toLabelled(item, ""))
			: [toLabelled(body, target.id)];
	return { kind: target.kind, id: text(body.id) ?? target.id, messages };
}

/** Thread ids one batch change takes: each is its own request. */
export const BATCH_THREADS_MAX = 20;

export interface BatchChange {
	messageIds: string[];
	threadIds: string[];
	add: string[];
	remove: string[];
	/** Read the messages back to see what changed. */
	verify: boolean;
}

/**
 * What a read-back found for one message id. `applied`: its labels match the
 * request. `not_applied`: it exists and they don't. `unresolved`: no message
 * has that id. `unverified`: the read-back itself failed.
 */
export type Verified = "applied" | "not_applied" | "unresolved" | "unverified";

export interface BatchResult {
	/**
	 * `failed` is Google saying no for now (a rate limit): not changed. `unknown`
	 * is no answer or a server error: the change may have been made.
	 */
	threads: { id: string; outcome: "applied" | "not_found" | "rejected" | "failed" | "unknown"; detail?: string }[];
	/** Absent when no message ids were given. */
	messages?: {
		/** False when Gmail turned the batch down or didn't answer; `detail` says which. */
		accepted: boolean;
		/** Set with `accepted: false` when there was no answer or a server error: the change may have been made. */
		unknown?: boolean;
		detail?: string;
		/** One entry per id read back, in the order given. */
		verified: { id: string; state: Verified }[];
		/** Ids whose change was asked for and not read back: verify was off, or the subrequest budget ran out. */
		notChecked: number;
	};
}

/**
 * Adds and removes labels on many messages in one batchModify call, and on
 * whole threads one threads.modify each. batchModify answers with an empty
 * body and silently ignores ids it doesn't recognise (the reference project's
 * _verify_batch_label_changes records this), so its answer can't tell a sweep
 * that changed everything from one that changed nothing: with `verify`, each
 * message is read back (labels only) for as many ids as the Worker's
 * subrequest limit leaves room for, and the rest are counted as not checked.
 */
export async function batchModifyLabels(
	env: Env,
	client: GoogleClient,
	account: string,
	change: BatchChange,
): Promise<BatchResult> {
	const accessToken = await hasScopes(env, client, account, MAIL_LABEL_WRITE_SCOPES);
	const labels = { addLabelIds: change.add, removeLabelIds: change.remove };
	const failure = (error: unknown) => {
		// One request failing mustn't hide what the others did; anything but an upstream failure is the whole account's.
		if (!(error instanceof UpstreamUnavailableError)) throw error;
		return describeError(error)?.sentence ?? "Google didn't answer.";
	};

	const threads = await Promise.all(
		change.threadIds.map(async (id): Promise<BatchResult["threads"][number]> => {
			try {
				const path = `${USER}/threads/${encodeURIComponent(id)}/modify`;
				const response = await callWrite(accessToken, account, "POST", path, labels);
				if (!isRefusal(response)) return { id, outcome: "applied" };
				return response.refused === "not_found"
					? { id, outcome: "not_found" }
					: { id, outcome: "rejected", detail: response.detail };
			} catch (error) {
				const detail = failure(error);
				return { id, outcome: outcomeUnknown(error) ? "unknown" : "failed", detail };
			}
		}),
	);
	if (change.messageIds.length === 0) return { threads };

	const ids = change.messageIds;
	try {
		const response = await callWrite(accessToken, account, "POST", `${USER}/messages/batchModify`, { ids, ...labels });
		if (isRefusal(response)) {
			const detail = response.detail ?? (response.refused === "not_found" ? "404 Not Found" : undefined);
			return { threads, messages: { accepted: false, detail, verified: [], notChecked: ids.length } };
		}
	} catch (error) {
		const detail = failure(error);
		return {
			threads,
			messages: { accepted: false, unknown: outcomeUnknown(error), detail, verified: [], notChecked: ids.length },
		};
	}

	// The token refresh, the batch itself and each thread are already spent.
	const room = Math.max(0, SEARCH_SUBREQUEST_BUDGET - 2 - change.threadIds.length);
	const checked = change.verify ? ids.slice(0, room) : [];
	const verified = await Promise.all(
		checked.map(async (id): Promise<{ id: string; state: Verified }> => {
			try {
				const response = await callById(
					accessToken,
					account,
					`${USER}/messages/${encodeURIComponent(id)}?format=minimal`,
				);
				if (!response) return { id, state: "unresolved" };
				const now = new Set(toMessage(await json(response, account), id).labelIds);
				const applied = change.add.every((label) => now.has(label)) && !change.remove.some((label) => now.has(label));
				return { id, state: applied ? "applied" : "not_applied" };
			} catch (error) {
				failure(error);
				return { id, state: "unverified" };
			}
		}),
	);
	return { threads, messages: { accepted: true, verified, notChecked: ids.length - checked.length } };
}
