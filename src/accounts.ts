// The account registry: which Google accounts are connected, and what to call
// them. The only module that touches `account:<email>` keys in GMUX_KV. A
// record holds no secret; the refresh token lives in src/token-store.ts under
// `refresh:<email>`, and the lower-cased email is the account name everywhere
// (token store, error classes, dashboard).
//
// On the stop-list (AGENTS.md): MAIL_SCOPES, DRIVE_SCOPES, CALENDAR_SCOPES,
// TASKS_SCOPES, CONTACTS_SCOPES, SCRIPT_SCOPES and REQUIRED_SCOPES, plus
// CHAT_SCOPES and OPTIONAL_SCOPES, are the connect grant's scope list.

import type { Env } from "./env.js";
import { describeError, type ErrorCode, MisconfiguredError, ReauthRequiredError } from "./errors.js";
import { type GoogleClient, getAccessToken } from "./google.js";
import { deleteRefreshToken } from "./token-store.js";

const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
const GMAIL_COMPOSE = "https://www.googleapis.com/auth/gmail.compose";
const DRIVE = "https://www.googleapis.com/auth/drive";
const DRIVE_READONLY = "https://www.googleapis.com/auth/drive.readonly";
const CONTACTS = "https://www.googleapis.com/auth/contacts";
const CONTACTS_OTHER_READONLY = "https://www.googleapis.com/auth/contacts.other.readonly";
const SCRIPT_PROJECTS = "https://www.googleapis.com/auth/script.projects";
const SCRIPT_DEPLOYMENTS = "https://www.googleapis.com/auth/script.deployments";
const SCRIPT_PROCESSES = "https://www.googleapis.com/auth/script.processes";
const SCRIPT_METRICS = "https://www.googleapis.com/auth/script.metrics";
const CHAT_SPACES_READONLY = "https://www.googleapis.com/auth/chat.spaces.readonly";
const CHAT_MESSAGES_READONLY = "https://www.googleapis.com/auth/chat.messages.readonly";
const CHAT_MEMBERSHIPS_READONLY = "https://www.googleapis.com/auth/chat.memberships.readonly";
const CHAT_MESSAGES_CREATE = "https://www.googleapis.com/auth/chat.messages.create";
const CHAT_REACTIONS_CREATE = "https://www.googleapis.com/auth/chat.messages.reactions.create";

/**
 * The mailbox grant's whole scope list, besides `openid email` (which only
 * says which account was connected). gmail.modify reads mail and applies,
 * creates and renames labels; it covers every read gmail.readonly did, so
 * that scope is no longer requested. gmail.compose is for drafts. Both can
 * also send, so the Worker withholds that (GMX-4).
 */
export const MAIL_SCOPES = [GMAIL_MODIFY, GMAIL_COMPOSE] as const;

/**
 * The Drive grant: every file the account can see, to read and to write.
 * Google's Docs API (documents.get, create, batchUpdate) and Sheets API
 * (spreadsheets.create, batchUpdate, values.*) each accept `drive`, so
 * neither `documents` nor `spreadsheets` is requested. So do the Slides API
 * (presentations.get, create, batchUpdate, pages.get, pages.getThumbnail) and
 * every Forms API method gmux uses (forms.create, get, batchUpdate,
 * setPublishSettings, responses.list and get), so no `presentations` or
 * `forms.*` scope is requested either (GMX-21).
 */
export const DRIVE_SCOPES = [DRIVE] as const;

/**
 * The Calendar grant, one narrow scope per job: list the account's calendars
 * (calendarList.list), read and write events (events.list, get, insert,
 * patch, delete) and ask when it's busy (freebusy.query). Together they stop
 * short of `calendar`, which could also share and delete whole calendars.
 */
export const CALENDAR_SCOPES = [
	"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
	"https://www.googleapis.com/auth/calendar.events",
	"https://www.googleapis.com/auth/calendar.freebusy",
] as const;

