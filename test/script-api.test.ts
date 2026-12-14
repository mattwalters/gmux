/// <reference types="vite/client" />
// The Apps Script guard (src/script-api.ts): which requests it builds, which
// it refuses, that a run, a deployment write and an edit are reachable only
// through their own capability-checking functions, and that all three
// capabilities ship off and stay off whatever a caller hands in.
// test/script.test.ts covers the tools and the layer above it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS, withSwitch } from "../src/capabilities.js";
import {
	buildScriptDeployRequest,
	buildScriptEditRequest,
	buildScriptRequest,
	buildScriptRunRequest,
	CONTENT_MAX_BYTES,
	CONTENT_MAX_FILES,
	contentProblem,
	isDeploymentId,
	isFunctionName,
	isScriptCapability,
	isScriptId,
	isVersionNumber,
	RUN_PARAMETERS_MAX_BYTES,
	type ScriptDeployRequest,
	type ScriptEditRequest,
	type ScriptEndpoint,
	ScriptGuardError,
	type ScriptRequest,
	type ScriptRunRequest,
	ScriptSwitchedOffError,
	scriptCapability,
	scriptCapabilityForTests,
	scriptDeployFetch,
	scriptEditFetch,
	scriptFetch,
	scriptRunFetch,
} from "../src/script-api.js";
import { resetKv, saveSwitches, staysOff, testEnv, writeDefaultSwitches } from "./helpers.js";

const HOST = "https://script.googleapis.com";
const ID = "1AbC_dEf-123";
const DEP = "AKfycbx_Dep-1";
const MANIFEST = { name: "appsscript", type: "JSON", source: "{}" } as const;
const CODE = { name: "Code", type: "SERVER_JS", source: "function a() {}" } as const;

// The one way a test opens a door: a capability from the guard's own test-only mint.
const RUN_CAP = scriptCapabilityForTests("run");
const DEPLOY_CAP = scriptCapabilityForTests("deploy");
const EDIT_CAP = scriptCapabilityForTests("edit");

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

/** The request is refused by the guard and never reaches fetch. */
async function refused(request: unknown): Promise<void> {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildScriptRequest("token", request as ScriptRequest)).toThrow(ScriptGuardError);
	await expect(scriptFetch("token", request as ScriptRequest)).rejects.toThrow(ScriptGuardError);
	expect(fetchSpy).not.toHaveBeenCalled();
	fetchSpy.mockRestore();
}

const RUN: ScriptRunRequest = { target: DEP, function: "sendReport", parameters: ["a", 2], devMode: false };
const CREATE: ScriptDeployRequest = { action: "create", scriptId: ID, config: { versionNumber: 3, description: "d" } };
const UPDATE: ScriptDeployRequest = {
	action: "update",
	scriptId: ID,
	deploymentId: DEP,
	config: { versionNumber: 4, description: "d2", manifestFileName: "appsscript" },
};
const DELETE: ScriptDeployRequest = { action: "delete", scriptId: ID, deploymentId: DEP };
const WRITE: ScriptEditRequest = { action: "updateContent", scriptId: ID, files: [MANIFEST, CODE] };
const BIND: ScriptEditRequest = { action: "createBound", title: "Bound", parentId: "doc_1" };

// Each gated door: its capability, its builder and fetch, and requests it builds when handed that capability.
const DOORS = [
	{
		which: "run",
		own: RUN_CAP as unknown,
		build: (capability: unknown, request: unknown) =>
			buildScriptRunRequest("t", capability as typeof RUN_CAP, request as ScriptRunRequest),
		send: (capability: unknown, request: unknown) =>
			scriptRunFetch("t", capability as typeof RUN_CAP, request as ScriptRunRequest),
		requests: [RUN, { ...RUN, devMode: true }] as unknown[],
	},
	{
		which: "deploy",
		own: DEPLOY_CAP as unknown,
		build: (capability: unknown, request: unknown) =>
			buildScriptDeployRequest("t", capability as typeof DEPLOY_CAP, request as ScriptDeployRequest),
		send: (capability: unknown, request: unknown) =>
			scriptDeployFetch("t", capability as typeof DEPLOY_CAP, request as ScriptDeployRequest),
		requests: [CREATE, UPDATE, DELETE] as unknown[],
	},
	{
		which: "edit",
		own: EDIT_CAP as unknown,
		build: (capability: unknown, request: unknown) =>
			buildScriptEditRequest("t", capability as typeof EDIT_CAP, request as ScriptEditRequest),
		send: (capability: unknown, request: unknown) =>
			scriptEditFetch("t", capability as typeof EDIT_CAP, request as ScriptEditRequest),
		requests: [WRITE, BIND] as unknown[],
	},
] as const;

