// The Chat layer: list an account's spaces and a space's members, read a
// space's messages or one message, search messages, download an attachment,
// and (behind a capability that ships off) post a message or add a reaction.
// Every request goes through src/chat-api.ts; this file builds no Chat URL of
// its own.
//
// Tool shapes, and what is recorded here about how the API behaves, are
// ported from taylorwilsdon/google_workspace_mcp (MIT), gchat/chat_tools.py
// and gchat/chat_helpers.py; the code is gmux's own. What that project
// learned against the live API:
//
// - The API has no message search. "Search" is: list the newest messages of
//   each space (a time filter is the only thing Google applies), then match
//   the text here. So a search covers only the messages it listed, and the
//   result has to say which those were.
// - A list of messages takes a filter on `createTime` (`>` or `<` a quoted
//   RFC 3339 time, joined with AND) and on one `thread.name`, nothing else,
//   and an order of `createTime` ascending or descending.
// - A direct message or group chat has no display name. It is told apart by
//   who is in it: its memberships, less the account itself.
// - Read as a user, Chat names a person only by id (`users/123`), not by
//   display name. The reference resolves those ids through the People API
//   (a batch get of `people/123`). gmux doesn't yet: src/people-api.ts lets a
//   batch get name saved contacts only (`people/c123`), and a Chat user's id
//   is a profile's, not a saved contact's.
// - A link pasted into Chat that became a smart chip is not in the message
//   text: it is in a RICH_LINK annotation.
// - An attachment's bytes come from the media endpoint under
//   `attachmentDataRef.resourceName`. The attachment's own `name` there is a
//   400, and its `downloadUri` needs a browser's cookies.
// - A reply names its thread and asks Google to start a new one if that
//   thread is gone (src/chat-api.ts sets that option).
//
// Two things about access are Chat's own. The Chat scopes are optional at
// connect, so a grant without them is "not connected for Chat", which is not
// the same as needing a reconnect for everything. And Google serves the Chat
// API to Google Workspace accounts only, through a Chat app the deployer has
// to configure: both are told apart from an outage in `answer` below.
//
// A Worker on the free plan may make 50 subrequests per invocation. Naming
// unnamed spaces and searching several spaces each cost a request per space,
// so both take an explicit budget and say what they left out.

import {
	CHAT_MEMBERS_SCOPES,
	CHAT_REACT_SCOPES,
	CHAT_READ_SCOPES,
	CHAT_SEND_SCOPES,
	type ScopeNeed,
} from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import {
	ChatGuardError,
	type ChatRead,
	type ChatSendCapability,
	type ChatWrite,
	chatDownload,
	chatFetch,
	chatSend,
	isChatSendCapability,
	isMediaName,
	isSpaceName,
} from "./chat-api.js";
import type { Env } from "./env.js";
import { MisconfiguredError, UpstreamUnavailableError } from "./errors.js";
import { apiError, type GoogleClient, getAccessToken } from "./google.js";

const CHAT = "Google Chat API";
const SETUP =
	"enable the Google Chat API in your Google Cloud project and configure a Chat app on its Configuration tab";

/** Subrequests one call may spend across every account, under the free plan's 50 with margin. */
export const CHAT_SUBREQUEST_BUDGET = 45;

/** The most spaces Google returns in one page, and the most members. */
export const SPACES_PAGE_MAX = 1000;
export const MEMBERS_PAGE_MAX = 1000;
/** The most messages one read returns, and the most a search lists per space. */
export const MESSAGES_MAX = 100;
export const SEARCH_PER_SPACE_MAX = 200;
/** How many spaces a search across spaces lists before choosing which to read. */
export const SEARCH_SPACES_LISTED = 200;
/** How many of a conversation's members are read to tell it apart. */
export const MEMBERS_FOR_NAME = 25;

/**
 * The most accounts one call asks. Listing spaces costs each account two
 * subrequests (a token refresh and the list), a search three (the refresh,
 * the spaces, and at least one space's messages). Past these the rest are
 * named as not asked.
 */
export const LIST_ACCOUNTS = Math.floor(CHAT_SUBREQUEST_BUDGET / 2);
export const SEARCH_ACCOUNTS = Math.floor(CHAT_SUBREQUEST_BUDGET / 3);

/**
 * How many further requests each account may make once it has spent its
 * first two: one per unnamed space whose members are looked up, or one per
 * space searched.
 */
export function perAccountBudget(accountCount: number): number {
	if (accountCount < 1) return CHAT_SUBREQUEST_BUDGET - 2;
	return Math.max(0, Math.floor((CHAT_SUBREQUEST_BUDGET - 2 * accountCount) / accountCount));
}

/**
 * Chat can't be used for this account, as opposed to not being reachable
 * right now. `not_connected`: its grant lacks the Chat permissions the call
 * needs, and no Chat request was made. `no_chat_access`: Google answered that
 * the account has no Chat API access (it isn't a Google Workspace account).
 * `app_not_found`: Google answered "Chat app not found". On its own that is
 * the deployment not being set up (chatAppMissing). When another account was
 * served in the same call the project plainly is set up, so it is this
 * account that has no Chat access; only the caller can see which.
 */