/**
 * The Tasks grant: read and write task lists and tasks. Every Tasks write
 * (tasklists and tasks insert, update, patch, delete, tasks.move and clear)
 * accepts only `tasks`, and it covers the reads too, so `tasks.readonly` is
 * not requested.
 */
export const TASKS_SCOPES = ["https://www.googleapis.com/auth/tasks"] as const;

/**
 * The Contacts grant, through the People API. `contacts` reads, searches,
 * creates, updates and deletes the account's contacts and contact groups; no
 * narrower scope writes. "Other contacts" (people the account has only
 * corresponded with) are a separate collection: otherContacts.search and list
 * accept only `contacts.other.readonly`, which is read-only.
 */
export const CONTACTS_SCOPES = [CONTACTS, CONTACTS_OTHER_READONLY] as const;

/**
 * The Apps Script grant, one scope per job, each the only read-write scope
 * its methods accept: script.projects (projects.get, create, getContent,
 * updateContent and versions), script.deployments (deployments list, get,
 * create, update, delete), script.processes (processes.list and
 * listScriptProcesses) and script.metrics (projects.getMetrics). Listing and
 * deleting script projects goes through Drive, on `drive`.
 *
 * scripts.run has no scope of its own: Google requires the token to carry
 * every scope the target script uses. gmux requests none on a script's
 * behalf (not script.external_request, script.scriptapp, `spreadsheets` or
 * `documents`), so it can run only a script whose own scopes all sit within
 * this grant.
 *
 * Optional, like Chat: an account whose owner unticks these boxes, or whose
 * Workspace admin blocks Apps Script, still connects for everything else.
 */
export const SCRIPT_SCOPES = [SCRIPT_PROJECTS, SCRIPT_DEPLOYMENTS, SCRIPT_PROCESSES, SCRIPT_METRICS] as const;

/**
 * The Google Chat grant, one narrow scope per job: list and get spaces,
 * read messages, their reactions and attachments (messages.list and get,
 * media.download), name a conversation's members, send a message
 * (messages.create) and add a reaction (reactions.create). Together they stop
 * short of `chat.messages`, which could also edit and delete messages, and of
 * `chat.spaces`, which could create and change spaces.
 *
 * Optional: Google's Chat API serves only Google Workspace accounts, so a
 * personal account must be able to connect and count as healthy without
 * these.
 */
export const CHAT_SCOPES = [
	CHAT_SPACES_READONLY,
	CHAT_MESSAGES_READONLY,
	CHAT_MEMBERSHIPS_READONLY,
	CHAT_MESSAGES_CREATE,
	CHAT_REACTIONS_CREATE,
] as const;

/** Every scope an account must carry to count as connected. Connect refuses a grant that lacks one. */
export const REQUIRED_SCOPES = [
	...MAIL_SCOPES,
	...DRIVE_SCOPES,
	...CALENDAR_SCOPES,
	...TASKS_SCOPES,
	...CONTACTS_SCOPES,
] as const;

/**
 * Scopes connect asks for but doesn't insist on: Apps Script and Google
 * Chat. An account whose grant lacks one still connects and is healthy; only
 * the tools that need it say so, through their own need-list. The dashboard's
 * second connect button leaves all of these out of the request (see
 * src/connect.ts).
 */
export const OPTIONAL_SCOPES = [...SCRIPT_SCOPES, ...CHAT_SCOPES] as const;

/** One scope, or a list of scopes where any one of them will do. */
export type ScopeNeed = string | readonly string[];

/**
 * What reading mail needs. An account connected before GMX-14 carries
 * gmail.readonly where a newer one carries gmail.modify; either reads, so its
 * mail keeps working until the owner reconnects it. Not part of the connect
 * grant: nothing here is ever requested.
 */
export const MAIL_READ_SCOPES: readonly ScopeNeed[] = [
	[GMAIL_MODIFY, "https://www.googleapis.com/auth/gmail.readonly"],
	GMAIL_COMPOSE,
];

