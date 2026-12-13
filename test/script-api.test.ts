/// <reference types="vite/client" />
// The Apps Script guard (src/script-api.ts): which requests it builds, which
// it refuses, that a run and a deployment write are reachable only through
// their own capability-checking functions, and that both capabilities ship
// off. test/script.test.ts covers the tools and the layer above it.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildScriptDeployRequest,
	buildScriptRequest,
	buildScriptRunRequest,
	CONTENT_MAX_BYTES,
	CONTENT_MAX_FILES,
	contentProblem,
	isDeploymentId,
	isFunctionName,
	isScriptId,
	isVersionNumber,
	RUN_PARAMETERS_MAX_BYTES,
	SCRIPT_DEPLOY_ENABLED,
	SCRIPT_RUN_ENABLED,
	type ScriptDeployRequest,
	type ScriptEndpoint,
	ScriptGuardError,
	type ScriptRequest,
	type ScriptRunRequest,
	ScriptSwitchedOffError,
	scriptDeployFetch,
	scriptFetch,
	scriptRunFetch,
} from "../src/script-api.js";

const HOST = "https://script.googleapis.com";
const ID = "1AbC_dEf-123";
const DEP = "AKfycbx_Dep-1";
const MANIFEST = { name: "appsscript", type: "JSON", source: "{}" } as const;
const CODE = { name: "Code", type: "SERVER_JS", source: "function a() {}" } as const;

afterEach(() => {
	vi.restoreAllMocks();
});

/** The request is refused by the guard and never reaches fetch. */
async function refused(request: unknown): Promise<void> {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildScriptRequest("token", request as ScriptRequest)).toThrow(ScriptGuardError);
	await expect(scriptFetch("token", request as ScriptRequest)).rejects.toThrow(ScriptGuardError);
	expect(fetchSpy).not.toHaveBeenCalled();
	fetchSpy.mockRestore();
}

describe("the two switches", () => {
	it("ship off", () => {
		expect(SCRIPT_RUN_ENABLED).toBe(false);
		expect(SCRIPT_DEPLOY_ENABLED).toBe(false);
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
			request: { method: "PUT", endpoint: { kind: "content", scriptId: ID }, body: { files: [MANIFEST, CODE] } },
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
		expect(allowed.size).toBe(12);
		for (const endpoint of endpoints) {
			for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "get"]) {
				if (allowed.has(`${method} ${endpoint.kind}`)) continue;
				await refused({ method, endpoint });
				await refused({ method, endpoint, body: { title: "T" } });
			}
		}
	});

	it("sends a body as JSON, and only where one belongs", async () => {
		const { init } = buildScriptRequest("t", {
			method: "POST",
			endpoint: { kind: "projects" },
			body: { title: "My script", parentId: "doc_1" },
		});
		expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
		expect(JSON.parse(init.body as string)).toEqual({ title: "My script", parentId: "doc_1" });
		expect(buildScriptRequest("t", { method: "GET", endpoint: { kind: "project", scriptId: ID } }).init.body).toBe(
			undefined,
		);
		await refused({ method: "GET", endpoint: { kind: "project", scriptId: ID }, body: { title: "T" } });
		await refused({ method: "POST", endpoint: { kind: "projects" } });
		await refused({ method: "PUT", endpoint: { kind: "content", scriptId: ID } });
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
		"a\u0000b",
		"café",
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
		await refused({ method: "POST", endpoint: { kind: "projects" }, body: { title: "T", parentId: id } });
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const run: ScriptRunRequest = { target: id, function: "f", devMode: false };
		expect(() => buildScriptRunRequest("t", true, run)).toThrow(ScriptGuardError);
		for (const request of [
			{ action: "create", scriptId: id, config: { versionNumber: 1 } },
			{ action: "update", scriptId: id, deploymentId: DEP, config: {} },
			{ action: "update", scriptId: ID, deploymentId: id, config: {} },
			{ action: "delete", scriptId: id, deploymentId: DEP },
			{ action: "delete", scriptId: ID, deploymentId: id },
		] as ScriptDeployRequest[]) {
			expect(() => buildScriptDeployRequest("t", true, request)).toThrow(ScriptGuardError);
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
				buildScriptDeployRequest("t", true, {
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
			expect(() => buildScriptRunRequest("t", true, { target: DEP, function: name, devMode: false })).toThrow(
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
			method: "PUT",
			endpoint: { kind: "content", scriptId: ID },
			body: { files: [MANIFEST] },
			query: new URLSearchParams(),
		});
	});
});