export interface ChatUnavailable {
	unavailable: "not_connected" | "no_chat_access" | "app_not_found";
}

/** The deployment-wide reading of "Chat app not found": nobody configured a Chat app. */
export function chatAppMissing(): MisconfiguredError {
	return new MisconfiguredError(["Google Chat app"], SETUP);
}

export function isUnavailable(value: object): value is ChatUnavailable {
	return "unavailable" in value;
}

/** The connected account a call is for. `sub` is how Chat names it: `users/<sub>`. */
export interface Who {
	email: string;
	sub: string;
}

interface Grant {
	accessToken: string;
	has: (needs: readonly ScopeNeed[]) => boolean;
}

/**
 * A fresh access token, if the grant carries `needs`. The Chat scopes are
 * optional at connect, so a grant without them is an answer, not an error to
 * throw as "needs a reconnect for new permissions".
 */
async function grantFor(
	env: Env,
	client: GoogleClient,
	account: string,
	needs: readonly ScopeNeed[],
): Promise<Grant | ChatUnavailable> {
	const { accessToken, scopes } = await getAccessToken(env, client, account);
	const has = (wanted: readonly ScopeNeed[]) =>
		wanted.every((need) =>
			typeof need === "string" ? scopes.includes(need) : need.some((scope) => scopes.includes(scope)),
		);
	if (!has(needs)) return { unavailable: "not_connected" };
	return { accessToken, has };
}

