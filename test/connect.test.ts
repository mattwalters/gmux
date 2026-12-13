import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CHAT_SCOPES,
	getAccount,
	MAIL_SCOPES,
	OPTIONAL_SCOPES,
	REQUIRED_SCOPES,
	renameAccount,
	SCRIPT_SCOPES,
} from "../src/accounts.js";
import {
	CAPABILITIES,
	DEFAULTS,
	isSwitchedOn,
	parseSensitive,
	readSwitches,
	saveOrdinarySwitches,
	setSensitiveSwitch,
} from "../src/capabilities.js";
import {
	CONNECT_SCOPES,
	connectGrant,
	describeOptionalGrants,
	missingRequired,
	optionalGrants,
	PLAIN_CONNECT_SCOPES,
	storedOptionalGrants,
} from "../src/connect.js";
import type { Env } from "../src/index.js";
import { claimOwnerIfUnclaimed } from "../src/owner.js";
import { createSession, SESSION_COOKIE } from "../src/session.js";
import { SIGN_IN_SCOPES } from "../src/signin.js";
import { readRefreshToken } from "../src/token-store.js";
import {
	BASE_URL,
	callWorker,
	fakeIdToken,
	GOOGLE_CLIENT,
	get,
	OWNER,
	resetKv,
	seedGoogleClient,
	startAdminSignIn,
	testEnv,
	validClaims,
} from "./helpers.js";

const OTHER = { sub: "2002", email: "Work@Example.com" };
const GRANTED = `openid email ${REQUIRED_SCOPES.join(" ")}`;

