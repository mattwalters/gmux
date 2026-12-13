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
import { type Account, listAccounts, resolveAccount } from "./accounts.js";
import {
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

/** Every connected account, split by whether `capability` is switched on for it. */
async function bySwitch(env: Env, capability: CapabilityId): Promise<{ on: Account[]; off: Account[] }> {
	const accounts = await listAccounts(env.GMUX_KV);
	const states = await Promise.all(accounts.map((account) => readSwitches(env.GMUX_KV, account.email)));
	const on: Account[] = [];
	const off: Account[] = [];
	accounts.forEach((account, index) => {
		(states[index].switches[capability] === true ? on : off).push(account);
	});
	return { on, off };
}

/**
 * The accounts a read may ask: every connected account `capability` is
 * switched on for, or the one `name` resolves to. An error result when the
 * name resolves to none or several, or when the capability is off for the
 * account it names, or for every account. The accounts left out of a read
 * across all of them are named by switchGuard, at the top of the result.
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
	const resolved = await resolveAccount(env.GMUX_KV, name);
	if (!resolved.ok) return errorResult(resolved.message);
	const { switches, source } = await readSwitches(env.GMUX_KV, resolved.account.email);
	if (switches[capability] !== true) return switchedOffResult(capability, resolved.account.email, undefined, source);
	return [resolved.account];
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
		let notSearched: string | undefined;
		try {
			const named = args?.account;
			if (typeof named === "string" && named !== "") {
				const resolved = await resolveAccount(env.GMUX_KV, named);
				if (resolved.ok) {
					const { switches, source } = await readSwitches(env.GMUX_KV, resolved.account.email);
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
		const resolved = await resolveAccount(env.GMUX_KV, name);
		if (!resolved.ok) return errorResult(resolved.message);
		return await work(client, resolved.account);
	} catch (error) {
		return inputError?.(error) ?? toolError(error);
	}
}
