// The frame the MCP tools run in, shared by the mail tools
// (src/mail-tools.ts), the Calendar tools (src/calendar-tools.ts) and
// src/mcp.ts: fail closed on missing config, resolve which account or accounts
// a call is about, and map what went wrong to one of the three error classes.

import type { CallToolResult } from "@modelcontextprotocol/server";
import { type Account, listAccounts, resolveAccount } from "./accounts.js";
import { readEncryptionKey, readGoogleClient } from "./config.js";
import type { Env } from "./env.js";
import { toolError } from "./errors.js";
import type { GoogleClient } from "./google.js";

export function errorResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

export function textResult(lines: string[]): CallToolResult {
	return { content: [{ type: "text", text: lines.join("\n") }] };
}

/** Every connected account, or the one `name` resolves to; an error result when it resolves to none or several. */
export async function pickAccounts(env: Env, name: string | undefined): Promise<Account[] | CallToolResult> {
	if (!name) return listAccounts(env.GMUX_KV);
	const resolved = await resolveAccount(env.GMUX_KV, name);
	return resolved.ok ? [resolved.account] : errorResult(resolved.message);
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
