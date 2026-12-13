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
	resetSwitches,
	saveOrdinarySwitches,
	setSensitiveSwitch,
	switchedOffLine,
	switchedOffText,
	TOOL_CAPABILITY,
	withOrdinary,
	withSwitch,
} from "../src/capabilities.js";
import mcp from "../src/mcp.js";
import {
	everyTool,
	listedTools,
	NOT_ON,
	readMcpJson,
	resetKv,
	saveSwitches,
	seedAccount,
	seedGoogleClient,
	switchOff,
	switchOn,
	testEnv,
	writeDefaultSwitches,
} from "./helpers.js";

const ordinaryIds = CAPABILITIES.filter((capability) => !capability.sensitive).map((capability) => capability.id);
const sensitiveIds = CAPABILITIES.filter((capability) => capability.sensitive).map((capability) => capability.id);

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
		// GMX-20 review: written out in full, every ORDINARY capability by name, and no sensitive one at all.
		expect(Object.keys(stored.switches as object).sort()).toEqual([...ordinaryIds].sort());
	});

	// GMX-20 review: was "are never written over an owner's save, or over a record that can't be read". Whether
	// to start an account over is now connect's decision (no account record before it; test/switches.test.ts), and
	// starting over means exactly that: nothing an earlier connection left can survive it.
	it("replace everything stored before, when an account starts over: every sensitive key is cleared", async () => {
		let all = DEFAULTS;
		for (const capability of CAPABILITIES) all = withSwitch(all, capability.id, true);
		await saveSwitches(KV, WORK, all);
		await KV.put(`switches:${HOME}`, "not json");
		await KV.put(`switch:${HOME}:mail-send`, "not json");
		for (const email of [WORK, HOME]) {
			await resetSwitches(KV, email);
			expect(await readSwitches(KV, email), email).toEqual({ switches: DEFAULTS, source: "connect" });
			for (const id of sensitiveIds) expect(await KV.get(`switch:${email}:${id}`), id).toBeNull();
		}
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
		expect(await KV.get(`switch:${WORK}:mail-send`)).not.toBeNull();
		expect(await KV.get(`switch:${HOME}:mail-send`)).toBeNull();
		expect(await isSwitchedOn(KV, WORK, "mail-send")).toBe(true);
		expect(await isSwitchedOn(KV, HOME, "mail-send")).toBe(false);
	});

	it("switches on only a capability's own name with the value true", () => {
		const parsed = parseSwitches(record({ "mail-drafts": true, "mail-read": false }));
		expect(parsed?.source).toBe("saved");
		expect(ids.filter((id) => parsed?.switches[id])).toEqual(["mail-drafts"]);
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

// GMX-20 review (major): a save read the whole record, changed one value and wrote it all back, so a stale
// read could bring "Mail: send" back on after its owner switched it off. Each sensitive switch now has a key
// of its own, which only its own on/off action writes; the ordinary record carries none of them.
describe("a sensitive switch's own key", () => {
	const everything = async () => {
		const held: Record<string, string | null> = {};
		for (const { name } of (await KV.list()).keys) held[name] = await KV.get(name);
		return held;
	};

	it("is the only place it is stored: the ordinary record never carries one, and one found there is ignored", async () => {
		await saveOrdinarySwitches(KV, WORK, () => true);
		const stored = (await KV.get(`switches:${WORK}`, "json")) as { switches: Record<string, boolean> };
		expect(Object.keys(stored.switches).sort()).toEqual([...ordinaryIds].sort());
		const read = await readSwitches(KV, WORK);
		for (const id of sensitiveIds) expect(read.switches[id], id).toBe(false);
		// A well-formed record that names every capability as on: the sensitive ones stay off, everywhere they are read.
		await KV.put(
			`switches:${WORK}`,
			JSON.stringify({
				version: 1,
				savedBy: "owner",
				savedAt: "2026-01-01T00:00:00.000Z",
				switches: Object.fromEntries(ids.map((id) => [id, true])),
			}),
		);
		const again = await readSwitches(KV, WORK);
		for (const id of ids) {
			expect(again.switches[id], id).toBe(!sensitiveIds.includes(id));
			expect(await isSwitchedOn(KV, WORK, id), id).toBe(!sensitiveIds.includes(id));
		}
	});

	it.each(sensitiveIds)("%s is written by its own action alone, and that writes nothing else", async (id) => {
		await saveOrdinarySwitches(KV, WORK, (each) => each === "mail-drafts");
		await setSensitiveSwitch(KV, WORK, "forms-publish", id !== "forms-publish");
		const before = await everything();
		await setSensitiveSwitch(KV, WORK, id, true);
		const after = await everything();
		const changed = Object.keys(after).filter((key) => after[key] !== before[key]);
		expect(changed).toEqual([`switch:${WORK}:${id}`]);
		expect(await isSwitchedOn(KV, WORK, id)).toBe(true);
		const on = (await readSwitches(KV, WORK)).switches;
		for (const other of sensitiveIds) {
			if (other !== id && other !== "forms-publish") expect(on[other], other).toBe(false);
		}
		await setSensitiveSwitch(KV, WORK, id, false);
		const off = await everything();
		expect(Object.keys(off).filter((key) => off[key] !== after[key])).toEqual([`switch:${WORK}:${id}`]);
		expect(await isSwitchedOn(KV, WORK, id)).toBe(false);
	});

	it("can't be written for an ordinary capability, or by saving the ordinary switches", async () => {
		for (const id of ordinaryIds) expect(() => setSensitiveSwitch(KV, WORK, id, true), id).toThrow(/not a sensitive/);
		await setSensitiveSwitch(KV, WORK, "mail-send", false);
		const before = await KV.get(`switch:${WORK}:mail-send`);
		await saveOrdinarySwitches(KV, WORK, () => true);
		expect(await KV.get(`switch:${WORK}:mail-send`)).toBe(before);
		expect((await KV.list({ prefix: "switch:" })).keys.map((key) => key.name)).toEqual([`switch:${WORK}:mail-send`]);
	});

	it.each(NOT_ON)("holding %s is off, and says nothing about any other switch", async (value) => {
		await saveOrdinarySwitches(KV, WORK, () => true);
		await setSensitiveSwitch(KV, WORK, "chat-send", true);
		await KV.put(`switch:${WORK}:mail-send`, value);
		expect(await isSwitchedOn(KV, WORK, "mail-send")).toBe(false);
		const read = await readSwitches(KV, WORK);
		expect(read.source).toBe("saved");
		expect(ids.filter((id) => read.switches[id]).sort()).toEqual([...ordinaryIds, "chat-send"].sort());
	});

	it("is off, like everything else, while the account's ordinary record can't be read", async () => {
		await setSensitiveSwitch(KV, WORK, "mail-send", true);
		await KV.put(`switches:${WORK}`, "{broken");
		// The whole state, which is what the guard in front of every tool reads: everything off.
		expect(await readSwitches(KV, WORK)).toEqual({ switches: ALL_OFF, source: "unreadable" });
	});

	it("is read with everything else in one KV operation, asking for the shortest cache the platform allows", async () => {
		const get = vi.spyOn(KV, "get");
		await readSwitches(KV, WORK);
		expect(get).toHaveBeenCalledTimes(1);
		const [keys, options] = get.mock.calls[0] as unknown as [string[], unknown];
		expect([...keys].sort()).toEqual([`switches:${WORK}`, ...sensitiveIds.map((id) => `switch:${WORK}:${id}`)].sort());
		expect(options).toEqual({ type: "text", cacheTtl: 30 });
		// GMX-20 second review: one sensitive switch for one call is still one KV operation, and reads its own key
		// together with the account's record (was: its own key alone), so an unreadable record holds it off.
		get.mockClear();
		await isSwitchedOn(KV, WORK, "mail-send");
		await isSwitchedOn(KV, WORK, "mail-drafts");
		expect(get.mock.calls.map(([key, asked]) => [key, asked])).toEqual([
			[[`switches:${WORK}`, `switch:${WORK}:mail-send`], { type: "text", cacheTtl: 30 }],
			[`switches:${WORK}`, { type: "text", cacheTtl: 30 }],
		]);
	});

	// GMX-20 second review: "a record that can't be read can't send" holds for a function that asks only about
	// its own switch, not just at the guard.
	it.each(sensitive)("%s is off, asked for alone, when the account's record is there but can't be read", async (id) => {
		await setSensitiveSwitch(KV, WORK, id, true);
		expect(await isSwitchedOn(KV, WORK, id)).toBe(true);
		for (const garbage of [
			"not json",
			"{}",
			"[]",
			"null1",
			JSON.stringify({ version: 2, savedBy: "owner", switches: {} }),
		]) {
			await KV.put(`switches:${WORK}`, garbage);
			expect(await isSwitchedOn(KV, WORK, id), garbage).toBe(false);
		}
		// No record at all is the defaults, and leaves the switch to its own key.
		await KV.delete(`switches:${WORK}`);
		expect(await isSwitchedOn(KV, WORK, id)).toBe(true);
		// And a failed read is off.
		vi.spyOn(KV, "get").mockRejectedValue(new Error("KV is down"));
		expect(await isSwitchedOn(KV, WORK, id)).toBe(false);
	});

	it("goes when the account's switches are forgotten, every one, and a failed delete is not swallowed", async () => {
		let all = DEFAULTS;
		for (const capability of CAPABILITIES) all = withSwitch(all, capability.id, true);
		await saveSwitches(KV, WORK, all);
		await saveSwitches(KV, HOME, all);
		await deleteSwitches(KV, WORK);
		expect((await KV.list()).keys.map((key) => key.name).filter((name) => name.includes(WORK))).toEqual([]);
		expect(await readSwitches(KV, HOME)).toEqual({ switches: all, source: "saved" });
		const failing = {
			delete: async (key: string) => {
				if (key.endsWith(":mail-send")) throw new Error("KV is down");
			},
		} as unknown as KVNamespace;
		await expect(deleteSwitches(failing, HOME)).rejects.toThrow("KV is down");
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

// GMX-20 second review: several calls can run at once against one request's env (a JSON-RPC batch). They share
// what was read for the request; none replaces or drops another's.
describe("calls that run at the same time in one request", () => {
	beforeEach(async () => {
		await seedGoogleClient();
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");
		await switchOff(HOME, "mail-read");
	});

	it("each gets its own account's answer, and each account's switches are read once however the calls overlap", async () => {
		const { switchGuard, pickAccounts } = await import("../src/tool-frame.js");
		const env = { ...testEnv };
		const get = vi.spyOn(KV, "get");
		const reads = () => get.mock.calls.filter(([key]) => Array.isArray(key) && String(key[0]).startsWith("switches:"));
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const picked: Record<string, unknown> = {};
		// A slow call: it is still running when the quick ones have come and gone.
		const slow = switchGuard(env, "mail_search", async (args) => {
			await held;
			picked.slow = await pickAccounts(env, args.account as string, "mail-read");
			return { content: [{ type: "text", text: "slow done" }] };
		});
		const quick = switchGuard(env, "mail_search", async (args) => {
			picked[args.account as string] = await pickAccounts(env, args.account as string, "mail-read");
			return { content: [{ type: "text", text: "quick done" }] };
		});
		const running = slow({ account: WORK }, undefined);
		const refused = await quick({ account: HOME }, undefined);
		const allowed = await quick({ account: WORK }, undefined);
		// The quick calls finishing didn't take the slow call's state away: it reads nothing again.
		const before = reads().length;
		release();
		const late = await running;
		expect(reads().length).toBe(before);
		// One read of each account's switches, across all three calls.
		expect(
			reads()
				.map(([key]) => (key as unknown as string[])[0])
				.sort(),
		).toEqual([`switches:${HOME}`, `switches:${WORK}`]);
		// And nobody got anybody else's answer.
		expect(refused.isError).toBe(true);
		expect((refused.content[0] as { text: string }).text.split("\n")[0]).toBe(switchedOffLine("mail-read", HOME));
		expect(picked[HOME]).toBeUndefined();
		expect(allowed.isError).not.toBe(true);
		expect(late.isError).not.toBe(true);
		expect((picked[WORK] as { email: string }[]).map((account) => account.email)).toEqual([WORK]);
		expect((picked.slow as { email: string }[]).map((account) => account.email)).toEqual([WORK]);
		// Once the last call is out, nothing is held: the next call reads again.
		await quick({ account: WORK }, undefined);
		expect(reads().length).toBe(before + 1);
	});
});

// GMX-20 review: one capability being on never reaches through another that is off. A tool that is about to
// reach into a second service, or a second capability of its own, asks for that switch too (requireAlso and
// pickAlso in src/tool-frame.ts), and is refused, naming it, before any request.
describe("a tool that reaches into a second capability", () => {
	const DRAFT = { account: WORK, to: ["jane@example.com"], subject: "Hello", body: "Hi" };
	const FROM_DRIVE = { attachments: [{ drive_file_id: "file-12345" }] };
	const FROM_MESSAGE = { attachments: [{ message_id: "18c3f2a", attachment_index: 1 }] };
	const UPDATE = { account: WORK, draft_id: "r-1", to: ["jane@example.com"], body: "Hi" };
	const FORWARD = { account: WORK, message_id: "18c3f2a", to: ["jane@example.com"] };
	const IMAGE = { account: WORK, document_id: "doc-1", drive_file_id: "file-12345", at_end: true };
	const DEPLOY = { account: WORK, script_id: "script-1", description: "Live" };
	const FOLDER = "folder-12345";

	// [tool, arguments, the switches its own work needs on, the second switch, what the refusal says it is for]
	const REACHES: [string, Record<string, unknown>, CapabilityId[], CapabilityId, string][] = [
		["mail_create_draft", { ...DRAFT, ...FROM_DRIVE }, [], "drive-read", "read from the account's Drive"],
		["mail_create_draft", { ...DRAFT, ...FROM_MESSAGE }, [], "mail-read", "is read from that message"],
		[
			"mail_create_draft",
			{ ...DRAFT, reply_to_message_id: "18c3f2a" },
			[],
			"mail-read",
			"a reply reads the message it answers",
		],
		[
			"mail_create_draft",
			{ ...DRAFT, reply_to_message_id: "18c3f2a", quote_original: true },
			[],
			"mail-read",
			"a reply reads",
		],
		[
			"mail_create_draft",
			{ ...DRAFT, reply_to_thread_id: "18c3f00", reply_all: true },
			[],
			"mail-read",
			"a reply reads",
		],
		["mail_create_forward_draft", FORWARD, [], "mail-read", "a forward reads the message it forwards"],
		["mail_create_forward_draft", { ...FORWARD, ...FROM_DRIVE }, [], "drive-read", "read from the account's Drive"],
		["mail_update_draft", { ...UPDATE, ...FROM_DRIVE }, [], "drive-read", "read from the account's Drive"],
		["mail_update_draft", { ...UPDATE, ...FROM_MESSAGE }, [], "mail-read", "is read from that message"],
		["mail_send_message", { ...DRAFT, ...FROM_DRIVE }, ["mail-send"], "drive-read", "read from the account's Drive"],
		["mail_send_message", { ...DRAFT, ...FROM_MESSAGE }, ["mail-send"], "mail-read", "is read from that message"],
		["mail_send_message", { ...DRAFT, reply_to_message_id: "18c3f2a" }, ["mail-send"], "mail-read", "a reply reads"],
		[
			"mail_send_message",
			{ ...DRAFT, reply_to_thread_id: "18c3f00", reply_all: true },
			["mail-send"],
			"mail-read",
			"a reply reads",
		],
		[
			"docs_export_pdf",
			{ account: WORK, document_id: "doc-1" },
			[],
			"drive-write",
			"saved as a new file in the account's Drive",
		],
		["docs_insert_image", IMAGE, [], "drive-read", "read that file from the account's Drive"],
		[
			"script_trash_project",
			{ account: WORK, script_id: "script-1" },
			[],
			"drive-write",
			"moving it to the trash is a Drive write",
		],
		["script_list_projects", { account: WORK }, [], "drive-read", "found by searching the account's Drive"],
		["script_create_deployment", DEPLOY, ["script-deploy"], "script-write", "a new version is saved first"],
		// GMX-20 second review: a create that puts the new file in a folder moves it there, which is a Drive write.
		// Refused before the create, so nothing is left at the top of My Drive.
		[
			"docs_create",
			{ account: WORK, title: "Notes", parent_folder_id: FOLDER },
			[],
			"drive-write",
			"moves the new document",
		],
		[
			"sheets_create_spreadsheet",
			{ account: WORK, title: "Budget", parent_folder_id: FOLDER },
			[],
			"drive-write",
			"moves the new spreadsheet",
		],
		[
			"slides_create_presentation",
			{ account: WORK, title: "Deck", folder_id: FOLDER },
			[],
			"drive-write",
			"moves the new presentation",
		],
		["forms_create", { account: WORK, title: "Survey", folder_id: FOLDER }, [], "drive-write", "moves the new form"],
	];

	beforeEach(async () => {
		await seedGoogleClient();
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");
	});

	it.each(REACHES)(
		"%s %j with %j on needs %s too: refused, naming it, with no request of any kind",
		async (tool, args, own, second, why) => {
			await switchOn(WORK, ...own);
			await switchOff(WORK, second);
			const urls = mockGoogle();
			const refused = await call(tool, args);
			expect(refused.isError).toBe(true);
			const lines = refused.text.split("\n");
			expect(lines[0]).toBe(switchedOffLine(second, WORK));
			expect(lines[1]).toContain("Nothing was done and no request was made to Google.");
			expect(lines[2]).toMatch(/^This call needs it as well as its own switch: /);
			expect(lines[2]).toContain(why);
			// Not for the second service, and not for anything else: not even an access token.
			expect(urls).toEqual([]);
		},
	);

	it.each(REACHES)("%s %j is not held back by %4$s once that is on as well", async (tool, args, own, second) => {
		await switchOn(WORK, ...own, second);
		const urls = mockGoogle({ id: "x", files: [], labelIds: ["DRAFT"], message: { id: "m" } });
		const result = await call(tool, args);
		expect(result.firstLine).not.toMatch(/is switched off/);
		expect(urls.length).toBeGreaterThan(0);
	});

	it("leaves a call that reaches nowhere else alone, whatever the other switches say", async () => {
		// Every other switch off: a plain draft, a plain send, a deployment of a version that exists.
		await saveSwitches(
			KV,
			WORK,
			withSwitch(withSwitch(withSwitch(ALL_OFF, "mail-drafts", true), "mail-send", true), "script-deploy", true),
		);
		const urls = mockGoogle({ id: "x", message: { id: "m" }, deploymentId: "d" });
		for (const [tool, args] of [
			["mail_create_draft", DRAFT],
			["mail_create_draft", { ...DRAFT, attachments: [{ filename: "a.txt", text: "hello" }] }],
			["mail_create_draft", { ...DRAFT, in_reply_to: "<a@example.com>", references: ["<a@example.com>"] }],
			["mail_send_message", DRAFT],
			["script_create_deployment", { ...DEPLOY, version_number: 3 }],
		] as const) {
			const result = await call(tool, args);
			expect(result.firstLine, tool).not.toMatch(/is switched off/);
		}
		expect(urls.length).toBeGreaterThan(0);
		for (const url of urls) expect(url).not.toMatch(/\/drive\/|messages\/18c3f2a|threads\/|\/versions/);
	});

	it("a create that names no folder needs no Drive switch, and asks Drive nothing", async () => {
		await switchOff(WORK, "drive-write", "drive-read");
		const urls = mockGoogle({
			documentId: "d1",
			spreadsheetId: "s1",
			presentationId: "p1",
			formId: "f1",
			title: "x",
			info: { title: "x" },
		});
		for (const [tool, args] of [
			["docs_create", { account: WORK, title: "Notes" }],
			["sheets_create_spreadsheet", { account: WORK, title: "Budget" }],
			["slides_create_presentation", { account: WORK, title: "Deck" }],
			["forms_create", { account: WORK, title: "Survey" }],
		] as const) {
			const result = await call(tool, args);
			expect(result.firstLine, tool).not.toMatch(/is switched off/);
		}
		expect(
			urls.filter((url) => url.includes("googleapis.com") && !url.includes("oauth2")).length,
		).toBeGreaterThanOrEqual(4);
		for (const url of urls) expect(url).not.toMatch(/\/drive\/v3\//);
	});

	it("a read across accounts leaves out the accounts the second switch is off for, and names them first", async () => {
		await switchOff(HOME, "drive-read");
		const urls = mockGoogle({ files: [] });
		const listed = await call("script_list_projects", {});
		expect(listed.firstLine).toBe(
			`Not searched: "Drive: read" is switched off for ${HOME}. gmux's owner can switch it on for this account on the Switches page of the gmux dashboard.`,
		);
		// One account was asked: one token, one Drive search.
		expect(urls.filter((url) => url.includes("/drive/v3/files"))).toHaveLength(1);
		expect(urls).toHaveLength(2);
		// Off for both: a refusal, and nothing asked.
		await switchOff(WORK, "drive-read");
		urls.length = 0;
		const none = await call("script_list_projects", {});
		expect(none.isError).toBe(true);
		expect(none.firstLine).toContain(`"Drive: read" is switched off for every connected account`);
		expect(urls).toEqual([]);
	});

	it("is asked for in a known set of places, and nowhere else", () => {
		const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
		const ASKS: Record<string, [number, number]> = {
			// [requireAlso, pickAlso] calls. In the frame: requireAlso's definition and pickAlso's use of it, and pickAlso's definition.
			"../src/tool-frame.ts": [2, 1],
			// One helper for every draft and send: a Drive attachment, and anything read from another message.
			"../src/mail-tools.ts": [2, 0],
			// docs_insert_image from a Drive file, and docs_export_pdf.
			"../src/docs-depth-tools.ts": [2, 0],
			// A create with a folder to put the new file in: one each.
			"../src/docs-tools.ts": [1, 0],
			"../src/sheets-tools.ts": [1, 0],
			"../src/slides-tools.ts": [1, 0],
			"../src/forms-tools.ts": [1, 0],
			// script_trash_project and script_create_deployment's version; script_list_projects across accounts.
			"../src/script-tools.ts": [2, 1],
		};
		for (const [path, text] of Object.entries(reachSources)) {
			const code = strip(text);
			const [requires, picks] = ASKS[path] ?? [0, 0];
			expect(code.match(/\brequireAlso\(/g) ?? [], `${path} requireAlso`).toHaveLength(requires);
			expect(code.match(/\bpickAlso\(/g) ?? [], `${path} pickAlso`).toHaveLength(picks);
		}
		// The one helper the four mail tools share is called by each of them.
		expect(strip(reachSources["../src/mail-tools.ts"]).match(/\balsoNeeded\(/g)).toHaveLength(5);
	});

	// What each tool file may import from another service's code. A new line here is a new reach: it needs a
	// requireAlso, or a reason it is the same capability's own business, written down beside it.
	it("holds the list of tool files that reach into another service's code", () => {
		const SERVICE = /^(mail|gmail|drive|docs|sheets|slides|forms|calendar|tasks|contacts|people|chat|script)/;
		const family = (name: string) =>
			(SERVICE.exec(name)?.[1] ?? "").replace("gmail", "mail").replace("people", "contacts");
		// Text helpers every service's tools share. They make no request, which is checked here and not assumed.
		const PURE = ["mail-text", "docs-markdown"];
		for (const name of PURE) expect(reachSources[`../src/${name}.ts`], name).not.toMatch(/\bfetch\(|Fetch\(|request\(/);
		const found: Record<string, string[]> = {};
		for (const [path, text] of Object.entries(reachSources)) {
			const file = path.replace("../src/", "").replace(/\.tsx?$/, "");
			const own = family(file);
			if (own === "") continue;
			const others = [...text.matchAll(/from "\.\/([a-z-]+)\.js"/g)]
				.map((match) => match[1])
				.filter((name) => family(name) !== "" && family(name) !== own && !PURE.includes(name));
			if (others.length > 0) found[file] = [...new Set(others)].sort();
		}
		expect(found).toEqual({
			// Attaching a Drive file to mail: gated, "Drive: read" (alsoNeeded in src/mail-tools.ts).
			"mail-attach": ["drive"],
			// isTextual only, a pure function: no request.
			"mail-read-tools": ["drive"],
			// A Doc is a Drive file. src/docs.ts asks Drive for three things, each gated in its tool: a new document
			// moved into the folder asked for (docs_create: "Drive: write"), a Drive image's link (docs_insert_image:
			// "Drive: read"), and a PDF saved as a new Drive file (docs_export_pdf: "Drive: write").
			docs: ["drive", "drive-files"],
			// isDriveId, CONTENT_LIMIT and isDeclined: an id's shape, a size and a type guard. No request.
			"docs-depth-tools": ["drive", "drive-files"],
			"docs-tool-kit": ["drive", "drive-files"],
			"docs-tools": ["drive"],
			// Moving a newly created spreadsheet, presentation or form into the folder asked for: gated in the create
			// tool, "Drive: write".
			"sheets-tools": ["drive", "drive-files"],
			"slides-tools": ["drive", "drive-files"],
			forms: ["drive-files"],
			// driveRefusal only: Slides answers in Drive's statuses. No Drive request.
			slides: ["drive-files"],
			// isDriveId only.
			"forms-api": ["drive"],
			// Listing projects (a Drive search: gated, "Drive: read") and trashing one (gated, "Drive: write").
			script: ["drive", "drive-files"],
			// Two type guards for what the trash answered.
			"script-tools": ["drive-files"],
		});
	});
});

const reachSources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the source", () => {
	const STORE = "../src/capabilities.ts";
	const FRAME = "../src/tool-frame.ts";
	const code = Object.fromEntries(Object.entries(sources).map(([path, text]) => [path, stripComments(text)]));

	it("touches the switch records in one file", () => {
		expect(code[STORE]).toContain('const RECORD_PREFIX = "switches:";');
		expect(code[STORE]).toContain('const ONE_PREFIX = "switch:";');
		for (const [path, text] of Object.entries(code)) {
			if (path !== STORE) expect(text, path).not.toMatch(/["'`]switch(es)?:/);
		}
		// GMX-20 review: two writes now, one for the ordinary record and one for a sensitive switch's own key.
		expect(code[STORE].match(/\.put\(/g)).toHaveLength(2);
		expect(code[STORE].match(/\.delete\(/g)).toHaveLength(1);
		// The write of a sensitive key is in the one function that sets one, and the record's write names none.
		expect(code[STORE]).toMatch(/kv\.put\(\s*sensitiveKey\(email, capability\),/);
		expect(code[STORE]).toMatch(/kv\.put\(\s*recordKey\(email\),/);
		expect(code[STORE].match(/sensitiveKey\(/g)).toHaveLength(6); // defined; read whole, read whole again, read one, set, delete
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
			// GMX-20 review: one writer for the ordinary record and one for a sensitive switch, each called once,
			// from the Switches routes. (It was one saveSwitches, called twice.)
			for (const writer of ["saveOrdinarySwitches", "setSensitiveSwitch"]) {
				const saves = text.match(new RegExp(`\\b${writer}\\(`, "g")) ?? [];
				expect(saves, `${path} ${writer}`).toHaveLength(path === STORE ? 1 : (SAVES[path] ?? 0));
			}
			// Starting an account over is connect's alone, and forgetting one is the remove route's.
			expect(text.match(/\bresetSwitches\(/g) ?? [], path).toHaveLength(
				path === STORE ? 1 : path === "../src/connect.ts" ? 1 : 0,
			);
			expect(text.match(/\bdeleteSwitches\(/g) ?? [], path).toHaveLength(
				path === STORE ? 2 : path === "../src/app.tsx" ? 1 : 0,
			);
		}
	});
});

// Where the owner's save is called from, and how many times. Nothing under the MCP route is here.
const SAVES: Record<string, number> = {
	// The ordinary switches' form calls the one, and one sensitive switch at a time calls the other.
	"../src/switches-routes.tsx": 1,
};
