// The frame the MCP tools run in, shared by every tool file and src/mcp.ts:
// fail closed on missing config, resolve which account or accounts a call is
// about, hold each call to that account's switches (src/capabilities.ts), and
// map what went wrong to one of the three error classes.
//
// THE SWITCH CHECK is switchGuard, below, and src/mcp.ts puts it around every
// tool as it is registered, so no tool can be registered without it: a call
// that names an account whose switch for the tool's capability is off is
// refused before the tool's own code runs, with no request to Google and no
// token refresh. A read across every account leaves out the accounts where it
// is off, in pickAccounts, and the guard says which at the top of the result.

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { type Account, listAccounts, type ResolvedAccount, resolveAccount } from "./accounts.js";
import {
	type AccountSwitches,
	ALWAYS,
	CAPABILITIES,
	type CapabilityId,
	DEFAULTS,
	notSearchedLine,
	offEverywhereResult,
	readSwitches,
	switchedOffResult,
	TOOL_CAPABILITY,
} from "./capabilities.js";
import { readEncryptionKey, readGoogleClient } from "./config.js";
import type { Env } from "./env.js";
import { describeError, toolError } from "./errors.js";
import type { GoogleClient } from "./google.js";

export function errorResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

export function textResult(lines: string[]): CallToolResult {
	return { content: [{ type: "text", text: lines.join("\n") }] };
}

// --- One read per call --------------------------------------------------------
//
// The guard reads the switches before a tool runs, and the tool then asks
// about the same account or accounts (pickAccounts, requireAlso,
// withOneAccount). Both use what the guard read, so the accounts a read
// leaves out and the accounts it asks come from the same read, and an
// account named in a call is resolved once.
//
// What was read is held against the env the server was built with, and
// src/mcp.ts builds each request's server with an env of its own, so no
// other request sees it. One request can carry several calls (a JSON-RPC
// batch) that run at the same time: they SHARE one state, counted in and
// out, and none replaces another's. The first call in makes it, each later
// one joins it, and it is dropped when the last one finishes, so nothing
// read for one request outlives it.

type Split = { on: Account[]; off: Account[] };

interface CallState {
	/** How many calls are running against this state. */
	calls: number;
	resolved: Map<string, Promise<ResolvedAccount>>;
	switches: Map<string, Promise<AccountSwitches>>;
	split: Map<CapabilityId, Promise<Split>>;
}

/** Joins the state the request's calls share, making it for the first of them. */
function enterCall(env: Env): CallState {
	let state = CALLS.get(env);
	if (!state) {
		state = { calls: 0, resolved: new Map(), switches: new Map(), split: new Map() };
		CALLS.set(env, state);
	}
	state.calls++;
	return state;
}

/** Leaves it, and drops it with the last call out. */
function leaveCall(env: Env, state: CallState): void {
	state.calls--;
	if (state.calls === 0 && CALLS.get(env) === state) CALLS.delete(env);
}

const CALLS = new WeakMap<object, CallState>();

function once<K, V>(held: Map<K, Promise<V>> | undefined, key: K, read: () => Promise<V>): Promise<V> {
	if (!held) return read();
	let value = held.get(key);
	if (!value) {
		value = read();
		held.set(key, value);
	}
	return value;
}

function resolveOnce(env: Env, name: string): Promise<ResolvedAccount> {
	return once(CALLS.get(env)?.resolved, name, () => resolveAccount(env.GMUX_KV, name));
}

function switchesOnce(env: Env, email: string): Promise<AccountSwitches> {
	return once(CALLS.get(env)?.switches, email, () => readSwitches(env.GMUX_KV, email));
}

/** Every connected account, split by whether `capability` is switched on for it. */
function bySwitch(env: Env, capability: CapabilityId): Promise<Split> {
	return once(CALLS.get(env)?.split, capability, async () => {
		const accounts = await listAccounts(env.GMUX_KV);
		const states = await Promise.all(accounts.map((account) => switchesOnce(env, account.email)));
		const on: Account[] = [];
		const off: Account[] = [];
		accounts.forEach((account, index) => {
			(states[index].switches[capability] === true ? on : off).push(account);
		});
		return { on, off };
	});
}

/**
 * The accounts a read may ask: every connected account `capability` is
 * switched on for, or the one `name` resolves to. An error result when the
 * name resolves to none or several, or when the capability is off for the
 * account it names, or for every account. The accounts left out of a read
 * across all of them are named by switchGuard, at the top of the result,
 * from the same read of the switches.
 */