describe("bodies", () => {
	it("a new project carries a title and a parent, nothing else", async () => {
		const projects = { kind: "projects" } as const;
		await refused({ method: "POST", endpoint: projects, body: {} });
		await refused({ method: "POST", endpoint: projects, body: { title: "" } });
		await refused({ method: "POST", endpoint: projects, body: { title: 7 } });
		await refused({ method: "POST", endpoint: projects, body: { title: "T", scriptId: ID } });
		await refused({ method: "POST", endpoint: projects, body: { title: "T", files: [] } });
	});

	it("a new version carries a description, nothing else", async () => {
		const versions = { kind: "versions", scriptId: ID } as const;
		const { init } = buildScriptRequest("t", { method: "POST", endpoint: versions, body: { description: "v" } });
		expect(JSON.parse(init.body as string)).toEqual({ description: "v" });
		await refused({ method: "POST", endpoint: versions, body: { versionNumber: 3 } });
		await refused({ method: "POST", endpoint: versions, body: { description: 3 } });
	});

	it("content carries files of name, type and source only", async () => {
		const content = { kind: "content", scriptId: ID } as const;
		const { init } = buildScriptRequest("t", { method: "PUT", endpoint: content, body: { files: [MANIFEST, CODE] } });
		expect(JSON.parse(init.body as string)).toEqual({ files: [MANIFEST, CODE] });

		const bad: unknown[] = [
			{ files: [] },
			{ files: "x" },
			{ files: [MANIFEST], scriptId: ID },
			{ files: [MANIFEST, { ...CODE, functionSet: {} }] },
			{ files: [MANIFEST, { ...CODE, lastModifyUser: { email: "a@example.com" } }] },
			{ files: [MANIFEST, { ...CODE, type: "PYTHON" }] },
			{ files: [MANIFEST, { ...CODE, type: "ENUM_TYPE_UNSPECIFIED" }] },
			{ files: [MANIFEST, { name: "Code", type: "SERVER_JS" }] },
			{ files: [MANIFEST, { ...CODE, source: 7 }] },
			{ files: [MANIFEST, { ...CODE, name: "" }] },
			{ files: [MANIFEST, "Code"] },
			{ files: [MANIFEST, null] },
			// No manifest, two manifests, a JSON file that isn't the manifest, the same file twice.
			{ files: [CODE] },
			{ files: [MANIFEST, MANIFEST] },
			{ files: [MANIFEST, { name: "config", type: "JSON", source: "{}" }] },
			{ files: [MANIFEST, CODE, CODE] },
		];
		for (const body of bad) await refused({ method: "PUT", endpoint: content, body });
	});

	it("lets a script file and an HTML file share a name", () => {
		expect(contentProblem([MANIFEST, CODE, { name: "Code", type: "HTML", source: "<b>x</b>" }])).toBeUndefined();
	});

	it("caps the size and the number of files before any request", async () => {
		const content = { kind: "content", scriptId: ID } as const;
		const big = { name: "Big", type: "SERVER_JS", source: "x".repeat(CONTENT_MAX_BYTES) };
		expect(contentProblem([MANIFEST, big])).toContain("bytes");
		await refused({ method: "PUT", endpoint: content, body: { files: [MANIFEST, big] } });
		// Bytes, not characters: a two-byte character counts twice.
		const wide = { name: "Wide", type: "SERVER_JS", source: "é".repeat(CONTENT_MAX_BYTES / 2) };
		await refused({ method: "PUT", endpoint: content, body: { files: [MANIFEST, wide] } });
		const many = Array.from({ length: CONTENT_MAX_FILES }, (_, i) => ({ name: `F${i}`, type: "HTML", source: "" }));
		expect(contentProblem([MANIFEST, ...many])).toContain(`at most ${CONTENT_MAX_FILES}`);
		expect(contentProblem([MANIFEST, ...many.slice(1)])).toBeUndefined();
	});
});