/**
 * What writing a draft needs: gmail.compose, plus a mail-reading scope for the
 * original a reply draft answers. That is what reading needs too, so an account
 * connected before GMX-14 (gmail.readonly and gmail.compose) keeps drafting.
 * Not part of the connect grant.
 */
export const MAIL_DRAFT_SCOPES: readonly ScopeNeed[] = MAIL_READ_SCOPES;

/**
 * What changing labels needs (labels.create and patch, messages.modify,
 * threads.modify): gmail.modify. An account connected before GMX-14 lacks it
 * and is told to reconnect. Not part of the connect grant.
 */
export const MAIL_LABEL_WRITE_SCOPES: readonly ScopeNeed[] = [GMAIL_MODIFY];

/** What reading Drive and Docs needs: `drive`, or the drive.readonly an account connected before GMX-14 carries. */
export const DRIVE_READ_SCOPES: readonly ScopeNeed[] = [[DRIVE, DRIVE_READONLY]];

/**
 * What reading a presentation needs (presentations.get, pages.get,
 * pages.getThumbnail): `drive`, or the drive.readonly an account connected
 * before GMX-14 carries. Google accepts either. Not part of the connect grant.
 */
export const SLIDES_READ_SCOPES: readonly ScopeNeed[] = [[DRIVE, DRIVE_READONLY]];

/** What creating or changing a presentation needs (presentations.create, batchUpdate): `drive`. */
export const SLIDES_WRITE_SCOPES: readonly ScopeNeed[] = [DRIVE];

/** What reading a form's questions and settings needs (forms.get): `drive`, or an older grant's drive.readonly. */
export const FORMS_READ_SCOPES: readonly ScopeNeed[] = [[DRIVE, DRIVE_READONLY]];

/** What creating or changing a form needs (forms.create, batchUpdate, setPublishSettings): `drive`. */
export const FORMS_WRITE_SCOPES: readonly ScopeNeed[] = [DRIVE];

/**
 * What reading a form's responses needs (forms.responses.list and get):
 * `drive`. Unlike forms.get, Google does not accept drive.readonly here, so an
 * account connected before GMX-14 is told to reconnect.
 */
export const FORMS_RESPONSES_SCOPES: readonly ScopeNeed[] = [DRIVE];

/**
 * What reading and searching contacts and contact groups needs
 * (people.get, getBatchGet, searchContacts, connections.list,
 * contactGroups.list, get and batchGet): `contacts`.
 */
export const CONTACTS_READ_SCOPES: readonly ScopeNeed[] = [CONTACTS];

/**
 * What writing contacts and contact groups needs (createContact,
 * updateContact, deleteContact, the batch forms, contact photos,
 * contactGroups.create, update, delete and members.modify): `contacts`.
 */
export const CONTACTS_WRITE_SCOPES: readonly ScopeNeed[] = [CONTACTS];

/** What searching or listing "Other contacts" needs (otherContacts.search, list): contacts.other.readonly. */
export const OTHER_CONTACTS_READ_SCOPES: readonly ScopeNeed[] = [CONTACTS_OTHER_READONLY];

/** What listing spaces and reading messages, reactions and attachments needs. */
export const CHAT_READ_SCOPES: readonly ScopeNeed[] = [CHAT_SPACES_READONLY, CHAT_MESSAGES_READONLY];

/** What naming the people in a conversation needs (spaces.members.list): chat.memberships.readonly. */
export const CHAT_MEMBERS_SCOPES: readonly ScopeNeed[] = [CHAT_MEMBERSHIPS_READONLY];

/** What sending a message needs (spaces.messages.create): chat.messages.create. */
export const CHAT_SEND_SCOPES: readonly ScopeNeed[] = [CHAT_MESSAGES_CREATE];

/** What adding a reaction needs (spaces.messages.reactions.create): chat.messages.reactions.create. */
export const CHAT_REACT_SCOPES: readonly ScopeNeed[] = [CHAT_REACTIONS_CREATE];

