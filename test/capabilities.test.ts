/// <reference types="vite/client" />
// The per-account capability switches (GMX-20): the table that says which switch each tool
// needs, the defaults, the stored record and how it fails closed, the one place a call is
// checked, what a fan-out says about the accounts it left out, and what the tool list shows.
//
// That every tool is refused while its switch is off, with no request made, is swept in
// test/never-send.test.ts, which holds the arguments for every tool.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ALL_OFF,
	ALWAYS,
	CAPABILITIES,
	type CapabilityId,
	capabilityOf,
	DEFAULTS,
	deleteSwitches,
	isCapabilityId,
	isSwitchedOn,
	needsSwitch,
	parseSwitches,
	readSwitches,
	saveSwitches,
	switchedOffLine,
	switchedOffText,
	TOOL_CAPABILITY,
	withOrdinary,
	withSwitch,
	writeDefaultSwitches,
} from "../src/capabilities.js";
import mcp from "../src/mcp.js";
import {
	everyTool,
	listedTools,
	readMcpJson,
	resetKv,
	seedAccount,
	seedGoogleClient,
	switchOff,
	switchOn,
	testEnv,
} from "./helpers.js";

const WORK = "work@example.com";
const HOME = "home@example.com";
const KV = testEnv.GMUX_KV;

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

async function call(name: string, args: Record<string, unknown>) {
	const request = new Request("https://gmux.test/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
	});
	const response = await mcp.fetch(request as Parameters<typeof mcp.fetch>[0], testEnv);
	const reply = (await readMcpJson(response)) as {
		result?: { isError?: boolean; content: { text: string }[] };
		error?: { message: string };
	};
	const text = reply.result?.content[0].text ?? reply.error?.message ?? "";
	return { isError: reply.result?.isError === true || reply.error !== undefined, text, firstLine: text.split("\n")[0] };
}

/** Google, answering every token exchange and every API call with `body`. Records each request's URL. */
function mockGoogle(body: Record<string, unknown> = {}) {
	const urls: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		urls.push(input instanceof Request ? input.url : String(input));
		return Response.json({ access_token: "ya29.secret-access-token", ...body });
	});
	return urls;
}

const ids = CAPABILITIES.map((capability) => capability.id);
const sensitive = CAPABILITIES.filter((capability) => capability.sensitive).map((capability) => capability.id);

describe("the capability table", () => {
	it("gives every registered tool exactly one capability, and names no tool that isn't registered", async () => {
		const registered = (await everyTool()).map((tool) => tool.name).sort();
		expect(registered.length).toBeGreaterThan(200);
		// A new tool with no entry fails here: it would otherwise be registered with no switch to answer to.
		expect(Object.keys(TOOL_CAPABILITY).sort()).toEqual(registered);
		for (const [tool, capability] of Object.entries(TOOL_CAPABILITY)) {
			expect(capability === ALWAYS || isCapabilityId(capability), `${tool}: ${capability}`).toBe(true);
		}
	});

	it("refuses to register a tool the table doesn't name", async () => {
		const { McpServer } = await import("@modelcontextprotocol/server");
		const { guardTools } = await import("../src/tool-frame.js");
		const server = new McpServer({ name: "gmux-test", version: "0" });
		guardTools(server, testEnv);
		expect(() =>
			server.registerTool("mail_send_everything", { description: "x" }, async () => ({ content: [] })),
		).toThrow(/mail_send_everything/);
	});

	it("leaves only the three tools that reach no account without a switch, and every switched tool takes an account", async () => {
		const always = Object.entries(TOOL_CAPABILITY)
			.filter(([, capability]) => capability === ALWAYS)
			.map(([tool]) => tool);
		expect(always.sort()).toEqual(["health_check", "list_accounts", "script_generate_trigger_code"]);
		for (const tool of await everyTool()) {
			const takesAccount = Object.hasOwn(tool.inputSchema.properties ?? {}, "account");
			// The switch is an account's, so the one place that checks it needs the account the call names.
			expect(takesAccount, tool.name).toBe(!always.includes(tool.name));
		}
	});

	it("has a tool for every capability but the two that only widen another tool's call", () => {
		const used = new Set(Object.values(TOOL_CAPABILITY));
		expect(ids.filter((id) => !used.has(id)).sort()).toEqual(NO_TOOL_OF_ITS_OWN);
	});

	it("names each capability once, with a label, and says of each sensitive one what it allows", () => {
		expect(new Set(ids).size).toBe(ids.length);
		expect(new Set(CAPABILITIES.map((capability) => capability.label)).size).toBe(ids.length);
		for (const capability of CAPABILITIES) {
			expect(capability.label, capability.id).toMatch(/^[A-Z][A-Za-z ]+: [a-z][a-z ]+$/);
			expect(capability.covers.length, capability.id).toBeGreaterThan(20);
			if (capability.sensitive) {
				expect(capability.defaultOn, capability.id).toBe(false);
				expect(capability.sensitive.allows, capability.id).toMatch(/gmux (can|shares|writes|asks) /i);
			}
		}
		expect(capabilityOf("mail-send").sensitive?.reachesPeople).toBe(true);
		expect(() => capabilityOf("mail-everything" as CapabilityId)).toThrow();
	});

	it("keeps every tool that sends, shares, invites, publishes, runs or deploys behind a sensitive switch", () => {
		const behind = (pattern: RegExp) =>
			Object.entries(TOOL_CAPABILITY)
				.filter(([tool]) => pattern.test(tool))
				.map(([tool, capability]) => `${tool}: ${capability}`);
		for (const entry of behind(
			/send|share|sharing|permission|respond|publish|run_function|deploy|post_message|reaction/,
		)) {
			const [tool, capability] = entry.split(": ");
			// Reading who a file is shared with, reading a deployment and listing them stay ordinary reads.
			// "shared_drive" is Google's name for a kind of drive, not the act of sharing.
			if (/^(drive_get_file_permissions|drive_(list|get)_shared_drives?|script_(list|get)_deployments?)$/.test(tool))
				continue;
			expect(sensitive, entry).toContain(capability);
		}
	});
});

