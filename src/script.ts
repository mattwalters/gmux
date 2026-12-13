// The Apps Script layer: list an account's script projects, read a project,
// its files, versions, deployments, executions and metrics, create a project,
// change its files, cut a version, and move a project to the trash. Running a
// function and writing a deployment are here too, each behind a capability
// that ships off. Every Apps Script request goes through src/script-api.ts;
// this file builds no Apps Script URL of its own.
//
// Tool shapes, and what is recorded here about how the API behaves, are
// ported from taylorwilsdon/google_workspace_mcp (MIT),
// gappsscript/apps_script_tools.py and core/utils.py; the code is gmux's own.
// What that project learned against the live API:
//
// - The Apps Script API has no way to list projects. A project is a Drive
//   file of type application/vnd.google-apps.script, so the list is a Drive
//   search for that type, and deleting a project is a Drive operation.
// - `projects.get` returns metadata only. The files come from getContent.
// - updateContent replaces EVERY file of the project with the files sent: a
//   file left out is deleted. So a change to some files reads the project
//   first and sends the whole set back (mergeFiles). A file is identified by
//   name and type together, because names carry no extension: one project
//   can hold a script file and an HTML file both named "Code".
// - Every project has exactly one JSON file, the manifest, named
//   "appsscript". Google refuses content without it.
// - A deployment's description and version sit under `deploymentConfig`. A
//   deployment with no version number is the HEAD deployment, which always
//   serves the latest saved code.
// - Updating a deployment takes the config wrapped in `deploymentConfig`,
//   with the script's id inside it; sent flat, Google answers 400.
// - `scripts.run` is addressed to an API-executable deployment's id. Without
//   one given, the versioned deployment with an EXECUTION_API entry point and
//   the highest version number is used.
// - A script that throws still answers HTTP 200: the failure is the `error`
//   of the answer, with the script's own message, error type and stack under
//   `error.details`.
// - `processes.list` (the user's own executions) takes no top-level script
//   id; the executions of one script are a separate call.
// - While an account has "Google Apps Script API" switched off in its Apps
//   Script settings, Google answers every call with a 403 saying so, or with
//   a 503 "Service error -27".
//
// Where gmux differs: deleting a project moves its Drive file to the trash
// (the reference deletes it for good); running and deploying are switched
// off; and nothing is cached or locked between calls, so a merge is a read
// and a write with nothing holding the project still in between.

import {
	DRIVE_READ_SCOPES,
	DRIVE_SCOPES,
	hasScopes,
	SCRIPT_DEPLOY_SCOPES,
	SCRIPT_METRICS_SCOPES,
	SCRIPT_PROCESSES_SCOPES,
	SCRIPT_READ_SCOPES,
	SCRIPT_RUN_SCOPES,
	SCRIPT_WRITE_SCOPES,
	type ScopeNeed,
} from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import { DRIVE_API, DRIVE_PREFIX, request as driveRequest, isDriveId } from "./drive.js";
import { driveRefusal, setTrashed, type WriteOutcome } from "./drive-files.js";
import type { Env } from "./env.js";
import { ReauthRequiredError, UpstreamUnavailableError } from "./errors.js";
import { apiError, errorReasonsOf, type GoogleClient } from "./google.js";
import {
	contentProblem,
	type DeploymentConfigInput,
	MANIFEST_NAME,
	SCRIPT_DEPLOY_ENABLED,
	SCRIPT_RUN_ENABLED,
	type ScriptDeployRequest,
	type ScriptFileInput,
	type ScriptFileType,
	ScriptGuardError,
	type ScriptRequest,
	ScriptSwitchedOffError,
	scriptDeployFetch,
	scriptFetch,
	scriptRunFetch,
} from "./script-api.js";

const SCRIPT = "Google Apps Script API";
/** The Drive type of a script project's file. */
export const SCRIPT_MIME = "application/vnd.google-apps.script";

/** The most bytes of a project's content gmux will read in one answer. */
export const CONTENT_READ_MAX_BYTES = 8_000_000;
/** The most items Google is asked for in one page of versions or deployments. */
export const PAGE_SIZE = 50;
/** The most pages of versions or deployments one call reads. */
export const LIST_PAGES = 10;
/** The most pages of deployments read to find the one a run is addressed to. */
export const RUN_LOOKUP_PAGES = 5;
/**
 * The most accounts one project list asks: each costs two subrequests (a
 * token refresh and the Drive search), under the free plan's 50 with margin.
 */
export const LIST_ACCOUNTS = 22;

/**
 * An account whose grant lacks an Apps Script scope a call needs. The Apps
 * Script scopes are optional at connect, so this is a healthy account that
 * was connected without them, not one that broke: it is still the reauth
 * class (a reconnect is what fixes it), and the tools give it its own
 * sentence. Thrown before any Apps Script request is built.
 */
export class ScriptNotConnectedError extends ReauthRequiredError {
	constructor(account: string) {
		super(account, "missing_scopes");
		this.name = "ScriptNotConnectedError";
	}
}

/** hasScopes for an Apps Script scope: a grant without it is ScriptNotConnectedError. */
async function scriptToken(
	env: Env,
	client: GoogleClient,
	account: string,
	scopes: readonly ScopeNeed[],
): Promise<string> {
	try {
		return await hasScopes(env, client, account, scopes);
	} catch (error) {
		if (error instanceof ReauthRequiredError && error.reason === "missing_scopes") {
			throw new ScriptNotConnectedError(account);
		}
		throw error;
	}
}

/**
 * Google's own answer that an Apps Script request can't be done as asked.
 * `settingOff` marks the one every call gets while the account has "Google
 * Apps Script API" switched off in its Apps Script settings: `said` when
 * Google's message says so, `likely` for the 503 "Service error -27" it also
 * answers with in that state. `scopes` marks a run refused because the grant
 * lacks a scope the script itself uses.
 */
