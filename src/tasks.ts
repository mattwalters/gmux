// The Tasks layer: list an account's task lists, list the tasks in one list
// or in every list, read one task with its subtasks, and create, change,
// move, complete, reopen and delete tasks and task lists. Every request goes
// through tasksFetch (src/tasks-api.ts); this file builds no Tasks URL of its
// own.
//
// Tool shapes, and what is recorded here about how the API behaves, are
// ported from taylorwilsdon/google_workspace_mcp (MIT), gtasks/tasks_tools.py;
// the code is gmux's own. What that project learned against the live API:
//
// - A page of tasks holds at most 100, a page of task lists at most 1000.
// - `showCompleted` alone doesn't show a task completed in Google's own apps:
//   those are also hidden, so `showHidden` is needed as well.
// - `dueMax` is exclusive and due dates have day resolution, so "due on or
//   before a date" is asked as the day after (see dueFilter in
//   src/tasks-tools.ts).
// - `due` is written as a full RFC 3339 timestamp (a bare date is rejected),
//   and Google keeps only its date.
// - A task's subtasks are not on the task: they are the tasks of the same
//   list whose `parent` is its id, ordered by `position`.
//
// A change is a PATCH carrying only the fields given, where the reference
// reads the task and PUTs it back whole: the same result in one request, and
// nothing the caller didn't name can be dropped on the way.
//
// A list of every task list's tasks costs one request per list. A Worker on
// the free plan may make 50 subrequests per invocation, so the list takes an
// explicit budget (taskListBudget) and names every list it didn't read.

import { hasScopes, TASKS_SCOPES } from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, errorReasonsOf, type GoogleClient } from "./google.js";
import { type TaskPlacement, TasksGuardError, type TasksRequest, tasksFetch } from "./tasks-api.js";

const TASKS = "Google Tasks API";

/** Subrequests one fan-out may spend across every account, under the free plan's 50 with margin. */
export const LIST_SUBREQUEST_BUDGET = 45;

/** The most tasks Google returns in one page, and the most task lists. */
export const TASKS_PAGE_MAX = 100;
export const TASK_LISTS_PAGE_MAX = 1000;

/** The most pages one list is read for when it is the only list of the only account asked. */
export const ONE_LIST_PAGES = 10;
/** The most pages of a list read to find one task's subtasks. */
export const SUBTASK_PAGES = 5;

/**
 * The most accounts one call asks. Listing task lists, or the tasks of one
 * named list, costs each account two subrequests (a token refresh and the
 * request); the tasks of every list cost at least three (the lists, then one
 * list). Past these the rest are named as not asked.
 */
export const TWO_REQUEST_ACCOUNTS = Math.floor(LIST_SUBREQUEST_BUDGET / 2);
export const ALL_LISTS_ACCOUNTS = Math.floor(LIST_SUBREQUEST_BUDGET / 3);

/**
 * How many task lists per account get their tasks listed. Each account spends
 * two subrequests first (a token refresh and its task lists), so the rest of
 * the budget is shared out evenly. It is at least one only up to
 * ALL_LISTS_ACCOUNTS accounts, which is why a call asks no more than that.
 */
export function taskListBudget(accountCount: number): number {
	if (accountCount < 1) return LIST_SUBREQUEST_BUDGET;
	return Math.floor((LIST_SUBREQUEST_BUDGET - 2 * accountCount) / accountCount);
}