describe("a run", () => {
	const RUN: ScriptRunRequest = { target: DEP, function: "sendReport", parameters: ["a", 2], devMode: false };

	it("is not something scriptFetch builds", async () => {
		await refused({ method: "POST", endpoint: { kind: "run", scriptId: ID }, body: { function: "f" } });
		await refused({ method: "POST", endpoint: { kind: "scripts", scriptId: ID } });
		await refused({ method: "POST", endpoint: { kind: "project", scriptId: `${ID}:run` } });
		await refused({ method: "POST", endpoint: { kind: "__proto__" } });
		await refused({ method: "POST", endpoint: { kind: "constructor" } });
		await refused({ method: "POST", endpoint: null });
	});

	it("is refused before anything is built while the capability is off", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		for (const enabled of [false, undefined, null, 0, 1, "true", {}, SCRIPT_RUN_ENABLED]) {
			for (const request of [RUN, { ...RUN, devMode: true }, {}, null, { target: "../x" }]) {
				const args = ["t", enabled as boolean, request as ScriptRunRequest] as const;
				expect(() => buildScriptRunRequest(...args)).toThrow(ScriptSwitchedOffError);
				await expect(scriptRunFetch(...args)).rejects.toThrow(ScriptSwitchedOffError);
			}
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("goes to the run path of its target, with the function, its parameters and devMode", async () => {
		const { url, init } = buildScriptRunRequest("ya29.token", true, RUN);
		expect(String(url)).toBe(`${HOST}/v1/scripts/${DEP}:run`);
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body as string)).toEqual({ function: "sendReport", parameters: ["a", 2], devMode: false });
		expect(new Headers(init.headers).get("Authorization")).toBe("Bearer ya29.token");

		const bare = buildScriptRunRequest("t", true, { target: DEP, function: "f", devMode: true, parameters: [] });
		expect(JSON.parse(bare.init.body as string)).toEqual({ function: "f", devMode: true });

		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await scriptRunFetch("t", true, RUN);
		expect(String(fetchSpy.mock.calls[0][0])).toBe(`${HOST}/v1/scripts/${DEP}:run`);
	});

	it("carries nothing else", () => {
		const build = (request: unknown) => () => buildScriptRunRequest("t", true, request as ScriptRunRequest);
		expect(build({ ...RUN, sessionState: "x" })).toThrow(ScriptGuardError);
		expect(build({ ...RUN, devMode: "yes" })).toThrow(ScriptGuardError);
		expect(build({ ...RUN, parameters: "a" })).toThrow(ScriptGuardError);
		expect(build({ ...RUN, parameters: ["x".repeat(RUN_PARAMETERS_MAX_BYTES)] })).toThrow(ScriptGuardError);
		expect(build({ target: DEP, function: "f" })).toThrow(ScriptGuardError);
	});
});