export interface ScriptRefusal extends Refusal {
	settingOff?: "said" | "likely";
	scopes?: true;
}

// A 403 with one of these reasons isn't about the script: the grant lacks a
// scope, the API is off in the Cloud project, or Google is rate-limiting.
// apiError maps each to its class.
const NOT_ABOUT_THE_SCRIPT = [
	"insufficientPermissions",
	"ACCESS_TOKEN_SCOPE_INSUFFICIENT",
	"accessNotConfigured",
	"SERVICE_DISABLED",
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"RATE_LIMIT_EXCEEDED",
	"quotaExceeded",
	"dailyLimitExceeded",
];
const SCOPE_REASONS = ["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"];

/** What Google's 403 says while the account's own Apps Script API setting is off. */
const SETTING_OFF_MESSAGE = "has not enabled the Apps Script API";
/** What its 503 says in the same state. */
const SETTING_OFF_SERVICE_ERROR = "Service error -27";

/** The `error.message` of an error body, read from a clone; undefined when there is none. */
async function errorMessage(response: Response): Promise<string | undefined> {
	try {
		return text(record(record(await response.clone().json())?.error)?.message);
	} catch {
		return undefined;
	}
}

/**
 * The refusal a non-2xx answer amounts to, or undefined when it is a reach
 * failure for apiError to map. A 404 is the script, version or deployment not
 * being there for this account. A 400 is Google rejecting the request itself:
 * a syntax error in a file, a manifest it can't read, a page token that isn't
 * one. A 403 is a refusal when it is the account's own setting being off, or
 * when it carries none of the reasons that mean something else (the account
 * can't open or edit this script). The 503 Google sends while that setting is
 * off is one too. Reads clones, so apiError can still read the response.
 */
async function refusalOf(response: Response): Promise<ScriptRefusal | undefined> {
	const { status } = response;
	if (status === 404) return { ...(await rejection(response.clone())), refused: "not_found" };
	if (status === 400) return rejection(response.clone());
	if (status === 403) {
		const message = await errorMessage(response);
		if (message === undefined) return undefined;
		if (message.includes(SETTING_OFF_MESSAGE)) return { refused: "rejected", detail: message, settingOff: "said" };
		const reasons = await errorReasonsOf(response);
		if (reasons.some((reason) => NOT_ABOUT_THE_SCRIPT.includes(reason))) return undefined;
		return { refused: "rejected", detail: message };
	}
	if (status === 503) {
		let body = "";
		try {
			body = await response.clone().text();
		} catch {
			return undefined;
		}
		if (body.includes(SETTING_OFF_SERVICE_ERROR)) {
			return { refused: "rejected", detail: SETTING_OFF_SERVICE_ERROR, settingOff: "likely" };
		}
	}
	return undefined;
}

/** A read, with a network throw mapped to the upstream class and Google's refusal as a value. */
async function ask(accessToken: string, account: string, request: ScriptRequest): Promise<Response | ScriptRefusal> {
	let response: Response;
	try {
		response = await scriptFetch(accessToken, request);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof ScriptGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
	if (response.ok) return response;
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, SCRIPT);
}

/** `ask`, with the 2xx answer read as a JSON object. */
async function read(
	accessToken: string,
	account: string,
	request: ScriptRequest,
): Promise<Record<string, unknown> | ScriptRefusal> {
	const response = await ask(accessToken, account, request);
	return isRefusal(response) ? response : json(response, account);
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so it probably happened.
 * `no_answer`: the request went out and nothing came back. `error_answer`:
 * Google answered with a server error (`status`), which it can send after it
 * has done what was asked. None is a reach failure to retry blind: a second
 * create makes a second project or version, and a second run runs the
 * function twice. The same shape as Sheets' (src/sheets.ts).
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer" | "error_answer";
	/** The HTTP status of an `error_answer`. */
	status?: number;
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/**
 * A write. Once the request is on its way, a network failure is `no_answer`
 * and a 5xx or a 409 is `error_answer`; neither is ever an outage to retry.
 * What Google turned down before doing anything keeps its meaning: a refusal
 * (see refusalOf), and through apiError a 401, a 429 and a 403 with a reason.
 */
async function sendOnce(
	account: string,
	send: () => Promise<Response>,
	refusal: (response: Response) => Promise<ScriptRefusal | undefined> = refusalOf,
): Promise<Record<string, unknown> | ScriptRefusal | Unconfirmed> {
	let sent: Response;
	try {
		sent = await send();
	} catch (error) {
		if (error instanceof ScriptGuardError || error instanceof ScriptSwitchedOffError) throw error;
		return { unconfirmed: "no_answer" };
	}
	if (sent.ok) {
		try {
			const parsed: unknown = await sent.json();
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// fall through: the write was accepted, its answer just can't be read
		}
		return { unconfirmed: "unreadable_answer" };
	}
	const refused = await refusal(sent);
	if (refused) return refused;
	if (sent.status >= 500 || sent.status === 409) return { unconfirmed: "error_answer", status: sent.status };
	throw await apiError(account, sent, SCRIPT);
}

const pageTokenOf = (body: Record<string, unknown>) => text(body.nextPageToken) || undefined;
const list = (value: unknown) => (Array.isArray(value) ? value : []);
const whole = (value: unknown) => (typeof value === "number" && Number.isInteger(value) ? value : undefined);

// ---------------------------------------------------------------------------
// Projects, through Drive
// ---------------------------------------------------------------------------

export interface ListedProject {
	/** The script id: the id of the project's Drive file. Empty when Google didn't say. */
	id: string;
	name: string;
	createdTime?: string;
	modifiedTime?: string;
	owners: string[];
	webViewLink?: string;
}

export interface ProjectListing {
	email: string;
	/** Most recently modified first, as Drive returned them. */
	projects: ListedProject[];
	/** Drive had another page: the token that continues from here. */
	nextPageToken?: string;
	/** Drive says it didn't search everything (`incompleteSearch`). */
	incompleteSearch: boolean;
}

/**
 * One page of one account's script projects, shared drives included: a Drive
 * search for the script type, trashed ones left out. Projects bound to a
 * document are not Drive files of their own and so are not listed; they are
 * reached by id.
 */
export async function listProjects(
	env: Env,
	client: GoogleClient,
	account: string,
	page: { limit: number; pageToken?: string },
): Promise<ProjectListing | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({
		q: `mimeType = '${SCRIPT_MIME}' and trashed = false`,
		corpora: "allDrives",
		includeItemsFromAllDrives: "true",
		supportsAllDrives: "true",
		orderBy: "modifiedTime desc",
		pageSize: String(page.limit),
		fields: "nextPageToken,incompleteSearch,files(id,name,createdTime,modifiedTime,owners(emailAddress),webViewLink)",
	});
	if (page.pageToken) params.set("pageToken", page.pageToken);
	const response = await driveRequest(accessToken, account, `${DRIVE_PREFIX}files?${params}`);
	if (!response.ok) {
		const refusal = await driveRefusal(response, "read");
		if (refusal) return refusal;
		throw await apiError(account, response, DRIVE_API);
	}
	const body = await json(response, account);
	return {
		email: account,
		projects: list(body.files).map((raw) => {
			const file = record(raw) ?? {};
			return {
				id: text(file.id) ?? "",
				name: text(file.name) ?? "",
				createdTime: text(file.createdTime),
				modifiedTime: text(file.modifiedTime),
				owners: list(file.owners).flatMap((owner) => text(record(owner)?.emailAddress) ?? []),
				webViewLink: text(file.webViewLink),
			};
		}),
		nextPageToken: pageTokenOf(body),
		incompleteSearch: body.incompleteSearch === true,
	};
}