describe("the three switches", () => {
	// GMX-20: the three compile-time constants are gone. Each switch is the account's own, stored, and off
	// unless its owner saved it on.
	it("ship off, so no capability is handed out: with no switches saved, and with the defaults", async () => {
		for (const which of ["run", "deploy", "edit"] as const) {
			expect(await scriptCapability(testEnv, "work@example.com", which), which).toBeNull();
		}
		await writeDefaultSwitches(testEnv.GMUX_KV, "work@example.com");
		for (const which of ["run", "deploy", "edit"] as const) {
			expect(await scriptCapability(testEnv, "work@example.com", which), which).toBeNull();
		}
	});

	it("hand out one capability for one account when its owner switches that one on, and nothing else", async () => {
		await saveSwitches(testEnv.GMUX_KV, "work@example.com", withSwitch(DEFAULTS, "script-run", true));
		expect(isScriptCapability(await scriptCapability(testEnv, "work@example.com", "run"), "run")).toBe(true);
		expect(await scriptCapability(testEnv, "work@example.com", "deploy")).toBeNull();
		expect(await scriptCapability(testEnv, "work@example.com", "edit")).toBeNull();
		expect(await scriptCapability(testEnv, "home@example.com", "run")).toBeNull();
		// A name that isn't one of the three opens nothing, and nor does a record this gmux didn't write.
		expect(await scriptCapability(testEnv, "work@example.com", "constructor" as "run")).toBeNull();
		// GMX-20 review: each switch has a key of its own, and nothing but that key holding this gmux's own "on" opens it.
		expect(
			await staysOff(
				"work@example.com",
				"script-run",
				async () => (await scriptCapability(testEnv, "work@example.com", "run")) !== null,
			),
		).toEqual([]);
	});

	it.each(DOORS)("$which: opens to nothing but a capability the guard made for it", async (door) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const others = DOORS.filter((other) => other !== door).map((other) => other.own);
		const notIt: unknown[] = [
			await scriptCapability(testEnv, "work@example.com", door.which),
			null,
			undefined,
			true,
			false,
			1,
			"true",
			{},
			[],
			// A look-alike, a copy of the real one, and each other door's capability.
			{ capability: `script-${door.which}` },
			Object.freeze({ capability: `script-${door.which}` }),
			{ ...(door.own as object) },
			...others,
		];
		for (const capability of notIt) {
			expect(isScriptCapability(capability, door.which)).toBe(false);
			// Nothing is validated either: a request that makes no sense gets the same answer.
			for (const request of [...door.requests, {}, null, { scriptId: "../x", target: "../x" }]) {
				expect(() => door.build(capability, request)).toThrow(ScriptSwitchedOffError);
				await expect(door.send(capability, request)).rejects.toThrow(ScriptSwitchedOffError);
			}
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each(DOORS)("$which: opens to its own", (door) => {
		expect(isScriptCapability(door.own, door.which)).toBe(true);
		for (const request of door.requests) expect(door.build(door.own, request).url.origin).toBe(HOST);
		// Frozen: it can't be turned into another door's.
		expect(Object.isFrozen(door.own)).toBe(true);
	});
});

describe("what scriptFetch builds", () => {
	const ALLOWED: { request: ScriptRequest; url: string }[] = [
		{
			request: { method: "POST", endpoint: { kind: "projects" }, body: { title: "T" } },
			url: `${HOST}/v1/projects`,
		},
		{ request: { method: "GET", endpoint: { kind: "project", scriptId: ID } }, url: `${HOST}/v1/projects/${ID}` },
		{
			request: { method: "GET", endpoint: { kind: "content", scriptId: ID } },
			url: `${HOST}/v1/projects/${ID}/content`,
		},
		{
			request: { method: "GET", endpoint: { kind: "metrics", scriptId: ID } },
			url: `${HOST}/v1/projects/${ID}/metrics`,
		},
		{
			request: { method: "GET", endpoint: { kind: "versions", scriptId: ID } },
			url: `${HOST}/v1/projects/${ID}/versions`,
		},
		{
			request: { method: "POST", endpoint: { kind: "versions", scriptId: ID }, body: {} },
			url: `${HOST}/v1/projects/${ID}/versions`,
		},
		{
			request: { method: "GET", endpoint: { kind: "version", scriptId: ID, versionNumber: 7 } },
			url: `${HOST}/v1/projects/${ID}/versions/7`,
		},
		{
			request: { method: "GET", endpoint: { kind: "deployments", scriptId: ID } },
			url: `${HOST}/v1/projects/${ID}/deployments`,
		},
		{
			request: { method: "GET", endpoint: { kind: "deployment", scriptId: ID, deploymentId: DEP } },
			url: `${HOST}/v1/projects/${ID}/deployments/${DEP}`,
		},
		{ request: { method: "GET", endpoint: { kind: "processes" } }, url: `${HOST}/v1/processes` },
		{
			request: { method: "GET", endpoint: { kind: "scriptProcesses", scriptId: ID } },
			url: `${HOST}/v1/processes:listScriptProcesses?scriptId=${ID}`,
		},
	];

	it.each(ALLOWED)("$request.method $request.endpoint.kind", async ({ request, url }) => {
		const built = buildScriptRequest("ya29.token", request);
		expect(String(built.url)).toBe(url);
		expect(built.init.method).toBe(request.method);
		expect(new Headers(built.init.headers).get("Authorization")).toBe("Bearer ya29.token");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await scriptFetch("ya29.token", request);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(String(fetchSpy.mock.calls[0][0])).toBe(url);
	});

	it("allows exactly those method and path pairs, and nothing else", async () => {
		const endpoints: ScriptEndpoint[] = [
			{ kind: "projects" },
			{ kind: "project", scriptId: ID },
			{ kind: "content", scriptId: ID },
			{ kind: "metrics", scriptId: ID },
			{ kind: "versions", scriptId: ID },
			{ kind: "version", scriptId: ID, versionNumber: 1 },
			{ kind: "deployments", scriptId: ID },
			{ kind: "deployment", scriptId: ID, deploymentId: DEP },
			{ kind: "processes" },
			{ kind: "scriptProcesses", scriptId: ID },
		];
		const allowed = new Set(ALLOWED.map(({ request }) => `${request.method} ${request.endpoint.kind}`));
		expect(allowed.size).toBe(11);
		for (const endpoint of endpoints) {
			for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "get"]) {
				if (allowed.has(`${method} ${endpoint.kind}`)) continue;
				await refused({ method, endpoint });
				await refused({ method, endpoint, body: { title: "T" } });
				await refused({ method, endpoint, body: { files: [MANIFEST, CODE] } });
				// A capability smuggled into the request opens nothing either: this door takes none.
				await refused({ method, endpoint, capability: EDIT_CAP, body: { files: [MANIFEST, CODE] } });
			}
		}
	});

	it("sends a body as JSON, and only where one belongs", async () => {
		const { init } = buildScriptRequest("t", {
			method: "POST",
			endpoint: { kind: "projects" },
			body: { title: "My script" },
		});
		expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
		expect(JSON.parse(init.body as string)).toEqual({ title: "My script" });
		expect(buildScriptRequest("t", { method: "GET", endpoint: { kind: "project", scriptId: ID } }).init.body).toBe(
			undefined,
		);
		await refused({ method: "GET", endpoint: { kind: "project", scriptId: ID }, body: { title: "T" } });
		await refused({ method: "POST", endpoint: { kind: "projects" } });
		await refused({ method: "POST", endpoint: { kind: "versions", scriptId: ID }, body: "x" });
		await refused({ method: "POST", endpoint: { kind: "versions", scriptId: ID }, body: [] });
	});
});