// Updated when a capability gains its first tool.
const NO_TOOL_OF_ITS_OWN: string[] = ["calendar-notify", "drive-sharing-email"];

describe("the defaults", () => {
	it("switch reads on, and everything that writes, sends or shares off", () => {
		const on = ids.filter((id) => DEFAULTS[id]);
		expect(on.sort()).toEqual(
			[
				"mail-read",
				"drive-read",
				"forms-read",
				"calendar-read",
				"tasks-read",
				"contacts-read",
				"chat-read",
				"script-read",
			].sort(),
		);
		for (const id of on) expect(id).toMatch(/-read$/);
		for (const id of sensitive) expect(DEFAULTS[id], id).toBe(false);
		for (const id of ids) expect(ALL_OFF[id], id).toBe(false);
	});

	it("names the sensitive capabilities: the ones a confirm step guards", () => {
		expect(sensitive.sort()).toEqual(
			[
				"mail-send",
				"drive-sharing",
				"drive-sharing-email",
				"drive-comments",
				"drive-upload-url",
				"forms-publish",
				"calendar-guests",
				"calendar-notify",
				"chat-send",
				"script-edit",
				"script-run",
				"script-deploy",
			].sort(),
		);
	});

	it("are what an account with no record runs on, and what connect writes", async () => {
		expect(await readSwitches(KV, WORK)).toEqual({ switches: DEFAULTS, source: "none" });
		await writeDefaultSwitches(KV, WORK);
		expect(await readSwitches(KV, WORK)).toEqual({ switches: DEFAULTS, source: "connect" });
		const stored = (await KV.get(`switches:${WORK}`, "json")) as Record<string, unknown>;
		expect(stored.version).toBe(1);
		expect(stored.savedBy).toBe("connect");
		// Written out in full: every capability, by name.
		expect(Object.keys(stored.switches as object).sort()).toEqual([...ids].sort());
	});

	it("are never written over an owner's save, or over a record that can't be read", async () => {
		await saveSwitches(KV, WORK, withSwitch(DEFAULTS, "mail-drafts", true));
		await writeDefaultSwitches(KV, WORK);
		expect((await readSwitches(KV, WORK)).source).toBe("saved");
		expect(await isSwitchedOn(KV, WORK, "mail-drafts")).toBe(true);
		await KV.put(`switches:${HOME}`, "not json");
		await writeDefaultSwitches(KV, HOME);
		expect(await KV.get(`switches:${HOME}`)).toBe("not json");
	});

	it("come back after an account's switches are forgotten", async () => {
		await saveSwitches(KV, WORK, withSwitch(DEFAULTS, "mail-send", true));
		await deleteSwitches(KV, WORK);
		expect(await readSwitches(KV, WORK)).toEqual({ switches: DEFAULTS, source: "none" });
	});
});