export interface Person {
	name?: string;
	email?: string;
}

function toPerson(raw: unknown): Person | undefined {
	const user = record(raw);
	return user ? { name: text(user.name), email: text(user.email) } : undefined;
}

export interface Project {
	scriptId?: string;
	title?: string;
	/** The Drive id of the document the script is bound to, when it is. */
	parentId?: string;
	createTime?: string;
	updateTime?: string;
	creator?: Person;
	lastModifyUser?: Person;
}

function toProject(raw: Record<string, unknown>): Project {
	return {
		scriptId: text(raw.scriptId),
		title: text(raw.title),
		parentId: text(raw.parentId),
		createTime: text(raw.createTime),
		updateTime: text(raw.updateTime),
		creator: toPerson(raw.creator),
		lastModifyUser: toPerson(raw.lastModifyUser),
	};
}

export interface ScriptFile {
	name: string;
	/** SERVER_JS, HTML or JSON as Google reports it; empty when it didn't say. */
	type: string;
	source: string;
	createTime?: string;
	updateTime?: string;
	lastModifyUser?: Person;
	/** The functions Google found in a script file, by name. */
	functions: string[];
}

function toFile(raw: unknown): ScriptFile {
	const file = record(raw) ?? {};
	return {
		name: text(file.name) ?? "",
		type: text(file.type) ?? "",
		source: text(file.source) ?? "",
		createTime: text(file.createTime),
		updateTime: text(file.updateTime),
		lastModifyUser: toPerson(file.lastModifyUser),
		functions: list(record(file.functionSet)?.values).flatMap((item) => text(record(item)?.name) ?? []),
	};
}

/** A project's content bigger than gmux will read. Nothing of it was kept. */
export interface TooLarge {
	tooLarge: number;
}

export function isTooLarge(value: object): value is TooLarge {
	return "tooLarge" in value;
}

/**
 * A 2xx answer's body as a JSON object, read no further than `maxBytes`. An
 * unreadable body, or a connection that drops part-way, is Google not
 * answering properly. The same reader as Sheets' (src/sheets.ts).
 */
async function cappedJson(
	response: Response,
	account: string,
	maxBytes: number,
): Promise<Record<string, unknown> | TooLarge> {
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (reader) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				return { tooLarge: maxBytes };
			}
			chunks.push(value);
		}
	} catch {
		throw new UpstreamUnavailableError(account, "outage", "unreadable response");
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// fall through: an unreadable body is Google not answering properly
	}
	throw new UpstreamUnavailableError(account, "outage", "unreadable response");
}

async function fetchContent(
	accessToken: string,
	account: string,
	scriptId: string,
	versionNumber?: number,
): Promise<ScriptFile[] | ScriptRefusal | TooLarge> {
	const query = versionNumber === undefined ? undefined : new URLSearchParams({ versionNumber: String(versionNumber) });
	const response = await ask(accessToken, account, { method: "GET", endpoint: { kind: "content", scriptId }, query });
	if (isRefusal(response)) return response;
	const body = await cappedJson(response, account, CONTENT_READ_MAX_BYTES);
	return isTooLarge(body) ? body : list(body.files).map(toFile);
}

export interface ProjectRead {
	project: Project;
	/** The project's files, or why they couldn't be read. Never an empty stand-in. */
	files: ScriptFile[] | TooLarge;
}

/** One project's metadata and its files, read side by side: metadata alone names no file. */
export async function readProject(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
): Promise<ProjectRead | ScriptRefusal> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_READ_SCOPES);
	const [project, files] = await Promise.all([
		read(accessToken, account, { method: "GET", endpoint: { kind: "project", scriptId } }),
		fetchContent(accessToken, account, scriptId),
	]);
	if (isRefusal(project)) return project;
	if (!isTooLarge(files) && !Array.isArray(files)) return files;
	return { project: toProject(project), files };
}