describe("ids and version numbers", () => {
	const HOSTILE = [
		"",
		".",
		"..",
		"../x",
		"a/b",
		"a\\b",
		"a%2Fb",
		"a%2fb",
		"%2e%2e",
		"a?b",
		"a#b",
		"a:run",
		"a b",
		"a\nb",
		["a", String.fromCharCode(0), "b"].join(""),
		["caf", String.fromCharCode(0xe9)].join(""),
		"a;b",
		"a@b",
		"x".repeat(201),
	];

	it.each(HOSTILE)("refuses %j as a script id or a deployment id", async (id) => {
		expect(isScriptId(id)).toBe(false);
		expect(isDeploymentId(id)).toBe(false);
		for (const kind of ["project", "content", "metrics", "versions", "deployments", "scriptProcesses"] as const) {
			await refused({ method: "GET", endpoint: { kind, scriptId: id } });
		}
		await refused({ method: "GET", endpoint: { kind: "version", scriptId: id, versionNumber: 1 } });
		await refused({ method: "GET", endpoint: { kind: "deployment", scriptId: id, deploymentId: DEP } });
		await refused({ method: "GET", endpoint: { kind: "deployment", scriptId: ID, deploymentId: id } });
		// Handed its capability, each gated door still refuses a hostile id.
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const run: ScriptRunRequest = { target: id, function: "f", devMode: false };
		expect(() => buildScriptRunRequest("t", RUN_CAP, run)).toThrow(ScriptGuardError);
		for (const request of [
			{ action: "create", scriptId: id, config: { versionNumber: 1 } },
			{ action: "update", scriptId: id, deploymentId: DEP, config: {} },
			{ action: "update", scriptId: ID, deploymentId: id, config: {} },
			{ action: "delete", scriptId: id, deploymentId: DEP },
			{ action: "delete", scriptId: ID, deploymentId: id },
		] as ScriptDeployRequest[]) {
			expect(() => buildScriptDeployRequest("t", DEPLOY_CAP, request)).toThrow(ScriptGuardError);
		}
		for (const request of [
			{ action: "updateContent", scriptId: id, files: [MANIFEST, CODE] },
			{ action: "createBound", title: "T", parentId: id },
		] as ScriptEditRequest[]) {
			expect(() => buildScriptEditRequest("t", EDIT_CAP, request)).toThrow(ScriptGuardError);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("refuses a non-string id", async () => {
		for (const id of [undefined, null, 7, {}, ["a"]]) {
			expect(isScriptId(id as unknown as string)).toBe(false);
			await refused({ method: "GET", endpoint: { kind: "project", scriptId: id } });
		}
	});

	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "1", "1/..", null, undefined])(
		"refuses %j as a version number",
		async (versionNumber) => {
			expect(isVersionNumber(versionNumber)).toBe(false);
			await refused({ method: "GET", endpoint: { kind: "version", scriptId: ID, versionNumber } });
			expect(() =>
				buildScriptDeployRequest("t", DEPLOY_CAP, {
					action: "create",
					scriptId: ID,
					config: { versionNumber: versionNumber as number },
				}),
			).toThrow(ScriptGuardError);
		},
	);

	it("takes the ids and numbers Google writes", () => {
		expect(isScriptId("1x7mzZ2Yb_9kQ-abcDEF0123456789abcDEF0123456789abcDEF012345")).toBe(true);
		expect(isDeploymentId("AKfycbwE9_x-1")).toBe(true);
		expect(isVersionNumber(1)).toBe(true);
		expect(isVersionNumber(2_147_483_647)).toBe(true);
	});

	it.each(["", "a b", "a()", "a;b", "1a", "a.", ".a", "a..b", "a-b", "a/b", "x".repeat(201)])(
		"refuses %j as a function name",
		(name) => {
			expect(isFunctionName(name)).toBe(false);
			expect(() => buildScriptRunRequest("t", RUN_CAP, { target: DEP, function: name, devMode: false })).toThrow(
				ScriptGuardError,
			);
		},
	);

	it("takes a function's name, or a library's", () => {
		for (const name of ["run", "_private", "$x", "sendReport2", "Lib.fn"]) expect(isFunctionName(name)).toBe(true);
	});
});

describe("the query", () => {
	it("carries only the names each read allows", async () => {
		const versions = buildScriptRequest("t", {
			method: "GET",
			endpoint: { kind: "versions", scriptId: ID },
			query: new URLSearchParams({ pageSize: "50", pageToken: "tok" }),
		});
		expect(versions.url.search).toBe("?pageSize=50&pageToken=tok");
		const content = buildScriptRequest("t", {
			method: "GET",
			endpoint: { kind: "content", scriptId: ID },
			query: new URLSearchParams({ versionNumber: "3" }),
		});
		expect(content.url.search).toBe("?versionNumber=3");
		const metrics = buildScriptRequest("t", {
			method: "GET",
			endpoint: { kind: "metrics", scriptId: ID },
			query: new URLSearchParams({ metricsGranularity: "WEEKLY", "metricsFilter.deploymentId": DEP }),
		});
		expect(metrics.url.searchParams.get("metricsFilter.deploymentId")).toBe(DEP);

		await refused({
			method: "GET",
			endpoint: { kind: "versions", scriptId: ID },
			query: new URLSearchParams({ fields: "*" }),
		});
		await refused({
			method: "GET",
			endpoint: { kind: "project", scriptId: ID },
			query: new URLSearchParams({ pageSize: "1" }),
		});
		await refused({
			method: "GET",
			endpoint: { kind: "version", scriptId: ID, versionNumber: 1 },
			query: new URLSearchParams({ pageSize: "1" }),
		});
		await refused({
			method: "GET",
			endpoint: { kind: "content", scriptId: ID },
			query: new URLSearchParams({ versionNumber: "0" }),
		});
		await refused({
			method: "GET",
			endpoint: { kind: "content", scriptId: ID },
			query: new URLSearchParams({ versionNumber: "1&x=1" }),
		});
		await refused({
			method: "GET",
			endpoint: { kind: "metrics", scriptId: ID },
			query: new URLSearchParams({ "metricsFilter.deploymentId": "a/b" }),
		});
	});

	it("keeps the two process lists' filters apart, and repeats a filter given twice", async () => {
		const query = new URLSearchParams({ pageSize: "10", "userProcessFilter.functionName": "run" });
		query.append("userProcessFilter.statuses", "FAILED");
		query.append("userProcessFilter.statuses", "TIMED_OUT");
		const mine = buildScriptRequest("t", { method: "GET", endpoint: { kind: "processes" }, query });
		expect(mine.url.pathname).toBe("/v1/processes");
		expect(mine.url.searchParams.getAll("userProcessFilter.statuses")).toEqual(["FAILED", "TIMED_OUT"]);

		const ofScript = buildScriptRequest("t", {
			method: "GET",
			endpoint: { kind: "scriptProcesses", scriptId: ID },
			query: new URLSearchParams({ "scriptProcessFilter.types": "TIME_DRIVEN" }),
		});
		expect(ofScript.url.pathname).toBe("/v1/processes:listScriptProcesses");
		expect(ofScript.url.searchParams.get("scriptId")).toBe(ID);
		expect(ofScript.url.searchParams.get("scriptProcessFilter.types")).toBe("TIME_DRIVEN");

		await refused({
			method: "GET",
			endpoint: { kind: "processes" },
			query: new URLSearchParams({ "scriptProcessFilter.types": "TRIGGER" }),
		});
		await refused({
			method: "GET",
			endpoint: { kind: "scriptProcesses", scriptId: ID },
			query: new URLSearchParams({ "userProcessFilter.scriptId": ID }),
		});
		// The script a script-scoped list is about is the endpoint's, never a second one in the query.
		await refused({
			method: "GET",
			endpoint: { kind: "scriptProcesses", scriptId: ID },
			query: new URLSearchParams({ scriptId: "other" }),
		});
		await refused({
			method: "GET",
			endpoint: { kind: "processes" },
			query: new URLSearchParams({ "userProcessFilter.scriptId": "a/../b" }),
		});
	});

	it("is never taken on a write", async () => {
		await refused({
			method: "POST",
			endpoint: { kind: "projects" },
			body: { title: "T" },
			query: new URLSearchParams({ pageSize: "1" }),
		});
		await refused({
			method: "POST",
			endpoint: { kind: "versions", scriptId: ID },
			body: {},
			query: new URLSearchParams(),
		});
	});
});

describe("bodies", () => {
	it("a new standalone project carries a title and nothing else: no parent, no files", async () => {
		const projects = { kind: "projects" } as const;
		await refused({ method: "POST", endpoint: projects, body: {} });
		await refused({ method: "POST", endpoint: projects, body: { title: "" } });
		await refused({ method: "POST", endpoint: projects, body: { title: 7 } });
		await refused({ method: "POST", endpoint: projects, body: { title: "T", scriptId: ID } });
		await refused({ method: "POST", endpoint: projects, body: { title: "T", files: [] } });
		// Binding to a document is an edit: not through this door.
		await refused({ method: "POST", endpoint: projects, body: { title: "T", parentId: "doc_1" } });
	});

	it("a new version carries a description, nothing else", async () => {
		const versions = { kind: "versions", scriptId: ID } as const;
		const { init } = buildScriptRequest("t", { method: "POST", endpoint: versions, body: { description: "v" } });
		expect(JSON.parse(init.body as string)).toEqual({ description: "v" });
		await refused({ method: "POST", endpoint: versions, body: { versionNumber: 3 } });
		await refused({ method: "POST", endpoint: versions, body: { description: 3 } });
	});

	it("lets a script file and an HTML file share a name", () => {
		expect(contentProblem([MANIFEST, CODE, { name: "Code", type: "HTML", source: "<b>x</b>" }])).toBeUndefined();
	});
});

describe("a run", () => {
	it("is not something scriptFetch builds", async () => {
		await refused({ method: "POST", endpoint: { kind: "run", scriptId: ID }, body: { function: "f" } });
		await refused({ method: "POST", endpoint: { kind: "scripts", scriptId: ID } });
		await refused({ method: "POST", endpoint: { kind: "project", scriptId: `${ID}:run` } });
		await refused({ method: "POST", endpoint: { kind: "__proto__" } });
		await refused({ method: "POST", endpoint: { kind: "constructor" } });
		await refused({ method: "POST", endpoint: null });
	});

	it("goes to the run path of its target, with the function, its parameters and devMode", async () => {
		const { url, init } = buildScriptRunRequest("ya29.token", RUN_CAP, RUN);
		expect(String(url)).toBe(`${HOST}/v1/scripts/${DEP}:run`);
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body as string)).toEqual({ function: "sendReport", parameters: ["a", 2], devMode: false });
		expect(new Headers(init.headers).get("Authorization")).toBe("Bearer ya29.token");

		const bare = buildScriptRunRequest("t", RUN_CAP, { target: DEP, function: "f", devMode: true, parameters: [] });
		expect(JSON.parse(bare.init.body as string)).toEqual({ function: "f", devMode: true });

		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await scriptRunFetch("t", RUN_CAP, RUN);
		expect(String(fetchSpy.mock.calls[0][0])).toBe(`${HOST}/v1/scripts/${DEP}:run`);
	});

	it("carries nothing else", () => {
		const build = (request: unknown) => () => buildScriptRunRequest("t", RUN_CAP, request as ScriptRunRequest);
		expect(build({ ...RUN, sessionState: "x" })).toThrow(ScriptGuardError);
		expect(build({ ...RUN, devMode: "yes" })).toThrow(ScriptGuardError);
		expect(build({ ...RUN, parameters: "a" })).toThrow(ScriptGuardError);
		expect(build({ ...RUN, parameters: ["x".repeat(RUN_PARAMETERS_MAX_BYTES)] })).toThrow(ScriptGuardError);
		expect(build({ target: DEP, function: "f" })).toThrow(ScriptGuardError);
	});
});

