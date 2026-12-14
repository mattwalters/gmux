// The dashboard's "Google APIs" section: whether each API is enabled, found out by asking. The three
// answers are never collapsed: only Google's own "not enabled" reads as that, only an answer from the API
// itself reads as enabled, and everything else is "Couldn't check" with its reason.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccount, OPTIONAL_SCOPES, REQUIRED_SCOPES, saveAccount } from "../src/accounts.js";
import { CHECK_ACCOUNTS, checkApis, NO_SUCH_FILE } from "../src/api-status.js";
import { GOOGLE_TOKEN_URL, type GoogleClient } from "../src/google.js";
import { claimOwnerIfUnclaimed } from "../src/owner.js";
import { createSession, SESSION_COOKIE } from "../src/session.js";
import { writeRefreshToken } from "../src/token-store.js";
import {
	callWorker,
	GOOGLE_CLIENT,
	get,
	OLD_SCOPES,
	OWNER,
	resetKv,
	seedGoogleClient,
	testEnv,
	unconfiguredEnv,
} from "./helpers.js";

const KV = testEnv.GMUX_KV;
const WHEN = "2026-01-01T00:00:00.000Z";
const ALL = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES];
const A = "a@example.com";
const B = "b@example.com";
const TOKEN = "ya29.secret-access-token";

/** Each API as the page names it, and the host and path its one question goes to. */
const ASKED: Record<string, string> = {
	"Gmail API": "gmail.googleapis.com/gmail/v1/users/me/labels",
	"Google Drive API": "www.googleapis.com/drive/v3/files",
	"Google Docs API": `docs.googleapis.com/v1/documents/${NO_SUCH_FILE}`,
	"Google Sheets API": `sheets.googleapis.com/v4/spreadsheets/${NO_SUCH_FILE}`,
	"Google Slides API": `slides.googleapis.com/v1/presentations/${NO_SUCH_FILE}`,
	"Google Forms API": `forms.googleapis.com/v1/forms/${NO_SUCH_FILE}`,
	"Google Calendar API": "www.googleapis.com/calendar/v3/users/me/calendarList",
	"Google Tasks API": "tasks.googleapis.com/tasks/v1/users/@me/lists",
	"People API": "people.googleapis.com/v1/contactGroups",
	"Google Apps Script API": "script.googleapis.com/v1/processes",
	"Google Chat API": "chat.googleapis.com/v1/spaces",
};
const NAMES = Object.keys(ASKED);
const BY_ID = NAMES.filter((name) => ASKED[name].includes(NO_SUCH_FILE));
const nameOf = (place: string) => NAMES.find((name) => ASKED[name] === place);

const googleError = (status: number, message: string, reason?: string) =>
	Response.json(
		{ error: { code: status, message, ...(reason ? { errors: [{ reason }], details: [{ reason }] } : {}) } },
		{ status },
	);
const disabled = (reason = "SERVICE_DISABLED") => googleError(403, "API has not been used in project 1", reason);
const notFound = () => googleError(404, "Requested entity was not found.");

type Answers = Partial<Record<string, (token: string) => Response>>;
interface Google {
	/** What each API answers, by name; the rest answer as an enabled API does. */
	apis?: Answers;
	/** The token endpoint's answer for a refresh token. The default grants everything, with a token naming the account. */
	refresh?: (refreshToken: string) => Response;
}

const grant = (refreshToken: string, scopes: readonly string[] = ALL) =>
	Response.json({ access_token: `${TOKEN}-${refreshToken}`, scope: scopes.join(" ") });

/** Google, as the check sees it. Returns every API request made, as `name` and the token it carried. */
function mockGoogle({ apis = {}, refresh = grant }: Google = {}) {
	const asked: { name: string; token: string; method: string }[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		if (String(input) === GOOGLE_TOKEN_URL) {
			return refresh(new URLSearchParams(init?.body as URLSearchParams).get("refresh_token") as string);
		}
		const url = new URL(String(input));
		const name = nameOf(`${url.hostname}${url.pathname}`);
		if (!name) throw new Error(`unexpected request to ${url}`);
		const token = new Headers(init?.headers).get("Authorization") ?? "";
		asked.push({ name, token, method: init?.method ?? "GET" });
		return apis[name]?.(token) ?? (BY_ID.includes(name) ? notFound() : Response.json({}));
	});
	return asked;
}

