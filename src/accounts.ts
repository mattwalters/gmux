// The account registry: which Google accounts are connected, and what to call
// them. The only module that touches `account:<email>` keys in GMUX_KV. A
// record holds no secret; the refresh token lives in src/token-store.ts under
// `refresh:<email>`, and the lower-cased email is the account name everywhere
// (token store, error classes, dashboard).
//
// On the stop-list (AGENTS.md): MAIL_SCOPES, DRIVE_SCOPES, CALENDAR_SCOPES and
// REQUIRED_SCOPES are the connect grant's scope list.

import type { Env } from "./env.js";
import { describeError, type ErrorCode, MisconfiguredError, ReauthRequiredError } from "./errors.js";
import { type GoogleClient, getAccessToken } from "./google.js";
import { deleteRefreshToken } from "./token-store.js";

const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
const GMAIL_COMPOSE = "https://www.googleapis.com/auth/gmail.compose";
const DRIVE = "https://www.googleapis.com/auth/drive";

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
 * neither `documents` nor `spreadsheets` is requested.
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

/** Every scope a fully connected account carries. Connect requires all of them. */
export const REQUIRED_SCOPES = [...MAIL_SCOPES, ...DRIVE_SCOPES, ...CALENDAR_SCOPES] as const;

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
export const DRIVE_READ_SCOPES: readonly ScopeNeed[] = [[DRIVE, "https://www.googleapis.com/auth/drive.readonly"]];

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

async function readAccount(kv: KVNamespace, key: string): Promise<Account | null> {
	let value: unknown;
	try {
		value = await kv.get(key, "json");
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