/** A request to Tasks, with a network throw mapped to the upstream class. */
async function call(accessToken: string, account: string, request: TasksRequest): Promise<Response> {
	try {
		return await tasksFetch(accessToken, request);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof TasksGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/**
 * The refusal a non-2xx answer amounts to, or undefined when it is a reach
 * failure for apiError to map. A 400 is Google rejecting the request itself
 * (an id it can't parse, a page token that isn't one, a parent in another
 * list); a 403 `forbidden` is Google refusing it for this list or task.
 * Missing scope, a disabled API and rate limits are not refusals: apiError
 * maps those. Consumes the body only when it returns a refusal.
 */
async function refusalOf(response: Response): Promise<Refusal | undefined> {
	if (response.status === 400) return rejection(response);
	if (response.status !== 403) return undefined;
	const reasons = await errorReasonsOf(response);
	return reasons.includes("forbidden") ? rejection(response) : undefined;
}

/**
 * What a by-id answer amounts to, read or write. A 404 or 410 is the list or
 * task not being there; a 409 or 412 is Google rejecting the request itself.
 * Both, and refusalOf's, come back as a refusal. Every other failure is
 * mapped by apiError.
 */
async function answer(account: string, response: Response): Promise<Response | Refusal> {
	if (response.ok) return response;
	if (response.status === 404 || response.status === 410) return { refused: "not_found" };
	if (response.status === 409 || response.status === 412) return rejection(response);
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, TASKS);
}

const flag = (value: unknown) => value === true;
const pageTokenOf = (body: Record<string, unknown>) => text(body.nextPageToken) || undefined;

export interface TaskList {
	/** Empty when Google didn't say. */
	id: string;
	title: string;
	/** When the list was last changed, as Google gave it. */
	updated?: string;
	selfLink?: string;
	/** False when Google's answer had no id: it returned something, but not a task list. */
	reported: boolean;
}

function toTaskList(raw: unknown): TaskList {
	const list = record(raw) ?? {};
	const id = text(list.id) ?? "";
	return {
		id,
		title: text(list.title) ?? "",
		updated: text(list.updated),
		selfLink: text(list.selfLink),
		reported: id !== "",
	};
}

export interface TaskLists {
	email: string;
	/** In Google's own order. */
	lists: TaskList[];
	/** Google had another page: the token that continues from here. */
	nextPageToken?: string;
}

async function taskLists(
	accessToken: string,
	account: string,
	limit: number,
	pageToken?: string,
): Promise<TaskLists | Refusal> {
	const query = new URLSearchParams({ maxResults: String(limit) });
	if (pageToken) query.set("pageToken", pageToken);
	const response = await call(accessToken, account, { method: "GET", endpoint: { kind: "taskLists" }, query });
	if (!response.ok) {
		const refusal = await refusalOf(response);
		if (refusal) return refusal;
		throw await apiError(account, response, TASKS);
	}
	const body = await json(response, account);
	return {
		email: account,
		lists: (Array.isArray(body.items) ? body.items : []).map(toTaskList),
		nextPageToken: pageTokenOf(body),
	};
}

/** One page of one account's task lists. */
export async function listTaskLists(
	env: Env,
	client: GoogleClient,
	account: string,
	page: { limit: number; pageToken?: string },
): Promise<TaskLists | Refusal> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	return taskLists(accessToken, account, page.limit, page.pageToken);
}

/** One task list of one account. A `not_found` refusal is Google's answer that it isn't there. */
export async function readTaskList(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
): Promise<TaskList | Refusal> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "GET", endpoint: { kind: "taskList", taskListId } }),
	);
	return isRefusal(response) ? response : toTaskList(await json(response, account));
}

export interface TaskLink {
	type: string;
	description: string;
	link: string;
}

export interface Task {
	/** Empty when Google didn't say. */
	id: string;
	title: string;
	notes: string;
	/** "needsAction" or "completed" as Google reports it; empty when it didn't say. */
	status: string;
	/** As Google gave it: a timestamp of which only the date means anything. */
	due?: string;
	/** When it was completed, a real timestamp. */
	completed?: string;
	/** When it was last changed, a real timestamp. */
	updated?: string;
	/** The id of the task this is a subtask of. */
	parent?: string;
	/** Google's own ordering key among its siblings: a string, compared as text. */
	position?: string;
	deleted: boolean;
	/** Set once a completed task has been cleared from its list. */
	hidden: boolean;
	webViewLink?: string;
	selfLink?: string;
	/** What the task points at: the email it was made from, for one. */
	links: TaskLink[];
	/** Where the task was assigned from ("DOCUMENT", "SPACE"), when it is an assigned task. */
	assignedFrom?: string;
	/** False when Google's answer had no id: it returned something, but not a task. */
	reported: boolean;
}