describe("a deployment write", () => {
	it("is not something scriptFetch builds", async () => {
		await refused({ method: "POST", endpoint: { kind: "deployments", scriptId: ID }, body: { versionNumber: 1 } });
		await refused({ method: "PUT", endpoint: { kind: "deployment", scriptId: ID, deploymentId: DEP }, body: {} });
		await refused({ method: "DELETE", endpoint: { kind: "deployment", scriptId: ID, deploymentId: DEP } });
		await refused({ method: "PATCH", endpoint: { kind: "deployment", scriptId: ID, deploymentId: DEP } });
		await refused({ method: "DELETE", endpoint: { kind: "project", scriptId: ID } });
	});

	it("creates with the config as the body, the script's id in it", () => {
		const { url, init } = buildScriptDeployRequest("t", DEPLOY_CAP, CREATE);
		expect(String(url)).toBe(`${HOST}/v1/projects/${ID}/deployments`);
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body as string)).toEqual({ scriptId: ID, versionNumber: 3, description: "d" });
	});

	it("updates with the config wrapped in deploymentConfig", () => {
		const { url, init } = buildScriptDeployRequest("t", DEPLOY_CAP, UPDATE);
		expect(String(url)).toBe(`${HOST}/v1/projects/${ID}/deployments/${DEP}`);
		expect(init.method).toBe("PUT");
		expect(JSON.parse(init.body as string)).toEqual({
			deploymentConfig: { scriptId: ID, versionNumber: 4, description: "d2", manifestFileName: "appsscript" },
		});
	});

	it("deletes with no body", async () => {
		const { url, init } = buildScriptDeployRequest("t", DEPLOY_CAP, DELETE);
		expect(String(url)).toBe(`${HOST}/v1/projects/${ID}/deployments/${DEP}`);
		expect(init.method).toBe("DELETE");
		expect(init.body).toBeUndefined();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await scriptDeployFetch("t", DEPLOY_CAP, DELETE);
		expect(fetchSpy.mock.calls[0][1]?.method).toBe("DELETE");
	});

	it("carries nothing else", () => {
		const build = (request: unknown) => () => buildScriptDeployRequest("t", DEPLOY_CAP, request as ScriptDeployRequest);
		expect(build({ ...CREATE, config: { description: "no version" } })).toThrow(ScriptGuardError);
		expect(build({ ...CREATE, config: { versionNumber: 1, scriptId: "other" } })).toThrow(ScriptGuardError);
		expect(build({ ...CREATE, config: { versionNumber: 1, entryPoints: [] } })).toThrow(ScriptGuardError);
		expect(build({ ...CREATE, deploymentId: DEP })).toThrow(ScriptGuardError);
		expect(build({ ...UPDATE, config: { manifestFileName: "../x" } })).toThrow(ScriptGuardError);
		expect(build({ ...UPDATE, config: { description: 7 } })).toThrow(ScriptGuardError);
		expect(build({ ...UPDATE, config: null })).toThrow(ScriptGuardError);
		expect(build({ ...DELETE, config: {} })).toThrow(ScriptGuardError);
		expect(build({ action: "undeploy", scriptId: ID, deploymentId: DEP })).toThrow(ScriptGuardError);
	});
});