describe("a deployment write", () => {
	const CREATE: ScriptDeployRequest = {
		action: "create",
		scriptId: ID,
		config: { versionNumber: 3, description: "d" },
	};
	const UPDATE: ScriptDeployRequest = {
		action: "update",
		scriptId: ID,
		deploymentId: DEP,
		config: { versionNumber: 4, description: "d2", manifestFileName: "appsscript" },
	};
	const DELETE: ScriptDeployRequest = { action: "delete", scriptId: ID, deploymentId: DEP };

	it("is not something scriptFetch builds", async () => {
		await refused({ method: "POST", endpoint: { kind: "deployments", scriptId: ID }, body: { versionNumber: 1 } });
		await refused({ method: "PUT", endpoint: { kind: "deployment", scriptId: ID, deploymentId: DEP }, body: {} });
		await refused({ method: "DELETE", endpoint: { kind: "deployment", scriptId: ID, deploymentId: DEP } });
		await refused({ method: "PATCH", endpoint: { kind: "deployment", scriptId: ID, deploymentId: DEP } });
		await refused({ method: "DELETE", endpoint: { kind: "project", scriptId: ID } });
	});

	it("is refused before anything is built while the capability is off", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		for (const enabled of [false, undefined, null, 0, 1, "true", {}, SCRIPT_DEPLOY_ENABLED]) {
			for (const request of [CREATE, UPDATE, DELETE, {}, null, { action: "delete", scriptId: "../x" }]) {
				const args = ["t", enabled as boolean, request as ScriptDeployRequest] as const;
				expect(() => buildScriptDeployRequest(...args)).toThrow(ScriptSwitchedOffError);
				await expect(scriptDeployFetch(...args)).rejects.toThrow(ScriptSwitchedOffError);
			}
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("creates with the config as the body, the script's id in it", () => {
		const { url, init } = buildScriptDeployRequest("t", true, CREATE);
		expect(String(url)).toBe(`${HOST}/v1/projects/${ID}/deployments`);
		expect(init.method).toBe("POST");
		expect(JSON.parse(init.body as string)).toEqual({ scriptId: ID, versionNumber: 3, description: "d" });
	});

	it("updates with the config wrapped in deploymentConfig", () => {
		const { url, init } = buildScriptDeployRequest("t", true, UPDATE);
		expect(String(url)).toBe(`${HOST}/v1/projects/${ID}/deployments/${DEP}`);
		expect(init.method).toBe("PUT");
		expect(JSON.parse(init.body as string)).toEqual({
			deploymentConfig: { scriptId: ID, versionNumber: 4, description: "d2", manifestFileName: "appsscript" },
		});
	});

	it("deletes with no body", async () => {
		const { url, init } = buildScriptDeployRequest("t", true, DELETE);
		expect(String(url)).toBe(`${HOST}/v1/projects/${ID}/deployments/${DEP}`);
		expect(init.method).toBe("DELETE");
		expect(init.body).toBeUndefined();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await scriptDeployFetch("t", true, DELETE);
		expect(fetchSpy.mock.calls[0][1]?.method).toBe("DELETE");
	});

	it("carries nothing else", () => {
		const build = (request: unknown) => () => buildScriptDeployRequest("t", true, request as ScriptDeployRequest);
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

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("the source", () => {
	const API_SRC = "../src/script-api.ts";
	const LAYER_SRC = "../src/script.ts";
	const TOOLS_SRC = "../src/script-tools.ts";
	const TRIGGERS_SRC = "../src/script-triggers.ts";
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);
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

	it("names one host, and declares each switch once, off", () => {
		const api = sources[API_SRC] ?? "";
		expect(api).toContain('const ORIGIN = "https://script.googleapis.com";');
		expect(api.match(/https?:\/\//g)).toHaveLength(1);
		expect(api).toContain("export const SCRIPT_RUN_ENABLED = false as boolean;");
		expect(api).toContain("export const SCRIPT_DEPLOY_ENABLED = false as boolean;");
		expect(api.match(/SCRIPT_RUN_ENABLED\s*=/g)).toHaveLength(1);
		expect(api.match(/SCRIPT_DEPLOY_ENABLED\s*=/g)).toHaveLength(1);
		expect(api).not.toMatch(/"PATCH"/);
	});

	it("builds a run and a deployment write only inside their capability-checking functions", () => {
		const api = (sources[API_SRC] ?? "").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
		// One spelling of the run path, one DELETE and one deployment PUT and POST, each after its capability check.
		expect(api.match(/:run`/g)).toHaveLength(1);
		expect(api.match(/"DELETE"/g)).toHaveLength(1);
		const run = api.slice(api.indexOf("export function buildScriptRunRequest"));
		expect(run.indexOf('throw new ScriptSwitchedOffError("run")')).toBeGreaterThan(0);
		expect(run.indexOf('throw new ScriptSwitchedOffError("run")')).toBeLessThan(run.indexOf(":run`"));
		const deploy = api.slice(api.indexOf("export function buildScriptDeployRequest"));
		const off = deploy.indexOf('throw new ScriptSwitchedOffError("deploy")');
		expect(off).toBeGreaterThan(0);
		for (const needle of ['"DELETE"', '"PUT", one', '"POST", collection']) {
			expect(deploy.indexOf(needle), needle).toBeGreaterThan(off);
			expect(api.indexOf(needle), needle).toBeGreaterThan(api.indexOf("export function buildScriptDeployRequest"));
		}
	});

	it("lets only the layer reach the gated functions, and nothing but the guard name the switches' values", () => {
		for (const [path, text] of others) {
			if (path === LAYER_SRC) continue;
			for (const name of ["scriptRunFetch", "scriptDeployFetch", "buildScriptRunRequest", "buildScriptDeployRequest"]) {
				expect(text, `${path} names ${name}`).not.toContain(name);
			}
			// The tools mention the constants in a comment; no file but the layer imports or reads them.
			expect(text, path).not.toMatch(/import[^;]*SCRIPT_(RUN|DEPLOY)_ENABLED[^;]*;/);
		}
		// The layer reads each constant only as the default of its capability parameter.
		const layer = (sources[LAYER_SRC] ?? "").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
		expect(layer.match(/enabled: boolean = SCRIPT_RUN_ENABLED/g)).toHaveLength(1);
		expect(layer.match(/enabled: boolean = SCRIPT_DEPLOY_ENABLED/g)).toHaveLength(3);
		expect(layer.match(/SCRIPT_RUN_ENABLED/g)).toHaveLength(2);
		expect(layer.match(/SCRIPT_DEPLOY_ENABLED/g)).toHaveLength(4);
		// And the tools call each gated layer function with four arguments, never a fifth that would be the capability.
		const tools = sources[TOOLS_SRC] ?? "";
		for (const name of ["runFunction", "createDeployment", "updateDeployment", "deleteDeployment"]) {
			const calls = [
				...tools.matchAll(new RegExp(`await ${name}\\(env, client, account\\.email, \\{[^}]*\\}\\)`, "g")),
			];
			expect(calls, name).toHaveLength(1);
			expect(tools.match(new RegExp(`\\b${name}\\(`, "g")), name).toHaveLength(1);
		}
	});
});