describe("a stored record", () => {
	const record = (switches: unknown, more: Record<string, unknown> = {}) => ({
		version: 1,
		savedBy: "owner",
		savedAt: "2026-01-01T00:00:00.000Z",
		switches,
		...more,
	});

	it("is keyed by the account's address in lower case, and is that account's alone", async () => {
		await saveSwitches(KV, "Work@Example.com", withSwitch(DEFAULTS, "mail-send", true));
		expect(await KV.get(`switches:${WORK}`)).not.toBeNull();
		expect(await isSwitchedOn(KV, WORK, "mail-send")).toBe(true);
		expect(await isSwitchedOn(KV, HOME, "mail-send")).toBe(false);
	});

	it("switches on only a capability's own name with the value true", () => {
		const parsed = parseSwitches(record({ "mail-send": true, "mail-read": false }));
		expect(parsed?.source).toBe("saved");
		expect(ids.filter((id) => parsed?.switches[id])).toEqual(["mail-send"]);
		// A capability the record doesn't name is off, a read included.
		expect(parsed?.switches["drive-read"]).toBe(false);
	});

	it("ignores a name it doesn't recognise, and extra keys open nothing", () => {
		const parsed = parseSwitches(
			record(
				{ "mail-everything": true, all: true, "*": true, send: true, constructor: true, "mail-read": true },
				{ all: true, "mail-send": true, allow: ["mail-send"] },
			),
		);
		expect(ids.filter((id) => parsed?.switches[id])).toEqual(["mail-read"]);
		expect(Object.keys(parsed?.switches ?? {}).sort()).toEqual([...ids].sort());
	});

	const MALFORMED: [string, unknown][] = [
		["true", true],
		["a string", "on"],
		["a list", [{ "mail-send": true }]],
		["a bare map of switches", { "mail-send": true }],
		["an empty object", {}],
		["another version", record({ "mail-send": true }, { version: 2 })],
		["no version", { savedBy: "owner", switches: { "mail-send": true } }],
		["someone else's save", record({ "mail-send": true }, { savedBy: "client" })],
		["switches that are true", record(true)],
		["switches that are a list", record(["mail-send"])],
		["no switches", record(undefined)],
		["a switch that is a string", record({ "mail-send": "true" })],
		["a switch that is 1", record({ "mail-send": true, "mail-read": 1 })],
		["a switch that is an object", record({ "mail-send": { on: true } })],
		["a switch that is null", record({ "mail-send": true, "drive-read": null })],
	];

	it.each(MALFORMED)("that is %s isn't one: everything is off, reads included", async (_, value) => {
		expect(parseSwitches(value)).toBeNull();
		await KV.put(`switches:${WORK}`, JSON.stringify(value) ?? "null");
		// `null` stored as JSON reads back as no record at all, which is the defaults; anything else is all off.
		const read = await readSwitches(KV, WORK);
		expect(read).toEqual({ switches: ALL_OFF, source: "unreadable" });
		for (const id of ids) expect(await isSwitchedOn(KV, WORK, id), id).toBe(false);
	});

	it("that isn't JSON, or can't be read at all, means everything off", async () => {
		await KV.put(`switches:${WORK}`, "{not json");
		expect(await readSwitches(KV, WORK)).toEqual({ switches: ALL_OFF, source: "unreadable" });
		const broken = {
			get: async () => {
				throw new Error("KV is down");
			},
		} as unknown as KVNamespace;
		expect(await readSwitches(broken, WORK)).toEqual({ switches: ALL_OFF, source: "unreadable" });
		expect(await isSwitchedOn(broken, WORK, "mail-read")).toBe(false);
	});

	it("answers false for anything that isn't a capability's name", async () => {
		await saveSwitches(
			KV,
			WORK,
			withOrdinary(DEFAULTS, () => true),
		);
		for (const name of ["", "mail", "mail-everything", "constructor", "__proto__", "toString"]) {
			expect(await isSwitchedOn(KV, WORK, name as CapabilityId), name).toBe(false);
		}
	});

	it("turning every ordinary switch on leaves every sensitive one as it was", () => {
		const all = withOrdinary(DEFAULTS, () => true);
		for (const capability of CAPABILITIES) expect(all[capability.id], capability.id).toBe(!capability.sensitive);
		const kept = withOrdinary(withSwitch(DEFAULTS, "mail-send", true), () => false);
		expect(ids.filter((id) => kept[id])).toEqual(["mail-send"]);
	});
});