export async function pickAccounts(
	env: Env,
	name: string | undefined,
	capability: CapabilityId,
): Promise<Account[] | CallToolResult> {
	if (!name) {
		const { on, off } = await bySwitch(env, capability);
		if (on.length === 0 && off.length > 0) {
			return offEverywhereResult(
				capability,
				off.map((account) => account.email),
			);
		}
		return on;
	}
	const resolved = await resolveOnce(env, name);
	if (!resolved.ok) return errorResult(resolved.message);
	const { switches, source } = await switchesOnce(env, resolved.account.email);
	if (switches[capability] !== true) return switchedOffResult(capability, resolved.account.email, undefined, source);
	return [resolved.account];
}

/**
 * A SECOND switch a call needs, asked at the point where the tool is about
 * to reach into another service or another capability: a draft that attaches
 * a Drive file needs "Drive: read" as well as "Mail: drafts". Undefined when
 * `capability` is on for the account; otherwise the refusal to return, which
 * names that switch and the account, and says what the call wanted it for.
 * The caller returns it before making any request for that second thing.
 *
 * One capability being on never reaches through another that is off: every
 * such reach in the tools goes through here, and test/capabilities.test.ts
 * holds the list.
 */
export async function requireAlso(
	env: Env,
	email: string,
	capability: CapabilityId,
	what: string,
): Promise<CallToolResult | undefined> {
	const { switches, source } = await switchesOnce(env, email);
	if (switches[capability] === true) return undefined;
	return switchedOffResult(capability, email, `This call needs it as well as its own switch: ${what}`, source);
}

/** The accounts a second switch leaves a read with, and the line naming those it left out. */
export interface AlsoPicked {
	picked: Account[];
	notSearched?: string;
}

/** Whether pickAlso answered with accounts to ask, not a refusal. */
export function isAlsoPicked(value: AlsoPicked | CallToolResult): value is AlsoPicked {
	return Array.isArray((value as AlsoPicked).picked);
}

/**
 * requireAlso for a read across accounts: the accounts among `accounts` that
 * `capability` is on for as well. With `named` (the call named one account)
 * an account it is off for is refused outright. Otherwise the accounts it
 * is off for are left out, and `notSearched` is the line that names them,
 * for the top of the result; when it is off for all of them the answer is a
 * refusal.
 */
export async function pickAlso(
	env: Env,
	accounts: Account[],
	capability: CapabilityId,
	named: boolean,
	what: string,
): Promise<AlsoPicked | CallToolResult> {
	if (named) {
		for (const account of accounts) {
			const refused = await requireAlso(env, account.email, capability, what);
			if (refused) return refused;
		}
		return { picked: accounts };
	}
	const states = await Promise.all(accounts.map((account) => switchesOnce(env, account.email)));
	const on = accounts.filter((_, index) => states[index].switches[capability] === true);
	const off = accounts
		.filter((_, index) => states[index].switches[capability] !== true)
		.map((account) => account.email);
	if (off.length === 0) return { picked: accounts };
	if (on.length === 0) return offEverywhereResult(capability, off);
	return { picked: on, notSearched: notSearchedLine(capability, off) };
}

type ToolHandler = (args: Record<string, unknown>, context: unknown) => CallToolResult | Promise<CallToolResult>;

/**
 * `handler`, held to the switches of the account or accounts the call is
 * about. `tool` must be in TOOL_CAPABILITY: a tool that names no capability
 * can't be registered at all.
 *
 * A call that names an account it can't resolve goes on to the tool, which
 * says so in its own words and reaches nothing.
 */
export function switchGuard(env: Env, tool: string, handler: ToolHandler): ToolHandler {
	if (!Object.hasOwn(TOOL_CAPABILITY, tool)) {
		throw new Error(`tool ${tool} has no capability in TOOL_CAPABILITY (src/capabilities.ts)`);
	}
	const capability = TOOL_CAPABILITY[tool];
	if (capability === ALWAYS) return handler;
	return async (args, context) => {
		const state = enterCall(env);
		try {
			let notSearched: string | undefined;
			try {
				const named = args?.account;
				if (typeof named === "string" && named !== "") {
					const resolved = await resolveOnce(env, named);
					if (resolved.ok) {
						const { switches, source } = await switchesOnce(env, resolved.account.email);
						if (switches[capability] !== true) {
							return switchedOffResult(capability, resolved.account.email, undefined, source);
						}
					}
				} else {
					const { on, off } = await bySwitch(env, capability);
					const emails = off.map((account) => account.email);
					if (on.length === 0 && off.length > 0) return offEverywhereResult(capability, emails);
					if (off.length > 0) notSearched = notSearchedLine(capability, emails);
				}
			} catch (error) {
				return toolError(error);
			}
			return withFirstLine(await handler(args, context), notSearched);
		} finally {
			leaveCall(env, state);
		}
	};
}