/** What reading a script project, its content and its versions needs: script.projects. */
export const SCRIPT_READ_SCOPES: readonly ScopeNeed[] = [SCRIPT_PROJECTS];

/** What creating a script project, updating its content or cutting a version needs: script.projects. */
export const SCRIPT_WRITE_SCOPES: readonly ScopeNeed[] = [SCRIPT_PROJECTS];

/** What listing, creating, updating and deleting deployments needs: script.deployments. */
export const SCRIPT_DEPLOY_SCOPES: readonly ScopeNeed[] = [SCRIPT_DEPLOYMENTS];

/**
 * What gmux itself needs before scripts.run: script.deployments, to find the
 * API-executable deployment to call. Whether Google then runs the function
 * depends on the script's own scopes; see SCRIPT_SCOPES.
 */
export const SCRIPT_RUN_SCOPES: readonly ScopeNeed[] = [SCRIPT_DEPLOYMENTS];

/** What listing a script's executions needs (processes.list, listScriptProcesses): script.processes. */
export const SCRIPT_PROCESSES_SCOPES: readonly ScopeNeed[] = [SCRIPT_PROCESSES];

/** What reading a script's metrics needs (projects.getMetrics): script.metrics. */
export const SCRIPT_METRICS_SCOPES: readonly ScopeNeed[] = [SCRIPT_METRICS];

export const LABEL_MAX_LENGTH = 64;
const PREFIX = "account:";

export interface Account {
	/** Lower-cased. Also the account name passed to the token store and the error classes. */
	email: string;
	/** The Google account id, as the id_token reported it. */
	sub: string;
	label: string;
	connectedAt: string;
}

export function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

function accountKey(email: string): string {
	return `${PREFIX}${normalizeEmail(email)}`;
}

function isAccount(value: unknown): value is Account {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return ["email", "sub", "label", "connectedAt"].every((field) => typeof record[field] === "string");
}

async function readAccount(kv: KVNamespace, key: string, fresh = false): Promise<Account | null> {
	let value: unknown;
	try {
		// `fresh`: the shortest cache Workers KV allows (30 seconds; its default is 60).
		value = await (fresh ? kv.get(key, { type: "json", cacheTtl: 30 }) : kv.get(key, "json"));
	} catch {
		throw new MisconfiguredError([key], "the stored record can't be read");
	}
	if (value === null) return null;
	if (!isAccount(value)) throw new MisconfiguredError([key], "the stored record is malformed");
	return value;
}

export function getAccount(kv: KVNamespace, email: string): Promise<Account | null> {
	return readAccount(kv, accountKey(email));
}

/** getAccount, read with the shortest cache KV allows: for a caller deciding whether an account is new. */
export function getAccountFresh(kv: KVNamespace, email: string): Promise<Account | null> {
	return readAccount(kv, accountKey(email), true);
}

/** Every connected account, sorted by label. An unreadable record throws MisconfiguredError; it's never skipped. */
export async function listAccounts(kv: KVNamespace): Promise<Account[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await kv.list({ prefix: PREFIX, cursor });
		keys.push(...page.keys.map((key) => key.name));
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);

	const records = await Promise.all(keys.map((key) => readAccount(kv, key)));
	return records
		.filter((record): record is Account => record !== null)
		.sort((a, b) => a.label.localeCompare(b.label) || a.email.localeCompare(b.email));
}

/** Creates or updates the account's record. A reconnect keeps the label it already had. */
export async function saveAccount(
	kv: KVNamespace,
	account: { email: string; sub: string; connectedAt: string },
): Promise<Account> {
	const email = normalizeEmail(account.email);
	const existing = await getAccount(kv, email);
	const saved: Account = {
		email,
		sub: account.sub,
		label: existing?.label ?? email,
		connectedAt: account.connectedAt,
	};
	await kv.put(accountKey(email), JSON.stringify(saved));
	return saved;
}