async function connect(email: string, refreshToken = email) {
	await writeRefreshToken(KV, testEnv.TOKEN_ENCRYPTION_KEY as string, email, {
		refreshToken,
		email,
		scopes: ALL,
		connectedAt: WHEN,
	});
	await saveAccount(KV, { email, sub: email, connectedAt: WHEN });
}

async function check(...emails: string[]) {
	const accounts = await Promise.all(emails.map(async (email) => (await getAccount(KV, email)) as never));
	const result = await checkApis(testEnv, GOOGLE_CLIENT as GoogleClient, accounts);
	return { ...result, by: Object.fromEntries(result.apis.map((api) => [api.name, api.result])) };
}

async function ownerSession() {
	await claimOwnerIfUnclaimed(KV, OWNER);
	const { id, session } = await createSession(KV, OWNER);
	return { cookie: `${SESSION_COOKIE}=${id}`, csrf: session.csrf };
}

const post = (fields: Record<string, string>, cookie?: string) =>
	get("/apis/check", {
		method: "POST",
		headers: cookie ? { Cookie: cookie } : {},
		body: new URLSearchParams(fields),
	});

const readable = async (response: Response) => (await response.text()).replace(/&#39;/g, "'").replace(/&quot;/g, '"');

beforeEach(async () => {
	await seedGoogleClient();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

describe("checking the APIs", () => {
	it("asks each API one question, all reads, and says enabled when each answers", async () => {
		await connect(A);
		const asked = mockGoogle();
		const { apis, unreachable, notAsked, script } = await check(A);
		expect(apis.map(({ name }) => name)).toEqual(NAMES);
		for (const { name, result } of apis) expect(result, name).toEqual({ state: "enabled" });
		expect(asked.map(({ name }) => name).sort()).toEqual([...NAMES].sort());
		for (const { method } of asked) expect(method).toBe("GET");
		expect({ unreachable, notAsked, script }).toEqual({
			unreachable: [],
			notAsked: [],
			script: [{ email: A, state: "on" }],
		});
	});

	describe.each(NAMES)("%s", (name) => {
		it.each(["SERVICE_DISABLED", "accessNotConfigured"])("is not enabled when Google says %s", async (reason) => {
			await connect(A);
			mockGoogle({ apis: { [name]: () => disabled(reason) } });
			const { by } = await check(A);
			expect(by[name]).toEqual({ state: "disabled" });
			// That API alone: one that is off says nothing about the rest.
			for (const other of NAMES.filter((each) => each !== name)) expect(by[other].state, other).toBe("enabled");
		});

		// None of these says whether the API is on, so none may read as either answer.
		const FAILURES: [string, () => Response][] = [
			["an outage", () => new Response("upstream", { status: 503 })],
			["a rate limit", () => googleError(429, "slow down")],
			["a revoked token", () => googleError(401, "Invalid Credentials", "authError")],
			["a missing scope", () => googleError(403, "scopes", "ACCESS_TOKEN_SCOPE_INSUFFICIENT")],
			["a 403 with no reason", () => googleError(403, "The caller does not have permission")],
			["a 403 that isn't JSON", () => new Response("<html>", { status: 403 })],
			["a 400", () => googleError(400, "Invalid argument")],
			["a 404 that isn't the API's own", () => new Response("<html>not here</html>", { status: 404 })],
			[
				"a dropped connection",
				() => {
					throw new TypeError("Network connection lost.");
				},
			],
		];
		it.each(FAILURES)("couldn't be checked after %s, and says why", async (_what, answer) => {
			await connect(A);
			mockGoogle({ apis: { [name]: answer } });
			const result = (await check(A)).by[name];
			expect(result.state).toBe("unknown");
			if (result.state !== "unknown") return;
			expect(result.reasons.length).toBeGreaterThan(0);
			for (const reason of result.reasons) expect(reason).toMatch(/\S.*\.$/);
		});
	});

	it("takes a 404 as an answer only from an API asked for an id that can't exist", async () => {
		await connect(A);
		mockGoogle({ apis: Object.fromEntries(NAMES.map((name) => [name, notFound])) });
		const { by } = await check(A);
		expect(NAMES.filter((name) => by[name].state === "enabled")).toEqual(BY_ID);
	});

	it("asks a second account when the first gives no verdict, and one is enough when it does", async () => {
		await connect(A);
		await connect(B);
		const asked = mockGoogle({
			apis: { "Google Tasks API": (token) => (token.endsWith(A) ? googleError(429, "slow") : Response.json({})) },
		});
		const { by } = await check(A, B);
		expect(by["Google Tasks API"]).toEqual({ state: "enabled" });
		expect(asked.filter(({ name }) => name === "Google Tasks API")).toHaveLength(2);
		expect(asked.filter(({ name }) => name === "Google Drive API")).toHaveLength(1);
	});

	it("uses an account whose grant covers the question, and says so when none does", async () => {
		await connect(A);
		await connect(B);
		const old = (token: string) => (token === A ? grant(token, OLD_SCOPES) : grant(token, REQUIRED_SCOPES));
		const asked = mockGoogle({ refresh: old });
		const { by, script } = await check(A, B);
		// A's grant predates Tasks, so B is asked.
		expect(by["Google Tasks API"]).toEqual({ state: "enabled" });
		expect(asked.find(({ name }) => name === "Google Tasks API")?.token).toContain(B);
		// Neither granted Chat or Apps Script: nothing is asked, and neither reads as off.
		expect(by["Google Chat API"]).toEqual({
			state: "unknown",
			reasons: ["No account that could be asked has granted the permission this needs."],
		});
		expect(by["Google Apps Script API"].state).toBe("unknown");
		expect(asked.some(({ name }) => /Chat|Script/.test(name))).toBe(false);
		for (const { state, reason } of script) {
			expect({ state, reason }).toEqual({
				state: "unknown",
				reason: "it hasn't granted gmux the Apps Script permissions",
			});
		}
	});

	it("names an account it couldn't use, and lets a healthy one answer", async () => {
		await connect(A);
		await connect(B);
		mockGoogle({
			refresh: (token) => (token === A ? Response.json({ error: "invalid_grant" }, { status: 400 }) : grant(token)),
		});
		const { by, unreachable } = await check(A, B);
		for (const name of NAMES) expect(by[name].state, name).toBe("enabled");
		expect(unreachable).toEqual([
			{
				email: A,
				sentence: `The ${A} account needs reconnecting. Reconnect it from the gmux admin page, or remove it there.`,
			},
		]);
	});

	// A rejected OAuth client is the same error class as an API that is off, and must not be taken for one.
	it.each([
		["every grant revoked", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
		["the OAuth client rejected", () => Response.json({ error: "invalid_client" }, { status: 401 })],
		["Google's token endpoint down", () => new Response("", { status: 503 })],
	])("with %s, checks nothing and calls no API enabled or disabled", async (_what, refresh) => {
		await connect(A);
		const asked = mockGoogle({ refresh });
		const { by, unreachable } = await check(A);
		for (const name of NAMES) {
			expect(by[name], name).toEqual({ state: "unknown", reasons: ["No connected account could be asked."] });
		}
		expect(unreachable.map(({ email }) => email)).toEqual([A]);
		expect(asked).toEqual([]);
	});

	it("doesn't take a client rejected part-way for the Calendar or Chat API being off", async () => {
		await connect(A);
		// Those two refresh a token of their own, after the check's.
		let refreshes = 0;
		mockGoogle({
			refresh: (token) =>
				refreshes++ === 0 ? grant(token) : Response.json({ error: "invalid_client" }, { status: 401 }),
		});
		const { by } = await check(A);
		expect(by["Google Calendar API"].state).toBe("unknown");
		expect(by["Google Chat API"].state).toBe("unknown");
		expect(by["Gmail API"].state).toBe("enabled");
	});

	it("rethrows an error that isn't one of the three classes", async () => {
		await connect(A);
		mockGoogle();
		vi.spyOn(KV, "get").mockRejectedValue(new RangeError("a bug"));
		await expect(
			checkApis(testEnv, GOOGLE_CLIENT, [{ email: A, sub: A, label: A, connectedAt: WHEN }]),
		).rejects.toThrow("a bug");
	});

	it("stops at a fixed number of accounts and names the rest", async () => {
		const emails = Array.from({ length: CHECK_ACCOUNTS + 2 }, (_, i) => `n${i}@example.com`);
		for (const email of emails) await connect(email);
		mockGoogle();
		const { notAsked, script } = await check(...emails);
		expect(script).toHaveLength(CHECK_ACCOUNTS);
		expect(notAsked).toEqual(emails.slice(CHECK_ACCOUNTS));
		// Two requests an account, one per API, and two more refreshes: with each account's health beside it, under 50.
		expect(vi.mocked(fetch).mock.calls.length + CHECK_ACCOUNTS).toBeLessThan(50);
	});
});

describe("Apps Script, which each account switches on too", () => {
	const SETTING_OFF = () =>
		googleError(403, "User has not enabled the Apps Script API. Enable it by visiting the settings page.", "forbidden");

	it("reports each account's own setting beside the project's answer", async () => {
		await connect(A);
		await connect(B);
		mockGoogle({
			apis: { "Google Apps Script API": (token) => (token.endsWith(A) ? SETTING_OFF() : Response.json({})) },
		});
		const { by, script } = await check(A, B);
		expect(by["Google Apps Script API"]).toEqual({ state: "enabled" });
		expect(script).toEqual([
			{ email: A, state: "off", reason: 'its own "Google Apps Script API" setting is off' },
			{ email: B, state: "on" },
		]);
	});

	it("doesn't settle the project's answer from accounts whose own setting is off", async () => {
		await connect(A);
		mockGoogle({ apis: { "Google Apps Script API": SETTING_OFF } });
		expect((await check(A)).by["Google Apps Script API"].state).toBe("unknown");
	});

	it("calls the 503 Google also sends in that state a maybe, not off", async () => {
		await connect(A);
		mockGoogle({ apis: { "Google Apps Script API": () => new Response("Service error -27", { status: 503 }) } });
		const { by, script } = await check(A);
		expect(script[0].state).toBe("unknown");
		expect(by["Google Apps Script API"].state).toBe("unknown");
	});

	it("says an account's setting can't be told while the project has the API off", async () => {
		await connect(A);
		mockGoogle({ apis: { "Google Apps Script API": () => disabled() } });
		const { by, script } = await check(A);
		expect(by["Google Apps Script API"]).toEqual({ state: "disabled" });
		expect(script).toEqual([{ email: A, state: "unknown", reason: "can't be told until the API is enabled" }]);
	});
});

describe("Chat's own answers", () => {
	it.each([
		["only available to Google Workspace users", 403, "isn't a Google Workspace account"],
		["Google Chat app not found.", 404, "open its Configuration tab"],
	])("%s comes from the Chat API, so it is enabled, with a note", async (message, status, note) => {
		await connect(A);
		mockGoogle({ apis: { "Google Chat API": () => googleError(status, message) } });
		const result = (await check(A)).by["Google Chat API"];
		expect(result.state).toBe("enabled");
		if (result.state === "enabled") expect(result.note).toContain(note);
	});
});

describe("the dashboard's section", () => {
	it("offers the check on an ordinary load, and asks no API anything", async () => {
		await connect(A);
		const asked = mockGoogle();
		const { cookie, csrf } = await ownerSession();
		const html = await readable(await callWorker(get("/", { headers: { Cookie: cookie } })));
		expect(html).toContain("<h2>Google APIs</h2>");
		expect(html).toContain("no account needs reconnecting afterwards");
		expect(html).toContain(
			`<form method="post" action="/apis/check#google-apis"><input type="hidden" name="csrf" value="${csrf}"/>`,
		);
		expect(html).not.toContain('class="api-list"');
		expect(asked).toEqual([]);
		// One token refresh for the account's health, as before.
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("shows the three answers apart, an enable link only where Google said not enabled, and no token", async () => {
		await connect(A);
		mockGoogle({
			apis: {
				"Google Calendar API": () => disabled(),
				"Google Tasks API": () => new Response("", { status: 503 }),
			},
		});
		const { cookie, csrf } = await ownerSession();
		const response = await callWorker(post({ csrf }, cookie));
		expect(response.status).toBe(200);
		const html = await readable(response);
		const list = html.slice(html.indexOf('class="api-list"'), html.indexOf('class="script-accounts"'));
		const rows = Object.fromEntries(
			list
				.split("<li ")
				.slice(1)
				.map((row) => [NAMES.find((name) => row.includes(`<span class="name">${name}`)), row]),
		);
		expect(Object.keys(rows)).toEqual(NAMES);
		expect(rows["Gmail API"]).toContain('<span class="pill">Enabled</span>');
		expect(rows["Google Calendar API"]).toContain('<span class="pill">Not enabled</span>');
		expect(rows["Google Calendar API"]).toContain(
			'href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com"',
		);
		expect(rows["Google Tasks API"]).toContain(`<span class="pill">Couldn't check</span>`);
		expect(rows["Google Tasks API"]).toContain("Google didn't answer just now");
		expect(list.match(/console\.cloud\.google\.com/g)).toHaveLength(1);
		for (const secret of [TOKEN, testEnv.TOKEN_ENCRYPTION_KEY as string, GOOGLE_CLIENT.clientSecret]) {
			expect(html).not.toContain(secret);
		}
	});

	it("names an unreachable account above the list", async () => {
		await connect(A);
		await connect(B);
		mockGoogle({
			refresh: (token) => (token === A ? Response.json({ error: "invalid_grant" }, { status: 400 }) : grant(token)),
		});
		const { cookie, csrf } = await ownerSession();
		const html = await readable(await callWorker(post({ csrf }, cookie)));
		const section = html.slice(html.indexOf('id="google-apis"'));
		expect(section.indexOf(`The ${A} account needs reconnecting`)).toBeGreaterThan(0);
		expect(section.indexOf(`The ${A} account needs reconnecting`)).toBeLessThan(section.indexOf('class="api-list"'));
	});

	it("asks for an account first when there is none", async () => {
		mockGoogle();
		const html = await readable(await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } })));
		expect(html).toContain("Connect an account first");
		expect(html).not.toContain("/apis/check");
	});

	it("refuses a check without the owner's session and its CSRF token, and asks Google nothing", async () => {
		await connect(A);
		mockGoogle();
		const { cookie, csrf } = await ownerSession();
		const stranger = await createSession(KV, { sub: "2002", email: "stranger@example.com" });
		for (const request of [
			post({ csrf }),
			post({ csrf }, `${SESSION_COOKIE}=not-a-session`),
			post({}, cookie),
			post({ csrf: "wrong" }, cookie),
			post({ csrf: stranger.session.csrf }, `${SESSION_COOKIE}=${stranger.id}`),
		]) {
			expect((await callWorker(request)).status).toBe(403);
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("is not run by a link, and doesn't throw on an instance that isn't set up", async () => {
		await connect(A);
		mockGoogle();
		const { cookie, csrf } = await ownerSession();
		const opened = await callWorker(get(`/apis/check?csrf=${csrf}`, { headers: { Cookie: cookie } }));
		expect(opened.status).toBe(302);
		expect(opened.headers.get("Location")).toBe("/");
		expect((await callWorker(post({ csrf }, cookie), unconfiguredEnv())).status).toBe(503);
		expect(fetch).not.toHaveBeenCalled();
	});
});
