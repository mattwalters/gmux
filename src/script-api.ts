// The only place gmux builds a Google Apps Script API request. Every call
// takes a description of the request, never a path, and the URL is built here
// from an allowlist: one host, a fixed set of path shapes, and the methods
// each shape may be called with. A script id, a deployment id and a version
// number are each validated and written as one path segment, so a
// caller-supplied id can't reach a different endpoint, or another API.
//
// Three doors, and what is behind each:
//
// - scriptFetch: reading a project, its content, versions, deployments,
//   processes and metrics; creating a project, replacing its content, cutting
//   a version. It cannot build a run request or a deployment write: those
//   kinds are not in its type, and are refused at run time if forced in.
// - scriptRunFetch: `scripts.run`, which executes code with the account's
//   authority (a script can send mail, share files, call out to the
//   internet). It checks its capability before it builds anything.
// - scriptDeployFetch: creating, updating or deleting a deployment, which
//   publishes code (a web-app deployment can be reachable by anyone). It
//   checks its capability the same way.
//
// Both capabilities ship OFF: see SCRIPT_RUN_ENABLED and
// SCRIPT_DEPLOY_ENABLED just below. test/script-api.test.ts holds the line,
// and scans the source for anyone who talks to Apps Script another way.

const ORIGIN = "https://script.googleapis.com";
const BASE = "/v1";

// ---------------------------------------------------------------------------
// THE TWO SWITCHES. Both ship off. GMX-20 turns these into per-account
// switches in the admin; until then these two constants are the only thing
// that decides, and nothing else in the tree may stand in for them.
// ---------------------------------------------------------------------------