/** Every file of a project as it is now, or as it was at one version. */
export async function readContent(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	versionNumber?: number,
): Promise<ScriptFile[] | ScriptRefusal | TooLarge> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_READ_SCOPES);
	return fetchContent(accessToken, account, scriptId, versionNumber);
}

// ---------------------------------------------------------------------------
// Versions and deployments
// ---------------------------------------------------------------------------

export interface Version {
	versionNumber?: number;
	description?: string;
	createTime?: string;
}

function toVersion(raw: unknown): Version {
	const version = record(raw) ?? {};
	return {
		versionNumber: whole(version.versionNumber),
		description: text(version.description),
		createTime: text(version.createTime),
	};
}

export interface EntryPoint {
	/** WEB_APP, EXECUTION_API or ADD_ON as Google reports it. */
	type?: string;
	/** A web app's address. */
	url?: string;
	/** Who may reach a web app or call an API executable: MYSELF, DOMAIN, ANYONE, ANYONE_ANONYMOUS. */
	access?: string;
	/** Whose authority a web app runs with: USER_ACCESSING or USER_DEPLOYING. */
	executeAs?: string;
	/** An add-on's kind and title. */
	addOnType?: string;
	title?: string;
}

function toEntryPoint(raw: unknown): EntryPoint {
	const entry = record(raw) ?? {};
	const webApp = record(entry.webApp);
	const webConfig = record(webApp?.entryPointConfig);
	const apiConfig = record(record(entry.executionApi)?.entryPointConfig);
	const addOn = record(entry.addOn);
	return {
		type: text(entry.entryPointType),
		url: text(webApp?.url),
		access: text(webConfig?.access) ?? text(apiConfig?.access),
		executeAs: text(webConfig?.executeAs),
		addOnType: text(addOn?.addOnType),
		title: text(addOn?.title),
	};
}

export interface Deployment {
	deploymentId?: string;
	description?: string;
	/** Absent for the HEAD deployment, which always serves the latest saved code. */
	versionNumber?: number;
	manifestFileName?: string;
	updateTime?: string;
	entryPoints: EntryPoint[];
}

function toDeployment(raw: unknown): Deployment {
	const deployment = record(raw) ?? {};
	const config = record(deployment.deploymentConfig) ?? {};
	return {
		deploymentId: text(deployment.deploymentId),
		// Under deploymentConfig; the top-level fallback is the reference's, for an older answer shape.
		description: text(config.description) ?? text(deployment.description),
		versionNumber: whole(config.versionNumber),
		manifestFileName: text(config.manifestFileName),
		updateTime: text(deployment.updateTime),
		entryPoints: list(deployment.entryPoints).map(toEntryPoint),
	};
}

export interface Paged<T> {
	items: T[];
	/** Google had more: the token that continues from here. */
	nextPageToken?: string;
	/** A page after the first was refused or missing, so `items` holds only the pages read before it. Untrusted detail. */
	cutShort?: { detail?: string };
}

/**
 * Up to `limit` items of a script's versions or deployments, reading at most
 * `pages` pages. Stops at an empty page that still carries a token and keeps
 * the token, so the list is reported as having more. A refusal of the first
 * page is the answer; of a later one, the pages already read are kept and the
 * result is marked `cutShort`.
 */
async function pages<T>(
	accessToken: string,
	account: string,
	endpoint: { kind: "versions" | "deployments"; scriptId: string },
	key: string,
	shape: (raw: unknown) => T,
	page: { limit: number; pages: number; pageToken?: string },
): Promise<Paged<T> | ScriptRefusal> {
	const items: T[] = [];
	let pageToken = page.pageToken;
	for (let readPages = 0; readPages < page.pages; readPages++) {
		const query = new URLSearchParams({ pageSize: String(Math.min(page.limit - items.length, PAGE_SIZE)) });
		if (pageToken) query.set("pageToken", pageToken);
		const body = await read(accessToken, account, { method: "GET", endpoint, query });
		if (isRefusal(body)) {
			if (readPages === 0) return body;
			return { items, nextPageToken: pageToken, cutShort: { detail: body.detail } };
		}
		const got = list(body[key]);
		items.push(...got.slice(0, page.limit - items.length).map(shape));
		pageToken = pageTokenOf(body);
		if (!pageToken || got.length === 0 || items.length >= page.limit) break;
	}
	return { items, nextPageToken: pageToken };
}

/** A script's versions, in Google's order. */
export async function listVersions(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	page: { limit: number; pageToken?: string },
): Promise<Paged<Version> | ScriptRefusal> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_READ_SCOPES);
	return pages(accessToken, account, { kind: "versions", scriptId }, "versions", toVersion, {
		...page,
		pages: LIST_PAGES,
	});
}

/** One version of a script: its number, description and when it was cut. */
export async function readVersion(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	versionNumber: number,
): Promise<Version | ScriptRefusal> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_READ_SCOPES);
	const body = await read(accessToken, account, {
		method: "GET",
		endpoint: { kind: "version", scriptId, versionNumber },
	});
	return isRefusal(body) ? body : toVersion(body);
}

/** A script's deployments, in Google's order. */
export async function listDeployments(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	page: { limit: number; pageToken?: string },
): Promise<Paged<Deployment> | ScriptRefusal> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_DEPLOY_SCOPES);
	return pages(accessToken, account, { kind: "deployments", scriptId }, "deployments", toDeployment, {
		...page,
		pages: LIST_PAGES,
	});
}

/** One deployment of a script. */
export async function readDeployment(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	deploymentId: string,
): Promise<Deployment | ScriptRefusal> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_DEPLOY_SCOPES);
	const body = await read(accessToken, account, {
		method: "GET",
		endpoint: { kind: "deployment", scriptId, deploymentId },
	});
	return isRefusal(body) ? body : toDeployment(body);
}

// ---------------------------------------------------------------------------
// Executions and metrics
// ---------------------------------------------------------------------------