/** Lenient, as Calendar's toEvent is: a field Google left out falls back, it doesn't throw. */
export function toTask(raw: unknown): Task {
	const task = record(raw) ?? {};
	const id = text(task.id) ?? "";
	const assignment = record(task.assignmentInfo);
	return {
		id,
		title: text(task.title) ?? "",
		notes: text(task.notes) ?? "",
		status: text(task.status) ?? "",
		due: text(task.due),
		completed: text(task.completed),
		updated: text(task.updated),
		parent: text(task.parent),
		position: text(task.position),
		deleted: flag(task.deleted),
		hidden: flag(task.hidden),
		webViewLink: text(task.webViewLink),
		selfLink: text(task.selfLink),
		links: (Array.isArray(task.links) ? task.links : []).map((item) => {
			const link = record(item) ?? {};
			return { type: text(link.type) ?? "", description: text(link.description) ?? "", link: text(link.link) ?? "" };
		}),
		assignedFrom: assignment ? (text(assignment.surfaceType) ?? "another Google product") : undefined,
		reported: id !== "",
	};
}

/** Which tasks of a list are asked for. */
export interface TaskSelection {
	showCompleted: boolean;
	showDeleted: boolean;
	showHidden: boolean;
	showAssigned: boolean;
	/** RFC 3339 timestamps, sent as given. */
	completedMin?: string;
	completedMax?: string;
	updatedMin?: string;
	/** RFC 3339 timestamps, already adjusted for how Google compares due dates. */
	dueMin?: string;
	dueMax?: string;
}

export interface TaskFilter extends TaskSelection {
	/** The most tasks to return per list. */
	limit: number;
	/** The most pages to read per list to reach `limit`. */
	pages: number;
	/** Continue one list from here. Only with `taskListId`. */
	pageToken?: string;
	/** Read only this list. Omit to read every task list of the account. */
	taskListId?: string;
	/** The most lists to read when none is named; see taskListBudget. */
	listBudget: number;
}

export interface ListedTasks {
	id: string;
	/** Empty when the list was named by id and so never looked up. */
	title: string;
	/** As Google returned them, page after page. Not sorted here. */
	tasks: Task[];
	/** Google had more: the token that continues this list from here. */
	nextPageToken?: string;
	/**
	 * A page after the first wasn't there (404) or was refused, so `tasks` holds
	 * only the pages read before it. `detail` is Google's own message for a
	 * refusal. Untrusted: sanitise before showing.
	 */
	cutShort?: { reason: "not_found" | "refused"; detail?: string };
}

/** A task list whose tasks weren't read, and why. */
export interface UnreadTaskList {
	/** Empty for `no_id`: Google listed the list without one, so it can't be asked about. */
	id: string;
	title: string;
	/** Google's own message, for `refused`. Untrusted: sanitise before showing. */
	detail?: string;
	/**
	 * Not visible to the account; refused by Google for this list; listed by
	 * Google without an id; or past the subrequest budget.
	 */
	reason: "not_visible" | "refused" | "no_id" | "over_budget";
}

export interface TaskListing {
	email: string;
	lists: ListedTasks[];
	unread: UnreadTaskList[];
	/** The account has more task lists than Google listed in one page; the rest weren't considered. */
	taskListsTruncated: boolean;
}

function filterQuery(filter: TaskSelection): URLSearchParams {
	// All four flags are always sent, so what is shown never rests on Google's defaults.
	const query = new URLSearchParams({
		showCompleted: String(filter.showCompleted),
		showDeleted: String(filter.showDeleted),
		showHidden: String(filter.showHidden),
		showAssigned: String(filter.showAssigned),
	});
	for (const [name, value] of [
		["completedMin", filter.completedMin],
		["completedMax", filter.completedMax],
		["dueMin", filter.dueMin],
		["dueMax", filter.dueMax],
		["updatedMin", filter.updatedMin],
	] as const) {
		if (value !== undefined) query.set(name, value);
	}
	return query;
}