/** A registered tool, as far as hiding it from the tool list goes. */
export interface ListedTool {
	disable(): void;
}

/**
 * Puts switchGuard around every tool registered on `server` from here on,
 * and returns the tools as they are registered, by name. src/mcp.ts calls
 * this on the fresh server before anything is registered.
 */
export function guardTools(server: McpServer, env: Env): Map<string, ListedTool> {
	const registered = new Map<string, ListedTool>();
	const register = server.registerTool.bind(server) as (
		name: string,
		config: unknown,
		handler: ToolHandler,
	) => ListedTool;
	(server as unknown as { registerTool: unknown }).registerTool = (
		name: string,
		config: unknown,
		handler: ToolHandler,
	) => {
		const tool = register(name, config, switchGuard(env, name, handler));
		registered.set(name, tool);
		return tool;
	};
	return registered;
}

/**
 * The tools a tool list leaves out: those whose capability is off for every
 * connected account. With no account connected, a tool is listed when a
 * newly connected account would have it (the defaults). If the accounts or
 * their switches can't be read, every switched tool is left out.
 */
export async function hiddenTools(env: Env): Promise<Set<string>> {
	const shown = new Set<CapabilityId>();
	try {
		const accounts = await listAccounts(env.GMUX_KV);
		const states =
			accounts.length === 0
				? [{ switches: DEFAULTS }]
				: await Promise.all(accounts.map((account) => readSwitches(env.GMUX_KV, account.email)));
		for (const { switches } of states) {
			for (const capability of CAPABILITIES) if (switches[capability.id] === true) shown.add(capability.id);
		}
	} catch (error) {
		if (!describeError(error)) throw error;
	}
	const hidden = new Set<string>();
	for (const [tool, capability] of Object.entries(TOOL_CAPABILITY)) {
		if (capability !== ALWAYS && !shown.has(capability)) hidden.add(tool);
	}
	return hidden;
}

/**
 * The accounts one fan-out may ask, when each costs a fixed number of
 * subrequests and the Worker's limit would be passed by asking them all. The
 * rest aren't asked at all (left to run, they would fail on the limit and read
 * as Google not answering), and `notAsked` is the line that says so, by name.
 */
export function withinBudget(accounts: Account[], max: number): { asked: Account[]; notAsked?: string } {
	if (accounts.length <= max) return { asked: accounts };
	const rest = accounts.slice(max);
	return {
		asked: accounts.slice(0, max),
		notAsked: `Partial result: ${rest.length} of ${accounts.length} accounts were not asked, because the budget of ${max} accounts per call was reached: ${rest.map((account) => account.email).join(", ")}. List each with \`account\`.`,
	};
}

/** `result` with `line` as its first line, so it is read before anything else. */
export function withFirstLine(result: CallToolResult, line: string | undefined): CallToolResult {
	if (line === undefined) return result;
	const first = result.content[0];
	return { ...result, content: [{ type: "text", text: `${line}\n${first?.type === "text" ? first.text : ""}` }] };
}

/**
 * The frame every one-account tool runs in: fail closed on missing config,
 * resolve the account by email or label, then map what went wrong.
 * `inputError` may turn a thrown error that is the caller's own input into a
 * result; anything else must be one of the three error classes or it is
 * rethrown.
 */
export async function withOneAccount(
	env: Env,
	name: string,
	work: (client: GoogleClient, account: Account) => Promise<CallToolResult>,
	inputError?: (error: unknown) => CallToolResult | undefined,
): Promise<CallToolResult> {
	try {
		readEncryptionKey(env);
		const client = await readGoogleClient(env);
		const resolved = await resolveOnce(env, name);
		if (!resolved.ok) return errorResult(resolved.message);
		return await work(client, resolved.account);
	} catch (error) {
		return inputError?.(error) ?? toolError(error);
	}
}