export interface Process {
	projectName?: string;
	functionName?: string;
	processType?: string;
	processStatus?: string;
	userAccessLevel?: string;
	startTime?: string;
	/** As Google gives it: seconds with an `s`, such as `1.5s`. */
	duration?: string;
	runtimeVersion?: string;
}

function toProcess(raw: unknown): Process {
	const process = record(raw) ?? {};
	return {
		projectName: text(process.projectName),
		functionName: text(process.functionName),
		processType: text(process.processType),
		processStatus: text(process.processStatus),
		userAccessLevel: text(process.userAccessLevel),
		startTime: text(process.startTime),
		duration: text(process.duration),
		runtimeVersion: text(process.runtimeVersion),
	};
}

export interface ProcessFilter {
	/** The executions of this script, by anyone the account may see. Omitted: the account's own executions of any script. */
	scriptId?: string;
	deploymentId?: string;
	functionName?: string;
	/** RFC 3339 timestamps, sent as given. */
	startTime?: string;
	endTime?: string;
	statuses?: string[];
	types?: string[];
	limit: number;
	pageToken?: string;
}

export interface ProcessListing {
	processes: Process[];
	nextPageToken?: string;
}

/** One page of executions, in Google's order. */
export async function listProcesses(
	env: Env,
	client: GoogleClient,
	account: string,
	filter: ProcessFilter,
): Promise<ProcessListing | ScriptRefusal> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_PROCESSES_SCOPES);
	const prefix = filter.scriptId === undefined ? "userProcessFilter" : "scriptProcessFilter";
	const query = new URLSearchParams({ pageSize: String(filter.limit) });
	if (filter.pageToken) query.set("pageToken", filter.pageToken);
	for (const [name, value] of [
		["deploymentId", filter.deploymentId],
		["functionName", filter.functionName],
		["startTime", filter.startTime],
		["endTime", filter.endTime],
	] as const) {
		if (value !== undefined) query.set(`${prefix}.${name}`, value);
	}
	for (const status of filter.statuses ?? []) query.append(`${prefix}.statuses`, status);
	for (const type of filter.types ?? []) query.append(`${prefix}.types`, type);
	const endpoint =
		filter.scriptId === undefined
			? ({ kind: "processes" } as const)
			: ({ kind: "scriptProcesses", scriptId: filter.scriptId } as const);
	const body = await read(accessToken, account, { method: "GET", endpoint, query });
	if (isRefusal(body)) return body;
	return { processes: list(body.processes).map(toProcess), nextPageToken: pageTokenOf(body) };
}

export interface MetricValue {
	/** A count, as Google's decimal string. Absent when Google gave none for the interval. */
	value?: string;
	startTime?: string;
	endTime?: string;
}

export interface Metrics {
	activeUsers: MetricValue[];
	totalExecutions: MetricValue[];
	failedExecutions: MetricValue[];
}

function toMetricValues(raw: unknown): MetricValue[] {
	return list(raw).map((item) => {
		const metric = record(item) ?? {};
		return { value: text(metric.value), startTime: text(metric.startTime), endTime: text(metric.endTime) };
	});
}

/** A script's usage metrics, per day or per week, optionally for one deployment. */
export async function readMetrics(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	granularity: "DAILY" | "WEEKLY",
	deploymentId?: string,
): Promise<Metrics | ScriptRefusal> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_METRICS_SCOPES);
	const query = new URLSearchParams({ metricsGranularity: granularity });
	if (deploymentId !== undefined) query.set("metricsFilter.deploymentId", deploymentId);
	const body = await read(accessToken, account, { method: "GET", endpoint: { kind: "metrics", scriptId }, query });
	if (isRefusal(body)) return body;
	return {
		activeUsers: toMetricValues(body.activeUsers),
		totalExecutions: toMetricValues(body.totalExecutions),
		failedExecutions: toMetricValues(body.failedExecutions),
	};
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Creates a script project: standalone, or with `parentId` bound to that Doc, Sheet, Form or Slides file. */
export async function createProject(
	env: Env,
	client: GoogleClient,
	account: string,
	title: string,
	parentId?: string,
): Promise<Project | ScriptRefusal | Unconfirmed> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_WRITE_SCOPES);
	const body = parentId === undefined ? { title } : { title, parentId };
	const created = await sendOnce(account, () =>
		scriptFetch(accessToken, { method: "POST", endpoint: { kind: "projects" }, body }),
	);
	return isRefusal(created) || isUnconfirmed(created) ? created : toProject(created);
}

/** gmux's own reason for not attempting a write. No write was made. */
export interface Declined {
	declined: string;
}

export function isDeclined(value: object): value is Declined {
	return "declined" in value;
}

/** A file a content change gives. In a merge, `type` may be left out when exactly one file has that name. */
export interface FileChange {
	name: string;
	type?: ScriptFileType;
	source: string;
}

/** A file a merge takes out of the project. `type` may be left out when exactly one file has that name. */
export interface FileRemoval {
	name: string;
	type?: ScriptFileType;
}

export interface FileRef {
	name: string;
	type: string;
}

export interface MergePlan {
	files: ScriptFileInput[];
	added: FileRef[];
	replaced: FileRef[];
	removed: FileRef[];
	kept: FileRef[];
}

const keyOf = (file: FileRef) => `${file.type}\n${file.name}`;

/**
 * The whole set of files a merge writes back: the project's current files,
 * with each given file laid over the one of the same name and type (or added)
 * and each removal taken out. A file given without a type matches by name
 * only when exactly one current file has that name; otherwise nothing can
 * say which is meant and the merge is declined. Pure: exported for the tests.
 */