describe("a call for one account", () => {
	beforeEach(async () => {
		await seedGoogleClient();
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");
	});

	const DRAFT = { account: WORK, to: ["someone@example.com"], subject: "Hello", body: "Hi" };

	it("is refused while the switch is off: the fixed first line, where to switch it on, and no request at all", async () => {
		await switchOff(WORK, "mail-drafts");
		const urls = mockGoogle();
		const refused = await call("mail_create_draft", DRAFT);
		expect(refused.isError).toBe(true);
		expect(refused.firstLine).toBe(`"Mail: drafts" is switched off for ${WORK}.`);
		expect(refused.firstLine).toBe(switchedOffLine("mail-drafts", WORK));
		expect(refused.text.split("\n")[1]).toBe(
			"Nothing was done and no request was made to Google. gmux's owner can switch it on for this account on the Switches page of the gmux dashboard. Everything that writes, sends or shares ships switched off for every account, and stays off after an upgrade until the owner switches it on.",
		);
		// Not one of the three error classes: nothing failed.
		expect(refused.text).not.toMatch(/^(reauth_required|misconfigured|upstream_unavailable)/m);
		// Not Google, and not even the token endpoint.
		expect(urls).toEqual([]);
	});

	it("is the account's own: on for one account opens nothing for another, by address or by label", async () => {
		await switchOff(HOME, "mail-drafts");
		const urls = mockGoogle({ id: "r-1", message: { id: "m-1", threadId: "t-1" } });
		const other = await call("mail_create_draft", { ...DRAFT, account: HOME });
		expect(other.firstLine).toBe(`"Mail: drafts" is switched off for ${HOME}.`);
		expect(urls).toEqual([]);
		const mine = await call("mail_create_draft", DRAFT);
		expect(mine.isError, mine.text).toBe(false);
		expect(urls.length).toBeGreaterThan(0);
	});

	it("is read at the moment of the call: a switch turned off refuses the next one", async () => {
		const urls = mockGoogle({ id: "r-1", message: { id: "m-1", threadId: "t-1" } });
		expect((await call("mail_create_draft", DRAFT)).isError).toBe(false);
		await switchOff(WORK, "mail-drafts");
		const made = urls.length;
		expect((await call("mail_create_draft", DRAFT)).firstLine).toBe(`"Mail: drafts" is switched off for ${WORK}.`);
		expect(urls.length).toBe(made);
		await switchOn(WORK, "mail-drafts");
		expect((await call("mail_create_draft", DRAFT)).isError).toBe(false);
	});

	it("refuses a read too, when the owner has switched reading off or the record can't be read", async () => {
		await switchOff(WORK, "mail-read");
		const urls = mockGoogle();
		const off = await call("mail_read_message", { account: WORK, id: "18c3f2a" });
		expect(off.firstLine).toBe(`"Mail: read" is switched off for ${WORK}.`);
		// A read ships on, so the refusal doesn't claim it ships off.
		expect(off.text).not.toContain("ships switched off");
		await KV.put(`switches:${WORK}`, JSON.stringify({ "mail-read": true }));
		const unreadable = await call("mail_read_message", { account: WORK, id: "18c3f2a" });
		expect(unreadable.firstLine).toBe(`"Mail: read" is switched off for ${WORK}.`);
		expect(unreadable.text).toContain("can't be read, so everything is off for it");
		expect(urls).toEqual([]);
	});

	it("names an account that isn't connected as that, not as a switch that is off", async () => {
		const urls = mockGoogle();
		const unknown = await call("mail_create_draft", { ...DRAFT, account: "nobody@example.com" });
		expect(unknown.isError).toBe(true);
		expect(unknown.text).not.toContain("switched off");
		expect(unknown.text).toContain("nobody@example.com");
		expect(urls).toEqual([]);
	});

	it("says in the refusal what a tool's description says: the switch by its dashboard name", () => {
		expect(needsSwitch("mail-send")).toContain('Needs the "Mail: send" switch, which ships off');
		expect(switchedOffText("mail-send", WORK, "Not sent.").split("\n")).toEqual([
			`"Mail: send" is switched off for ${WORK}.`,
			expect.stringContaining("Switches page of the gmux dashboard"),
			"Not sent.",
		]);
	});
});

