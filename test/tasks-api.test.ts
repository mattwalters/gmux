/// <reference types="vite/client" />
// The Tasks guard (src/tasks-api.ts): the one function every Tasks request
// goes through. These tests hold three lines: a caller-supplied id can't reach
// another endpoint, a request carries only the methods, parameters and fields
// gmux uses, and no other source file talks to Tasks.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildTasksRequest,
	isTaskId,
	isTaskListId,
	type TasksEndpoint,
	TasksGuardError,
	type TasksMethod,
	type TasksRequest,
	tasksFetch,
} from "../src/tasks-api.js";

const ROOT = "https://tasks.googleapis.com/tasks/v1";
const LISTS: TasksEndpoint = { kind: "taskLists" };
const LIST: TasksEndpoint = { kind: "taskList", taskListId: "list1" };
const CLEAR: TasksEndpoint = { kind: "clear", taskListId: "list1" };
const TASKS: TasksEndpoint = { kind: "tasks", taskListId: "list1" };
const TASK: TasksEndpoint = { kind: "task", taskListId: "list1", taskId: "task1" };
const MOVE: TasksEndpoint = { kind: "move", taskListId: "list1", taskId: "task1" };

afterEach(() => {
	vi.restoreAllMocks();
});

/** Asserts the request is refused and that fetch never runs. */
async function refused(request: TasksRequest) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildTasksRequest("token", request)).toThrow(TasksGuardError);
	await expect(tasksFetch("token", request)).rejects.toThrow("gmux Tasks code refused");
	expect(fetchSpy).not.toHaveBeenCalled();
}

describe("the paths it builds", () => {
	it.each<[TasksRequest, string]>([
		[
			{ method: "GET", endpoint: LISTS, query: new URLSearchParams({ maxResults: "1000" }) },
			`${ROOT}/users/@me/lists?maxResults=1000`,
		],
		[{ method: "POST", endpoint: LISTS, body: { title: "Errands" } }, `${ROOT}/users/@me/lists`],
		[{ method: "GET", endpoint: LIST }, `${ROOT}/users/@me/lists/list1`],
		[{ method: "PATCH", endpoint: LIST, body: { title: "Errands" } }, `${ROOT}/users/@me/lists/list1`],
		[{ method: "DELETE", endpoint: LIST }, `${ROOT}/users/@me/lists/list1`],
		[{ method: "POST", endpoint: CLEAR }, `${ROOT}/lists/list1/clear`],
		[
			{ method: "GET", endpoint: TASKS, query: new URLSearchParams({ showHidden: "true" }) },
			`${ROOT}/lists/list1/tasks?showHidden=true`,
		],
		[
			{ method: "POST", endpoint: TASKS, body: { title: "Milk" }, placement: { parent: "p1", previous: "s1" } },
			`${ROOT}/lists/list1/tasks?parent=p1&previous=s1`,
		],
		[{ method: "GET", endpoint: TASK }, `${ROOT}/lists/list1/tasks/task1`],
		[{ method: "PATCH", endpoint: TASK, body: { status: "completed" } }, `${ROOT}/lists/list1/tasks/task1`],
		[{ method: "DELETE", endpoint: TASK }, `${ROOT}/lists/list1/tasks/task1`],
		[{ method: "POST", endpoint: MOVE }, `${ROOT}/lists/list1/tasks/task1/move`],
		[
			{ method: "POST", endpoint: MOVE, placement: { parent: "p1", previous: "s1", destinationTaskListId: "list2" } },
			`${ROOT}/lists/list1/tasks/task1/move?parent=p1&previous=s1&destinationTasklist=list2`,
		],
	])("builds %j", async (request, expected) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await tasksFetch("ya29.token", request);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe(request.method);
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
		expect((init as RequestInit).body).toBe(request.body ? JSON.stringify(request.body) : undefined);
	});

	it("keeps an id with reserved characters as one encoded segment", () => {
		const { url } = buildTasksRequest("token", {
			method: "GET",
			endpoint: { kind: "task", taskListId: "@default", taskId: "a+b" },
		});
		expect(url.pathname).toBe("/tasks/v1/lists/%40default/tasks/a%2Bb");
		const moved = buildTasksRequest("token", {
			method: "POST",
			endpoint: MOVE,
			placement: { parent: "a&destinationTasklist=x", destinationTaskListId: "@default" },
		});
		expect([...moved.url.searchParams]).toEqual([
			["parent", "a&destinationTasklist=x"],
			["destinationTasklist", "@default"],
		]);
		expect(moved.url.search).toBe("?parent=a%26destinationTasklist%3Dx&destinationTasklist=%40default");
	});
});