export function mergeFiles(
	current: ScriptFile[],
	changes: FileChange[],
	removals: FileRemoval[],
): MergePlan | Declined {
	const merged = new Map<string, ScriptFileInput>();
	for (const file of current) {
		if (file.name === "") continue;
		merged.set(keyOf(file), { name: file.name, type: file.type as ScriptFileType, source: file.source });
	}
	const resolve = (name: string, type: ScriptFileType | undefined, adding: boolean): FileRef | Declined => {
		if (type !== undefined) return { name, type };
		const sameName = [...merged.values()].filter((file) => file.name === name);
		if (sameName.length === 1) return { name, type: sameName[0].type };
		return {
			declined:
				sameName.length === 0
					? `No file named "${name}" is in the project${adding ? ", so a new one needs its `type`: SERVER_JS, HTML or JSON" : ""}.`
					: `The project has ${sameName.length} files named "${name}" (${sameName.map((file) => file.type).join(", ")}): give its \`type\`.`,
		};
	};

	const added: FileRef[] = [];
	const replaced: FileRef[] = [];
	const removed: FileRef[] = [];
	const touched = new Set<string>();
	for (const change of changes) {
		const ref = resolve(change.name, change.type, true);
		if ("declined" in ref) return ref;
		const key = keyOf(ref);
		if (touched.has(key)) return { declined: `File "${ref.name}" (${ref.type}) is given twice.` };
		touched.add(key);
		(merged.has(key) ? replaced : added).push(ref);
		merged.set(key, { name: ref.name, type: ref.type as ScriptFileType, source: change.source });
	}
	for (const removal of removals) {
		const ref = resolve(removal.name, removal.type, false);
		if ("declined" in ref) return ref;
		const key = keyOf(ref);
		if (touched.has(key)) return { declined: `File "${ref.name}" (${ref.type}) is both given and removed.` };
		if (!merged.has(key)) return { declined: `No file named "${ref.name}" of type ${ref.type} is in the project.` };
		if (ref.type === "JSON" && ref.name === MANIFEST_NAME) {
			return { declined: "The manifest (appsscript, JSON) can't be removed: every project has one." };
		}
		touched.add(key);
		merged.delete(key);
		removed.push(ref);
	}
	const files = [...merged.values()];
	const kept = files.filter((file) => !touched.has(keyOf(file))).map(({ name, type }) => ({ name, type }));
	return { files, added, replaced, removed, kept };
}

export interface ContentChange {
	/** `merge` reads the project and writes the whole set back; `replace_all` writes exactly the files given. */
	mode: "merge" | "replace_all";
	files: FileChange[];
	/** Merge only: files to take out. */
	remove: FileRemoval[];
}

export interface ContentWritten {
	/** The files Google reports the project holds after the write; undefined when its answer named none. */
	after?: ScriptFile[];
	/** What the write did to each file, as gmux sent it. In `replace_all`, `removed` and `kept` aren't known and are empty. */
	added: FileRef[];
	replaced: FileRef[];
	removed: FileRef[];
	kept: FileRef[];
	/** How many files were sent. */
	sent: number;
}

/**
 * Changes a project's files. Google's updateContent replaces every file with
 * the files sent, so `merge` reads the current files first and sends the
 * whole set back with the change applied, and only `replace_all` sends just
 * what was given. Nothing holds the project still between a merge's read and
 * its write: a change someone else saves in that moment is overwritten.
 */
export async function updateContent(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	change: ContentChange,
): Promise<ContentWritten | ScriptRefusal | Unconfirmed | Declined | TooLarge> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_WRITE_SCOPES);
	let plan: MergePlan;
	if (change.mode === "merge") {
		const current = await fetchContent(accessToken, account, scriptId);
		if (!Array.isArray(current)) return current;
		const merged = mergeFiles(current, change.files, change.remove);
		if ("declined" in merged) return merged;
		plan = merged;
	} else {
		const files: ScriptFileInput[] = [];
		for (const file of change.files) {
			if (file.type === undefined) return { declined: `File "${file.name}" needs its \`type\` in replace_all mode.` };
			files.push({ name: file.name, type: file.type, source: file.source });
		}
		plan = { files, added: [], replaced: [], removed: [], kept: [] };
	}
	const problem = contentProblem(plan.files);
	if (problem) return { declined: `${problem[0].toUpperCase()}${problem.slice(1)}.` };
	const written = await sendOnce(account, () =>
		scriptFetch(accessToken, { method: "PUT", endpoint: { kind: "content", scriptId }, body: { files: plan.files } }),
	);
	if (isRefusal(written) || isUnconfirmed(written)) return written;
	return {
		after: Array.isArray(written.files) ? written.files.map(toFile) : undefined,
		added: plan.added,
		replaced: plan.replaced,
		removed: plan.removed,
		kept: plan.kept,
		sent: plan.files.length,
	};
}

/** Cuts a new, immutable version from the project's current files. */
export async function createVersion(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
	description?: string,
): Promise<Version | ScriptRefusal | Unconfirmed> {
	const accessToken = await scriptToken(env, client, account, SCRIPT_WRITE_SCOPES);
	const created = await sendOnce(account, () =>
		scriptFetch(accessToken, {
			method: "POST",
			endpoint: { kind: "versions", scriptId },
			body: description === undefined ? {} : { description },
		}),
	);
	return isRefusal(created) || isUnconfirmed(created) ? created : toVersion(created);
}

/** A Drive file that was asked to be trashed as a script project and is something else. Nothing was changed. */
export interface NotAScript {
	notAScript: string;
	name?: string;
}

/**
 * Moves a script project to the Drive trash, through the Drive layer's own
 * trash (a metadata change, never a delete). The file is read first and left
 * alone unless Drive says it is a script project, as the reference checks
 * before its delete. A script bound to a document has no Drive file of its
 * own, so Drive answers that it isn't there.
 */