describe("an edit", () => {
	const build = (request: unknown) => () => buildScriptEditRequest("t", EDIT_CAP, request as ScriptEditRequest);

	it("is not something scriptFetch builds", async () => {
		const content = { kind: "content", scriptId: ID } as const;
		await refused({ method: "PUT", endpoint: content, body: { files: [MANIFEST, CODE] } });
		await refused({ method: "PUT", endpoint: content });
		await refused({ method: "POST", endpoint: content, body: { files: [MANIFEST, CODE] } });
		await refused({ method: "PATCH", endpoint: content, body: { files: [MANIFEST, CODE] } });
		await refused({ method: "PUT", endpoint: { kind: "project", scriptId: ID }, body: { files: [MANIFEST] } });
	});

	it("writes a project's whole content as files of name, type and source", async () => {
		const { url, init } = buildScriptEditRequest("ya29.token", EDIT_CAP, WRITE);
		expect(String(url)).toBe(`${HOST}/v1/projects/${ID}/content`);
		expect(init.method).toBe("PUT");
		expect(JSON.parse(init.body as string)).toEqual({ files: [MANIFEST, CODE] });
		expect(new Headers(init.headers).get("Authorization")).toBe("Bearer ya29.token");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await scriptEditFetch("t", EDIT_CAP, WRITE);
		expect(String(fetchSpy.mock.calls[0][0])).toBe(`${HOST}/v1/projects/${ID}/content`);
		expect(fetchSpy.mock.calls[0][1]?.method).toBe("PUT");
	});

	it("creates a project bound to a document", () => {
		const { url, init } = buildScriptEditRequest("t", EDIT_CAP, BIND);
		expect(String(url)).toBe(`${HOST}/v1/projects`);
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body as string)).toEqual({ title: "Bound", parentId: "doc_1" });
		expect(build({ ...BIND, title: "" })).toThrow(ScriptGuardError);
		expect(build({ action: "createBound", title: "T" })).toThrow(ScriptGuardError);
		expect(build({ ...BIND, files: [MANIFEST] })).toThrow(ScriptGuardError);
		expect(build({ ...BIND, scriptId: ID })).toThrow(ScriptGuardError);
	});

	it("carries nothing but well-formed files", () => {
		const bad: unknown[] = [
			[],
			"x",
			[MANIFEST, { ...CODE, functionSet: {} }],
			[MANIFEST, { ...CODE, lastModifyUser: { email: "a@example.com" } }],
			[MANIFEST, { ...CODE, type: "PYTHON" }],
			[MANIFEST, { ...CODE, type: "ENUM_TYPE_UNSPECIFIED" }],
			[MANIFEST, { name: "Code", type: "SERVER_JS" }],
			[MANIFEST, { ...CODE, source: 7 }],
			[MANIFEST, { ...CODE, name: "" }],
			[MANIFEST, "Code"],
			[MANIFEST, null],
			// No manifest, two manifests, a JSON file that isn't the manifest, the same file twice.
			[CODE],
			[MANIFEST, MANIFEST],
			[MANIFEST, { name: "config", type: "JSON", source: "{}" }],
			[MANIFEST, CODE, CODE],
		];
		for (const files of bad) {
			expect(build({ action: "updateContent", scriptId: ID, files }), JSON.stringify(files)).toThrow(ScriptGuardError);
		}
		expect(build({ ...WRITE, title: "T" })).toThrow(ScriptGuardError);
		expect(build({ ...WRITE, parentId: "doc_1" })).toThrow(ScriptGuardError);
		expect(build({ action: "wipe", scriptId: ID })).toThrow(ScriptGuardError);
	});

	it("caps the size and the number of files before any request", () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const big = { name: "Big", type: "SERVER_JS", source: "x".repeat(CONTENT_MAX_BYTES) };
		expect(contentProblem([MANIFEST, big])).toContain("bytes");
		expect(build({ action: "updateContent", scriptId: ID, files: [MANIFEST, big] })).toThrow(ScriptGuardError);
		// Bytes, not characters: a two-byte character counts twice.
		const wide = { name: "Wide", type: "SERVER_JS", source: String.fromCharCode(0xe9).repeat(CONTENT_MAX_BYTES / 2) };
		expect(build({ action: "updateContent", scriptId: ID, files: [MANIFEST, wide] })).toThrow(ScriptGuardError);
		const many = Array.from({ length: CONTENT_MAX_FILES }, (_, i) => ({ name: `F${i}`, type: "HTML", source: "" }));
		expect(contentProblem([MANIFEST, ...many])).toContain(`at most ${CONTENT_MAX_FILES}`);
		expect(contentProblem([MANIFEST, ...many.slice(1)])).toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Every call of `name(` in `text`, as the list of its top-level arguments. */
function callsOf(text: string, name: string): string[][] {
	const calls: string[][] = [];
	const pattern = new RegExp(`(?<![\\w.$])${name}\\(`, "g");
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		// A definition is `function name(`; everything else is a call.
		if (/function\s+$/.test(text.slice(0, match.index))) continue;
		const args: string[] = [];
		let depth = 1;
		let current = "";
		for (let index = match.index + match[0].length; index < text.length; index++) {
			const char = text[index];
			if ("([{".includes(char)) depth++;
			if (")]}".includes(char)) depth--;
			if (depth === 0) break;
			if (char === "," && depth === 1) {
				args.push(current.trim());
				current = "";
			} else current += char;
		}
		if (current.trim()) args.push(current.trim());
		calls.push(args);
	}
	return calls;
}