beforeEach(async () => {
	await seedGoogleClient();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

async function ownerSession(who = OWNER) {
	await claimOwnerIfUnclaimed(testEnv.GMUX_KV, who);
	const { id, session } = await createSession(testEnv.GMUX_KV, who);
	return { cookie: `${SESSION_COOKIE}=${id}`, csrf: session.csrf };
}

function post(path: string, fields: Record<string, string>, cookie?: string) {
	return get(path, { method: "POST", headers: cookie ? { Cookie: cookie } : {}, body: new URLSearchParams(fields) });
}

/** Presses "Connect account" (or "Reconnect") and returns Google's URL. `scopes` is the second button's field. */
async function startConnect(session: { cookie: string; csrf: string }, email?: string, scopes?: string): Promise<URL> {
	const fields: Record<string, string> = { csrf: session.csrf };
	if (email) fields.email = email;
	if (scopes !== undefined) fields.scopes = scopes;
	const response = await callWorker(post("/accounts/connect", fields, session.cookie));
	expect(response.status).toBe(303);
	return new URL(response.headers.get("Location") as string);
}

/** Google redirects back with the given token-endpoint answer. */
async function callback(authUrl: URL, cookie: string | undefined, answer: Record<string, unknown> = {}, claims = {}) {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		Response.json({
			access_token: "ya29.secret-access-token",
			refresh_token: "1//secret-refresh-token",
			scope: GRANTED,
			id_token: fakeIdToken(validClaims(authUrl.toString(), { ...OTHER, ...claims })),
			...answer,
		}),
	);
	const state = authUrl.searchParams.get("state");
	return callWorker(
		get(`/signin/callback?state=${state}&code=the-code`, cookie ? { headers: { Cookie: cookie } } : {}),
	);
}

describe("starting a connect", () => {
	it("asks for exactly the mail, Drive, Calendar, Tasks, Contacts, Apps Script and Chat scopes, offline, with consent and PKCE", async () => {
		const url = await startConnect(await ownerSession());
		expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(new Set(url.searchParams.get("scope")?.split(" "))).toEqual(
			new Set([
				"openid",
				"email",
				"https://www.googleapis.com/auth/gmail.modify",
				"https://www.googleapis.com/auth/gmail.compose",
				"https://www.googleapis.com/auth/drive",
				"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
				"https://www.googleapis.com/auth/calendar.events",
				"https://www.googleapis.com/auth/calendar.freebusy",
				"https://www.googleapis.com/auth/tasks",
				"https://www.googleapis.com/auth/contacts",
				"https://www.googleapis.com/auth/contacts.other.readonly",
				"https://www.googleapis.com/auth/script.projects",
				"https://www.googleapis.com/auth/script.deployments",
				"https://www.googleapis.com/auth/script.processes",
				"https://www.googleapis.com/auth/script.metrics",
				"https://www.googleapis.com/auth/chat.spaces.readonly",
				"https://www.googleapis.com/auth/chat.messages.readonly",
				"https://www.googleapis.com/auth/chat.memberships.readonly",
				"https://www.googleapis.com/auth/chat.messages.create",
				"https://www.googleapis.com/auth/chat.messages.reactions.create",
			]),
		);
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(url.searchParams.get("prompt")).toBe("consent");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("redirect_uri")).toBe(`${BASE_URL}/signin/callback`);
		expect(url.searchParams.get("client_id")).toBe(GOOGLE_CLIENT.clientId);
		expect(url.searchParams.get("login_hint")).toBeNull();
	});

	it("hints the account on reconnect, but only for an account on the list", async () => {
		const session = await ownerSession();
		await testEnv.GMUX_KV.put(
			"account:work@example.com",
			JSON.stringify({ email: "work@example.com", sub: "2", label: "Work", connectedAt: "x" }),
		);
		expect((await startConnect(session, "Work@example.com")).searchParams.get("login_hint")).toBe("work@example.com");
		expect((await startConnect(session, "stranger@example.com")).searchParams.get("login_hint")).toBeNull();
	});

	const PLAIN = [
		"openid",
		"email",
		"https://www.googleapis.com/auth/gmail.modify",
		"https://www.googleapis.com/auth/gmail.compose",
		"https://www.googleapis.com/auth/drive",
		"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
		"https://www.googleapis.com/auth/calendar.events",
		"https://www.googleapis.com/auth/calendar.freebusy",
		"https://www.googleapis.com/auth/tasks",
		"https://www.googleapis.com/auth/contacts",
		"https://www.googleapis.com/auth/contacts.other.readonly",
	];

	it("asks for the required scopes only, with no Chat and no Apps Script, on the plain path", async () => {
		const url = await startConnect(await ownerSession(), undefined, "plain");
		const asked = url.searchParams.get("scope")?.split(" ") ?? [];
		expect(asked).toEqual(PLAIN);
		expect([...PLAIN_CONNECT_SCOPES]).toEqual(PLAIN);
		expect(asked.some((scope) => scope.includes("/auth/chat.") || scope.includes("/auth/script."))).toBe(false);
		// Everything else about the request is the normal connect's.
		expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(url.searchParams.get("prompt")).toBe("consent");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(url.searchParams.get("nonce")).toBeTruthy();
		expect(url.searchParams.get("redirect_uri")).toBe(`${BASE_URL}/signin/callback`);
		expect(await testEnv.GMUX_KV.get(`connect:${url.searchParams.get("state")}`)).not.toBeNull();
	});

	it("can only drop the optional scopes: the plain list is a subset of the full one, and adds nothing", () => {
		const full: readonly string[] = CONNECT_SCOPES;
		expect(PLAIN_CONNECT_SCOPES.every((scope) => full.includes(scope))).toBe(true);
		expect(full.filter((scope) => !(PLAIN_CONNECT_SCOPES as readonly string[]).includes(scope))).toEqual([
			...OPTIONAL_SCOPES,
		]);
	});

	it.each([
		["", "all"],
		["all", "all"],
		["PLAIN", "all"],
		["plain ", "all"],
		["plain https://mail.google.com/", "all"],
		["https://www.googleapis.com/auth/gmail.send", "all"],
		["required", "all"],
	])("falls back to the full list for scopes=%j, and never asks for anything outside it", async (value, grant) => {
		expect(connectGrant(value)).toBe(grant);
		const url = await startConnect(await ownerSession(), undefined, value);
		expect(url.searchParams.get("scope")).toBe(CONNECT_SCOPES.join(" "));
	});

	it("reads only the exact string as the plain choice", () => {
		expect(connectGrant("plain")).toBe("plain");
		for (const value of [null, undefined, 1, ["plain"], new File(["plain"], "plain")]) {
			expect(connectGrant(value)).toBe("all");
		}
	});

	it("still needs the owner's session and CSRF token on the plain path", async () => {
		const session = await ownerSession();
		const noCsrf = await callWorker(post("/accounts/connect", { scopes: "plain" }, session.cookie));
		expect(noCsrf.status).toBe(403);
		const noSession = await callWorker(post("/accounts/connect", { scopes: "plain", csrf: session.csrf }));
		expect(noSession.status).toBe(403);
		expect((await testEnv.GMUX_KV.list({ prefix: "connect:" })).keys).toHaveLength(0);
	});

	it("hints the account on a plain reconnect too", async () => {
		const session = await ownerSession();
		await testEnv.GMUX_KV.put(
			"account:work@example.com",
			JSON.stringify({ email: "work@example.com", sub: "2", label: "Work", connectedAt: "x" }),
		);
		const url = await startConnect(session, "work@example.com", "plain");
		expect(url.searchParams.get("login_hint")).toBe("work@example.com");
		expect(url.searchParams.get("scope")).toBe(PLAIN.join(" "));
	});

	it("leaves the admin sign-in scopes at openid and email", async () => {
		expect([...SIGN_IN_SCOPES]).toEqual(["openid", "email"]);
		const url = new URL(await startAdminSignIn());
		expect(url.searchParams.get("scope")).toBe("openid email");
	});
});