/**
 * Up to `limit` tasks of one list, reading at most `pages` pages. Stops at an
 * empty page that still carries a token (which would otherwise loop for
 * ever) and keeps the token, so the list is reported as having more.
 *
 * A 404 or a refusal on the first page is about the list: it comes back as
 * unread. On a later page the list was there a moment ago, so the pages
 * already read are kept and the result is marked `cutShort`.
 */
async function tasksOf(
	accessToken: string,
	account: string,
	list: { id: string; title: string },
	base: URLSearchParams,
	page: { limit: number; pages: number; pageToken?: string },
): Promise<ListedTasks | UnreadTaskList> {
	const tasks: Task[] = [];
	let pageToken = page.pageToken;
	for (let read = 0; read < page.pages; read++) {
		const query = new URLSearchParams(base);
		query.set("maxResults", String(Math.min(page.limit - tasks.length, TASKS_PAGE_MAX)));
		if (pageToken) query.set("pageToken", pageToken);
		const response = await call(accessToken, account, {
			method: "GET",
			endpoint: { kind: "tasks", taskListId: list.id },
			query,
		});
		if (response.status === 404) {
			if (read === 0) return { id: list.id, title: list.title, reason: "not_visible" };
			return { id: list.id, title: list.title, tasks, nextPageToken: pageToken, cutShort: { reason: "not_found" } };
		}
		if (!response.ok) {
			const refusal = await refusalOf(response);
			if (!refusal) throw await apiError(account, response, TASKS);
			if (read === 0) return { id: list.id, title: list.title, reason: "refused", detail: refusal.detail };
			const cutShort = { reason: "refused", detail: refusal.detail } as const;
			return { id: list.id, title: list.title, tasks, nextPageToken: pageToken, cutShort };
		}
		const body = await json(response, account);
		const items = Array.isArray(body.items) ? body.items : [];
		tasks.push(...items.slice(0, page.limit - tasks.length).map(toTask));
		pageToken = pageTokenOf(body);
		if (!pageToken || items.length === 0 || tasks.length >= page.limit) break;
	}
	return { id: list.id, title: list.title, tasks, nextPageToken: pageToken };
}

/**
 * One account's tasks: from the named list, or from every task list it has,
 * in Google's order. Lists are kept apart; nothing is merged. When one list
 * was named and Google refuses it, that refusal is the whole answer. Across
 * every list, a list Google refuses is named as unread with what Google said,
 * and the other lists' tasks are kept.
 */
export async function listTasks(
	env: Env,
	client: GoogleClient,
	account: string,
	filter: TaskFilter,
): Promise<TaskListing | Refusal> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	let chosen: { id: string; title: string }[];
	const unread: UnreadTaskList[] = [];
	let taskListsTruncated = false;

	if (filter.taskListId !== undefined) {
		chosen = [{ id: filter.taskListId, title: "" }];
	} else {
		const listed = await taskLists(accessToken, account, TASK_LISTS_PAGE_MAX);
		if (isRefusal(listed)) return listed;
		taskListsTruncated = listed.nextPageToken !== undefined;
		const usable = listed.lists.filter((list) => list.id !== "");
		// A list Google gave no id for can't be asked about. It is still a list: named as unread, never dropped.
		for (const list of listed.lists.filter((list) => list.id === "")) {
			unread.push({ id: "", title: list.title, reason: "no_id" });
		}
		chosen = usable.slice(0, filter.listBudget);
		for (const list of usable.slice(filter.listBudget)) {
			unread.push({ id: list.id, title: list.title, reason: "over_budget" });
		}
	}

	const base = filterQuery(filter);
	const read = await Promise.all(
		chosen.map((list) =>
			tasksOf(accessToken, account, list, base, {
				limit: filter.limit,
				pages: filter.pages,
				pageToken: filter.pageToken,
			}),
		),
	);
	const lists: ListedTasks[] = [];
	const failed: UnreadTaskList[] = [];
	for (const outcome of read) {
		if (!("reason" in outcome)) lists.push(outcome);
		else if (outcome.reason === "refused" && filter.taskListId !== undefined) {
			return { refused: "rejected", detail: outcome.detail };
		} else failed.push(outcome);
	}
	return { email: account, lists, unread: [...failed, ...unread], taskListsTruncated };
}