describe("the source", () => {
	const API_SRC = "../src/script-api.ts";
	const LAYER_SRC = "../src/script.ts";
	const TOOLS_SRC = "../src/script-tools.ts";
	const TRIGGERS_SRC = "../src/script-triggers.ts";
	// GMX-20: these constants no longer exist; the last test of this block holds that no source names one.
	const SWITCHES = ["SCRIPT_RUN_ENABLED", "SCRIPT_DEPLOY_ENABLED", "SCRIPT_EDIT_ENABLED"];
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);
	const code = Object.fromEntries(Object.entries(sources).map(([path, text]) => [path, stripComments(text)]));
	// Apps Script's own spellings only: its API host, its run path, and its one custom list method.
	const needles = ["script.googleapis.com", "/v1/scripts", "processes:listscriptprocesses"];
	const shapes = [/scripts\/[^\s"'`]*:run/];
	const spelled = (text: string) =>
		needles.some((needle) => text.toLowerCase().includes(needle)) ||
		shapes.some((shape) => shape.test(text.toLowerCase()));

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		for (const path of [API_SRC, LAYER_SRC, TOOLS_SRC, TRIGGERS_SRC]) expect(Object.keys(sources)).toContain(path);
	});

	it("spells no Apps Script API host and no run path outside src/script-api.ts", () => {
		for (const [path, text] of others) expect(spelled(text), `${path} spells an Apps Script API path`).toBe(false);
	});

	it("would catch one spelled in another file", () => {
		const hole = [String.fromCharCode(36), "{id}"].join("");
		expect(spelled(["https://script", "googleapis", "com/v1"].join("."))).toBe(true);
		expect(spelled(`/v1/scripts/${hole}:run`)).toBe(true);
		expect(spelled(`scripts/${hole}:run`)).toBe(true);
		expect(spelled("/v1/processes:listScriptProcesses")).toBe(true);
		// The settings page, the editor link and a scope are not API paths.
		expect(spelled("https://script.google.com/home/usersettings")).toBe(false);
		expect(spelled("https://www.googleapis.com/auth/script.projects")).toBe(false);
	});

	it("calls fetch on Apps Script in one place only", () => {
		const api = sources[API_SRC] ?? "";
		expect(api.match(/\bfetch\(/g)).toHaveLength(1);
		for (const path of [LAYER_SRC, TOOLS_SRC, TRIGGERS_SRC]) expect(sources[path], path).not.toMatch(/\bfetch\(/);
	});

	// GMX-20: was "declares each switch once, off". The constants are gone, so this holds that none comes back.
	it("names one host, and declares no switch constant at all", () => {
		const api = sources[API_SRC] ?? "";
		expect(api).toContain('const ORIGIN = "https://script.googleapis.com";');
		expect(api.match(/https?:\/\//g)).toHaveLength(1);
		for (const name of SWITCHES) {
			for (const [path, text] of Object.entries(code)) expect(text, path).not.toContain(name);
		}
		expect(api).not.toMatch(/_ENABLED\b/);
		expect(api).not.toMatch(/"PATCH"/);
	});

	it("builds a run, a deployment write and an edit only inside their capability-checking functions", () => {
		const api = code[API_SRC];
		// One spelling of the run path, one DELETE and two PUTs (a deployment update, a content write), all in gated builders.
		expect(api.match(/:run`/g)).toHaveLength(1);
		expect(api.match(/"DELETE"/g)).toHaveLength(1);
		expect(api.match(/"PUT"/g)).toHaveLength(2);
		expect(api).toContain('method: "GET" | "POST";');
		const builders = [
			["buildScriptRunRequest", "run", [":run`"]],
			["buildScriptDeployRequest", "deploy", ['"DELETE"', '"PUT", one', '"POST", collection']],
			["buildScriptEditRequest", "edit", ['"PUT", path', "parentId: request.parentId", '"POST", `']],
		] as const;
		const starts = builders.map(([name]) => api.indexOf(`export function ${name}(`));
		expect(starts.every((start) => start > 0)).toBe(true);
		builders.forEach(([name, capability, needlesInside], index) => {
			const end = api.indexOf("\nexport ", starts[index] + 1);
			const body = api.slice(starts[index], end);
			// The capability check is the builder's first statement.
			const first = body.slice(body.indexOf("{\n") + 2).trim();
			expect(
				first.startsWith(
					`if (!isScriptCapability(capability, "${capability}")) throw new ScriptSwitchedOffError("${capability}");`,
				),
				name,
			).toBe(true);
			for (const needle of needlesInside) {
				expect(body, `${name} holds ${needle}`).toContain(needle);
				expect(api.split(needle), `${needle} appears once`).toHaveLength(2);
			}
		});
		// The generic builder's own table has no content write, no deployment write, and takes no parent.
		expect(api).toContain('content: ["GET"],');
		expect(api).toContain('deployments: ["GET"],');
		expect(api).toContain('deployment: ["GET"],');
		expect(api).toContain('onlyKeys(body, ["title"], "a new standalone project");');
	});

	it("hands out a capability only while its switch is on, and from one function", () => {
		const api = code[API_SRC];
		// GMX-20: the switch is the account's stored one, read inside the one function that mints.
		expect(api).toContain("return (await isSwitchedOn(env.GMUX_KV, account, SWITCH[which])) ? mint(which) : null;");
		expect(api).toMatch(
			/const SWITCH = \{ run: "script-run", deploy: "script-deploy", edit: "script-edit" \} as const;/,
		);
		// Two functions mint: the real one above and the test-only one. Nothing else adds to the set.
		expect(api.match(/\bmint\(/g)).toHaveLength(2);
		expect(api.match(/MINTED\.add\(/g)).toHaveLength(1);
		expect(api.match(/SWITCH\[/g)).toHaveLength(1);
		expect(api.match(/isSwitchedOn\(/g)).toHaveLength(1);
		for (const [path, text] of Object.entries(sources)) {
			const named = text.split("scriptCapabilityForTests").length - 1;
			expect(named, `${path} names the test-only mint`).toBe(path === API_SRC ? 1 : 0);
			// Chat keeps a set of its own under the same name; no Apps Script file but the guard has one.
			if (path !== API_SRC && path.includes("/script")) expect(text, path).not.toContain("MINTED");
		}
		// The real one is called from the tools only, each time for a capability named on the spot.
		for (const [path, text] of Object.entries(code)) {
			const calls = callsOf(text, "scriptCapability");
			expect(calls, `${path} asks for a capability`).toHaveLength(path === TOOLS_SRC ? 6 : 0);
			for (const args of calls) {
				expect(['env, account.email, "run"', 'env, account.email, "deploy"', 'env, account.email, "edit"']).toContain(
					args.join(", "),
				);
			}
			if (path !== API_SRC && path !== TOOLS_SRC) expect(text, path).not.toMatch(/\bscriptCapability\b/);
		}
	});

	// Every gated function: where it is defined, the one file that calls it, how many times, and which
	// argument is the capability. A call anywhere else in src, or with anything else as the capability, fails.
	const GATED: { name: string; defined: string; caller: string; calls: number; position: number; passes: string }[] = [
		{ name: "buildScriptRunRequest", defined: API_SRC, caller: API_SRC, calls: 1, position: 1, passes: "capability" },
		{
			name: "buildScriptDeployRequest",
			defined: API_SRC,
			caller: API_SRC,
			calls: 1,
			position: 1,
			passes: "capability",
		},
		{ name: "buildScriptEditRequest", defined: API_SRC, caller: API_SRC, calls: 1, position: 1, passes: "capability" },
		{ name: "scriptRunFetch", defined: API_SRC, caller: LAYER_SRC, calls: 1, position: 1, passes: "capability" },
		{ name: "scriptDeployFetch", defined: API_SRC, caller: LAYER_SRC, calls: 1, position: 1, passes: "capability" },
		{ name: "scriptEditFetch", defined: API_SRC, caller: LAYER_SRC, calls: 2, position: 1, passes: "capability" },
		{ name: "deployWrite", defined: LAYER_SRC, caller: LAYER_SRC, calls: 3, position: 2, passes: "capability" },
		{
			name: "runFunction",
			defined: LAYER_SRC,
			caller: TOOLS_SRC,
			calls: 1,
			position: 4,
			passes: 'await scriptCapability(env, account.email, "run")',
		},
		{
			name: "createDeployment",
			defined: LAYER_SRC,
			caller: TOOLS_SRC,
			calls: 1,
			position: 4,
			passes: 'await scriptCapability(env, account.email, "deploy")',
		},
		{
			name: "updateDeployment",
			defined: LAYER_SRC,
			caller: TOOLS_SRC,
			calls: 1,
			position: 4,
			passes: 'await scriptCapability(env, account.email, "deploy")',
		},
		{
			name: "deleteDeployment",
			defined: LAYER_SRC,
			caller: TOOLS_SRC,
			calls: 1,
			position: 4,
			passes: 'await scriptCapability(env, account.email, "deploy")',
		},
		{
			name: "updateScriptContent",
			defined: LAYER_SRC,
			caller: TOOLS_SRC,
			calls: 1,
			position: 5,
			passes: 'await scriptCapability(env, account.email, "edit")',
		},
		{
			name: "createProject",
			defined: LAYER_SRC,
			caller: TOOLS_SRC,
			calls: 1,
			position: 4,
			passes: 'await scriptCapability(env, account.email, "edit")',
		},
	];

	it.each(GATED)("$name is defined once, called only from its one caller, with $passes as the capability", (gated) => {
		for (const [path, text] of Object.entries(code)) {
			const definitions = text.match(new RegExp(`function ${gated.name}\\(`, "g")) ?? [];
			expect(definitions, `${path} defines ${gated.name}`).toHaveLength(path === gated.defined ? 1 : 0);
			const calls = callsOf(text, gated.name);
			expect(calls, `${path} calls ${gated.name}`).toHaveLength(path === gated.caller ? gated.calls : 0);
			for (const args of calls) {
				const said = `${gated.name}(${args.join(", ")})`;
				// The capability is the last argument, or the last but one where the request follows it.
				expect(args, said).toHaveLength(gated.position + (gated.passes === "capability" ? 2 : 1));
				expect(args[gated.position], said).toBe(gated.passes);
			}
			// Nor is it reached by another name: no alias, no property access, no re-export.
			if (path !== gated.defined && path !== gated.caller) {
				expect(text, `${path} names ${gated.name}`).not.toMatch(new RegExp(`\\b${gated.name}\\b`));
			}
		}
	});

	it("has no switch constant left, reads the stored switch in the guard alone, and decides nowhere else", () => {
		for (const [path, text] of Object.entries(code)) {
			for (const name of SWITCHES) {
				// GMX-20: nowhere at all. The guard reads the account's stored switch instead.
				expect(text.split(name).length - 1, `${path} uses ${name}`).toBe(0);
			}
		}
		// Of the Apps Script files, only the guard reads a stored switch.
		for (const path of [LAYER_SRC, TOOLS_SRC, TRIGGERS_SRC])
			expect(code[path], path).not.toMatch(/isSwitchedOn|readSwitches/);
		// The layer decides nothing itself: each gated function asks the guard whether what it holds is a capability.
		const layer = code[LAYER_SRC];
		expect(layer).not.toMatch(/\bcapability\s*(===|!==|==|!=|\|\||&&|\?[^:])/);
		expect(layer).not.toMatch(/\bcapability\s*=[^=>]/);
		expect(layer.match(/isScriptCapability\(capability, "run"\)/g)).toHaveLength(1);
		expect(layer.match(/isScriptCapability\(capability, "deploy"\)/g)).toHaveLength(3);
		expect(layer.match(/isScriptCapability\(capability, "edit"\)/g)).toHaveLength(2);
		// Each gated function takes its capability as a required parameter: none is optional or defaulted.
		for (const path of [API_SRC, LAYER_SRC]) {
			const parameters = code[path].match(/\bcapability(\?)?: Script(Run|Deploy|Edit)Capability \| null[^,)]*/g) ?? [];
			expect(parameters, path).toHaveLength(path === API_SRC ? 6 : 7);
			for (const parameter of parameters) expect(parameter).toMatch(/^capability: Script\w+Capability \| null$/);
		}
	});

	it("would catch a stray capability", () => {
		expect(callsOf("await runFunction(env, client, email, { a: [1, 2] }, true);", "runFunction")).toEqual([
			["env", "client", "email", "{ a: [1, 2] }", "true"],
		]);
		expect(callsOf("export async function runFunction(a, b) {}", "runFunction")).toEqual([]);
		expect(callsOf("x.runFunction(a); myrunFunction(b);", "runFunction")).toEqual([]);
		expect(callsOf("sendOnce(account, () => scriptRunFetch(accessToken, on, { target }))", "scriptRunFetch")).toEqual([
			["accessToken", "on", "{ target }"],
		]);
	});
});