describe("the callback", () => {
	it("stores an encrypted token and a registry record, then shows the dashboard", async () => {
		const session = await ownerSession();
		const url = await startConnect(session);
		const response = await callback(url, session.cookie);
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/?connected=work%40example.com");

		const record = await readRefreshToken(testEnv.GMUX_KV, testEnv.TOKEN_ENCRYPTION_KEY as string, "work@example.com");
		expect(record).toMatchObject({ refreshToken: "1//secret-refresh-token", email: "work@example.com" });
		expect(await testEnv.GMUX_KV.get("refresh:work@example.com")).not.toContain("1//secret-refresh-token");
		expect(await getAccount(testEnv.GMUX_KV, "work@example.com")).toMatchObject({
			label: "work@example.com",
			sub: "2002",
		});
	});

	it("uses a state once", async () => {
		const session = await ownerSession();
		const url = await startConnect(session);
		expect((await callback(url, session.cookie)).status).toBe(302);
		expect((await callback(url, session.cookie)).status).toBe(400);
	});

	it("keeps the label on a reconnect", async () => {
		const session = await ownerSession();
		await callback(await startConnect(session), session.cookie);
		await renameAccount(testEnv.GMUX_KV, "work@example.com", "Work");
		await callback(await startConnect(session, "work@example.com"), session.cookie);
		expect((await getAccount(testEnv.GMUX_KV, "work@example.com"))?.label).toBe("Work");
	});

	it("connects whichever account came back on a reconnect, and says so", async () => {
		const session = await ownerSession();
		await testEnv.GMUX_KV.put(
			"account:old@example.com",
			JSON.stringify({ email: "old@example.com", sub: "3", label: "Old", connectedAt: "x" }),
		);
		const response = await callback(await startConnect(session, "old@example.com"), session.cookie);
		expect(response.headers.get("Location")).toBe("/?connected=work%40example.com&expected=old%40example.com");
		expect(await testEnv.GMUX_KV.get("refresh:old@example.com")).toBeNull();
		expect(await getAccount(testEnv.GMUX_KV, "work@example.com")).not.toBeNull();
	});

	async function expectRefusedAndNothingStored(response: Response, status = 400) {
		expect(response.status).toBe(status);
		expect(await testEnv.GMUX_KV.get("refresh:work@example.com")).toBeNull();
		expect(await testEnv.GMUX_KV.get("account:work@example.com")).toBeNull();
		expect(await response.text()).not.toContain("secret-");
	}

	it("refuses a grant missing a mail scope, and says so", async () => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session), session.cookie, {
			scope: `openid email ${MAIL_SCOPES[0]}`,
		});
		expect(response.status).toBe(400);
		// One of the two mail scopes is missing, so Gmail is: every required service is named.
		const html = await response.clone().text();
		expect(html).toContain("Gmail, Drive, Calendar, Tasks, Contacts weren&#39;t ticked");
		expect(html).toContain("The Google Chat and Apps Script boxes are optional");
		expect(html).not.toContain("leave every box ticked");
		expect(html).not.toContain("googleapis.com/auth");
		await expectRefusedAndNothingStored(response);
	});

	it("refuses a grant that omits Drive and Calendar, and names what wasn't granted", async () => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session), session.cookie, {
			scope: `openid email ${MAIL_SCOPES.join(" ")}`,
		});
		expect(response.status).toBe(400);
		const html = await response.clone().text();
		expect(html).toContain("permission, and Drive, Calendar, Tasks, Contacts weren&#39;t ticked");
		await expectRefusedAndNothingStored(response);
	});

	it("names the one required permission that wasn't granted, and nothing Google sent", async () => {
		const session = await ownerSession();
		const granted = REQUIRED_SCOPES.filter((scope) => !scope.endsWith("/auth/tasks"));
		const response = await callback(await startConnect(session), session.cookie, {
			scope: `openid email ${[...granted, ...OPTIONAL_SCOPES].join(" ")} <script>alert(1)</script>`,
		});
		expect(response.status).toBe(400);
		const html = await response.clone().text();
		expect(html).toContain("and Tasks wasn&#39;t ticked");
		expect(html).toContain("The Google Chat and Apps Script boxes are optional");
		expect(html).not.toContain("<script>alert");
		expect(html).not.toContain("alert(1)");
		await expectRefusedAndNothingStored(response);
	});

	it("refuses a grant with a scope that only looks like a required one", async () => {
		const session = await ownerSession();
		const granted = REQUIRED_SCOPES.map((scope) => (scope.endsWith("/auth/drive") ? `${scope}.readonly` : scope));
		const response = await callback(await startConnect(session), session.cookie, {
			scope: `openid email ${granted.join(" ")}`,
		});
		expect(await response.clone().text()).toContain("and Drive wasn&#39;t ticked");
		await expectRefusedAndNothingStored(response);
	});

	it("connects an account whose grant has no Chat scope: Chat is asked for, never required", async () => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session), session.cookie);
		expect(response.status).toBe(302);
		const stored = await readRefreshToken(testEnv.GMUX_KV, testEnv.TOKEN_ENCRYPTION_KEY as string, "work@example.com");
		expect(stored?.scopes.some((scope) => scope.includes("/auth/chat."))).toBe(false);
	});

	it("connects on the plain path, with the same callback, and records a grant with nothing optional", async () => {
		const session = await ownerSession();
		const url = await startConnect(session, undefined, "plain");
		const response = await callback(url, session.cookie);
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/?connected=work%40example.com");
		const stored = await readRefreshToken(testEnv.GMUX_KV, testEnv.TOKEN_ENCRYPTION_KEY as string, "work@example.com");
		expect(stored.scopes).toEqual(GRANTED.split(" "));
		expect(await storedOptionalGrants(testEnv, "work@example.com")).toEqual([
			{ name: "Chat", state: "not granted" },
			{ name: "Apps Script", state: "not granted" },
		]);
		// The state is used up, as on the normal path.
		expect((await callback(url, session.cookie)).status).toBe(400);
	});

	it("refuses a plain connect that comes back without a required scope, like any other", async () => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session, undefined, "plain"), session.cookie, {
			scope: `openid email ${MAIL_SCOPES.join(" ")}`,
		});
		await expectRefusedAndNothingStored(response);
	});

	it("upgrades a plain grant when the account is reconnected with the full list", async () => {
		const session = await ownerSession();
		await callback(await startConnect(session, undefined, "plain"), session.cookie);
		await renameAccount(testEnv.GMUX_KV, "work@example.com", "Work");
		vi.restoreAllMocks();

		const again = await startConnect(session, "work@example.com");
		expect(again.searchParams.get("scope")).toBe(CONNECT_SCOPES.join(" "));
		const response = await callback(again, session.cookie, { scope: `${GRANTED} ${OPTIONAL_SCOPES.join(" ")}` });
		expect(response.status).toBe(302);
		const stored = await readRefreshToken(testEnv.GMUX_KV, testEnv.TOKEN_ENCRYPTION_KEY as string, "work@example.com");
		expect(stored.scopes).toEqual(expect.arrayContaining([...OPTIONAL_SCOPES]));
		expect(await storedOptionalGrants(testEnv, "work@example.com")).toEqual([
			{ name: "Chat", state: "granted" },
			{ name: "Apps Script", state: "granted" },
		]);
		expect((await getAccount(testEnv.GMUX_KV, "work@example.com"))?.label).toBe("Work");
	});

	it("connects an account that unticked the Apps Script boxes, and keeps everything else", async () => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session), session.cookie, {
			scope: `${GRANTED} ${CHAT_SCOPES.join(" ")}`,
		});
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/?connected=work%40example.com");
		const stored = await readRefreshToken(testEnv.GMUX_KV, testEnv.TOKEN_ENCRYPTION_KEY as string, "work@example.com");
		expect(stored.scopes).toEqual(expect.arrayContaining([...REQUIRED_SCOPES, ...CHAT_SCOPES]));
		expect(stored.scopes.some((scope) => scope.includes("/auth/script."))).toBe(false);
		expect(describeOptionalGrants(await storedOptionalGrants(testEnv, "work@example.com"))).toBe(
			"Chat: granted; Apps Script: not granted",
		);
	});

	it("connects an account that unticked one of the four Apps Script boxes, and says partly", async () => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session), session.cookie, {
			scope: `${GRANTED} ${SCRIPT_SCOPES.slice(0, 3).join(" ")}`,
		});
		expect(response.status).toBe(302);
		expect(describeOptionalGrants(await storedOptionalGrants(testEnv, "work@example.com"))).toBe(
			"Chat: not granted; Apps Script: partly granted",
		);
	});

	it("records the Chat scopes when Google grants them", async () => {
		const session = await ownerSession();
		await callback(await startConnect(session), session.cookie, { scope: `${GRANTED} ${CHAT_SCOPES.join(" ")}` });
		const stored = await readRefreshToken(testEnv.GMUX_KV, testEnv.TOKEN_ENCRYPTION_KEY as string, "work@example.com");
		expect(stored?.scopes).toEqual(expect.arrayContaining([...CHAT_SCOPES]));
	});

	it("refuses a grant that has Chat and Apps Script but lacks Contacts: optional scopes never stand in for a required one", async () => {
		const session = await ownerSession();
		const granted = REQUIRED_SCOPES.filter((scope) => !scope.includes("/auth/contacts"));
		const response = await callback(await startConnect(session), session.cookie, {
			scope: `openid email ${[...granted, ...OPTIONAL_SCOPES].join(" ")}`,
		});
		expect(response.status).toBe(400);
		expect(await response.clone().text()).toContain("and Contacts wasn&#39;t ticked");
		await expectRefusedAndNothingStored(response);
	});

	it("refuses a response with no refresh token", async () => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session), session.cookie, { refresh_token: undefined });
		await expectRefusedAndNothingStored(response);
	});

	it.each([
		["a bad nonce", { nonce: "wrong" }],
		["a bad audience", { aud: "someone-else" }],
	])("refuses %s", async (_name, claims) => {
		const session = await ownerSession();
		const response = await callback(await startConnect(session), session.cookie, {}, claims);
		await expectRefusedAndNothingStored(response);
	});

	it("refuses without a session, and with another session", async () => {
		const session = await ownerSession();
		const url = await startConnect(session);
		await expectRefusedAndNothingStored(await callback(url, undefined), 403);

		const { id } = await createSession(testEnv.GMUX_KV, { sub: "9999", email: "x@example.com" });
		const other = await startConnect(session);
		await expectRefusedAndNothingStored(await callback(other, `${SESSION_COOKIE}=${id}`), 403);
	});

	it("reports a cancel at Google without storing anything", async () => {
		const session = await ownerSession();
		const url = await startConnect(session);
		const response = await callWorker(
			get(`/signin/callback?state=${url.searchParams.get("state")}&error=access_denied`, {
				headers: { Cookie: session.cookie },
			}),
		);
		expect(await response.text()).toContain("Nothing was connected");
		await expectRefusedAndNothingStored(new Response("", { status: 400 }));
	});
});