/** An empty label resets to the email. "invalid" is a label over the length limit. */
export async function renameAccount(
	kv: KVNamespace,
	email: string,
	label: string,
): Promise<"ok" | "not_found" | "invalid"> {
	const account = await getAccount(kv, email);
	if (!account) return "not_found";
	const trimmed = label.trim();
	if (trimmed.length > LABEL_MAX_LENGTH) return "invalid";
	await kv.put(accountKey(email), JSON.stringify({ ...account, label: trimmed || account.email }));
	return "ok";
}

/** Forgets the account and its stored token. Doesn't revoke anything at Google. */
export async function removeAccount(kv: KVNamespace, email: string): Promise<void> {
	// Token first: if this throws, the account stays listed and Remove can be retried.
	await deleteRefreshToken(kv, normalizeEmail(email));
	await kv.delete(accountKey(email));
}

export type ResolvedAccount = { ok: true; account: Account } | { ok: false; message: string };

/**
 * The connected account a tool's `account` argument names: an exact email
 * (any case), otherwise a label (trimmed, any case). A label shared by several
 * accounts is ambiguous and is never guessed at; the message names each email.
 */
export async function resolveAccount(kv: KVNamespace, name: string): Promise<ResolvedAccount> {
	const byEmail = await getAccount(kv, name);
	if (byEmail) return { ok: true, account: byEmail };

	const wanted = name.trim().toLowerCase();
	const matches = (await listAccounts(kv)).filter((account) => account.label.trim().toLowerCase() === wanted);
	if (matches.length === 1) return { ok: true, account: matches[0] };
	if (matches.length > 1) {
		const emails = matches.map((account) => account.email).join(", ");
		return {
			ok: false,
			message: `More than one connected account is labelled "${name.trim()}" (${emails}). Use the email instead.`,
		};
	}
	return { ok: false, message: `No connected account named ${normalizeEmail(name)}.` };
}

/**
 * `newPermissions` marks a grant that still works but doesn't carry every
 * scope gmux now asks for: it needs a reconnect, and isn't revoked.
 */
export type AccountHealth = { state: "ok" } | { state: ErrorCode; sentence: string; newPermissions?: true };

/**
 * Refreshes the account's grant and returns the access token, after checking
 * it carries every scope in `scopes`. A tool passes only what its own call
 * needs, so a grant missing Calendar doesn't break mail, and a read passes
 * MAIL_READ_SCOPES or DRIVE_READ_SCOPES so an account connected under an
 * older scope list keeps reading. Throws one of the error classes when it
 * doesn't work.
 */
export async function hasScopes(
	env: Env,
	client: GoogleClient,
	email: string,
	scopes: readonly ScopeNeed[],
): Promise<string> {
	const { accessToken, scopes: granted } = await getAccessToken(env, client, email);
	const met = (need: ScopeNeed) =>
		typeof need === "string" ? granted.includes(need) : need.some((scope) => granted.includes(scope));
	if (!scopes.every(met)) throw new ReauthRequiredError(email, "missing_scopes");
	return accessToken;
}

/** Refreshes the account's grant and checks it still carries every required scope. The access token is discarded. */
export async function checkAccount(env: Env, client: GoogleClient, email: string): Promise<void> {
	await hasScopes(env, client, email, REQUIRED_SCOPES);
}

/**
 * Whether the account's grant still works right now, by refreshing it. A
 * grant that doesn't carry every required scope (one connected under an older
 * scope list) counts as needing a reconnect, marked `newPermissions` so it
 * doesn't read as revoked. Anything that isn't one of the three error classes
 * is a bug and is rethrown.
 */
export async function accountHealth(env: Env, client: GoogleClient, email: string): Promise<AccountHealth> {
	try {
		await checkAccount(env, client, email);
		return { state: "ok" };
	} catch (error) {
		const described = describeError(error);
		if (!described) throw error;
		const health = { state: described.code, sentence: described.sentence };
		const stale = error instanceof ReauthRequiredError && error.reason === "missing_scopes";
		return stale ? { ...health, newPermissions: true } : health;
	}
}