/** A read from Chat, with a network throw mapped to the upstream class. */
async function call(accessToken: string, account: string, read: ChatRead): Promise<Response> {
	try {
		return await chatFetch(accessToken, read);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof ChatGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

const WORKSPACE_ONLY = /only available to Google Workspace|(must use|requires) a Google Workspace account/i;
const APP_NOT_FOUND = /Chat app not found/i;
const NOT_SET_UP = ["SERVICE_DISABLED", "accessNotConfigured"];
const NO_SCOPE = ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "insufficientPermissions"];
const RATE_LIMITS = ["RATE_LIMIT_EXCEEDED", "rateLimitExceeded", "userRateLimitExceeded"];

interface GoogleError {
	message: string;
	/** Google's canonical status, such as PERMISSION_DENIED. */
	status: string;
	reasons: string[];
}

/** What Google's error body says. Reads a clone, so the response can still be read; never throws. */
async function errorOf(response: Response): Promise<GoogleError> {
	try {
		const error = record(record(await response.clone().json())?.error);
		const reasons = [error?.errors, error?.details]
			.flatMap((list) => (Array.isArray(list) ? list : []))
			.map((item) => text(record(item)?.reason))
			.filter((reason): reason is string => reason !== undefined);
		return { message: text(error?.message) ?? "", status: text(error?.status) ?? "", reasons };
	} catch {
		return { message: "", status: "", reasons: [] };
	}
}

/**
 * What a Chat answer amounts to. Read carefully, because Chat reuses its
 * status codes:
 *
 * - "only available to Google Workspace users", on any status: the account
 *   has no Chat API access. Not an outage, and not an empty result.
 * - "Chat app not found" (Google sends it as a 404): `app_not_found`, which
 *   the caller reads as the deployment's or the account's (see
 *   ChatUnavailable).
 * - a 403 saying the API is disabled: the deployer hasn't enabled the Chat
 *   API. Deployment-wide, so MisconfiguredError.
 * - 403 for a missing scope: the grant doesn't cover Chat after all.
 * - 403 or 429 for a rate limit: upstream, try again later.
 * - any other 403, whatever its body (Google's JSON, HTML, nothing): Google
 *   refusing this request. A 403 is an answer, never an outage.
 * - any other 404 or 410: what was asked for isn't there for this account.
 * - 400, 409 or 412: Google refusing this request, with its own message.
 * - everything else: apiError.
 */
async function answer(account: string, response: Response): Promise<Response | Refusal | ChatUnavailable> {
	if (response.ok) return response;
	const error = await errorOf(response);
	const has = (names: string[]) => error.reasons.some((reason) => names.includes(reason));
	if (response.status >= 400 && response.status < 500 && response.status !== 401) {
		if (WORKSPACE_ONLY.test(error.message)) return { unavailable: "no_chat_access" };
		if (APP_NOT_FOUND.test(error.message)) return { unavailable: "app_not_found" };
	}
	if (response.status === 403) {
		if (has(NOT_SET_UP)) throw new MisconfiguredError([CHAT], SETUP);
		if (has(NO_SCOPE)) return { unavailable: "not_connected" };
		if (has(RATE_LIMITS)) throw new UpstreamUnavailableError(account, "rate_limited");
		return rejection(response);
	}
	if (response.status === 404 || response.status === 410) return { refused: "not_found" };
	if (response.status === 400 || response.status === 409 || response.status === 412) return rejection(response);
	throw await apiError(account, response, CHAT);
}

const flag = (value: unknown) => value === true;
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const pageTokenOf = (body: Record<string, unknown>) => text(body.nextPageToken) || undefined;
const list = (value: unknown) => (Array.isArray(value) ? value : []);

export interface Space {
	/** `spaces/AAAA`. Empty when Google didn't say. */
	name: string;
	/** Empty for a direct message or a group chat: Chat gives those no name. */
	displayName: string;
	/** SPACE, GROUP_CHAT or DIRECT_MESSAGE as Google reports it; empty when it didn't say. */
	spaceType: string;
	/** Whether messages are threaded, as Google reports it. */
	threading?: string;
	lastActiveTime?: string;
	createTime?: string;
	/** A direct message between the account and a Chat app. */
	appDm: boolean;
	/** People outside the organisation can be in it. */
	external: boolean;
	spaceUri?: string;
	/** False when Google's answer had no name: it returned something, but not a space. */
	reported: boolean;
}

function toSpace(raw: unknown): Space {
	const space = record(raw) ?? {};
	const name = text(space.name) ?? "";
	return {
		name,
		displayName: text(space.displayName) ?? "",
		spaceType: text(space.spaceType) ?? "",
		threading: text(space.spaceThreadingState),
		lastActiveTime: text(space.lastActiveTime),
		createTime: text(space.createTime),
		appDm: flag(space.singleUserBotDm),
		external: flag(space.externalUserAllowed),
		spaceUri: text(space.spaceUri),
		reported: name !== "",
	};
}

/**
 * The other people in an unnamed conversation, which is what tells it apart:
 * their ids (the account's own left out), or why they weren't looked up.
 */
export type Others =
	| {
			/** `users/123` ids of the other people, in Google's order. */
			people: string[];
			/** How many Chat apps are members too. */
			apps: number;
			/** The conversation has more members than were read. */
			more: boolean;
	  }
	| {
			/**
			 * Past the request budget; the grant lacks the members permission;
			 * Google refused or didn't have the member list; Google didn't
			 * answer for it; or the space came without a usable name to ask about.
			 */
			skipped: "budget" | "no_permission" | "refused" | "not_found" | "no_answer" | "no_name";
			/** Google's own message, for `refused`. Untrusted: sanitise before showing. */
			detail?: string;
	  };

export interface NamedSpace {
	space: Space;
	/** Present only for a space with no display name. */
	others?: Others;
}

export interface Member {
	/** The membership's own resource name. */
	name: string;
	/** `users/123`, or empty for a group. */
	user: string;
	/** HUMAN or BOT as Google reports it. */
	type: string;
	/** Only when Google gave one, which for a read as a user it usually doesn't. */
	displayName: string;
	/** A Google Group that is a member, as `groups/123`. */
	group: string;
	role: string;
	/** JOINED, INVITED or NOT_A_MEMBER as Google reports it. */
	state: string;
	createTime?: string;
}

function toMember(raw: unknown): Member {
	const membership = record(raw) ?? {};
	const member = record(membership.member) ?? {};
	return {
		name: text(membership.name) ?? "",
		user: text(member.name) ?? "",
		type: text(member.type) ?? "",
		displayName: text(member.displayName) ?? "",
		group: text(record(membership.groupMember)?.name) ?? "",
		role: text(membership.role) ?? "",
		state: text(membership.state) ?? "",
		createTime: text(membership.createTime),
	};
}

export interface Attachment {
	/** The attachment's own resource name. Not what the media endpoint takes. */
	name: string;
	contentName: string;
	contentType: string;
	/** UPLOADED_CONTENT or DRIVE_FILE as Google reports it. */
	source: string;
	/** What the media endpoint takes for the bytes: `attachmentDataRef.resourceName`. */
	mediaName: string;
	/** The Drive file's id, when the attachment is a Drive file and not uploaded bytes. */
	driveFileId: string;
	/** A link a signed-in browser can open. Not something gmux can fetch. */
	downloadUri: string;
}

function toAttachment(raw: unknown): Attachment {
	const attachment = record(raw) ?? {};
	return {
		name: text(attachment.name) ?? "",
		contentName: text(attachment.contentName) ?? "",
		contentType: text(attachment.contentType) ?? "",
		source: text(attachment.source) ?? "",
		mediaName: text(record(attachment.attachmentDataRef)?.resourceName) ?? "",
		driveFileId: text(record(attachment.driveDataRef)?.driveFileId) ?? "",
		downloadUri: text(attachment.downloadUri) ?? "",
	};
}

export interface Reactions {
	/** The emoji itself, or empty for a custom emoji. */
	unicode: string;
	/** A custom emoji's id, when it isn't a Unicode one. */
	customId: string;
	count?: number;
}

export interface Message {
	/** `spaces/AAAA/messages/BBBB`. Empty when Google didn't say. */
	name: string;
	/** `users/123`. */
	sender: string;
	/** HUMAN or BOT as Google reports it. */
	senderType: string;
	/** Only when Google gave one. */
	senderDisplayName: string;
	createTime?: string;
	/** Set when the message was edited. */
	lastUpdateTime?: string;
	/** Set when the message was deleted; its text is gone then. */
	deleteTime?: string;
	text: string;
	/** `spaces/AAAA/threads/CCCC`. */
	thread: string;
	/** True for a reply inside a thread, false for the message that starts one. */
	threadReply: boolean;
	/** The message this one quotes. */
	quoted: string;
	/** Links that show as smart chips, and so are not in `text`. */
	richLinks: string[];
	attachments: Attachment[];
	reactions: Reactions[];
	/** How many cards an app's message carries. They aren't read. */
	cards: number;
	/** `users/123` of the one person a private message is shown to. */
	privateTo: string;
	/** False when Google's answer had no name: it returned something, but not a message. */
	reported: boolean;
}

export function toMessage(raw: unknown): Message {
	const message = record(raw) ?? {};
	const name = text(message.name) ?? "";
	const body = text(message.text) ?? "";
	const sender = record(message.sender) ?? {};
	const thread = record(message.thread) ?? {};
	const richLinks: string[] = [];
	for (const item of list(message.annotations)) {
		const annotation = record(item) ?? {};
		const uri = annotation.type === "RICH_LINK" ? text(record(annotation.richLinkMetadata)?.uri) : undefined;
		if (uri && !body.includes(uri) && !richLinks.includes(uri)) richLinks.push(uri);
	}
	return {
		name,
		sender: text(sender.name) ?? "",
		senderType: text(sender.type) ?? "",
		senderDisplayName: text(sender.displayName) ?? "",
		createTime: text(message.createTime),
		lastUpdateTime: text(message.lastUpdateTime),
		deleteTime: text(message.deleteTime),
		text: body,
		thread: text(thread.name) ?? "",
		threadReply: flag(message.threadReply),
		quoted: text(record(message.quotedMessageMetadata)?.name) ?? "",
		richLinks,
		attachments: list(message.attachment).map(toAttachment),
		reactions: list(message.emojiReactionSummaries).map((item) => {
			const summary = record(item) ?? {};
			const emoji = record(summary.emoji) ?? {};
			return {
				unicode: text(emoji.unicode) ?? "",
				customId: text(record(emoji.customEmoji)?.uid) ?? "",
				count: count(summary.reactionCount),
			};
		}),
		cards: list(message.cardsV2).length + list(message.cards).length,
		privateTo: text(record(message.privateMessageViewer)?.name) ?? "",
		reported: name !== "",
	};
}

async function fetchSpace(
	accessToken: string,
	account: string,
	space: string,
): Promise<Space | Refusal | ChatUnavailable> {
	const response = await answer(account, await call(accessToken, account, { endpoint: { kind: "space", space } }));
	if (!(response instanceof Response)) return response;
	return toSpace(await json(response, account));
}

/**
 * Who else is in one conversation: the first MEMBERS_FOR_NAME memberships,
 * people other than the account itself. One request. It only labels a read
 * that already succeeded, so nothing that goes wrong here fails that read:
 * Google refusing the member list, not having one, or not answering (an
 * outage, a rate limit, an unreadable body) each comes back as `skipped` with
 * the reason. Only an account-wide or deployment-wide failure is thrown on.
 */
async function othersIn(accessToken: string, who: Who, space: string): Promise<Others> {
	const query = new URLSearchParams({ pageSize: String(MEMBERS_FOR_NAME) });
	let body: Record<string, unknown>;
	try {
		const response = await answer(
			who.email,
			await call(accessToken, who.email, { endpoint: { kind: "members", space }, query }),
		);
		if (!(response instanceof Response)) {
			if (isUnavailable(response)) {
				if (response.unavailable === "app_not_found") throw chatAppMissing();
				return response.unavailable === "not_connected" ? { skipped: "no_permission" } : { skipped: "refused" };
			}
			if (response.refused === "not_found") return { skipped: "not_found" };
			return { skipped: "refused", detail: response.detail };
		}
		body = await json(response, who.email);
	} catch (error) {
		if (error instanceof UpstreamUnavailableError) return { skipped: "no_answer" };
		throw error;
	}
	const members = list(body.memberships).map(toMember);
	const me = `users/${who.sub}`;
	return {
		people: members
			.filter((member) => member.type === "HUMAN" && member.user !== "" && member.user !== me)
			.map((member) => member.user),
		apps: members.filter((member) => member.type === "BOT").length,
		more: pageTokenOf(body) !== undefined,
	};
}

/** `space` with, when it has no display name, who else is in it, spending at most `budget` requests over `spaces`. */
async function named(grant: Grant, who: Who, spaces: Space[], budget: number): Promise<NamedSpace[]> {
	const canList = grant.has(CHAT_MEMBERS_SCOPES);
	let left = budget;
	return Promise.all(
		spaces.map(async (space): Promise<NamedSpace> => {
			if (space.displayName !== "") return { space };
			if (!isSpaceName(space.name)) return { space, others: { skipped: "no_name" } };
			if (!canList) return { space, others: { skipped: "no_permission" } };
			if (left <= 0) return { space, others: { skipped: "budget" } };
			left--;
			return { space, others: await othersIn(grant.accessToken, who, space.name) };
		}),
	);
}

export type SpaceKind = "all" | "room" | "dm" | "group_chat";

/** Google's own filter for one kind of space. Listing every kind takes none. */
const SPACE_FILTER: Record<Exclude<SpaceKind, "all">, string> = {
	room: 'spaceType = "SPACE"',
	dm: 'spaceType = "DIRECT_MESSAGE"',
	group_chat: 'spaceType = "GROUP_CHAT"',
};

export interface SpaceListing {
	email: string;
	/** In Google's own order. */
	spaces: NamedSpace[];
	/** Google had another page: the token that continues from here. */
	nextPageToken?: string;
}

/**
 * One page of the spaces one account is in. `nameBudget` is how many unnamed
 * conversations may have their members looked up, one request each; the rest
 * are marked as not looked up.
 */
export async function listSpaces(
	env: Env,
	client: GoogleClient,
	who: Who,
	options: { kind: SpaceKind; limit: number; pageToken?: string; nameBudget: number },
): Promise<SpaceListing | Refusal | ChatUnavailable> {
	const grant = await grantFor(env, client, who.email, CHAT_READ_SCOPES);
	if (isUnavailable(grant)) return grant;
	const query = new URLSearchParams({ pageSize: String(options.limit) });
	if (options.kind !== "all") query.set("filter", SPACE_FILTER[options.kind]);
	if (options.pageToken) query.set("pageToken", options.pageToken);
	const response = await answer(
		who.email,
		await call(grant.accessToken, who.email, { endpoint: { kind: "spaces" }, query }),
	);
	if (!(response instanceof Response)) return response;
	const body = await json(response, who.email);
	const spaces = list(body.spaces).slice(0, options.limit).map(toSpace);
	return {
		email: who.email,
		spaces: await named(grant, who, spaces, options.nameBudget),
		nextPageToken: pageTokenOf(body),
	};
}

export interface MemberListing {
	space: NamedSpace;
	/** In Google's own order: people, apps, groups, invited ones included. */
	members: Member[];
	nextPageToken?: string;
}

/** One page of one space's members: people, apps and groups, with role and invite state. */
export async function listMembers(
	env: Env,
	client: GoogleClient,
	who: Who,
	space: string,
	page: { limit: number; pageToken?: string },
): Promise<MemberListing | Refusal | ChatUnavailable> {
	const grant = await grantFor(env, client, who.email, [...CHAT_READ_SCOPES, ...CHAT_MEMBERS_SCOPES]);
	if (isUnavailable(grant)) return grant;
	const found = await fetchSpace(grant.accessToken, who.email, space);
	if (isRefusal(found) || isUnavailable(found)) return found;
	const query = new URLSearchParams({ pageSize: String(page.limit), showInvited: "true", showGroups: "true" });
	if (page.pageToken) query.set("pageToken", page.pageToken);
	const response = await answer(
		who.email,
		await call(grant.accessToken, who.email, { endpoint: { kind: "members", space }, query }),
	);
	if (!(response instanceof Response)) return response;
	const body = await json(response, who.email);
	return {
		space: { space: found },
		members: list(body.memberships).slice(0, page.limit).map(toMember),
		nextPageToken: pageTokenOf(body),
	};
}

/** Which messages of a space are asked for. Times are RFC 3339, sent as given. */
export interface MessageWindow {
	/** Only messages created after this. */
	after?: string;
	/** Only messages created before this. */
	before?: string;
	/** Only messages of this thread: `spaces/AAAA/threads/CCCC`. */
	thread?: string;
}

/** The filter Google's message list takes, from validated pieces; undefined for none. */
function messageFilter(window: MessageWindow): string | undefined {
	const parts: string[] = [];
	if (window.after !== undefined) parts.push(`createTime > "${window.after}"`);
	if (window.before !== undefined) parts.push(`createTime < "${window.before}"`);
	if (window.thread !== undefined) parts.push(`thread.name = ${window.thread}`);
	return parts.length > 0 ? parts.join(" AND ") : undefined;
}

function messagesQuery(limit: number, newestFirst: boolean, window: MessageWindow): URLSearchParams {
	// The order is always sent, so it never rests on Google's default (oldest first).
	const query = new URLSearchParams({
		pageSize: String(limit),
		orderBy: newestFirst ? "createTime DESC" : "createTime ASC",
	});
	const filter = messageFilter(window);
	if (filter) query.set("filter", filter);
	return query;
}

export interface MessageListing {
	space: NamedSpace;
	/** In the order asked for, as Google returned them. */
	messages: Message[];
	/** Google had more: the token that continues from here. */
	nextPageToken?: string;
}

/** One page of one space's messages. Three requests, four when the space has no name. */
export async function listMessages(
	env: Env,
	client: GoogleClient,
	who: Who,
	space: string,
	options: MessageWindow & { limit: number; newestFirst: boolean; pageToken?: string; showDeleted: boolean },
): Promise<MessageListing | Refusal | ChatUnavailable> {
	const grant = await grantFor(env, client, who.email, CHAT_READ_SCOPES);
	if (isUnavailable(grant)) return grant;
	const found = await fetchSpace(grant.accessToken, who.email, space);
	if (isRefusal(found) || isUnavailable(found)) return found;
	const query = messagesQuery(options.limit, options.newestFirst, options);
	if (options.showDeleted) query.set("showDeleted", "true");
	if (options.pageToken) query.set("pageToken", options.pageToken);
	const response = await answer(
		who.email,
		await call(grant.accessToken, who.email, { endpoint: { kind: "messages", space }, query }),
	);
	if (!(response instanceof Response)) return response;
	const body = await json(response, who.email);
	const [label] = await named(grant, who, [found], 1);
	return {
		space: label,
		messages: list(body.messages).slice(0, options.limit).map(toMessage),
		nextPageToken: pageTokenOf(body),
	};
}

async function fetchMessage(
	accessToken: string,
	account: string,
	message: string,
): Promise<Message | Refusal | ChatUnavailable> {
	const response = await answer(account, await call(accessToken, account, { endpoint: { kind: "message", message } }));
	if (!(response instanceof Response)) return response;
	return toMessage(await json(response, account));
}

/** One message, whole. */
export async function readMessage(
	env: Env,
	client: GoogleClient,
	who: Who,
	message: string,
): Promise<Message | Refusal | ChatUnavailable> {
	const grant = await grantFor(env, client, who.email, CHAT_READ_SCOPES);
	if (isUnavailable(grant)) return grant;
	return fetchMessage(grant.accessToken, who.email, message);
}

export interface SearchedSpace {
	space: Space;
	/** How many messages Google listed for this space, newest first. Only these were matched. */
	scanned: number;
	/** The listed messages that match, newest first, as Google ordered them. */
	matches: Message[];
	/** The space has older messages (inside the time window) that were not listed, and so not searched. */
	more: boolean;
	/** When the oldest message listed was created: a search for what is older starts before this. */
	oldest?: string;
}

/** A space that was not searched, and why. */
export interface UnsearchedSpace {
	space: Space;
	/**
	 * Past the request budget or the caller's own `max_spaces`; not there for
	 * the account; refused by Google; not answered for by Google (an outage or
	 * a rate limit on that one space); or listed by Google without a usable name.
	 */
	reason: "over_budget" | "not_visible" | "refused" | "no_answer" | "no_name";
	/** Google's own message, for `refused`. Untrusted: sanitise before showing. */
	detail?: string;
}

export interface Search {
	email: string;
	/** True when every space was a candidate, false when one space was named. */
	acrossSpaces: boolean;
	/** In the order Google listed the spaces. Nothing is merged across them. */
	searched: SearchedSpace[];
	unsearched: UnsearchedSpace[];
	/** The account is in more spaces than Google listed in the one page read; the rest weren't considered. */
	spacesTruncated: boolean;
}

export interface SearchOptions extends MessageWindow {
	/** Text to look for in each message, any case. Omit to take every message in the time window. */
	query?: string;
	/** Search only this space. */
	space?: string;
	/** The most messages listed per space. */
	perSpace: number;
	/** The most spaces searched when none is named. */
	spaceBudget: number;
}

/**
 * The newest `perSpace` messages of one space, matched against the query
 * here: the API has no text search. Google's refusal of this one space makes
 * it an unsearched space. An answer about the whole account (its grant
 * doesn't cover Chat, it has no Chat access) is handed up as that.
 */
async function scan(
	accessToken: string,
	account: string,
	space: Space,
	options: SearchOptions,
): Promise<SearchedSpace | UnsearchedSpace | ChatUnavailable> {
	const query = messagesQuery(options.perSpace, true, options);
	const response = await answer(
		account,
		await call(accessToken, account, { endpoint: { kind: "messages", space: space.name }, query }),
	);
	if (!(response instanceof Response)) {
		if (isUnavailable(response)) return response;
		if (response.refused === "not_found") return { space, reason: "not_visible" };
		return { space, reason: "refused", detail: response.detail };
	}
	const body = await json(response, account);
	const messages = list(body.messages).map(toMessage);
	const wanted = options.query?.toLowerCase();
	return {
		space,
		scanned: messages.length,
		matches:
			wanted === undefined ? messages : messages.filter((message) => message.text.toLowerCase().includes(wanted)),
		more: pageTokenOf(body) !== undefined,
		oldest: messages.at(-1)?.createTime,
	};
}

/**
 * `scan` for one space among several: Google not answering for this space (an
 * outage, a rate limit, an unreadable body) makes it an unsearched space to
 * search again, and the other spaces' matches are kept.
 */
async function scanOne(
	accessToken: string,
	account: string,
	space: Space,
	options: SearchOptions,
): Promise<SearchedSpace | UnsearchedSpace | ChatUnavailable> {
	try {
		return await scan(accessToken, account, space, options);
	} catch (error) {
		if (error instanceof UpstreamUnavailableError) return { space, reason: "no_answer" };
		throw error;
	}
}

/**
 * Searches one account's Chat messages the only way the API allows: list the
 * newest messages of each space and match them here. Spaces are taken in the
 * order Google lists them, up to `spaceBudget`; every space left out is named
 * with the reason, one Google didn't answer for included, and what the other
 * spaces held is kept. When no space at all could be searched because Google
 * didn't answer, that is the account not answering. When one space was named,
 * whatever Google says about it is the whole answer.
 */
export async function searchMessages(
	env: Env,
	client: GoogleClient,
	who: Who,
	options: SearchOptions,
): Promise<Search | Refusal | ChatUnavailable> {
	const grant = await grantFor(env, client, who.email, CHAT_READ_SCOPES);
	if (isUnavailable(grant)) return grant;
	const { accessToken } = grant;

	if (options.space !== undefined) {
		const found = await fetchSpace(accessToken, who.email, options.space);
		if (isRefusal(found) || isUnavailable(found)) return found;
		const read = await scan(accessToken, who.email, { ...found, name: options.space }, options);
		if (isUnavailable(read)) return read;
		if ("reason" in read) {
			return read.reason === "refused" ? { refused: "rejected", detail: read.detail } : { refused: "not_found" };
		}
		return { email: who.email, acrossSpaces: false, searched: [read], unsearched: [], spacesTruncated: false };
	}

	const query = new URLSearchParams({ pageSize: String(SEARCH_SPACES_LISTED) });
	const response = await answer(who.email, await call(accessToken, who.email, { endpoint: { kind: "spaces" }, query }));
	if (!(response instanceof Response)) return response;
	const body = await json(response, who.email);
	const spaces = list(body.spaces).map(toSpace);
	const usable = spaces.filter((space) => isSpaceName(space.name));
	const unsearched: UnsearchedSpace[] = spaces
		.filter((space) => !isSpaceName(space.name))
		.map((space) => ({ space, reason: "no_name" }));
	const read = await Promise.all(
		usable.slice(0, options.spaceBudget).map((space) => scanOne(accessToken, who.email, space, options)),
	);
	const searched: SearchedSpace[] = [];
	const failed: UnsearchedSpace[] = [];
	for (const outcome of read) {
		// About the account, not the space: the grant doesn't cover Chat after all.
		if (isUnavailable(outcome)) return outcome;
		if ("reason" in outcome) failed.push(outcome);
		else searched.push(outcome);
	}
	if (searched.length === 0 && failed.some(({ reason }) => reason === "no_answer")) {
		throw new UpstreamUnavailableError(who.email);
	}
	for (const space of usable.slice(options.spaceBudget)) unsearched.push({ space, reason: "over_budget" });
	return {
		email: who.email,
		acrossSpaces: true,
		searched,
		unsearched: [...failed, ...unsearched],
		spacesTruncated: pageTokenOf(body) !== undefined,
	};
}

/** What became of an attachment's bytes. */
export type Fetched =
	| { kind: "bytes"; bytes: Uint8Array }
	/** Larger than the cap: nothing was kept. `declaredBytes` is the size Google declared, when it did. */
	| { kind: "too_large"; declaredBytes?: number }
	/** A Drive file, not uploaded bytes: Chat's media endpoint doesn't serve it. */
	| { kind: "drive_file"; fileId: string }
	/** Google gave no name the media endpoint takes, so there is nothing to ask for. */
	| { kind: "no_media_name" }
	/** The caller chose not to download this type. */
	| { kind: "not_wanted" }
	/** Google's answer for the bytes: not there any more, or refused. */
	| { kind: "refused"; refusal: Refusal }
	/** Google answered with a redirect to somewhere else, which is not followed. */
	| { kind: "redirected"; status: number };

export interface AttachmentRead {
	message: Message;
	/** Absent when the message has no attachment at the index asked for. */
	attachment?: Attachment;
	fetched?: Fetched;
}

/**
 * One attachment of one message: the message is read for the attachment's
 * details, then its bytes are downloaded from the media endpoint when
 * `wanted` says so, under `maxBytes`.
 */
export async function downloadAttachment(
	env: Env,
	client: GoogleClient,
	who: Who,
	message: string,
	index: number,
	maxBytes: number,
	wanted: (attachment: Attachment) => boolean,
): Promise<AttachmentRead | Refusal | ChatUnavailable> {
	const grant = await grantFor(env, client, who.email, CHAT_READ_SCOPES);
	if (isUnavailable(grant)) return grant;
	const read = await fetchMessage(grant.accessToken, who.email, message);
	if (isRefusal(read) || isUnavailable(read)) return read;
	const attachment = read.attachments[index];
	if (!attachment) return { message: read };
	const done = (fetched: Fetched): AttachmentRead => ({ message: read, attachment, fetched });
	if (attachment.driveFileId !== "" || attachment.source === "DRIVE_FILE") {
		return done({ kind: "drive_file", fileId: attachment.driveFileId });
	}
	if (!isMediaName(attachment.mediaName)) return done({ kind: "no_media_name" });
	if (!wanted(attachment)) return done({ kind: "not_wanted" });

	let download: Awaited<ReturnType<typeof chatDownload>>;
	try {
		download = await chatDownload(grant.accessToken, attachment.mediaName, maxBytes);
	} catch (error) {
		if (error instanceof ChatGuardError) throw error;
		throw new UpstreamUnavailableError(who.email);
	}
	if (download.outcome === "bytes") return done({ kind: "bytes", bytes: download.bytes });
	if (download.outcome === "too_large") return done({ kind: "too_large", declaredBytes: download.declaredBytes });
	if (download.outcome === "redirected") return done({ kind: "redirected", status: download.status });
	const refused = await answer(who.email, download.response);
	if (refused instanceof Response) throw new UpstreamUnavailableError(who.email, "outage", "unreadable response");
	if (isUnavailable(refused)) return refused;
	return done({ kind: "refused", refusal: refused });
}

/** The answer when posting or reacting is asked for while the capability is off. No request was made, not even a token refresh. */
export interface SwitchedOff {
	switchedOff: true;
}

export function isSwitchedOff(value: object): value is SwitchedOff {
	return "switchedOff" in value;
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the message was probably posted.
 * `no_answer`: the request went out and nothing came back, so it may or may
 * not have been. `error_answer`: Google answered with a status that doesn't
 * say whether the write was applied (a 5xx, a 408), so it may or may not have
 * been. None is a reach failure to retry blind: retrying would post a second
 * message.
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer" | "error_answer";
	/** The HTTP status, for `error_answer`. */
	status?: number;
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/**
 * The statuses that say a create was not applied: Google refused it (400,
 * 403, 404, 409, 410, 412), rejected the token (401), or turned it away for a
 * rate limit (429). Each has its own meaning in `answer`. Any other failure
 * leaves it unknown.
 */
const NOT_APPLIED = [400, 401, 403, 404, 409, 410, 412, 429];

/**
 * A create. It isn't idempotent, so once the request is on its way anything
 * short of a clear answer is unconfirmed, not an outage to retry: a network
 * failure is `no_answer`, and a 5xx or any status that doesn't say the write
 * was refused is `error_answer`.
 */
async function create<T>(
	accessToken: string,
	account: string,
	write: ChatWrite,
	capability: ChatSendCapability | null,
	shape: (raw: unknown) => T,
): Promise<T | Refusal | ChatUnavailable | Unconfirmed> {
	let sent: Response;
	try {
		sent = await chatSend(accessToken, write, capability);
	} catch (error) {
		if (error instanceof ChatGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	if (!sent.ok && !NOT_APPLIED.includes(sent.status)) {
		await sent.body?.cancel();
		return { unconfirmed: "error_answer", status: sent.status };
	}
	const response = await answer(account, sent);
	if (!(response instanceof Response)) return response;
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return shape(parsed);
	} catch {
		// fall through: the write was accepted, its answer just can't be read
	}
	return { unconfirmed: "unreadable_answer" };
}

export interface NewMessage {
	space: string;
	text: string;
	thread?: { name: string } | { threadKey: string };
}

/**
 * Posts a message to a space, or into a thread of it, when handed the
 * capability. Without it the answer is `switchedOff` and nothing is asked of
 * Google, the token endpoint included.
 */
export async function postMessage(
	env: Env,
	client: GoogleClient,
	account: string,
	message: NewMessage,
	capability: ChatSendCapability | null,
): Promise<Message | Refusal | ChatUnavailable | Unconfirmed | SwitchedOff> {
	if (!isChatSendCapability(capability)) return { switchedOff: true };
	const grant = await grantFor(env, client, account, CHAT_SEND_SCOPES);
	if (isUnavailable(grant)) return grant;
	const write: ChatWrite = { kind: "createMessage", space: message.space, text: message.text };
	if (message.thread) write.thread = message.thread;
	return create(grant.accessToken, account, write, capability, toMessage);
}

export interface Reaction {
	/** The reaction's own resource name. Empty when Google didn't say. */
	name: string;
	/** The emoji Google recorded. */
	unicode: string;
}

/** Adds an emoji reaction to a message, when handed the capability. Without it, it asks nothing of Google. */
export async function addReaction(
	env: Env,
	client: GoogleClient,
	account: string,
	reaction: { message: string; emoji: string },
	capability: ChatSendCapability | null,
): Promise<Reaction | Refusal | ChatUnavailable | Unconfirmed | SwitchedOff> {
	if (!isChatSendCapability(capability)) return { switchedOff: true };
	const grant = await grantFor(env, client, account, CHAT_REACT_SCOPES);
	if (isUnavailable(grant)) return grant;
	return create(
		grant.accessToken,
		account,
		{ kind: "createReaction", message: reaction.message, emoji: reaction.emoji },
		capability,
		(raw) => {
			const created = record(raw) ?? {};
			return { name: text(created.name) ?? "", unicode: text(record(created.emoji)?.unicode) ?? "" };
		},
	);
}