describe("ids that would reach another endpoint", () => {
	// Each of these, spliced into a path unencoded, would name another list's
	// tasks, the clear or move endpoints, another API, or another host.
	const HOSTILE = [
		"",
		".",
		"..",
		"list1/clear",
		"list1/tasks/task1/move",
		"../users/@me/lists/list1",
		"../../../gmail/v1/users/me/messages",
		"../../../drive/v3/files",
		"list1?showDeleted=true",
		"list1%2Fclear",
		"list1%252Fclear",
		"list1\\clear",
		"list1 clear",
		"list1\nclear",
		"list1\u0000",
		"list1#x",
		"café",
		"//evil.example.com/x",
		"x".repeat(1025),
	];

	it.each(HOSTILE)("refuses %j as a task list id", async (id) => {
		expect(isTaskListId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "taskList", taskListId: id } });
		await refused({ method: "DELETE", endpoint: { kind: "taskList", taskListId: id } });
		await refused({ method: "POST", endpoint: { kind: "clear", taskListId: id } });
		await refused({ method: "GET", endpoint: { kind: "tasks", taskListId: id } });
		await refused({ method: "DELETE", endpoint: { kind: "task", taskListId: id, taskId: "task1" } });
		await refused({ method: "POST", endpoint: MOVE, placement: { destinationTaskListId: id } });
	});

	it.each(HOSTILE)("refuses %j as a task id", async (id) => {
		expect(isTaskId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "task", taskListId: "list1", taskId: id } });
		await refused({ method: "DELETE", endpoint: { kind: "task", taskListId: "list1", taskId: id } });
		await refused({ method: "POST", endpoint: { kind: "move", taskListId: "list1", taskId: id } });
		await refused({ method: "POST", endpoint: MOVE, placement: { parent: id } });
		await refused({ method: "POST", endpoint: MOVE, placement: { previous: id } });
		await refused({ method: "POST", endpoint: TASKS, body: { title: "x" }, placement: { parent: id } });
	});

	it("accepts the ids Google writes", () => {
		for (const id of ["@default", "MDQ4NTY3ODkwMTIzNDU2Nzg5MDE6MDow", "MTYyNTI4NjU5NTY0ODEwNDQ3Njc6MDow"]) {
			expect(isTaskListId(id), id).toBe(true);
		}
		for (const id of ["bFRqRzRfTnZ5VXpKNHNWSA", "MDQ4NTY3ODkwMTIzNDU2Nzg5MDE6MDo4MTU4NjEwMDI", "a-b_c"]) {
			expect(isTaskId(id), id).toBe(true);
		}
	});
});