export interface TaskWithSubtasks {
	task: Task;
	/** The tasks of the same list whose parent is this one, as Google returned them. Completed and hidden ones included. */
	subtasks: Task[];
	/** False when the list has more tasks than were read, or couldn't be read through, so there may be subtasks not found. */
	subtasksComplete: boolean;
	/** Why the list couldn't be read through, when Google said: its own message. Untrusted: sanitise before showing. */
	subtasksRefused?: { detail?: string };
}

type Subtasks = Pick<TaskWithSubtasks, "subtasks" | "subtasksComplete" | "subtasksRefused">;

/**
 * The tasks of a list whose parent is `id`. The API has no "children of"
 * query, so the list is read (completed, hidden and assigned tasks included,
 * deleted ones not) for up to SUBTASK_PAGES pages; the result says when the
 * list went on past them, or when Google wouldn't let it be read through.
 */
async function subtasksOf(accessToken: string, account: string, taskListId: string, id: string): Promise<Subtasks> {
	const siblings = await tasksOf(
		accessToken,
		account,
		{ id: taskListId, title: "" },
		filterQuery({ showCompleted: true, showDeleted: false, showHidden: true, showAssigned: true }),
		{ limit: SUBTASK_PAGES * TASKS_PAGE_MAX, pages: SUBTASK_PAGES },
	);
	if ("reason" in siblings) {
		const refused = siblings.reason === "refused" ? { subtasksRefused: { detail: siblings.detail } } : {};
		return { subtasks: [], subtasksComplete: false, ...refused };
	}
	const refused =
		siblings.cutShort?.reason === "refused" ? { subtasksRefused: { detail: siblings.cutShort.detail } } : {};
	return {
		subtasks: siblings.tasks.filter((other) => other.parent === id),
		subtasksComplete: siblings.nextPageToken === undefined && siblings.cutShort === undefined,
		...refused,
	};
}

async function fetchTask(
	accessToken: string,
	account: string,
	taskListId: string,
	taskId: string,
): Promise<Task | Refusal> {
	const response = await answer(
		account,
		await call(accessToken, account, { method: "GET", endpoint: { kind: "task", taskListId, taskId } }),
	);
	return isRefusal(response) ? response : toTask(await json(response, account));
}

/** One task and its subtasks (see subtasksOf). */
export async function readTask(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
	taskId: string,
): Promise<TaskWithSubtasks | Refusal> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const task = await fetchTask(accessToken, account, taskListId, taskId);
	if (isRefusal(task)) return task;
	return { task, ...(await subtasksOf(accessToken, account, taskListId, task.id || taskId)) };
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing came back, so it may or may
 * not have happened. Neither is a reach failure to retry blind: retrying a
 * create would make a second task or list.
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer";
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/** What a write's 2xx answer holds, or `unreadable_answer` when the body isn't a JSON object. */
async function written<T>(response: Response, shape: (raw: unknown) => T): Promise<T | Unconfirmed> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return shape(parsed);
	} catch {
		// fall through: the write was accepted, its answer just can't be read
	}
	return { unconfirmed: "unreadable_answer" };
}

/**
 * A create. It isn't idempotent, so a network failure once the request is on
 * its way is `no_answer`, not an outage to retry.
 */
async function create<T>(
	accessToken: string,
	account: string,
	request: TasksRequest,
	shape: (raw: unknown) => T,
): Promise<T | Refusal | Unconfirmed> {
	let sent: Response;
	try {
		sent = await tasksFetch(accessToken, request);
	} catch (error) {
		if (error instanceof TasksGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	const response = await answer(account, sent);
	return isRefusal(response) ? response : written(response, shape);
}

/** Creates a task list. */
export async function createTaskList(
	env: Env,
	client: GoogleClient,
	account: string,
	title: string,
): Promise<TaskList | Refusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	return create(accessToken, account, { method: "POST", endpoint: { kind: "taskLists" }, body: { title } }, toTaskList);
}

/** Renames a task list. Its tasks stay in it. */
export async function renameTaskList(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
	title: string,
): Promise<TaskList | Refusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "PATCH", endpoint: { kind: "taskList", taskListId }, body: { title } }),
	);
	return isRefusal(response) ? response : written(response, toTaskList);
}

