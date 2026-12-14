// The connect grant: connecting one Google account to gmux, for every service
// in REQUIRED_SCOPES and, unless the owner leaves them out, the optional ones
// (Apps Script and Google Chat). A different grant from the gate's sign-in
// (src/signin.ts, `openid email` only), with its own pending-state prefix
// (`connect:<state>`), its own scope list and its own handler. It shares only
// the redirect URI, because that's the one address deployers registered in
// Google Cloud Console. This file calls no Google API but the token endpoint.
//
// On the stop-list (AGENTS.md): the scope list (REQUIRED_SCOPES and
// OPTIONAL_SCOPES, in src/accounts.ts, plus `openid email` here), and the dispatch from
// /signin/callback that reaches it.

import {
	CALENDAR_SCOPES,
	CHAT_SCOPES,
	CONTACTS_SCOPES,
	DRIVE_SCOPES,
	getAccountFresh,
	MAIL_SCOPES,
	normalizeEmail,
	OPTIONAL_SCOPES,
	REQUIRED_SCOPES,
	SCRIPT_SCOPES,
	saveAccount,
	TASKS_SCOPES,
} from "./accounts.js";
import { resetSwitches } from "./capabilities.js";
import { readEncryptionKey } from "./config.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import type { GoogleClient } from "./google.js";
import { base64url, randomToken, type Session } from "./session.js";
import { exchangeCode, GOOGLE_AUTH_URL, googleRedirectUri, identityFromIdToken } from "./signin.js";
import { readRefreshToken, writeRefreshToken } from "./token-store.js";

/**
 * What "Connect account" asks Google for. `openid email` only says which
 * account was connected; the rest is what gmux reads and writes with.
 * OPTIONAL_SCOPES (Apps Script and Google Chat) are asked for but never
 * insisted on: finishConnect checks REQUIRED_SCOPES only.
 */
export const CONNECT_SCOPES = ["openid", "email", ...REQUIRED_SCOPES, ...OPTIONAL_SCOPES] as const;

/**
 * What "Connect without Chat and Apps Script" asks for: the required scopes
 * and nothing else. Google can refuse a whole consent on its own page, before
 * gmux hears anything, when one requested scope is blocked for the account
 * (`admin_policy_enforced`); this request has nothing optional in it to block.
 */
export const PLAIN_CONNECT_SCOPES = ["openid", "email", ...REQUIRED_SCOPES] as const;

/** Which of the two scope lists a connect asks for. */
export type ConnectGrant = "all" | "plain";

/**
 * The grant a connect form asked for. A closed set: only the exact value
 * "plain" drops the optional scopes, and anything else is the default. No
 * value can add a scope.
 */
export function connectGrant(value: unknown): ConnectGrant {
	return value === "plain" ? "plain" : "all";
}

/** The required permissions under the names the owner knows them by, in the order Google's consent screen is described. */
const REQUIRED_SERVICES: readonly { name: string; scopes: readonly string[] }[] = [
	{ name: "Gmail", scopes: MAIL_SCOPES },
	{ name: "Drive", scopes: DRIVE_SCOPES },
	{ name: "Calendar", scopes: CALENDAR_SCOPES },
	{ name: "Tasks", scopes: TASKS_SCOPES },
	{ name: "Contacts", scopes: CONTACTS_SCOPES },
];

/** The optional permissions, by the same kind of name. */
const OPTIONAL_SERVICES: readonly { name: string; scopes: readonly string[] }[] = [
	{ name: "Chat", scopes: CHAT_SCOPES },
	{ name: "Apps Script", scopes: SCRIPT_SCOPES },
];

/**
 * The required services a grant doesn't fully cover, by name. Exact-string
 * matching; a service counts as missing when any one of its scopes is.
 */
export function missingRequired(granted: readonly string[]): string[] {
	return REQUIRED_SERVICES.filter(({ scopes }) => !scopes.every((scope) => granted.includes(scope))).map(
		({ name }) => name,
	);
}

/** "partly granted" is a grant with some of a service's scopes: some of its tools work and some refuse. */
export type OptionalState = "granted" | "partly granted" | "not granted";

export interface OptionalGrant {
	name: string;
	state: OptionalState;
}

/** Where each optional service stands in a grant. Only fixed names and states leave here, never a scope string. */
export function optionalGrants(granted: readonly string[]): OptionalGrant[] {
	return OPTIONAL_SERVICES.map(({ name, scopes }) => {
		const held = scopes.filter((scope) => granted.includes(scope)).length;
		return { name, state: held === scopes.length ? "granted" : held === 0 ? "not granted" : "partly granted" };
	});
}

/** The same, as one line: "Chat: not granted; Apps Script: granted". */
export function describeOptionalGrants(grants: readonly OptionalGrant[]): string {
	return grants.map(({ name, state }) => `${name}: ${state}`).join("; ");
}

/**
 * Where each optional service stands in the account's stored grant: the
 * scopes Google returned when it was last connected. That is a record of
 * the connect, for the dashboard and list_accounts to show; it is not what
 * decides whether a tool may run. Each tool checks the live grant on every
 * call (hasScopes, src/accounts.ts), and where the two disagree the tool's
 * answer is the right one. Throws what the token
 * store and the encryption key throw (ReauthRequiredError for an account
 * with no readable token, MisconfiguredError for a missing key).
 */
