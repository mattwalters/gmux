// An account connected without the optional scopes ("Connect without Chat and
// Apps Script", or the boxes unticked): every tool that needs one refuses it
// with the sentence that says which boxes, before any request to that API.
// The grant here is exactly REQUIRED_SCOPES, stored and live.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REQUIRED_SCOPES } from "../src/accounts.js";
import type { Env } from "../src/env.js";
import mcp from "../src/mcp.js";
import { everyTool, readMcpJson, resetKv, seedAccount, seedGoogleClient, testEnv } from "./helpers.js";

const WORK = "work@example.com";
const SCRIPT_ID = "script-1";

type ToolResult = { result: { isError?: boolean; content: { text: string }[] } };

async function rpc(method: string, params: unknown): Promise<unknown> {
	const request = new Request("https://gmux.test/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const response = await mcp.fetch(request as Parameters<typeof mcp.fetch>[0], testEnv as Env);
	expect(response.status).toBe(200);
	return readMcpJson(response);
}

async function call(name: string, args: Record<string, unknown>) {
	const { result } = (await rpc("tools/call", { name, arguments: args })) as ToolResult;
	return { isError: result.isError, text: result.content.map((part) => part.text).join("\n") };
}

let hosts: string[];

beforeEach(async () => {
	await seedGoogleClient();
	await seedAccount(WORK, "1//ok-refresh", [...REQUIRED_SCOPES]);
	hosts = [];
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		hosts.push(url.hostname);
		if (url.hostname === "oauth2.googleapis.com") {
			return Response.json({ access_token: "ya29.secret-access-token", scope: REQUIRED_SCOPES.join(" ") });
		}
		// Drive, for the two script tools that go through it: a list with one script project, or that one file
		// (as it stands when read, and trashed in the answer to the change).
		const file = { id: SCRIPT_ID, name: "Reports", mimeType: "application/vnd.google-apps.script", trashed: false };
		if (url.pathname.endsWith(`/files/${SCRIPT_ID}`)) return Response.json({ ...file, trashed: method !== "GET" });
		return Response.json({ files: [file] });
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

const CHAT_HOST = "chat.googleapis.com";
const SCRIPT_HOST = "script.googleapis.com";
const NOT_CHAT = `${WORK} isn't connected for Google Chat.`;
const NOT_SCRIPT = `${WORK} isn't connected for Apps Script. Reconnect it from the gmux admin page and leave the Apps Script boxes ticked.`;

const CHAT_TOOLS: [string, Record<string, unknown>][] = [
	["chat_list_spaces", {}],
	["chat_list_members", { account: WORK, space: "spaces/AAAA" }],
	["chat_get_messages", { account: WORK, space: "spaces/AAAA" }],
	["chat_get_message", { account: WORK, message: "spaces/AAAA/messages/m1" }],
	["chat_search_messages", { query: "budget" }],
	["chat_download_attachment", { account: WORK, message: "spaces/AAAA/messages/m1" }],
];

const SCRIPT_API_TOOLS: [string, Record<string, unknown>][] = [
	["script_get_project", { account: WORK, script_id: SCRIPT_ID }],
	["script_get_content", { account: WORK, script_id: SCRIPT_ID }],
	["script_list_versions", { account: WORK, script_id: SCRIPT_ID }],
	["script_get_version", { account: WORK, script_id: SCRIPT_ID, version_number: 1 }],
	["script_list_deployments", { account: WORK, script_id: SCRIPT_ID }],
	["script_get_deployment", { account: WORK, script_id: SCRIPT_ID, deployment_id: "dep-1" }],
	["script_list_processes", { account: WORK, script_id: SCRIPT_ID }],
	["script_get_metrics", { account: WORK, script_id: SCRIPT_ID }],
	["script_create_project", { account: WORK, title: "Reports" }],
	["script_create_version", { account: WORK, script_id: SCRIPT_ID }],
];

// Switched off for everyone (GMX-32, GMX-33): they refuse before looking at any grant.
const SWITCHED_OFF: [string, Record<string, unknown>][] = [
	["chat_post_message", { account: WORK, space: "spaces/AAAA", text: "Hello" }],
	["chat_add_reaction", { account: WORK, message: "spaces/AAAA/messages/m1", emoji: "+" }],
	[
		"script_update_content",
		{ account: WORK, script_id: SCRIPT_ID, files: [{ name: "Code", type: "SERVER_JS", source: "" }] },
	],
	["script_run_function", { account: WORK, script_id: SCRIPT_ID, function_name: "run" }],
	["script_create_deployment", { account: WORK, script_id: SCRIPT_ID, description: "Live" }],
	["script_update_deployment", { account: WORK, script_id: SCRIPT_ID, deployment_id: "dep-1", description: "Live" }],
	["script_delete_deployment", { account: WORK, script_id: SCRIPT_ID, deployment_id: "dep-1" }],
];

const DRIVE_BACKED: [string, Record<string, unknown>][] = [
	["script_list_projects", { account: WORK }],
	["script_trash_project", { account: WORK, script_id: SCRIPT_ID }],
];

describe("a grant of exactly the required scopes", () => {
	it("is covered tool by tool: every chat_ and script_ tool is in one of the tables below", async () => {
		// GMX-20: the list a client sees leaves out what is switched off everywhere; this is every tool there is.
		const listed = { result: { tools: await everyTool() } };
		const optional = listed.result.tools.map((tool) => tool.name).filter((name) => /^(chat|script)_/.test(name));
		const covered = [...CHAT_TOOLS, ...SCRIPT_API_TOOLS, ...SWITCHED_OFF, ...DRIVE_BACKED].map(([name]) => name);
		expect([...optional].sort()).toEqual([...covered, "script_generate_trigger_code"].sort());
	});

	it.each(CHAT_TOOLS)(
		"%s refuses with the Chat reconnect sentence, and asks the Chat API nothing",
		async (name, args) => {
			const { text, isError } = await call(name, args);
			expect(isError).toBe(true);
			expect(text).toContain(NOT_CHAT);
			expect(text).toContain("leave the Chat boxes ticked");
			expect(hosts).not.toContain(CHAT_HOST);
			expect(text).not.toContain("ya29.secret-access-token");
		},
	);

	it.each(SCRIPT_API_TOOLS)(
		"%s refuses with the Apps Script reconnect sentence, and asks the Script API nothing",
		async (name, args) => {
			const { text, isError } = await call(name, args);
			expect(isError).toBe(true);
			expect(text).toContain(NOT_SCRIPT);
			expect(hosts).not.toContain(SCRIPT_HOST);
			expect(hosts.filter((host) => host !== "oauth2.googleapis.com")).toEqual([]);
			expect(text).not.toContain("ya29.secret-access-token");
		},
	);

	it.each(SWITCHED_OFF)("%s stays switched off, and makes no request at all", async (name, args) => {
		const { text, isError } = await call(name, args);
		expect(isError).toBe(true);
		// GMX-20: the fixed first line of a switch refusal; it used to begin "Not sent", "Not run" and so on.
		expect(text.split("\n")[0]).toMatch(
			/^"(Chat: send|Apps Script: run|Apps Script: deploy|Apps Script: edit code)" is switched off for work@example\.com\.$/,
		);
		expect(hosts).toEqual([]);
	});

	it.each(DRIVE_BACKED)("%s still works: it goes through Drive, which the grant covers", async (name, args) => {
		const { text, isError } = await call(name, args);
		expect(isError, text).toBeUndefined();
		expect(text).not.toContain("isn't connected for");
		expect(hosts).toContain("www.googleapis.com");
		expect(hosts).not.toContain(SCRIPT_HOST);
	});

	it("script_generate_trigger_code asks Google nothing and still answers", async () => {
		const { isError } = await call("script_generate_trigger_code", {
			trigger_type: "time_daily",
			function_name: "run",
		});
		expect(isError).toBeUndefined();
		expect(hosts).toEqual([]);
	});
});