/**
 * Deletes a task list, and with it every task in it. Read first, so the
 * result can say what was deleted: Google's own answer to a delete is empty.
 */
export async function deleteTaskList(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
): Promise<{ before: TaskList } | Refusal> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const endpoint = { kind: "taskList", taskListId } as const;
	const read = await answer(account, await call(accessToken, account, { method: "GET", endpoint }));
	if (isRefusal(read)) return read;
	const before = toTaskList(await json(read, account));
	const response = await answer(account, await call(accessToken, account, { method: "DELETE", endpoint }));
	return isRefusal(response) ? response : { before };
}

/** Clears a list's completed tasks: Google marks each one hidden. Its answer is empty. */
export async function clearCompleted(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
): Promise<{ cleared: true } | Refusal> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "POST", endpoint: { kind: "clear", taskListId } }),
	);
	return isRefusal(response) ? response : { cleared: true };
}

/** The task fields a write may set. `due` is a full timestamp, or null to clear it. */
export interface TaskFields {
	title?: string;
	notes?: string;
	due?: string | null;
	status?: "needsAction" | "completed";
}

/** Creates a task in one list, optionally as a subtask and after a given sibling. */
export async function createTask(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
	fields: { title: string; notes?: string; due?: string },
	placement: Pick<TaskPlacement, "parent" | "previous">,
): Promise<Task | Refusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	return create(
		accessToken,
		account,
		{ method: "POST", endpoint: { kind: "tasks", taskListId }, placement, body: { ...fields } },
		toTask,
	);
}

/**
 * Changes the given fields of one task and leaves the rest alone (a patch).
 * Reopening a task also clears its completion time, which Google otherwise
 * keeps on a task that is no longer completed.
 */
export async function updateTask(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
	taskId: string,
	fields: TaskFields,
): Promise<Task | Refusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const body: Record<string, unknown> = { ...fields };
	if (fields.status === "needsAction") body.completed = null;
	const response = await answer(
		account,
		await call(accessToken, account, { method: "PATCH", endpoint: { kind: "task", taskListId, taskId }, body }),
	);
	return isRefusal(response) ? response : written(response, toTask);
}

/**
 * Moves one task: under another parent, after another sibling, into another
 * list, or any of those at once. What isn't given isn't kept: without a
 * parent it goes to the top level, without a previous sibling it goes first.
 */
export async function moveTask(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
	taskId: string,
	placement: TaskPlacement,
): Promise<Task | Refusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "POST", endpoint: { kind: "move", taskListId, taskId }, placement }),
	);
	return isRefusal(response) ? response : written(response, toTask);
}

/** A delete that wasn't attempted because Google already reports the task as deleted. */
export interface AlreadyDeleted {
	alreadyDeleted: Task;
}

/**
 * Deletes one task. Read first, so the result can say what was deleted
 * (Google's own answer to a delete is empty) and so a task Google already
 * holds as deleted isn't deleted again. Its subtasks are looked for first
 * too, so the result can say how many it had: once the parent is gone there
 * is no way to ask.
 */
export async function deleteTask(
	env: Env,
	client: GoogleClient,
	account: string,
	taskListId: string,
	taskId: string,
): Promise<({ before: Task } & Subtasks) | AlreadyDeleted | Refusal> {
	const accessToken = await hasScopes(env, client, account, TASKS_SCOPES);
	const before = await fetchTask(accessToken, account, taskListId, taskId);
	if (isRefusal(before)) return before;
	if (before.deleted) return { alreadyDeleted: before };
	const subtasks = await subtasksOf(accessToken, account, taskListId, before.id || taskId);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "DELETE", endpoint: { kind: "task", taskListId, taskId } }),
	);
	return isRefusal(response) ? response : { before, ...subtasks };
}