export async function storedOptionalGrants(env: Env, email: string): Promise<OptionalGrant[]> {
	const record = await readRefreshToken(env.GMUX_KV, readEncryptionKey(env), normalizeEmail(email));
	return optionalGrants(record.scopes);
}
const CONNECT_TTL_SECONDS = 600;
const LABEL = "Google account connect";

export interface PendingConnect {
	/** The owner session that started this; only that session may finish it. */
	sub: string;
	codeVerifier: string;
	nonce: string;
	/** Set on Reconnect: the account being repaired. */
	expectEmail?: string;
}

export type ConnectResult =
	| { kind: "connected"; email: string; expectedEmail?: string }
	/** `missing` names each required service the grant didn't cover ("Gmail", "Drive"); never a scope string. */
	| { kind: "missing_scopes"; missing: string[] }
	| { kind: "failed" };

/**
 * Stores a pending connect and returns the Google URL to send the browser to.
 * `grant` only chooses between the two fixed scope lists; the pending state,
 * PKCE and the callback are the same for both, because the callback reads
 * what was granted from Google's answer, not from what was asked.
 */
export async function startConnect(
	kv: KVNamespace,
	origin: string,
	client: GoogleClient,
	session: Session,
	reconnectEmail?: string,
	grant: ConnectGrant = "all",
): Promise<string> {
	const state = randomToken();
	const expectEmail = reconnectEmail ? normalizeEmail(reconnectEmail) : undefined;
	const pending: PendingConnect = { sub: session.sub, codeVerifier: randomToken(), nonce: randomToken(), expectEmail };
	await kv.put(`connect:${state}`, JSON.stringify(pending), { expirationTtl: CONNECT_TTL_SECONDS });

	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.codeVerifier));
	const params = new URLSearchParams({
		client_id: client.clientId,
		redirect_uri: googleRedirectUri(origin),
		response_type: "code",
		scope: (grant === "plain" ? PLAIN_CONNECT_SCOPES : CONNECT_SCOPES).join(" "),
		// offline + consent so Google always hands back a refresh token.
		access_type: "offline",
		prompt: "consent",
		state,
		nonce: pending.nonce,
		code_challenge: base64url(new Uint8Array(digest)),
		code_challenge_method: "S256",
	});
	if (expectEmail) params.set("login_hint", expectEmail);
	const url = new URL(GOOGLE_AUTH_URL);
	url.search = params.toString();
	return url.toString();
}

/**
 * Looks up and deletes a pending connect: a state can only be used once.
 * Null if it isn't a connect state at all (so the caller can treat it as a
 * sign-in), or has expired.
 */
export async function takeConnect(kv: KVNamespace, state: string | null): Promise<PendingConnect | null> {
	if (!state) return null;
	const pending = await kv.get<PendingConnect>(`connect:${state}`, "json");
	if (!pending) return null;
	await kv.delete(`connect:${state}`);
	return pending;
}

/**
 * Exchanges the code and, if everything checks out, stores the encrypted
 * refresh token and the registry record. Stores nothing on any refusal.
 * Throws MisconfiguredError or UpstreamUnavailableError like verifyCallback.
 */
export async function finishConnect(
	env: Env,
	origin: string,
	client: GoogleClient,
	pending: PendingConnect,
	code: string,
): Promise<ConnectResult> {
	const encryptionKey = readEncryptionKey(env);
	const body = await exchangeCode(origin, client, pending.codeVerifier, code, LABEL);
	if (!body) return { kind: "failed" };

	const idToken = body.id_token;
	if (typeof idToken !== "string" || idToken.length === 0) throw new UpstreamUnavailableError(LABEL);
	const identity = identityFromIdToken(idToken, client, pending.nonce);
	if (!identity) return { kind: "failed" };

	// Google's granular consent lets the user untick boxes. Only a required
	// one refuses the account; the optional ones are recorded as granted or not.
	const granted = typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : [];
	const missing = missingRequired(granted);
	if (missing.length > 0) return { kind: "missing_scopes", missing };

	const refreshToken = body.refresh_token;
	if (typeof refreshToken !== "string" || refreshToken.length === 0) return { kind: "failed" };

	const email = normalizeEmail(identity.email);
	const connectedAt = new Date().toISOString();
	// An account with no account record before this connect starts from the shipped defaults, written down, with
	// every sensitive switch cleared (GMX-20): reads on, everything else off. That holds for a reconnect after a
	// removal too, so it can never inherit switches left from before. It happens before the token is stored: if it
	// fails, this throws and nothing is connected. An account that is already connected keeps its switches.
	//
	// The check is a KV read, with the shortest cache KV allows, and KV can still answer with an old value for a
	// minute or more. Both ways it can be wrong are safe or bounded. An account removed moments ago can still read
	// as connected: then nothing is reset here, but removing it already deleted its switches, so it comes back on
	// the defaults as an account with no record does. An account connected moments ago for the first time can
	// still read as absent: a second connect inside that window resets its switches to the defaults again, which
	// can only turn things off.
	if (!(await getAccountFresh(env.GMUX_KV, email))) await resetSwitches(env.GMUX_KV, email);
	await writeRefreshToken(env.GMUX_KV, encryptionKey, email, { refreshToken, email, scopes: granted, connectedAt });
	await saveAccount(env.GMUX_KV, { email, sub: identity.sub, connectedAt });

	// A reconnect that came back as a different Google account still connects
	// that account; it never overwrites the one being repaired.
	const expected = pending.expectEmail;
	return expected && expected !== email
		? { kind: "connected", email, expectedEmail: expected }
		: { kind: "connected", email };
}