export async function trashProject(
	env: Env,
	client: GoogleClient,
	account: string,
	scriptId: string,
): Promise<WriteOutcome | NotAScript> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	// An id Drive's own guard wouldn't take as a file id names no file.
	if (!isDriveId(scriptId)) return { refused: "not_found" };
	const params = new URLSearchParams({ supportsAllDrives: "true", fields: "id,name,mimeType,trashed" });
	const response = await driveRequest(accessToken, account, `${DRIVE_PREFIX}files/${scriptId}?${params}`);
	if (!response.ok) {
		const refusal = await driveRefusal(response, "read");
		if (refusal) return refusal;
		throw await apiError(account, response, DRIVE_API);
	}
	const file = await json(response, account);
	const mimeType = text(file.mimeType);
	if (mimeType !== SCRIPT_MIME) return { notAScript: mimeType ?? "", name: text(file.name) };
	return setTrashed(env, client, account, scriptId, true);
}

// ---------------------------------------------------------------------------
// The two capabilities that ship off
// ---------------------------------------------------------------------------

/** A run or a deployment write that wasn't attempted because its capability is off. No request was made, not even a token refresh. */
export interface SwitchedOff {
	switchedOff: "run" | "deploy";
}

export function isSwitchedOff(value: object): value is SwitchedOff {
	return "switchedOff" in value;
}

export interface RunArgs {
	scriptId: string;
	functionName: string;
	parameters?: unknown[];
	/** Run the latest saved code, not the deployed version. Google allows it to the script's owner only. */
	devMode: boolean;
	/** The API-executable deployment to address. Omitted: the versioned one with the highest version number. */
	deploymentId?: string;
}

export interface StackFrame {
	function?: string;
	lineNumber?: number;
}

export interface RunOutcome {
	/** The deployment the run was addressed to. */
	deploymentId: string;
	/** What the function returned, when it returned. Untrusted: whatever the script produced. */
	result?: unknown;
	/** True when Google's answer carried a `response`, so `result` is the function's own (possibly empty) return. */
	returned: boolean;
	/** The script's own failure, from an answer that was still HTTP 200. Untrusted text. */
	failure?: { message?: string; errorType?: string; stack: StackFrame[] };
}

/** A run that wasn't attempted: the script has no versioned API-executable deployment to address. */
export interface NoDeployment {
	noDeployment: true;
	/** False when the script has more deployments than were read to look for one. */
	searchedAll: boolean;
}

/**
 * Runs one function of a script, with the account's authority. `enabled` is
 * the run capability; it is checked before anything else, a token refresh
 * included, and every caller but the tests leaves it at the shipped constant.
 *
 * The run is addressed to an API-executable deployment: the one named, or
 * else the versioned one with the highest version number. A run isn't safe to
 * repeat, so an answer that didn't arrive or couldn't be read is Unconfirmed.
 */
export async function runFunction(
	env: Env,
	client: GoogleClient,
	account: string,
	args: RunArgs,
	enabled: boolean = SCRIPT_RUN_ENABLED, // GMX-20: replace this default with the account's run switch
): Promise<RunOutcome | SwitchedOff | NoDeployment | ScriptRefusal | Unconfirmed> {
	if (enabled !== true) return { switchedOff: "run" };
	const accessToken = await scriptToken(env, client, account, SCRIPT_RUN_SCOPES);
	let deploymentId = args.deploymentId;
	if (deploymentId === undefined) {
		const found = await pages(
			accessToken,
			account,
			{ kind: "deployments", scriptId: args.scriptId },
			"deployments",
			toDeployment,
			{ limit: RUN_LOOKUP_PAGES * PAGE_SIZE, pages: RUN_LOOKUP_PAGES },
		);
		if (isRefusal(found)) return found;
		const candidates = found.items.filter(
			(deployment) =>
				deployment.deploymentId !== undefined &&
				deployment.versionNumber !== undefined &&
				deployment.entryPoints.some((entry) => entry.type === "EXECUTION_API"),
		);
		candidates.sort((a, b) => (b.versionNumber ?? 0) - (a.versionNumber ?? 0));
		deploymentId = candidates[0]?.deploymentId;
		if (deploymentId === undefined) {
			return { noDeployment: true, searchedAll: found.nextPageToken === undefined && found.cutShort === undefined };
		}
	}
	const target = deploymentId;
	const answer = await sendOnce(
		account,
		() =>
			scriptRunFetch(accessToken, enabled, {
				target,
				function: args.functionName,
				parameters: args.parameters,
				devMode: args.devMode,
			}),
		async (response) => {
			// A 403 for a missing scope is about the script's own scopes here, which no reconnect adds.
			if (response.status === 403) {
				const reasons = await errorReasonsOf(response);
				if (reasons.some((reason) => SCOPE_REASONS.includes(reason))) {
					return { ...(await rejection(response.clone())), scopes: true };
				}
			}
			return refusalOf(response);
		},
	);
	if (isRefusal(answer) || isUnconfirmed(answer)) return answer;
	const error = record(answer.error);
	if (error) {
		const detail =
			list(error.details)
				.map(record)
				.find((item) => item !== undefined) ?? {};
		return {
			deploymentId: target,
			returned: false,
			failure: {
				message: text(detail.errorMessage) ?? text(error.message),
				errorType: text(detail.errorType),
				stack: list(detail.scriptStackTraceElements).map((raw) => {
					const frame = record(raw) ?? {};
					return { function: text(frame.function), lineNumber: whole(frame.lineNumber) };
				}),
			},
		};
	}
	const response = record(answer.response);
	return { deploymentId: target, returned: response !== undefined, result: response?.result };
}

export interface NewDeployment {
	scriptId: string;
	description: string;
	/** The version to deploy. Omitted: a new version is cut from the current files first. */
	versionNumber?: number;
	/** The description of the version cut when `versionNumber` is omitted. Defaults to `description`. */
	versionDescription?: string;
	manifestFileName?: string;
}