describe("naming a grant", () => {
	it("names each required service a grant doesn't fully cover", () => {
		expect(missingRequired([...REQUIRED_SCOPES])).toEqual([]);
		expect(missingRequired([])).toEqual(["Gmail", "Drive", "Calendar", "Tasks", "Contacts"]);
		expect(missingRequired([...OPTIONAL_SCOPES])).toEqual(["Gmail", "Drive", "Calendar", "Tasks", "Contacts"]);
		// One scope short of a service is that service missing.
		expect(missingRequired(REQUIRED_SCOPES.filter((scope) => !scope.endsWith("/calendar.freebusy")))).toEqual([
			"Calendar",
		]);
	});

	it("puts every required scope under exactly one name", () => {
		for (const scope of REQUIRED_SCOPES) {
			expect(missingRequired(REQUIRED_SCOPES.filter((other) => other !== scope))).toHaveLength(1);
		}
	});

	it("says where Chat and Apps Script stand, in fixed words", () => {
		expect(describeOptionalGrants(optionalGrants([...REQUIRED_SCOPES]))).toBe(
			"Chat: not granted; Apps Script: not granted",
		);
		expect(describeOptionalGrants(optionalGrants([...OPTIONAL_SCOPES]))).toBe("Chat: granted; Apps Script: granted");
		expect(describeOptionalGrants(optionalGrants([CHAT_SCOPES[0], "<b>https://evil.example.com/</b>"]))).toBe(
			"Chat: partly granted; Apps Script: not granted",
		);
	});

	it("puts every optional scope under exactly one name", () => {
		for (const scope of OPTIONAL_SCOPES) {
			const without = optionalGrants(OPTIONAL_SCOPES.filter((other) => other !== scope));
			expect(without.filter(({ state }) => state === "partly granted")).toHaveLength(1);
			expect(without.filter(({ state }) => state === "granted")).toHaveLength(1);
		}
	});

	it("throws the token store's error for an account with no stored grant", async () => {
		await expect(storedOptionalGrants(testEnv, "nobody@example.com")).rejects.toMatchObject({
			name: "ReauthRequiredError",
			reason: "not_connected",
		});
	});
});

