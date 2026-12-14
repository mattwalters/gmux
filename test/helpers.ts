import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { REQUIRED_SCOPES, saveAccount } from "../src/accounts.js";
import {
	CAPABILITIES,
	type CapabilityId,
	DEFAULTS,
	deleteSwitches,
	readSwitches,
	resetSwitches,
	type Switches,
	saveOrdinarySwitches,
	setSensitiveSwitch,
	withOrdinary,
	withSwitch,
} from "../src/capabilities.js";
import worker, { type Env } from "../src/index.js";
import mcp from "../src/mcp.js";
import { writeRefreshToken } from "../src/token-store.js";

export const BASE_URL = "https://gmux.test";

// `cloudflare:test`'s `env` is typed as the default Cloudflare.Env; Env is
// hand-written in src/env.ts. Cast once here.
export const testEnv = env as unknown as Env;

/** Drives a request through the whole Worker, gate included, with the exact env given. */
export async function callWorker(request: Request, workerEnv: Partial<Env> = testEnv): Promise<Response> {
	const ctx = createExecutionContext();
	const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], workerEnv as Env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

export function get(path: string, init?: RequestInit): Request {
	return new Request(`${BASE_URL}${path}`, init);
}

/** An env with every binding but no secrets at all: what a fresh deploy looks like. */
export function unconfiguredEnv(): Partial<Env> {
	const { TOKEN_ENCRYPTION_KEY: _, ...rest } = testEnv;
	return rest;
}

/** MCP responses come back as plain JSON or as a single-event SSE stream. */
export async function readMcpJson(response: Response): Promise<unknown> {
	const contentType = response.headers.get("Content-Type") ?? "";
	if (contentType.includes("application/json")) return response.json();
	const text = await response.text();
	const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
	if (!dataLine) throw new Error(`no "data:" line in SSE body: ${text}`);
	return JSON.parse(dataLine.slice("data:".length).trim());
}

export const GOOGLE_CLIENT = {
	clientId: "test-client-id.apps.googleusercontent.com",
	clientSecret: "test-client-secret",
};
export const OWNER = { sub: "1001", email: "owner@example.com" };

/** Deletes every key in both KV namespaces, so tests don't see each other's owner, sessions or clients. */
export async function resetKv(): Promise<void> {
	for (const kv of [testEnv.GMUX_KV, testEnv.OAUTH_KV]) {
		const { keys } = await kv.list();
		await Promise.all(keys.map((key) => kv.delete(key.name)));
	}
}

export async function seedGoogleClient(): Promise<void> {
	await testEnv.GMUX_KV.put("config:google-client", JSON.stringify(GOOGLE_CLIENT));
}

/** What gmux requested before GMX-14: the grant an account connected back then still carries. */
export const OLD_SCOPES = [
	"https://www.googleapis.com/auth/gmail.readonly",
	"https://www.googleapis.com/auth/gmail.compose",
	"https://www.googleapis.com/auth/drive.readonly",
];

/**
 * What gmux requested after GMX-14 and before GMX-21 added Tasks, Contacts,
 * Apps Script and Chat: mail, Drive and Calendar. Spelled out, so it doesn't move when
 * REQUIRED_SCOPES does.
 */
export const GMX14_SCOPES = [
	"https://www.googleapis.com/auth/gmail.modify",
	"https://www.googleapis.com/auth/gmail.compose",
	"https://www.googleapis.com/auth/drive",
	"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
	"https://www.googleapis.com/auth/calendar.events",
	"https://www.googleapis.com/auth/calendar.freebusy",
];

/** A connected account: a stored refresh token plus its registry record. */
export async function seedAccount(email: string, refreshToken: string, scopes: string[] = [...REQUIRED_SCOPES]) {
	const connectedAt = "2026-01-01T00:00:00.000Z";
	await writeRefreshToken(testEnv.GMUX_KV, testEnv.TOKEN_ENCRYPTION_KEY as string, email, {
		refreshToken,
		email,
		scopes,
		connectedAt,
	});
	await saveAccount(testEnv.GMUX_KV, { email, sub: email, connectedAt });
	// As if the owner had switched every ordinary capability on (GMX-20), so the tools' own tests
	// reach the tools. Every sensitive one (send, sharing, guests and the rest) stays off, as shipped.
	// What an account gets with no switches saved is test/capabilities.test.ts's subject.
	await saveSwitches(
		testEnv.GMUX_KV,
		email,
		withOrdinary(DEFAULTS, () => true),
	);
}

/**
 * Stores every switch of an account as `switches` says, through the two writers the dashboard uses: the
 * ordinary record, and each sensitive switch's own key.
 */
export async function saveSwitches(kv: KVNamespace, email: string, switches: Switches): Promise<void> {
	await saveOrdinarySwitches(kv, email, (id) => switches[id] === true);
	await Promise.all(
		CAPABILITIES.filter((capability) => capability.sensitive).map((capability) =>
			setSensitiveSwitch(kv, email, capability.id, switches[capability.id] === true),
		),
	);
}

/** Values a sensitive switch's own key might hold that are not this gmux's "on": each must read as off. */
export const NOT_ON: readonly string[] = [
	"true",
	'"on"',
	"not json",
	"[true]",
	'{"on":true}',
	'{"version":1,"on":true}',
	'{"version":1,"on":"true","savedAt":"2026-01-01T00:00:00.000Z"}',
	'{"version":1,"on":1,"savedAt":"2026-01-01T00:00:00.000Z"}',
	'{"version":2,"on":true,"savedAt":"2026-01-01T00:00:00.000Z"}',
	'{"version":1,"on":false,"savedAt":"2026-01-01T00:00:00.000Z"}',
];