describe("methods", () => {
	const NOT_ALLOWED: [TasksMethod | "PUT", TasksEndpoint][] = [
		["DELETE", LISTS],
		["PATCH", LISTS],
		["POST", LIST],
		["PUT", LIST],
		["GET", CLEAR],
		["DELETE", CLEAR],
		["DELETE", TASKS],
		["PATCH", TASKS],
		["POST", TASK],
		["PUT", TASK],
		["GET", MOVE],
		["DELETE", MOVE],
		["PATCH", MOVE],
	];

	it.each(NOT_ALLOWED)("refuses %s on %j", async (method, endpoint) => {
		await refused({ method: method as TasksMethod, endpoint });
		await refused({ method: method as TasksMethod, endpoint, body: { title: "x" } });
	});

	it("refuses an endpoint kind it doesn't know", async () => {
		await refused({ method: "GET", endpoint: { kind: "users", taskListId: "list1" } as unknown as TasksEndpoint });
		await refused({ method: "GET", endpoint: { kind: "__proto__" } as unknown as TasksEndpoint });
	});
});

describe("a read", () => {
	it("takes no body and no placement", async () => {
		await refused({ method: "GET", endpoint: TASKS, body: { title: "x" } });
		await refused({ method: "GET", endpoint: TASKS, placement: { parent: "p1" } });
	});

	it("carries only the list parameters gmux uses", async () => {
		await refused({ method: "GET", endpoint: TASKS, query: new URLSearchParams({ fields: "items(id)" }) });
		await refused({ method: "GET", endpoint: TASKS, query: new URLSearchParams({ alt: "media" }) });
		await refused({ method: "GET", endpoint: LISTS, query: new URLSearchParams({ showDeleted: "true" }) });
		await refused({ method: "GET", endpoint: TASK, query: new URLSearchParams({ maxResults: "1" }) });
		await refused({ method: "GET", endpoint: LIST, query: new URLSearchParams({ maxResults: "1" }) });
	});

	it("carries every filter a task list read takes", () => {
		const query = new URLSearchParams({
			maxResults: "100",
			pageToken: "t",
			showCompleted: "true",
			showDeleted: "false",
			showHidden: "true",
			showAssigned: "false",
			completedMin: "2026-12-01T00:00:00Z",
			completedMax: "2026-12-31T00:00:00Z",
			dueMin: "2026-12-01T00:00:00.000Z",
			dueMax: "2026-12-31T00:00:00.000Z",
			updatedMin: "2026-12-01T00:00:00Z",
		});
		const { url } = buildTasksRequest("token", { method: "GET", endpoint: TASKS, query });
		expect(url.search).toBe(`?${query}`);
	});
});