// GMX-20 review: an account's switches go BEFORE the account does, and an account that had no account record
// before a connect starts from the defaults with every sensitive key cleared, so a reconnect after a removal can
// never inherit a switch from before.
describe("an account's switches, across connect, remove and reconnect", () => {
	const WORK = "work@example.com";
	const KV = testEnv.GMUX_KV;
	const sensitive = CAPABILITIES.filter((capability) => capability.sensitive).map((capability) => capability.id);

	/** The real KV, except that deleting a key `fails` matches throws. */
	function failingDeletes(fails: (key: string) => boolean): Partial<Env> {
		const kv = new Proxy(KV, {
			get(target, property) {
				if (property === "delete") {
					return async (key: string) => {
						if (fails(key)) throw new Error("KV delete failed");
						return target.delete(key);
					};
				}
				const value = Reflect.get(target, property);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		return { ...testEnv, GMUX_KV: kv };
	}

	async function connectWork(session: { cookie: string; csrf: string }, workerEnv?: Partial<Env>) {
		const url = await startConnect(session);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				access_token: "ya29.secret-access-token",
				refresh_token: "1//secret-refresh-token",
				scope: GRANTED,
				id_token: fakeIdToken(validClaims(url.toString(), OTHER)),
			}),
		);
		const request = get(`/signin/callback?state=${url.searchParams.get("state")}&code=the-code`, {
			headers: { Cookie: session.cookie },
		});
		return workerEnv ? callWorker(request, workerEnv) : callWorker(request);
	}

	it("a first connect writes the defaults down, and no sensitive key", async () => {
		const session = await ownerSession();
		expect((await connectWork(session)).status).toBe(302);
		expect(await readSwitches(KV, WORK)).toEqual({ switches: DEFAULTS, source: "connect" });
		expect((await KV.list({ prefix: "switch:" })).keys).toEqual([]);
	});

	// GMX-20 second review: whether the account is new is asked of KV with the shortest cache it allows.
	it("asks whether the account is already connected with the shortest cache KV allows", async () => {
		const session = await ownerSession();
		const read = vi.spyOn(KV, "get");
		expect((await connectWork(session)).status).toBe(302);
		expect(read.mock.calls.map(([key, options]) => [key, options])).toContainEqual([
			`account:${WORK}`,
			{ type: "json", cacheTtl: 30 },
		]);
	});

	it("reconnecting an account that is connected keeps its switches, sensitive ones included", async () => {
		const session = await ownerSession();
		await connectWork(session);
		await saveOrdinarySwitches(KV, WORK, (id) => id === "mail-read" || id === "mail-drafts");
		await setSensitiveSwitch(KV, WORK, "mail-send", true);
		const before = await readSwitches(KV, WORK);
		expect((await connectWork(session)).status).toBe(302);
		expect(await readSwitches(KV, WORK)).toEqual(before);
		expect(before.switches["mail-send"]).toBe(true);
	});

	it("a connect with no account record before it clears whatever switches were left, every sensitive one", async () => {
		// As after a removal from before this fix, or any other way keys could be left with no account.
		await saveOrdinarySwitches(KV, WORK, () => true);
		for (const id of sensitive) await setSensitiveSwitch(KV, WORK, id, true);
		expect(await KV.get(`account:${WORK}`)).toBeNull();
		const session = await ownerSession();
		expect((await connectWork(session)).status).toBe(302);
		expect(await readSwitches(KV, WORK)).toEqual({ switches: DEFAULTS, source: "connect" });
		for (const id of sensitive) expect(await KV.get(`switch:${WORK}:${id}`), id).toBeNull();
	});

	it("connects nothing when the old switches can't be cleared", async () => {
		await setSensitiveSwitch(KV, WORK, "mail-send", true);
		const session = await ownerSession();
		const failed = await connectWork(
			session,
			failingDeletes((key) => key === `switch:${WORK}:mail-send`),
		).then(
			(response) => response.status,
			() => "threw",
		);
		expect([500, "threw"]).toContain(failed);
		expect(await KV.get(`account:${WORK}`)).toBeNull();
		expect(await KV.get(`refresh:${WORK}`)).toBeNull();
	});

	it("removes the switches first: when a delete fails the account stays, and it is never gone with a switch left behind", async () => {
		const session = await ownerSession();
		await connectWork(session);
		await setSensitiveSwitch(KV, WORK, "mail-send", true);
		await setSensitiveSwitch(KV, WORK, "drive-sharing", true);
		const remove = () => post("/accounts/remove", { csrf: session.csrf, email: WORK }, session.cookie);

		const failed = await callWorker(
			remove(),
			failingDeletes((key) => key === `switch:${WORK}:mail-send`),
		).then(
			(response) => response.status,
			() => "threw",
		);
		expect([500, "threw"]).toContain(failed);
		// The account is still connected, token and all, so the owner sees it and can press Remove again.
		expect(await KV.get(`account:${WORK}`)).not.toBeNull();
		expect(await KV.get(`refresh:${WORK}`)).not.toBeNull();
		expect(parseSensitive(await KV.get(`switch:${WORK}:mail-send`, "json"))).toBe(true);

		// The other way round, the account record's own delete failing: the switches are already gone.
		const half = await callWorker(
			remove(),
			failingDeletes((key) => key === `account:${WORK}`),
		).then(
			(response) => response.status,
			() => "threw",
		);
		expect([500, "threw"]).toContain(half);
		expect((await KV.list({ prefix: "switch" })).keys).toEqual([]);

		// Removed for good, then connected again: the defaults, and sending is off.
		expect((await callWorker(remove())).status).toBe(303);
		expect(await KV.get(`account:${WORK}`)).toBeNull();
		expect((await connectWork(session)).status).toBe(302);
		expect(await readSwitches(KV, WORK)).toEqual({ switches: DEFAULTS, source: "connect" });
		expect(await isSwitchedOn(KV, WORK, "mail-send")).toBe(false);
		expect(await isSwitchedOn(KV, WORK, "drive-sharing")).toBe(false);
	});
});