/**
 * Whether `on()` stays false for everything a sensitive switch could be made to look on by, short of its own
 * key holding this gmux's own "on": an ordinary record that names it (well-formed, saved by the owner), and
 * each malformed value under its own key. Leaves the key deleted.
 */
export async function staysOff(email: string, capability: CapabilityId, on: () => Promise<boolean>): Promise<string[]> {
	const opened: string[] = [];
	const kv = testEnv.GMUX_KV;
	const key = `switch:${email}:${capability}`;
	await kv.delete(key);
	await kv.put(
		`switches:${email}`,
		JSON.stringify({
			version: 1,
			savedBy: "owner",
			savedAt: "2026-01-01T00:00:00.000Z",
			switches: { [capability]: true },
		}),
	);
	if (await on()) opened.push("the ordinary record naming it");
	for (const value of NOT_ON) {
		await kv.put(key, value);
		if (await on()) opened.push(value);
	}
	// GMX-20 second review: this gmux's own "on" under the key, beside an account record that is there but can't
	// be read. An unreadable record switches everything off, for a function asking only about its own switch too.
	await kv.put(key, JSON.stringify({ version: 1, on: true, savedAt: "2026-01-01T00:00:00.000Z" }));
	for (const garbage of ["not json", "{}", JSON.stringify({ version: 1, savedBy: "nobody", switches: {} })]) {
		await kv.put(`switches:${email}`, garbage);
		if (await on()) opened.push(`on, beside the unreadable record ${garbage}`);
	}
	await kv.delete(key);
	return opened;
}

/** What connect does for an account that wasn't connected before: the defaults, written down. */
export function writeDefaultSwitches(kv: KVNamespace, email: string): Promise<void> {
	return resetSwitches(kv, email);
}

/** Switches the given capabilities on for an account, as the owner's dashboard save does, leaving the rest as they are. */
export async function switchOn(email: string, ...capabilities: CapabilityId[]): Promise<void> {
	let switches = (await readSwitches(testEnv.GMUX_KV, email)).switches;
	for (const capability of capabilities) switches = withSwitch(switches, capability, true);
	await saveSwitches(testEnv.GMUX_KV, email, switches);
}

/** Switches the given capabilities off for an account. */
export async function switchOff(email: string, ...capabilities: CapabilityId[]): Promise<void> {
	let switches = (await readSwitches(testEnv.GMUX_KV, email)).switches;
	for (const capability of capabilities) switches = withSwitch(switches, capability, false);
	await saveSwitches(testEnv.GMUX_KV, email, switches);
}

function base64url(text: string): string {
	return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** An unsigned id_token: gmux reads its payload only, having fetched it from Google itself. */
export function fakeIdToken(claims: Record<string, unknown>): string {
	return `${base64url(JSON.stringify({ alg: "none" }))}.${base64url(JSON.stringify(claims))}.sig`;
}

/** Claims that pass every check for the sign-in gmux sent to `authUrl`, with `overrides` on top. */
export function validClaims(authUrl: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		iss: "https://accounts.google.com",
		aud: GOOGLE_CLIENT.clientId,
		exp: Math.floor(Date.now() / 1000) + 3600,
		nonce: new URL(authUrl).searchParams.get("nonce"),
		email_verified: true,
		...OWNER,
		...overrides,
	};
}

/** Sends the browser to /signin and returns the Google URL it's redirected to. */
export async function startAdminSignIn(): Promise<string> {
	const response = await callWorker(get("/signin"));
	return response.headers.get("Location") as string;
}

/** The name=value part of a Set-Cookie header. */
export function cookieOf(response: Response): string {
	return (response.headers.get("Set-Cookie") ?? "").split(";")[0];
}

export interface ListedTool {
	name: string;
	title?: string;
	description: string;
	annotations?: Record<string, boolean>;
	inputSchema: { properties?: Record<string, unknown>; required?: string[] };
}

/** What `tools/list` answers right now: only the tools whose capability is on for at least one account. */
export async function listedTools(): Promise<ListedTool[]> {
	const request = new Request(`${BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});
	const response = await mcp.fetch(request as Parameters<typeof mcp.fetch>[0], testEnv);
	return ((await readMcpJson(response)) as { result: { tools: ListedTool[] } }).result.tools;
}

/**
 * Every tool gmux has, whatever the switches say: listed from a scratch
 * account that has every capability on, which is then removed again.
 */
export async function everyTool(): Promise<ListedTool[]> {
	const scratch = "every-switch-on@example.com";
	await saveAccount(testEnv.GMUX_KV, { email: scratch, sub: scratch, connectedAt: "2026-01-01T00:00:00.000Z" });
	let switches = DEFAULTS;
	for (const capability of CAPABILITIES) switches = withSwitch(switches, capability.id, true);
	await saveSwitches(testEnv.GMUX_KV, scratch, switches);
	try {
		return await listedTools();
	} finally {
		await testEnv.GMUX_KV.delete(`account:${scratch}`);
		await deleteSwitches(testEnv.GMUX_KV, scratch);
	}
}
