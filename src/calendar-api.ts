// The only place gmux builds a Google Calendar API request. Every Calendar
// call goes through calendarFetch, which takes a description of the request,
// never a path, and builds the URL itself from an allowlist: one host, four
// path shapes, and the methods each shape may be called with. A calendar id or
// event id is one encoded path segment, so a caller-supplied id can't reach a
// different endpoint (a calendar's ACL, calendars.delete, events.move, another
// API on the same host).
//
// It also holds the two rules that keep a write from notifying anyone
// (GMX-16): every write is sent with `sendUpdates=none`, and a write body may
// carry only the fields in WRITABLE_EVENT_FIELDS, which has no `attendees`.
// The OAuth grant (`calendar.events`) can invite guests and email them, so
// this file is what withholds it. test/calendar-api.test.ts scans the source
// for anyone who talks to Calendar another way.
//
// GMX-20 (a per-account "invite guests" switch): the place to change is the
// block marked GUESTS below, and nowhere else.

const ORIGIN = "https://www.googleapis.com";
const BASE = "/calendar/v3";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class CalendarGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Calendar code refused a request: ${reason}`);
		this.name = "CalendarGuardError";
	}
}

export type CalendarEndpoint =
	| { kind: "calendarList" }
	| { kind: "freeBusy" }
	| { kind: "events"; calendarId: string }
	| { kind: "event"; calendarId: string; eventId: string };

export type CalendarMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface CalendarRequest {
	method: CalendarMethod;
	endpoint: CalendarEndpoint;
	/** Query parameters, for a GET only. A write's query is set here, not by the caller. */
	query?: URLSearchParams;
	/** A JSON body: the event fields for a write, the query for free/busy. */
	body?: Record<string, unknown>;
}

/** Which methods each path shape answers to. Anything else never reaches fetch. */
const METHODS: Record<CalendarEndpoint["kind"], readonly CalendarMethod[]> = {
	calendarList: ["GET"],
	freeBusy: ["POST"],
	events: ["GET", "POST"],
	event: ["GET", "PATCH", "DELETE"],
};

/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<CalendarEndpoint["kind"], RegExp> = {
	calendarList: /^\/calendar\/v3\/users\/me\/calendarList$/,
	freeBusy: /^\/calendar\/v3\/freeBusy$/,
	events: /^\/calendar\/v3\/calendars\/[^/]+\/events$/,
	event: /^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+$/,
};

// --- GUESTS: the rules that keep a write from notifying anyone --------------
// `none` tells Google to email nobody about the change, guests of an existing
// event included.
const SEND_UPDATES = "none";
/** What a write's result may say about notifying people: what gmux asked for, not what Google then did. */
export const ASKED_TO_NOTIFY_NOBODY = `gmux asked Google to notify nobody (sendUpdates=${SEND_UPDATES})`;
// The only event fields a write may carry. No `attendees` (inviting a guest
// makes Google email them), no `organizer`, no `eventType` (an out-of-office
// entry declines invitations by email), no `reminders` (an email reminder is
// mail), no `conferenceData`, no `guestsCan*`.
const WRITABLE_EVENT_FIELDS = new Set([
	"summary",
	"description",
	"location",
	"start",
	"end",
	"recurrence",
	"transparency",
	"visibility",
]);
// ---------------------------------------------------------------------------
const TIME_FIELDS = new Set(["date", "dateTime", "timeZone"]);

function isSafeId(id: string, alsoRefused: string): boolean {
	if (id.length === 0 || id.length > 1024 || id === "." || id === "..") return false;
	for (let i = 0; i < id.length; i++) {
		const code = id.charCodeAt(i);
		// Printable ASCII only, and nothing that could end or re-open a path segment.
		if (code <= 0x20 || code >= 0x7f || alsoRefused.includes(id[i])) return false;
	}
	return true;
}

/** A calendar id as Google writes them: `primary`, an email address, or `...#holiday@group.v.calendar.google.com`. */
export function isCalendarId(id: string): boolean {
	return isSafeId(id, "/\\?%");
}

/** An event id, or a recurring event's instance id (`<id>_20261214T140000Z`). */
export function isEventId(id: string): boolean {
	return isSafeId(id, "/\\?%#");
}

function pathOf(endpoint: CalendarEndpoint): string {
	if (endpoint.kind === "calendarList") return `${BASE}/users/me/calendarList`;
	if (endpoint.kind === "freeBusy") return `${BASE}/freeBusy`;
	if (endpoint.kind !== "events" && endpoint.kind !== "event") throw new CalendarGuardError("unknown endpoint");
	if (!isCalendarId(endpoint.calendarId)) throw new CalendarGuardError("not a calendar id");
	const events = `${BASE}/calendars/${encodeURIComponent(endpoint.calendarId)}/events`;
	if (endpoint.kind === "events") return events;
	if (!isEventId(endpoint.eventId)) throw new CalendarGuardError("not an event id");
	return `${events}/${encodeURIComponent(endpoint.eventId)}`;
}

function assertWritableEvent(body: Record<string, unknown>): void {
	for (const [field, value] of Object.entries(body)) {
		if (!WRITABLE_EVENT_FIELDS.has(field)) throw new CalendarGuardError(`a write may not carry "${field}"`);
		if (field !== "start" && field !== "end") continue;
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new CalendarGuardError(`"${field}" must be an object`);
		}
		for (const inner of Object.keys(value)) {
			if (!TIME_FIELDS.has(inner)) throw new CalendarGuardError(`a write may not carry "${field}.${inner}"`);
		}
	}
}

/**
 * The exact URL and init for a Calendar request, or a CalendarGuardError.
 * Exported so the tests can see what would be sent without sending it.
 */
export function buildCalendarRequest(accessToken: string, request: CalendarRequest): { url: URL; init: RequestInit } {
	const { method, endpoint } = request;
	if (!Object.hasOwn(METHODS, endpoint.kind) || !METHODS[endpoint.kind].includes(method)) {
		throw new CalendarGuardError(`${method} is not allowed on ${endpoint.kind}`);
	}
	const url = new URL(pathOf(endpoint), ORIGIN);
	if (url.origin !== ORIGIN || !PATH_SHAPE[endpoint.kind].test(url.pathname)) {
		throw new CalendarGuardError(`${url.hostname}${url.pathname} is not a Calendar path gmux uses`);
	}

	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };
	// A write is anything that changes an event. Free/busy is a POST that reads.
	const write = method !== "GET" && endpoint.kind !== "freeBusy";
	if (write) {
		if (request.query) throw new CalendarGuardError("a write takes no query of the caller's");
		url.searchParams.set("sendUpdates", SEND_UPDATES);
		if (method === "DELETE") {
			if (request.body) throw new CalendarGuardError("a delete takes no body");
		} else {
			if (!request.body) throw new CalendarGuardError(`${method} needs a body`);
			assertWritableEvent(request.body);
		}
	} else if (method === "GET") {
		if (request.body) throw new CalendarGuardError("a GET takes no body");
		url.search = request.query?.toString() ?? "";
	} else if (request.query || !request.body) {
		throw new CalendarGuardError("free/busy takes a body and no query");
	}
	if (request.body) {
		headers.set("Content-Type", "application/json");
		init.body = JSON.stringify(request.body);
	}
	return { url, init };
}

/** Calls the Calendar API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function calendarFetch(accessToken: string, request: CalendarRequest): Promise<Response> {
	const { url, init } = buildCalendarRequest(accessToken, request);
	return fetch(url, init);
}