describe("a read across accounts", () => {
	beforeEach(async () => {
		await seedGoogleClient();
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");
	});

	const tokenExchanges = (urls: string[]) => urls.filter((url) => url.includes("oauth2.googleapis.com")).length;

	it("skips an account whose switch is off and says so at the top, apart from any it couldn't reach", async () => {
		await switchOff(HOME, "mail-read");
		const urls = mockGoogle({ messages: [], resultSizeEstimate: 0 });
		const searched = await call("mail_search", { query: "budget" });
		expect(searched.firstLine).toBe(
			`Not searched: "Mail: read" is switched off for ${HOME}. gmux's owner can switch it on for this account on the Switches page of the gmux dashboard.`,
		);
		// The account that is on was really searched, and the one that is off wasn't even given a token.
		expect(searched.text).toContain(WORK);
		expect(tokenExchanges(urls)).toBe(1);
		expect(urls.filter((url) => url.includes("gmail.googleapis.com")).length).toBeGreaterThan(0);
		// Not an empty result, and not an account that couldn't be reached.
		expect(searched.text).not.toMatch(new RegExp(`(reauth_required|upstream_unavailable|misconfigured): ${HOME}`));
	});

	it("keeps the two apart when one account is off and another can't be reached", async () => {
		await switchOff(HOME, "mail-read");
		vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			Response.json({ error: "invalid_grant" }, { status: 400 }),
		);
		const searched = await call("mail_search", { query: "budget" });
		const lines = searched.text.split("\n");
		expect(lines[0]).toContain(`Not searched: "Mail: read" is switched off for ${HOME}.`);
		expect(searched.text).toContain(`reauth_required: ${WORK}`);
		expect(searched.text).not.toContain(`reauth_required: ${HOME}`);
	});

	it("refuses, rather than answering with nothing, when the switch is off for every account", async () => {
		await switchOff(WORK, "mail-read");
		await switchOff(HOME, "mail-read");
		const urls = mockGoogle();
		const searched = await call("mail_search", { query: "budget" });
		expect(searched.isError).toBe(true);
		expect(searched.firstLine).toMatch(/^"Mail: read" is switched off for every connected account \(/);
		expect(searched.firstLine).toContain(WORK);
		expect(searched.firstLine).toContain(HOME);
		expect(urls).toEqual([]);
	});

	it("says nothing about switches when every account's is on", async () => {
		mockGoogle({ messages: [], resultSizeEstimate: 0 });
		const searched = await call("mail_search", { query: "budget" });
		expect(searched.text).not.toContain("switched off");
		expect(searched.text).not.toContain("Not searched");
	});
});