export interface DeploymentCreated {
	/** The version cut on the way, when none was named. It exists whatever became of the deployment. */
	versionCut?: Version | Unconfirmed;
	/** What became of the deployment itself; undefined when the version step ended the call. */
	deployment?: Deployment | ScriptRefusal | Unconfirmed;
	/** Why the call stopped before the deployment, when it did. */
	stopped?: ScriptRefusal | { noVersionNumber: true };
}

async function deployWrite(
	accessToken: string,
	account: string,
	enabled: boolean,
	request: ScriptDeployRequest,
): Promise<Record<string, unknown> | ScriptRefusal | Unconfirmed> {
	return sendOnce(account, () => scriptDeployFetch(accessToken, enabled, request));
}

/**
 * Creates a deployment, which publishes the code at that version. `enabled`
 * is the deploy capability; it is checked before anything else, a token
 * refresh and the version cut included, and every caller but the tests leaves
 * it at the shipped constant.
 */
export async function createDeployment(
	env: Env,
	client: GoogleClient,
	account: string,
	args: NewDeployment,
	enabled: boolean = SCRIPT_DEPLOY_ENABLED, // GMX-20: replace this default with the account's deploy switch
): Promise<DeploymentCreated | SwitchedOff> {
	if (enabled !== true) return { switchedOff: "deploy" };
	const cutting = args.versionNumber === undefined;
	const accessToken = await scriptToken(
		env,
		client,
		account,
		cutting ? [...SCRIPT_DEPLOY_SCOPES, ...SCRIPT_WRITE_SCOPES] : SCRIPT_DEPLOY_SCOPES,
	);
	let versionNumber = args.versionNumber;
	let versionCut: Version | Unconfirmed | undefined;
	if (versionNumber === undefined) {
		const cut = await sendOnce(account, () =>
			scriptFetch(accessToken, {
				method: "POST",
				endpoint: { kind: "versions", scriptId: args.scriptId },
				body: { description: args.versionDescription ?? args.description },
			}),
		);
		if (isRefusal(cut)) return { stopped: cut };
		if (isUnconfirmed(cut)) return { versionCut: cut };
		versionCut = toVersion(cut);
		versionNumber = versionCut.versionNumber;
		if (versionNumber === undefined) return { versionCut, stopped: { noVersionNumber: true } };
	}
	const config: DeploymentConfigInput & { versionNumber: number } = { versionNumber, description: args.description };
	if (args.manifestFileName !== undefined) config.manifestFileName = args.manifestFileName;
	const created = await deployWrite(accessToken, account, enabled, {
		action: "create",
		scriptId: args.scriptId,
		config,
	});
	return { versionCut, deployment: isRefusal(created) || isUnconfirmed(created) ? created : toDeployment(created) };
}

export interface DeploymentChange {
	scriptId: string;
	deploymentId: string;
	description?: string;
	/** The version to point the deployment at. */
	versionNumber?: number;
}

/**
 * Changes a deployment's description or the version it serves, which changes
 * what is published. The deployment is read first and its config sent back
 * whole with the change laid over it, as the reference does. `enabled` is the
 * deploy capability, checked before anything else.
 */
export async function updateDeployment(
	env: Env,
	client: GoogleClient,
	account: string,
	args: DeploymentChange,
	enabled: boolean = SCRIPT_DEPLOY_ENABLED, // GMX-20: replace this default with the account's deploy switch
): Promise<{ before: Deployment; after: Deployment } | SwitchedOff | ScriptRefusal | Unconfirmed> {
	if (enabled !== true) return { switchedOff: "deploy" };
	const accessToken = await scriptToken(env, client, account, SCRIPT_DEPLOY_SCOPES);
	const { scriptId, deploymentId } = args;
	const current = await read(accessToken, account, {
		method: "GET",
		endpoint: { kind: "deployment", scriptId, deploymentId },
	});
	if (isRefusal(current)) return current;
	const before = toDeployment(current);
	const config: DeploymentConfigInput = {};
	const versionNumber = args.versionNumber ?? before.versionNumber;
	if (versionNumber !== undefined) config.versionNumber = versionNumber;
	const description = args.description ?? before.description;
	if (description !== undefined) config.description = description;
	if (before.manifestFileName !== undefined) config.manifestFileName = before.manifestFileName;
	const updated = await deployWrite(accessToken, account, enabled, {
		action: "update",
		scriptId,
		deploymentId,
		config,
	});
	return isRefusal(updated) || isUnconfirmed(updated) ? updated : { before, after: toDeployment(updated) };
}

/**
 * Deletes a deployment, which unpublishes what it served: a web app at its
 * address stops answering. Read first, so the result can say what was
 * deleted: Google's own answer to a delete is empty. `enabled` is the deploy
 * capability, checked before anything else.
 */
export async function deleteDeployment(
	env: Env,
	client: GoogleClient,
	account: string,
	args: { scriptId: string; deploymentId: string },
	enabled: boolean = SCRIPT_DEPLOY_ENABLED, // GMX-20: replace this default with the account's deploy switch
): Promise<{ before: Deployment } | SwitchedOff | ScriptRefusal | Unconfirmed> {
	if (enabled !== true) return { switchedOff: "deploy" };
	const accessToken = await scriptToken(env, client, account, SCRIPT_DEPLOY_SCOPES);
	const { scriptId, deploymentId } = args;
	const current = await read(accessToken, account, {
		method: "GET",
		endpoint: { kind: "deployment", scriptId, deploymentId },
	});
	if (isRefusal(current)) return current;
	const deleted = await deployWrite(accessToken, account, enabled, { action: "delete", scriptId, deploymentId });
	// A 2xx to a delete is the whole answer, whatever its body: an unreadable one is still a delete.
	if (isRefusal(deleted)) return deleted;
	if (isUnconfirmed(deleted) && deleted.unconfirmed !== "unreadable_answer") return deleted;
	return { before: toDeployment(current) };
}