/** Whether gmux may run an Apps Script function (`scripts.run`). OFF. */
export const SCRIPT_RUN_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch
/** Whether gmux may create, update or delete an Apps Script deployment. OFF. */
export const SCRIPT_DEPLOY_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class ScriptGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Apps Script code refused a request: ${reason}`);
		this.name = "ScriptGuardError";
	}
}

/** Thrown when a run or a deployment write is asked for while its capability is off. Nothing was built or sent. */
export class ScriptSwitchedOffError extends Error {
	constructor(public readonly capability: "run" | "deploy") {
		super(`gmux Apps Script code refused a request: the ${capability} capability is switched off`);
		this.name = "ScriptSwitchedOffError";
	}
}

/** The most bytes of files one content write may carry, as the JSON that goes out. */
export const CONTENT_MAX_BYTES = 2_000_000;
/** The most files one content write may carry. */
export const CONTENT_MAX_FILES = 500;
/** The most bytes of parameters one run may carry, as the JSON that goes out. */
export const RUN_PARAMETERS_MAX_BYTES = 100_000;

export const FILE_TYPES = ["SERVER_JS", "HTML", "JSON"] as const;
export type ScriptFileType = (typeof FILE_TYPES)[number];
/** The manifest every project has: the one JSON file, named this (shown in the editor as appsscript.json). */
export const MANIFEST_NAME = "appsscript";

/** One file of a script project as a content write carries it. Nothing else of a file is writable. */
export interface ScriptFileInput {
	name: string;
	type: ScriptFileType;
	source: string;
}

export type ScriptEndpoint =
	| { kind: "projects" }
	| { kind: "project"; scriptId: string }
	| { kind: "content"; scriptId: string }
	| { kind: "metrics"; scriptId: string }
	| { kind: "versions"; scriptId: string }
	| { kind: "version"; scriptId: string; versionNumber: number }
	| { kind: "deployments"; scriptId: string }
	| { kind: "deployment"; scriptId: string; deploymentId: string }
	| { kind: "processes" }
	| { kind: "scriptProcesses"; scriptId: string };

export type ScriptBody = { title: string; parentId?: string } | { files: ScriptFileInput[] } | { description?: string };

export interface ScriptRequest {
	method: "GET" | "POST" | "PUT";
	endpoint: ScriptEndpoint;
	/** Query parameters, for a GET only. */
	query?: URLSearchParams;
	/** A JSON body: a new project, a project's whole content, or a new version. */
	body?: ScriptBody;
}

/** A run of one function. `target` is the deployment's id, or the script's id for a run of the latest saved code. */
export interface ScriptRunRequest {
	target: string;
	function: string;
	parameters?: unknown[];
	devMode: boolean;
}

/** What a deployment points at. `scriptId` is set here from the path, never taken from a caller. */
export interface DeploymentConfigInput {
	versionNumber?: number;
	description?: string;
	manifestFileName?: string;
}

export type ScriptDeployRequest =
	| { action: "create"; scriptId: string; config: DeploymentConfigInput & { versionNumber: number } }
	| { action: "update"; scriptId: string; deploymentId: string; config: DeploymentConfigInput }
	| { action: "delete"; scriptId: string; deploymentId: string };

type Kind = ScriptEndpoint["kind"];

/** Which methods each path shape answers to through scriptFetch. Anything else never reaches fetch. */
const METHODS: Record<Kind, readonly ScriptRequest["method"][]> = {
	projects: ["POST"],
	project: ["GET"],
	content: ["GET", "PUT"],
	metrics: ["GET"],
	versions: ["GET", "POST"],
	version: ["GET"],
	deployments: ["GET"],
	deployment: ["GET"],
	processes: ["GET"],
	scriptProcesses: ["GET"],
};

const SEGMENT = "[A-Za-z0-9_-]+";
/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<Kind, RegExp> = {
	projects: /^\/v1\/projects$/,
	project: new RegExp(`^/v1/projects/${SEGMENT}$`),
	content: new RegExp(`^/v1/projects/${SEGMENT}/content$`),
	metrics: new RegExp(`^/v1/projects/${SEGMENT}/metrics$`),
	versions: new RegExp(`^/v1/projects/${SEGMENT}/versions$`),
	version: new RegExp(`^/v1/projects/${SEGMENT}/versions/[0-9]+$`),
	deployments: new RegExp(`^/v1/projects/${SEGMENT}/deployments$`),
	deployment: new RegExp(`^/v1/projects/${SEGMENT}/deployments/${SEGMENT}$`),
	processes: /^\/v1\/processes$/,
	scriptProcesses: /^\/v1\/processes:listScriptProcesses$/,
};
const RUN_SHAPE = new RegExp(`^/v1/scripts/${SEGMENT}:run$`);

const PROCESS_FILTERS = [
	"deploymentId",
	"functionName",
	"startTime",
	"endTime",
	"types",
	"statuses",
	"userAccessLevels",
];
/** The query parameters a read may carry. A kind not named here takes none. */
const READ_PARAMS: Partial<Record<Kind, ReadonlySet<string>>> = {
	content: new Set(["versionNumber"]),
	metrics: new Set(["metricsGranularity", "metricsFilter.deploymentId"]),
	versions: new Set(["pageSize", "pageToken"]),
	deployments: new Set(["pageSize", "pageToken"]),
	processes: new Set([
		"pageSize",
		"pageToken",
		"userProcessFilter.scriptId",
		"userProcessFilter.projectName",
		...PROCESS_FILTERS.map((name) => `userProcessFilter.${name}`),
	]),
	scriptProcesses: new Set(["pageSize", "pageToken", ...PROCESS_FILTERS.map((name) => `scriptProcessFilter.${name}`)]),
};
/** Query values that are ids, checked as ids wherever they appear. */
const ID_PARAMS = new Set([
	"metricsFilter.deploymentId",
	"userProcessFilter.scriptId",
	"userProcessFilter.deploymentId",
	"scriptProcessFilter.deploymentId",
]);

const ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
const VERSION_MAX = 2_147_483_647;

/** A script project's id as Google writes them: the id of its Drive file. */
export function isScriptId(id: string): boolean {
	return typeof id === "string" && ID_PATTERN.test(id);
}

/** A deployment's id as Google writes them. */
export function isDeploymentId(id: string): boolean {
	return typeof id === "string" && ID_PATTERN.test(id);
}

/** A version number: a whole number from 1 up. */
export function isVersionNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= VERSION_MAX;
}

/** A function's name as a run takes it: an identifier, or a library's `Name.function`. */
export function isFunctionName(name: string): boolean {
	return (
		typeof name === "string" &&
		/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(name) &&
		name.length <= 200
	);
}

function scriptSegment(id: string): string {
	if (!isScriptId(id)) throw new ScriptGuardError("not a script id");
	return encodeURIComponent(id);
}

function deploymentSegment(id: string): string {
	if (!isDeploymentId(id)) throw new ScriptGuardError("not a deployment id");
	return encodeURIComponent(id);
}

function versionSegment(value: number): string {
	if (!isVersionNumber(value)) throw new ScriptGuardError("not a version number");
	return String(value);
}

function pathOf(endpoint: ScriptEndpoint): string {
	switch (endpoint.kind) {
		case "projects":
			return `${BASE}/projects`;
		case "project":
			return `${BASE}/projects/${scriptSegment(endpoint.scriptId)}`;
		case "content":
			return `${BASE}/projects/${scriptSegment(endpoint.scriptId)}/content`;
		case "metrics":
			return `${BASE}/projects/${scriptSegment(endpoint.scriptId)}/metrics`;
		case "versions":
			return `${BASE}/projects/${scriptSegment(endpoint.scriptId)}/versions`;
		case "version":
			return `${BASE}/projects/${scriptSegment(endpoint.scriptId)}/versions/${versionSegment(endpoint.versionNumber)}`;
		case "deployments":
			return `${BASE}/projects/${scriptSegment(endpoint.scriptId)}/deployments`;
		case "deployment":
			return `${BASE}/projects/${scriptSegment(endpoint.scriptId)}/deployments/${deploymentSegment(endpoint.deploymentId)}`;
		case "processes":
			return `${BASE}/processes`;
		case "scriptProcesses":
			return `${BASE}/processes:listScriptProcesses`;
		default:
			throw new ScriptGuardError("unknown endpoint");
	}
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw new ScriptGuardError(`${what} may not carry "${key}"`);
	}
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const bytesOf = (value: string) => new TextEncoder().encode(value).byteLength;

/**
 * Why a set of files can't be written as a project's content, or undefined.
 * Exported so the tools can say it before any request is made; the guard
 * applies the same check to the body it is given.
 */
export function contentProblem(files: unknown): string | undefined {
	if (!Array.isArray(files) || files.length === 0) return "a content write needs at least one file";
	if (files.length > CONTENT_MAX_FILES) return `a content write may carry at most ${CONTENT_MAX_FILES} files`;
	const seen = new Set<string>();
	let manifests = 0;
	for (const file of files) {
		if (!isObject(file)) return "a file must be an object";
		for (const key of Object.keys(file)) {
			if (key !== "name" && key !== "type" && key !== "source") return `a file may not carry "${key}"`;
		}
		const { name, type, source } = file;
		if (typeof name !== "string" || name.length === 0 || name.length > 500) return "a file needs a name";
		if (typeof type !== "string" || !(FILE_TYPES as readonly string[]).includes(type)) {
			return `file "${name}" has a type that is not SERVER_JS, HTML or JSON`;
		}
		if (typeof source !== "string") return `file "${name}" needs its source as text`;
		if (type === "JSON") {
			if (name !== MANIFEST_NAME) return `the only JSON file a project holds is its manifest, named "${MANIFEST_NAME}"`;
			manifests++;
		}
		const key = `${type}\n${name}`;
		if (seen.has(key)) return `file "${name}" (${type}) is given twice`;
		seen.add(key);
	}
	if (manifests !== 1) return `the files must include the manifest: a JSON file named "${MANIFEST_NAME}"`;
	const size = bytesOf(JSON.stringify({ files }));
	if (size > CONTENT_MAX_BYTES) {
		return `the files come to ${size} bytes, over the ${CONTENT_MAX_BYTES} bytes one content write may carry`;
	}
	return undefined;
}

function assertDescription(value: unknown, what: string): void {
	if (typeof value !== "string" || value.length > 2000) throw new ScriptGuardError(`${what} must be text`);
}

/** The body this method on this path shape takes, checked field by field, or undefined when it takes none. */
function bodyFor(method: ScriptRequest["method"], endpoint: ScriptEndpoint, body: unknown): string | undefined {
	const takesBody =
		(endpoint.kind === "projects" && method === "POST") ||
		(endpoint.kind === "content" && method === "PUT") ||
		(endpoint.kind === "versions" && method === "POST");
	if (!takesBody) {
		if (body !== undefined) throw new ScriptGuardError(`${method} on ${endpoint.kind} takes no body`);
		return undefined;
	}
	if (!isObject(body)) throw new ScriptGuardError(`${method} on ${endpoint.kind} needs a body`);
	if (endpoint.kind === "projects") {
		onlyKeys(body, ["title", "parentId"], "a new project");
		if (typeof body.title !== "string" || body.title.length === 0 || body.title.length > 1000) {
			throw new ScriptGuardError("a new project needs a title");
		}
		if (body.parentId !== undefined && (typeof body.parentId !== "string" || !ID_PATTERN.test(body.parentId))) {
			throw new ScriptGuardError("not a parent file id");
		}
	} else if (endpoint.kind === "content") {
		onlyKeys(body, ["files"], "a content write");
		const problem = contentProblem(body.files);
		if (problem) throw new ScriptGuardError(problem);
	} else {
		onlyKeys(body, ["description"], "a new version");
		if (body.description !== undefined) assertDescription(body.description, "a version's description");
	}
	return JSON.stringify(body);
}

interface Built {
	url: URL;
	init: RequestInit;
}

function finish(accessToken: string, method: string, path: string, shape: RegExp, body: string | undefined): Built {
	const url = new URL(path, ORIGIN);
	if (url.origin !== ORIGIN || !shape.test(url.pathname) || url.search !== "" || url.hash !== "") {
		throw new ScriptGuardError(`${url.hostname}${url.pathname} is not an Apps Script path gmux uses`);
	}
	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };
	if (body !== undefined) {
		headers.set("Content-Type", "application/json");
		init.body = body;
	}
	return { url, init };
}

/**
 * The exact URL and init for a request through scriptFetch, or a
 * ScriptGuardError. Exported so the tests can see what would be sent without
 * sending it. It builds no run and no deployment write, whatever it is handed.
 */
export function buildScriptRequest(accessToken: string, request: ScriptRequest): Built {
	const { method, endpoint } = request;
	if (!isObject(endpoint) || !Object.hasOwn(METHODS, endpoint.kind) || !METHODS[endpoint.kind].includes(method)) {
		throw new ScriptGuardError(`${String(method)} is not allowed on ${String((endpoint as { kind?: unknown })?.kind)}`);
	}
	if (method !== "GET" && request.query) throw new ScriptGuardError("a write takes no query of the caller's");
	const built = finish(
		accessToken,
		method,
		pathOf(endpoint),
		PATH_SHAPE[endpoint.kind],
		bodyFor(method, endpoint, request.body),
	);
	if (method !== "GET") return built;

	const query = new URLSearchParams();
	// The script a script-scoped process list is about is part of the endpoint, checked as an id here.
	if (endpoint.kind === "scriptProcesses") {
		if (!isScriptId(endpoint.scriptId)) throw new ScriptGuardError("not a script id");
		query.set("scriptId", endpoint.scriptId);
	}
	if (request.query) {
		const allowed = READ_PARAMS[endpoint.kind];
		if (!allowed) throw new ScriptGuardError(`a GET of ${endpoint.kind} takes no query`);
		for (const [name, value] of request.query) {
			if (!allowed.has(name)) throw new ScriptGuardError(`a read may not carry "${name}"`);
			if (ID_PARAMS.has(name) && !ID_PATTERN.test(value)) throw new ScriptGuardError(`"${name}" is not an id`);
			if (name === "versionNumber" && !/^[1-9][0-9]{0,9}$/.test(value)) {
				throw new ScriptGuardError("not a version number");
			}
			query.append(name, value);
		}
	}
	built.url.search = query.toString();
	return built;
}

/** Calls the Apps Script API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function scriptFetch(accessToken: string, request: ScriptRequest): Promise<Response> {
	return send(buildScriptRequest(accessToken, request));
}

/**
 * The exact URL and init for a run, or a throw. The capability is checked
 * before anything else: with `enabled` false nothing is validated, built or
 * sent, and ScriptSwitchedOffError is thrown.
 */
export function buildScriptRunRequest(accessToken: string, enabled: boolean, request: ScriptRunRequest): Built {
	if (enabled !== true) throw new ScriptSwitchedOffError("run");
	if (!isObject(request)) throw new ScriptGuardError("a run needs a request");
	onlyKeys(request as unknown as Record<string, unknown>, ["target", "function", "parameters", "devMode"], "a run");
	if (!isScriptId(request.target)) throw new ScriptGuardError("not a script or deployment id");
	if (!isFunctionName(request.function)) throw new ScriptGuardError("not a function name");
	if (typeof request.devMode !== "boolean") throw new ScriptGuardError('"devMode" must be true or false');
	const body: Record<string, unknown> = { function: request.function, devMode: request.devMode };
	if (request.parameters !== undefined) {
		if (!Array.isArray(request.parameters)) throw new ScriptGuardError('"parameters" must be a list');
		if (bytesOf(JSON.stringify(request.parameters)) > RUN_PARAMETERS_MAX_BYTES) {
			throw new ScriptGuardError(`the parameters are over ${RUN_PARAMETERS_MAX_BYTES} bytes`);
		}
		if (request.parameters.length > 0) body.parameters = request.parameters;
	}
	const path = `${BASE}/scripts/${encodeURIComponent(request.target)}:run`;
	return finish(accessToken, "POST", path, RUN_SHAPE, JSON.stringify(body));
}

/**
 * Runs one function of a script: the only way gmux reaches `scripts.run`.
 * `enabled` is the run capability (SCRIPT_RUN_ENABLED until GMX-20); when it
 * is off this throws before any request exists.
 */
export async function scriptRunFetch(
	accessToken: string,
	enabled: boolean,
	request: ScriptRunRequest,
): Promise<Response> {
	return send(buildScriptRunRequest(accessToken, enabled, request));
}

function configBody(scriptId: string, config: unknown, needsVersion: boolean): Record<string, unknown> {
	if (!isObject(config)) throw new ScriptGuardError("a deployment write needs a config");
	onlyKeys(config, ["versionNumber", "description", "manifestFileName"], "a deployment's config");
	const out: Record<string, unknown> = { scriptId };
	if (config.versionNumber !== undefined) {
		if (!isVersionNumber(config.versionNumber)) throw new ScriptGuardError("not a version number");
		out.versionNumber = config.versionNumber;
	} else if (needsVersion) {
		throw new ScriptGuardError("a new deployment needs a version number");
	}
	if (config.description !== undefined) {
		assertDescription(config.description, "a deployment's description");
		out.description = config.description;
	}
	if (config.manifestFileName !== undefined) {
		if (typeof config.manifestFileName !== "string" || !/^[A-Za-z0-9_.-]{1,200}$/.test(config.manifestFileName)) {
			throw new ScriptGuardError("not a manifest file name");
		}
		out.manifestFileName = config.manifestFileName;
	}
	return out;
}

/**
 * The exact URL and init for a deployment write, or a throw. The capability
 * is checked before anything else: with `enabled` false nothing is validated,
 * built or sent, and ScriptSwitchedOffError is thrown.
 *
 * A create's body is the config itself; an update's is the config wrapped in
 * `deploymentConfig` (sent flat, Google answers 400), with the script's id in
 * it either way.
 */
export function buildScriptDeployRequest(accessToken: string, enabled: boolean, request: ScriptDeployRequest): Built {
	if (enabled !== true) throw new ScriptSwitchedOffError("deploy");
	if (!isObject(request)) throw new ScriptGuardError("a deployment write needs a request");
	const scriptId = scriptSegment(request.scriptId);
	const collection = `${BASE}/projects/${scriptId}/deployments`;
	if (request.action === "create") {
		onlyKeys(request as unknown as Record<string, unknown>, ["action", "scriptId", "config"], "a new deployment");
		const body = JSON.stringify(configBody(request.scriptId, request.config, true));
		return finish(accessToken, "POST", collection, PATH_SHAPE.deployments, body);
	}
	const one = `${collection}/${deploymentSegment(request.deploymentId)}`;
	if (request.action === "update") {
		onlyKeys(
			request as unknown as Record<string, unknown>,
			["action", "scriptId", "deploymentId", "config"],
			"a deployment update",
		);
		const body = JSON.stringify({ deploymentConfig: configBody(request.scriptId, request.config, false) });
		return finish(accessToken, "PUT", one, PATH_SHAPE.deployment, body);
	}
	if (request.action === "delete") {
		onlyKeys(
			request as unknown as Record<string, unknown>,
			["action", "scriptId", "deploymentId"],
			"a deployment delete",
		);
		return finish(accessToken, "DELETE", one, PATH_SHAPE.deployment, undefined);
	}
	throw new ScriptGuardError("unknown deployment action");
}

/**
 * Creates, updates or deletes a deployment: the only way gmux writes one.
 * `enabled` is the deploy capability (SCRIPT_DEPLOY_ENABLED until GMX-20);
 * when it is off this throws before any request exists.
 */
export async function scriptDeployFetch(
	accessToken: string,
	enabled: boolean,
	request: ScriptDeployRequest,
): Promise<Response> {
	return send(buildScriptDeployRequest(accessToken, enabled, request));
}

/** The one place this file hands a request to the network. */
function send(built: Built): Promise<Response> {
	return fetch(built.url, built.init);
}
