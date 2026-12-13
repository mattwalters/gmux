// The only place gmux builds a Google Tasks API request. Every Tasks call goes
// through tasksFetch, which takes a description of the request, never a path,
// and builds the URL itself from an allowlist: one host, six path shapes, and
// the methods each shape may be called with. A task list id or task id is one
// encoded path segment, so a caller-supplied id can't reach a different
// endpoint, or another API.
//
// The query is allowlisted too. A read may carry only the list parameters
// named in READ_PARAMS. A write takes no query of its caller's: where a task
// goes (under which parent, after which sibling, into which list) is given as
// ids, checked here like any other id, and set by this file. A write's body
// may carry only the fields in LIST_FIELDS or TASK_FIELDS.
//
// Unlike the Drive and Gmail guards, this one allows DELETE: deleting a task
// and deleting a task list are tools (GMX-24). test/tasks-api.test.ts scans
// the source for anyone who talks to Tasks another way.

const ORIGIN = "https://tasks.googleapis.com";
const BASE = "/tasks/v1";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class TasksGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Tasks code refused a request: ${reason}`);
		this.name = "TasksGuardError";
	}
}

export type TasksEndpoint =
	| { kind: "taskLists" }
	| { kind: "taskList"; taskListId: string }
	| { kind: "clear"; taskListId: string }
	| { kind: "tasks"; taskListId: string }
	| { kind: "task"; taskListId: string; taskId: string }
	| { kind: "move"; taskListId: string; taskId: string };

export type TasksMethod = "GET" | "POST" | "PATCH" | "DELETE";

/** Where a created or moved task goes. Each is an id, validated here. */
export interface TaskPlacement {
	/** The task it becomes a subtask of. Omitted, it sits at the top level. */
	parent?: string;
	/** The sibling it comes after. Omitted, it comes first among its siblings. */
	previous?: string;
	/** A move only: the list it moves into. */
	destinationTaskListId?: string;
}

export interface TasksRequest {
	method: TasksMethod;
	endpoint: TasksEndpoint;
	/** Query parameters, for a GET of a collection only. */
	query?: URLSearchParams;
	/** For creating a task (POST on `tasks`) or moving one (`move`) only. */
	placement?: TaskPlacement;
	/** A JSON body: the fields of a task list or a task being created or changed. */
	body?: Record<string, unknown>;
}

/** Which methods each path shape answers to. Anything else never reaches fetch. */
const METHODS: Record<TasksEndpoint["kind"], readonly TasksMethod[]> = {
	taskLists: ["GET", "POST"],
	taskList: ["GET", "PATCH", "DELETE"],
	clear: ["POST"],
	tasks: ["GET", "POST"],
	task: ["GET", "PATCH", "DELETE"],
	move: ["POST"],
};

/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<TasksEndpoint["kind"], RegExp> = {
	taskLists: /^\/tasks\/v1\/users\/@me\/lists$/,
	taskList: /^\/tasks\/v1\/users\/@me\/lists\/[^/]+$/,
	clear: /^\/tasks\/v1\/lists\/[^/]+\/clear$/,
	tasks: /^\/tasks\/v1\/lists\/[^/]+\/tasks$/,
	task: /^\/tasks\/v1\/lists\/[^/]+\/tasks\/[^/]+$/,
	move: /^\/tasks\/v1\/lists\/[^/]+\/tasks\/[^/]+\/move$/,
};

/** The query parameters a list read may carry. */
const READ_PARAMS: Partial<Record<TasksEndpoint["kind"], ReadonlySet<string>>> = {
	taskLists: new Set(["maxResults", "pageToken"]),
	tasks: new Set([
		"maxResults",
		"pageToken",
		"showCompleted",
		"showDeleted",
		"showHidden",
		"showAssigned",
		"completedMin",
		"completedMax",
		"dueMin",
		"dueMax",
		"updatedMin",
	]),
};

const LIST_FIELDS = new Set(["title"]);
const NEW_TASK_FIELDS = new Set(["title", "notes", "due"]);
/** `completed` is here only so reopening a task can clear it (null). */
const TASK_FIELDS = new Set(["title", "notes", "due", "status", "completed"]);
const STATUSES = ["needsAction", "completed"];

function isSafeId(id: string): boolean {
	if (id.length === 0 || id.length > 1024 || id === "." || id === "..") return false;
	for (let i = 0; i < id.length; i++) {
		const code = id.charCodeAt(i);
		// Printable ASCII only, and nothing that could end or re-open a path segment.
		if (code <= 0x20 || code >= 0x7f || "/\\?%#".includes(id[i])) return false;
	}
	return true;
}

/** A task list id as Google writes them, or `@default` for the account's own first list. */
export function isTaskListId(id: string): boolean {
	return isSafeId(id);
}

/** A task id as Google writes them. */
export function isTaskId(id: string): boolean {
	return isSafeId(id);
}

function listSegment(id: string): string {
	if (!isTaskListId(id)) throw new TasksGuardError("not a task list id");
	return encodeURIComponent(id);
}

function taskSegment(id: string): string {
	if (!isTaskId(id)) throw new TasksGuardError("not a task id");
	return encodeURIComponent(id);
}

function pathOf(endpoint: TasksEndpoint): string {
	switch (endpoint.kind) {
		case "taskLists":
			return `${BASE}/users/@me/lists`;
		case "taskList":
			return `${BASE}/users/@me/lists/${listSegment(endpoint.taskListId)}`;
		case "clear":
			return `${BASE}/lists/${listSegment(endpoint.taskListId)}/clear`;
		case "tasks":
			return `${BASE}/lists/${listSegment(endpoint.taskListId)}/tasks`;
		case "task":
			return `${BASE}/lists/${listSegment(endpoint.taskListId)}/tasks/${taskSegment(endpoint.taskId)}`;
		case "move":
			return `${BASE}/lists/${listSegment(endpoint.taskListId)}/tasks/${taskSegment(endpoint.taskId)}/move`;
		default:
			throw new TasksGuardError("unknown endpoint");
	}
}

/** Which body, if any, this method on this path shape takes: the set of fields it may carry. */
function bodyFields(method: TasksMethod, kind: TasksEndpoint["kind"]): ReadonlySet<string> | undefined {
	if (kind === "taskLists" && method === "POST") return LIST_FIELDS;
	if (kind === "taskList" && method === "PATCH") return LIST_FIELDS;
	if (kind === "tasks" && method === "POST") return NEW_TASK_FIELDS;
	if (kind === "task" && method === "PATCH") return TASK_FIELDS;
	return undefined;
}

function assertWritable(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
	if (Object.keys(body).length === 0) throw new TasksGuardError("a write needs at least one field");
	for (const [field, value] of Object.entries(body)) {
		if (!allowed.has(field)) throw new TasksGuardError(`a write may not carry "${field}"`);
		if (field === "completed") {
			if (value !== null) throw new TasksGuardError('"completed" may only be cleared');
		} else if (field === "due") {
			if (value !== null && typeof value !== "string") throw new TasksGuardError('"due" must be a string or null');
		} else if (typeof value !== "string") {
			throw new TasksGuardError(`"${field}" must be a string`);
		} else if (field === "status" && !STATUSES.includes(value)) {
			throw new TasksGuardError("not a task status");
		}
	}
}

function setPlacement(url: URL, kind: TasksEndpoint["kind"], placement: TaskPlacement): void {
	for (const key of Object.keys(placement)) {
		if (key !== "parent" && key !== "previous" && key !== "destinationTaskListId") {
			throw new TasksGuardError(`unknown placement "${key}"`);
		}
	}
	const { parent, previous, destinationTaskListId } = placement;
	if (parent !== undefined) {
		if (!isTaskId(parent)) throw new TasksGuardError("not a task id");
		url.searchParams.set("parent", parent);
	}
	if (previous !== undefined) {
		if (!isTaskId(previous)) throw new TasksGuardError("not a task id");
		url.searchParams.set("previous", previous);
	}
	if (destinationTaskListId !== undefined) {
		if (kind !== "move") throw new TasksGuardError("only a move names a destination list");
		if (!isTaskListId(destinationTaskListId)) throw new TasksGuardError("not a task list id");
		url.searchParams.set("destinationTasklist", destinationTaskListId);
	}
}

/**
 * The exact URL and init for a Tasks request, or a TasksGuardError. Exported
 * so the tests can see what would be sent without sending it.
 */
export function buildTasksRequest(accessToken: string, request: TasksRequest): { url: URL; init: RequestInit } {
	const { method, endpoint } = request;
	if (!Object.hasOwn(METHODS, endpoint.kind) || !METHODS[endpoint.kind].includes(method)) {
		throw new TasksGuardError(`${method} is not allowed on ${endpoint.kind}`);
	}
	const url = new URL(pathOf(endpoint), ORIGIN);
	if (url.origin !== ORIGIN || !PATH_SHAPE[endpoint.kind].test(url.pathname)) {
		throw new TasksGuardError(`${url.hostname}${url.pathname} is not a Tasks path gmux uses`);
	}

	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };

	if (method === "GET") {
		if (request.body || request.placement) throw new TasksGuardError("a GET takes no body and no placement");
		if (request.query) {
			const allowed = READ_PARAMS[endpoint.kind];
			if (!allowed) throw new TasksGuardError(`a GET of ${endpoint.kind} takes no query`);
			for (const name of request.query.keys()) {
				if (!allowed.has(name)) throw new TasksGuardError(`a read may not carry "${name}"`);
			}
			url.search = request.query.toString();
		}
		return { url, init };
	}

	if (request.query) throw new TasksGuardError("a write takes no query of the caller's");
	if (request.placement) {
		const placed = (endpoint.kind === "tasks" && method === "POST") || endpoint.kind === "move";
		if (!placed) throw new TasksGuardError(`${method} on ${endpoint.kind} takes no placement`);
		setPlacement(url, endpoint.kind, request.placement);
	}
	const allowed = bodyFields(method, endpoint.kind);
	if (!allowed) {
		if (request.body) throw new TasksGuardError(`${method} on ${endpoint.kind} takes no body`);
		return { url, init };
	}
	if (!request.body) throw new TasksGuardError(`${method} on ${endpoint.kind} needs a body`);
	assertWritable(request.body, allowed);
	headers.set("Content-Type", "application/json");
	init.body = JSON.stringify(request.body);
	return { url, init };
}

/** Calls the Tasks API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function tasksFetch(accessToken: string, request: TasksRequest): Promise<Response> {
	const { url, init } = buildTasksRequest(accessToken, request);
	return fetch(url, init);
}