describe("a write", () => {
	it("takes no query from its caller", async () => {
		const query = new URLSearchParams({ destinationTasklist: "list2" });
		await refused({ method: "POST", endpoint: MOVE, query });
		await refused({ method: "POST", endpoint: TASKS, body: { title: "x" }, query });
		await refused({ method: "PATCH", endpoint: TASK, body: { title: "x" }, query });
		await refused({ method: "DELETE", endpoint: TASK, query });
		await refused({ method: "POST", endpoint: CLEAR, query });
	});

	it("takes a placement only where a task is created or moved", async () => {
		await refused({ method: "PATCH", endpoint: TASK, body: { title: "x" }, placement: { parent: "p1" } });
		await refused({ method: "DELETE", endpoint: TASK, placement: { parent: "p1" } });
		await refused({ method: "POST", endpoint: LISTS, body: { title: "x" }, placement: { parent: "p1" } });
		await refused({ method: "POST", endpoint: CLEAR, placement: { parent: "p1" } });
		// A new task goes into the list it is created in.
		await refused({
			method: "POST",
			endpoint: TASKS,
			body: { title: "x" },
			placement: { destinationTaskListId: "list2" },
		});
		await refused({ method: "POST", endpoint: MOVE, placement: { fields: "x" } as never });
	});

	it("needs a body to create or change, and takes none to delete, clear or move", async () => {
		await refused({ method: "POST", endpoint: LISTS });
		await refused({ method: "PATCH", endpoint: LIST });
		await refused({ method: "POST", endpoint: TASKS });
		await refused({ method: "PATCH", endpoint: TASK });
		await refused({ method: "PATCH", endpoint: TASK, body: {} });
		await refused({ method: "DELETE", endpoint: LIST, body: { title: "x" } });
		await refused({ method: "DELETE", endpoint: TASK, body: { title: "x" } });
		await refused({ method: "POST", endpoint: CLEAR, body: { title: "x" } });
		await refused({ method: "POST", endpoint: MOVE, body: { title: "x" } });
	});

	const FORBIDDEN_TASK_FIELDS = ["id", "parent", "position", "deleted", "hidden", "links", "assignmentInfo", "etag"];

	it.each(FORBIDDEN_TASK_FIELDS)("may not carry %s on a task", async (field) => {
		await refused({ method: "POST", endpoint: TASKS, body: { title: "x", [field]: "y" } });
		await refused({ method: "PATCH", endpoint: TASK, body: { [field]: "y" } });
	});

	it("may not set a task list's anything but its title", async () => {
		await refused({ method: "POST", endpoint: LISTS, body: { title: "x", id: "y" } });
		await refused({ method: "PATCH", endpoint: LIST, body: { notes: "y" } });
		await refused({ method: "PATCH", endpoint: LIST, body: { title: 7 } });
	});

	it("may not create a task already completed, set a completion time, or invent a status", async () => {
		await refused({ method: "POST", endpoint: TASKS, body: { title: "x", status: "completed" } });
		await refused({ method: "PATCH", endpoint: TASK, body: { completed: "2026-12-14T00:00:00Z" } });
		await refused({ method: "PATCH", endpoint: TASK, body: { status: "deleted" } });
		await refused({ method: "PATCH", endpoint: TASK, body: { due: 20261214 } });
		await refused({ method: "PATCH", endpoint: TASK, body: { notes: null } });
	});

	it("carries the allowed fields as given", () => {
		const body = { title: "Milk", notes: "2 pints", due: null, status: "needsAction", completed: null };
		const { url, init } = buildTasksRequest("token", { method: "PATCH", endpoint: TASK, body });
		expect(url.search).toBe("");
		expect(JSON.parse(init.body as string)).toEqual(body);
		expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
	});
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("the source", () => {
	const API_SRC = "../src/tasks-api.ts";
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		expect(Object.keys(sources)).toContain(API_SRC);
		expect(Object.keys(sources)).toContain("../src/tasks.ts");
		expect(Object.keys(sources)).toContain("../src/tasks-tools.ts");
	});

	it("spells no Tasks API host, path or placement parameter outside src/tasks-api.ts", () => {
		const needles = ["tasks.googleapis.com", "tasks/v1", "/users/@me/lists"];
		for (const [path, text] of others) {
			for (const needle of needles) expect(text.toLowerCase(), `${path} contains ${needle}`).not.toContain(needle);
			// Google's own spelling of the move parameter, which differs in case from gmux's `destinationTaskListId`.
			expect(text, `${path} contains destinationTasklist`).not.toContain("destinationTasklist");
		}
		// The bare path piece is checked only in the Tasks modules: other APIs have lists of their own.
		for (const path of ["../src/tasks.ts", "../src/tasks-tools.ts"]) {
			expect(sources[path], path).toBeDefined();
			expect(sources[path], `${path} contains /lists/`).not.toContain("/lists/");
		}
	});

	it("calls fetch on Tasks in one place only", () => {
		const api = sources[API_SRC] ?? "";
		expect(api.match(/\bfetch\(/g)).toHaveLength(1);
		for (const path of ["../src/tasks.ts", "../src/tasks-tools.ts"]) {
			expect(sources[path], path).not.toMatch(/\bfetch\(/);
		}
	});

	it("names one host, and no method beyond the four it allows", () => {
		const api = sources[API_SRC] ?? "";
		expect(api).toContain('const ORIGIN = "https://tasks.googleapis.com";');
		expect(api.match(/https?:\/\//g)).toHaveLength(1);
		expect(api).not.toMatch(/"PUT"/);
	});
});