describe("the tool list", () => {
	const names = async () => (await listedTools()).map((tool) => tool.name).sort();
	const toolsOf = (on: (id: CapabilityId) => boolean) =>
		Object.entries(TOOL_CAPABILITY)
			.filter(([, capability]) => capability === ALWAYS || on(capability))
			.map(([tool]) => tool)
			.sort();
	const ALWAYS_LISTED = ["health_check", "list_accounts", "script_generate_trigger_code"];

	it("with no account connected, lists what a new account would have: the reads, and list_accounts", async () => {
		const listed = await names();
		expect(listed).toEqual(toolsOf((id) => DEFAULTS[id]));
		expect(listed).toContain("list_accounts");
		expect(listed).toContain("mail_search");
		expect(listed).not.toContain("mail_create_draft");
	});

	it("leaves out a tool that is off for every connected account, and lists one that is on for any", async () => {
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");
		await saveSwitches(KV, WORK, DEFAULTS);
		await saveSwitches(KV, HOME, DEFAULTS);
		expect(await names()).toEqual(toolsOf((id) => DEFAULTS[id]));
		await switchOn(HOME, "drive-sharing");
		const listed = await names();
		expect(listed).toContain("drive_share_file");
		expect(listed).toContain("drive_set_link_sharing");
		expect(listed).not.toContain("drive_create_comment");
		expect(listed).toEqual(toolsOf((id) => DEFAULTS[id] || id === "drive-sharing"));
		// Listed is not allowed: the account it is off for is still refused.
		vi.spyOn(globalThis, "fetch");
		const refused = await call("drive_share_file", { account: WORK, file_id: "f1", type: "anyone", role: "reader" });
		expect(refused.firstLine).toBe(`"Drive: sharing" is switched off for ${WORK}.`);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it("lists only the tools that need no switch when everything is off, or the only record can't be read", async () => {
		await seedAccount(WORK, "1//ok-refresh");
		await saveSwitches(KV, WORK, ALL_OFF);
		expect(await names()).toEqual(ALWAYS_LISTED);
		await KV.put(`switches:${WORK}`, JSON.stringify({ "mail-read": true, "mail-send": true }));
		expect(await names()).toEqual(ALWAYS_LISTED);
	});

	it("still answers a call to a tool it left out, with the refusal that names the switch", async () => {
		await seedAccount(WORK, "1//ok-refresh");
		await saveSwitches(KV, WORK, DEFAULTS);
		expect(await names()).not.toContain("mail_create_draft");
		const refused = await call("mail_create_draft", { account: WORK, to: ["someone@example.com"], body: "Hi" });
		expect(refused.firstLine).toBe(`"Mail: drafts" is switched off for ${WORK}.`);
	});
});

const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the source", () => {
	const STORE = "../src/capabilities.ts";
	const FRAME = "../src/tool-frame.ts";
	const code = Object.fromEntries(Object.entries(sources).map(([path, text]) => [path, stripComments(text)]));

	it("touches the switch records in one file", () => {
		expect(code[STORE]).toContain('const PREFIX = "switches:";');
		for (const [path, text] of Object.entries(code)) {
			if (path !== STORE) expect(text, path).not.toMatch(/["'`]switches:/);
		}
		// One write, behind the two functions that name who is saving.
		expect(code[STORE].match(/\.put\(/g)).toHaveLength(1);
		expect(code[STORE].match(/\.delete\(/g)).toHaveLength(1);
	});

	it("checks a call in one place, which every tool is registered through", () => {
		for (const [path, text] of Object.entries(code)) {
			const guards = text.match(/\bswitchGuard\(/g) ?? [];
			// Its definition and the one call, in guardTools.
			expect(guards, path).toHaveLength(path === FRAME ? 2 : 0);
			expect(text.match(/\bguardTools\(/g) ?? [], path).toHaveLength(
				path === FRAME ? 1 : path === "../src/mcp.ts" ? 1 : 0,
			);
		}
		// The server installs the guard before it registers anything.
		const server = code["../src/mcp.ts"];
		expect(server.indexOf("guardTools(server, env)")).toBeGreaterThan(0);
		expect(server.indexOf("guardTools(server, env)")).toBeLessThan(server.indexOf("server.registerTool("));
		expect(server.match(/new McpServer\(/g)).toHaveLength(1);
	});

	it("has no compile-time switch left anywhere", () => {
		for (const [path, text] of Object.entries(code)) {
			expect(text, path).not.toMatch(/\b[A-Z_]+_ENABLED\b/);
			expect(text, path).not.toMatch(/\bSHIPPED\b/);
		}
	});

	it("lets nothing but the owner's dashboard save a switch", () => {
		for (const [path, text] of Object.entries(code)) {
			const saves = text.match(/\bsaveSwitches\(/g) ?? [];
			expect(saves, path).toHaveLength(path === STORE ? 1 : (SAVES[path] ?? 0));
		}
	});
});

// Where the owner's save is called from, and how many times. Nothing under the MCP route is here.
const SAVES: Record<string, number> = {
	// The ordinary switches' form, and one sensitive switch at a time.
	"../src/switches-routes.tsx": 2,
};
