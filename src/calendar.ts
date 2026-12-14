// The Calendar layer: list an account's calendars, list or search events in a
// time window, read one event, ask when the account is busy, and create,
// change or delete an event. Every request goes through calendarFetch
// (src/calendar-api.ts); this file builds no Calendar URL of its own.
//
// Tool shapes are modelled on taylorwilsdon/google_workspace_mcp (MIT); the
// code is gmux's own.
//
// No guests. A write never carries attendees and always tells Google to
// notify nobody; src/calendar-api.ts enforces both, so nothing here can make
// Google email anyone.
//
// Recurring events. A list expands them (`singleEvents=true`): a time window
// is a question about what happens in it, and the unexpanded series would
// come back once, carrying its first occurrence's time whatever the window.
// Each occurrence has its own id and names its series (`recurringEventId`). A
// write acts on exactly the id it is given: an occurrence's id changes or
// deletes that one occurrence, the series id changes or deletes the whole
// series. "This and every later one" would take two writes and isn't offered.
//
// A list over an account's calendars costs one request per calendar. A Worker
// on the free plan may make 50 subrequests per invocation, so the list takes
// an explicit budget (calendarBudget) and names every calendar it didn't read.

import { CALENDAR_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import { CalendarGuardError, type CalendarRequest, calendarFetch } from "./calendar-api.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, errorReasonsOf, type GoogleClient } from "./google.js";

const CALENDAR = "Google Calendar API";

/** Subrequests one event list may spend across every account, under the free plan's 50 with margin. */
export const LIST_SUBREQUEST_BUDGET = 45;

/**
 * The most accounts one call asks. A calendar list or a free/busy query costs
 * each account two subrequests (a token refresh and the request); an event
 * list over an account's calendars costs at least three (its calendar list,
 * then one calendar). Past these the rest are named as not asked.
 */
export const TWO_REQUEST_ACCOUNTS = Math.floor(LIST_SUBREQUEST_BUDGET / 2);
export const EVENT_LIST_ACCOUNTS = Math.floor(LIST_SUBREQUEST_BUDGET / 3);

/**
 * How many calendars per account get their events listed. Each account spends
 * two subrequests first (a token refresh and its calendar list), so the rest
 * of the budget is shared out evenly. It is at least one only up to
 * EVENT_LIST_ACCOUNTS accounts, which is why a call asks no more than that.
 */
export function calendarBudget(accountCount: number): number {
	if (accountCount < 1) return LIST_SUBREQUEST_BUDGET;
	return Math.floor((LIST_SUBREQUEST_BUDGET - 2 * accountCount) / accountCount);
}

/** A request to Calendar, with a network throw mapped to the upstream class. */
async function call(accessToken: string, account: string, request: CalendarRequest): Promise<Response> {
	try {
		return await calendarFetch(accessToken, request);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof CalendarGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/**
 * 403 reasons that are Google's answer about this calendar or event (a
 * read-only calendar, an event only its organiser may change), not a reach
 * failure: trying again won't help.
 */
const FORBIDDEN = ["forbidden", "forbiddenForNonOrganizer", "requiredAccessLevel"];

/**
 * Google's own answer that a Calendar request can't be done as asked, read or
 * write. `noCalendar` is the account not being signed up for Google Calendar
 * at all.
 */
export interface CalendarRefusal extends Refusal {
	noCalendar?: true;
}

/**
 * The refusal a non-2xx answer amounts to, or undefined when it is a reach
 * failure for apiError to map. A 400 is Google rejecting the request itself
 * (a date that doesn't exist, an unknown time zone); a 403 in FORBIDDEN is
 * Google refusing it for this calendar or event; 403 notACalendarUser is an
 * account with no Google Calendar. Rate limits and anything unrecognised are
 * not refusals. Consumes the body only when it returns a refusal.
 */
async function refusalOf(response: Response): Promise<CalendarRefusal | undefined> {
	if (response.status === 400) return rejection(response);
	if (response.status !== 403) return undefined;
	const reasons = await errorReasonsOf(response);
	if (reasons.includes("notACalendarUser")) return { refused: "rejected", noCalendar: true };
	return reasons.some((reason) => FORBIDDEN.includes(reason)) ? rejection(response) : undefined;
}

/**
 * `call` for a read. Google's refusal comes back as a value; every other
 * non-2xx answer is mapped to one of the three error classes.
 */
async function callRead(
	accessToken: string,
	account: string,
	request: CalendarRequest,
): Promise<Response | CalendarRefusal> {
	const response = await call(accessToken, account, request);
	if (response.ok) return response;
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, CALENDAR);
}

const flag = (value: unknown) => value === true;
const strings = (value: unknown) =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const hasNextPage = (body: Record<string, unknown>) =>
	typeof body.nextPageToken === "string" && body.nextPageToken.length > 0;

export interface CalendarEntry {
	id: string;
	/** The name the account sees: its own override when it set one, otherwise the calendar's. */
	summary: string;
	timeZone?: string;
	/** "owner", "writer", "reader" or "freeBusyReader" as Google reports it; empty when it didn't say. */
	accessRole: string;
	primary: boolean;
	/** Ticked in the account's Google Calendar list, so its events show there. */
	selected: boolean;
}

function toEntry(raw: unknown): CalendarEntry {
	const entry = record(raw) ?? {};
	return {
		id: text(entry.id) ?? "",
		summary: text(entry.summaryOverride) ?? text(entry.summary) ?? "",
		timeZone: text(entry.timeZone),
		accessRole: text(entry.accessRole) ?? "",
		primary: flag(entry.primary),
		selected: flag(entry.selected),
	};
}

export interface CalendarList {
	email: string;
	/** In Google's own order. Calendars the account has hidden from its list aren't included. */
	calendars: CalendarEntry[];
	/** Google had another page: the account has more calendars than these. */
	truncated: boolean;
}

async function calendarList(accessToken: string, account: string): Promise<CalendarList | CalendarRefusal> {
	const response = await callRead(accessToken, account, {
		method: "GET",
		endpoint: { kind: "calendarList" },
		query: new URLSearchParams({ maxResults: "250" }),
	});
	if (isRefusal(response)) return response;
	const body = await json(response, account);
	return {
		email: account,
		calendars: (Array.isArray(body.items) ? body.items : []).map(toEntry),
		truncated: hasNextPage(body),
	};
}

/** The calendars in one account's list. */
export async function listCalendars(
	env: Env,
	client: GoogleClient,
	account: string,
): Promise<CalendarList | CalendarRefusal> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	return calendarList(accessToken, account);
}

/** A start or end as Google gave it: `date` for an all-day event, otherwise `dateTime` with its offset. */
export interface EventTime {
	date?: string;
	dateTime?: string;
	timeZone?: string;
}

function toTime(raw: unknown): EventTime | undefined {
	const time = record(raw);
	if (!time) return undefined;
	const shaped = { date: text(time.date), dateTime: text(time.dateTime), timeZone: text(time.timeZone) };
	return shaped.date === undefined && shaped.dateTime === undefined ? undefined : shaped;
}

export interface EventGuest {
	email: string;
	displayName: string;
	/** "needsAction", "declined", "tentative" or "accepted" as Google reports it. */
	responseStatus: string;
	organizer: boolean;
	/** The account itself. */
	self: boolean;
	optional: boolean;
	/** A room or other resource, not a person. */
	resource: boolean;
}

function toGuest(raw: unknown): EventGuest {
	const guest = record(raw) ?? {};
	return {
		email: text(guest.email) ?? "",
		displayName: text(guest.displayName) ?? "",
		responseStatus: text(guest.responseStatus) ?? "",
		organizer: flag(guest.organizer),
		self: flag(guest.self),
		optional: flag(guest.optional),
		resource: flag(guest.resource),
	};
}

export interface CalendarEvent {
	/** Empty when Google didn't say. */
	id: string;
	/** "confirmed", "tentative" or "cancelled" as Google reports it; empty when it didn't say. */
	status: string;
	summary: string;
	description: string;
	location: string;
	start?: EventTime;
	end?: EventTime;
	/** Set on one occurrence of a recurring event: the id of its series. */
	recurringEventId?: string;
	/** The RRULE, EXDATE and similar lines of a recurring series. Empty for anything else. */
	recurrence: string[];
	/** "default", "outOfOffice", "focusTime", "workingLocation", "birthday" or "fromGmail"; empty when Google didn't say. */
	eventType: string;
	/** "transparent" when the event doesn't block time; Google leaves it out for one that does. */
	transparency: string;
	visibility: string;
	/** The organiser's email, or display name when there is no email. */
	organizer: string;
	/**
	 * Google's `organizer.self`: whether the organiser is the calendar this copy
	 * of the event sits on. False is a guest's copy. Undefined when Google named
	 * no organiser.
	 */
	organizerSelf?: boolean;
	guests: EventGuest[];
	/** Google left some guests out of its answer. */
	guestsOmitted: boolean;
	htmlLink?: string;
	hangoutLink?: string;
	/** False when Google's answer had neither an id nor a start: it returned something, but not an event. */
	reported: boolean;
}

/** Lenient, as Drive's toFile is: a field Google left out falls back, it doesn't throw. */
export function toEvent(raw: unknown): CalendarEvent {
	const event = record(raw) ?? {};
	const organizer = record(event.organizer);
	const id = text(event.id) ?? "";
	const start = toTime(event.start);
	return {
		id,
		status: text(event.status) ?? "",
		summary: text(event.summary) ?? "",
		description: text(event.description) ?? "",
		location: text(event.location) ?? "",
		start,
		end: toTime(event.end),
		recurringEventId: text(event.recurringEventId),
		recurrence: strings(event.recurrence),
		eventType: text(event.eventType) ?? "",
		transparency: text(event.transparency) ?? "",
		visibility: text(event.visibility) ?? "",
		organizer: text(organizer?.email) ?? text(organizer?.displayName) ?? "",
		organizerSelf: organizer ? flag(organizer.self) : undefined,
		guests: (Array.isArray(event.attendees) ? event.attendees : []).map(toGuest),
		guestsOmitted: flag(event.attendeesOmitted),
		htmlLink: text(event.htmlLink),
		hangoutLink: text(event.hangoutLink),
		reported: id !== "" || start !== undefined,
	};
}

export interface EventWindow {
	/** RFC 3339 with an offset. Events ending after this. */
	timeMin: string;
	/** RFC 3339 with an offset. Events starting before this. */
	timeMax: string;
	/** Free text, matched by Google against titles, descriptions, locations and guests. */
	query?: string;
	/** The most events to ask for per calendar. */
	limit: number;
	/** Read only this calendar. Omit to read every calendar selected in the account's list. */
	calendarId?: string;
	/** The most calendars to read when none is named; see calendarBudget. */
	calendarBudget: number;
}

export interface CalendarEvents {
	id: string;
	summary: string;
	timeZone?: string;
	/** In start order, as Google returned them. */
	events: CalendarEvent[];
	/** Google had another page: more events in the window than these. */
	truncated: boolean;
}

/** A calendar whose events weren't read, and why. */
export interface UnreadCalendar {
	id: string;
	summary: string;
	/** Not visible to the account; refused by Google; not selected in its list; or past the subrequest budget. */
	reason: "not_visible" | "forbidden" | "unselected" | "over_budget";
}

export interface EventList {
	email: string;
	calendars: CalendarEvents[];
	unread: UnreadCalendar[];
	/** The account has more calendars than Google listed in one page; the rest weren't considered. */
	calendarListTruncated: boolean;
}

async function eventsOf(
	accessToken: string,
	account: string,
	calendar: { id: string; summary: string; timeZone?: string },
	window: EventWindow,
): Promise<CalendarEvents | UnreadCalendar | CalendarRefusal> {
	const query = new URLSearchParams({
		timeMin: window.timeMin,
		timeMax: window.timeMax,
		singleEvents: "true",
		orderBy: "startTime",
		maxResults: String(window.limit),
	});
	if (window.query) query.set("q", window.query);
	const response = await call(accessToken, account, {
		method: "GET",
		endpoint: { kind: "events", calendarId: calendar.id },
		query,
	});
	if (response.status === 404) return { id: calendar.id, summary: calendar.summary, reason: "not_visible" };
	if (!response.ok) {
		const refusal = await refusalOf(response);
		if (!refusal) throw await apiError(account, response, CALENDAR);
		// A 400 or a missing Calendar is about the whole request; a 403 is about this one calendar.
		if (response.status === 400 || refusal.noCalendar) return refusal;
		return { id: calendar.id, summary: calendar.summary, reason: "forbidden" };
	}
	const body = await json(response, account);
	return {
		id: calendar.id,
		summary: calendar.summary || (text(body.summary) ?? ""),
		timeZone: text(body.timeZone) ?? calendar.timeZone,
		events: (Array.isArray(body.items) ? body.items : []).map(toEvent),
		truncated: hasNextPage(body),
	};
}

/**
 * One account's events in a time window: from the named calendar, or from
 * every calendar selected in its list (the ones Google Calendar itself shows),
 * the primary one first and the rest in Google's order. Calendars are kept
 * apart, each in start order as Google returned it; nothing is merged. When
 * Google rejects the request itself (a date that doesn't exist), that refusal
 * is the whole answer.
 */
export async function listEvents(
	env: Env,
	client: GoogleClient,
	account: string,
	window: EventWindow,
): Promise<EventList | CalendarRefusal> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	let chosen: { id: string; summary: string; timeZone?: string }[];
	const unread: UnreadCalendar[] = [];
	let calendarListTruncated = false;

	if (window.calendarId !== undefined) {
		chosen = [{ id: window.calendarId, summary: "" }];
	} else {
		const listed = await calendarList(accessToken, account);
		if (isRefusal(listed)) return listed;
		calendarListTruncated = listed.truncated;
		const usable = listed.calendars.filter((calendar) => calendar.id !== "");
		const wanted = usable.filter((calendar) => calendar.primary || calendar.selected);
		const ordered = [...wanted.filter((c) => c.primary), ...wanted.filter((c) => !c.primary)];
		chosen = ordered.slice(0, window.calendarBudget);
		for (const calendar of ordered.slice(window.calendarBudget)) {
			unread.push({ id: calendar.id, summary: calendar.summary, reason: "over_budget" });
		}
		for (const calendar of usable.filter((c) => !c.primary && !c.selected)) {
			unread.push({ id: calendar.id, summary: calendar.summary, reason: "unselected" });
		}
	}

	const read = await Promise.all(chosen.map((calendar) => eventsOf(accessToken, account, calendar, window)));
	const calendars: CalendarEvents[] = [];
	const failed: UnreadCalendar[] = [];
	for (const outcome of read) {
		if (isRefusal(outcome)) return outcome;
		if ("reason" in outcome) failed.push(outcome);
		else calendars.push(outcome);
	}
	return { email: account, calendars, unread: [...failed, ...unread], calendarListTruncated };
}

/**
 * One event from one calendar, or null when Google says it isn't there: a 404,
 * a 410, or an event it reports as cancelled (deleted). Google's refusal to
 * show it (a calendar the account may not read) comes back as that refusal.
 */
async function fetchEvent(
	accessToken: string,
	account: string,
	calendarId: string,
	eventId: string,
): Promise<CalendarEvent | CalendarRefusal | null> {
	const response = await call(accessToken, account, {
		method: "GET",
		endpoint: { kind: "event", calendarId, eventId },
	});
	if (response.status === 404 || response.status === 410) return null;
	if (!response.ok) {
		const refusal = await refusalOf(response);
		if (refusal) return refusal;
		throw await apiError(account, response, CALENDAR);
	}
	const event = toEvent(await json(response, account));
	return event.status === "cancelled" ? null : event;
}

/** One event from one calendar of one account. Null is Google's answer that it isn't there, not a reach failure. */
export async function readEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
): Promise<CalendarEvent | CalendarRefusal | null> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	return fetchEvent(accessToken, account, calendarId, eventId);
}

export interface FreeBusyQuery {
	timeMin: string;
	timeMax: string;
	/** The zone Google gives the busy times in. UTC when omitted. */
	timeZone?: string;
	calendarIds: string[];
}

export interface BusyCalendar {
	/** The id Google answered under. */
	id: string;
	/** Busy periods as Google returned them, start inclusive and end exclusive. */
	busy: { start: string; end: string }[];
	/** Google's own reasons it couldn't answer for this calendar (`notFound`, `internalError`). */
	errors: string[];
}

export interface FreeBusy {
	email: string;
	/**
	 * One per calendar in Google's answer, under the id Google used and in its
	 * order. Read from the answer's own keys, as the reference implementation
	 * does, and not looked up by the ids asked for: nothing here assumes Google
	 * answers under the id it was asked with.
	 */
	calendars: BusyCalendar[];
	/** Ids asked about that Google's answer has no entry under. */
	unanswered: string[];
}

/** When the account's calendars are busy in a window, as Google computes it. */
export async function freeBusy(
	env: Env,
	client: GoogleClient,
	account: string,
	query: FreeBusyQuery,
): Promise<FreeBusy | CalendarRefusal> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const response = await callRead(accessToken, account, {
		method: "POST",
		endpoint: { kind: "freeBusy" },
		body: {
			timeMin: query.timeMin,
			timeMax: query.timeMax,
			...(query.timeZone ? { timeZone: query.timeZone } : {}),
			items: query.calendarIds.map((id) => ({ id })),
		},
	});
	if (isRefusal(response)) return response;
	const answered = record((await json(response, account)).calendars) ?? {};
	// Own keys only: an id such as `__proto__` must not find something Google never sent.
	const calendars = Object.entries(answered).map(([id, raw]): BusyCalendar => {
		const calendar = record(raw);
		const busy = (Array.isArray(calendar?.busy) ? calendar.busy : []).flatMap((item) => {
			const start = text(record(item)?.start);
			const end = text(record(item)?.end);
			return start !== undefined && end !== undefined ? [{ start, end }] : [];
		});
		const errors = (Array.isArray(calendar?.errors) ? calendar.errors : []).map(
			(item) => text(record(item)?.reason) ?? "unknown",
		);
		return { id, busy, errors };
	});
	return { email: account, calendars, unanswered: query.calendarIds.filter((id) => !Object.hasOwn(answered, id)) };
}

/**
 * The event fields a write may set. `start` and `end` may carry an explicit
 * null, which on an update clears the other form of the time (an all-day
 * `date` when the event becomes timed, and the reverse).
 */
export interface EventFields {
	summary?: string;
	description?: string;
	location?: string;
	start?: { date?: string | null; dateTime?: string | null; timeZone?: string | null };
	end?: { date?: string | null; dateTime?: string | null; timeZone?: string | null };
	recurrence?: string[];
	transparency?: "opaque" | "transparent";
	visibility?: "default" | "public" | "private" | "confidential";
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing came back, so it may or may
 * not have happened. Neither is a reach failure to retry blind: retrying a
 * create would make a second event.
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer";
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/**
 * What a write's answer amounts to. A 404 or 410 is the calendar or event not
 * being there; a 400, 409 or 412 is Google rejecting the request itself (an
 * end before its start, a malformed recurrence rule); a 403 in FORBIDDEN is
 * Google refusing it for this calendar or event. All come back as a refusal.
 * Every other failure is mapped by apiError.
 */
async function writeAnswer(account: string, response: Response): Promise<Response | CalendarRefusal> {
	if (response.ok) return response;
	if (response.status === 404 || response.status === 410) return { refused: "not_found" };
	if (response.status === 409 || response.status === 412) return rejection(response);
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, CALENDAR);
}

/** The event in a write's 2xx answer, or `unreadable_answer` when the body isn't a JSON object. */
async function writtenEvent(response: Response): Promise<CalendarEvent | Unconfirmed> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return toEvent(parsed);
	} catch {
		// fall through: the write was accepted, its answer just can't be read
	}
	return { unconfirmed: "unreadable_answer" };
}

/**
 * Creates an event on one calendar. No guests, and Google is asked to notify
 * nobody. A create isn't idempotent, so a network failure once the request is
 * on its way is `no_answer`, not an outage to retry.
 */
export async function createEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	fields: EventFields,
): Promise<CalendarEvent | CalendarRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	let sent: Response;
	try {
		sent = await calendarFetch(accessToken, {
			method: "POST",
			endpoint: { kind: "events", calendarId },
			body: { ...fields },
		});
	} catch (error) {
		if (error instanceof CalendarGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	const response = await writeAnswer(account, sent);
	return isRefusal(response) ? response : writtenEvent(response);
}

/**
 * Event types gmux leaves alone (GMX-16 puts them out of scope). Moving an
 * out-of-office entry also makes Google decline the invitations it now covers,
 * by email, which `sendUpdates` doesn't govern.
 */
const SPECIAL_TYPES = ["outOfOffice", "focusTime", "workingLocation"];

/** A write that wasn't attempted because the event is one of SPECIAL_TYPES. */
export interface SpecialEvent {
	special: string;
}

export function isSpecial(value: object): value is SpecialEvent {
	return "special" in value;
}

export interface ChangedEvent {
	/** The event as it stood just before the write. */
	before: CalendarEvent;
	/**
	 * The event as Google returned it after an update, or that its answer
	 * couldn't be read. Absent after a delete, which returns nothing.
	 */
	after?: CalendarEvent | Unconfirmed;
}

/**
 * Changes the given fields of one event and leaves the rest alone (a patch).
 * The event is read first, so an out-of-office, focus-time or
 * working-location entry is never written to. The id decides the reach: an
 * occurrence's id changes that occurrence, a series id the whole series.
 */
export async function updateEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
	fields: EventFields,
): Promise<ChangedEvent | CalendarRefusal | SpecialEvent> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const before = await fetchEvent(accessToken, account, calendarId, eventId);
	if (!before) return { refused: "not_found" };
	if (isRefusal(before)) return before;
	if (SPECIAL_TYPES.includes(before.eventType)) return { special: before.eventType };
	const response = await writeAnswer(
		account,
		await call(accessToken, account, {
			method: "PATCH",
			endpoint: { kind: "event", calendarId, eventId },
			body: { ...fields },
		}),
	);
	if (isRefusal(response)) return response;
	return { before, after: await writtenEvent(response) };
}

/**
 * Deletes one event, or one occurrence, or a whole series, as its id says.
 * Read first for the same reason as updateEvent, and so the result can say
 * what was deleted: Google's own answer to a delete is empty.
 */
export async function deleteEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
): Promise<ChangedEvent | CalendarRefusal | SpecialEvent> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const before = await fetchEvent(accessToken, account, calendarId, eventId);
	if (!before) return { refused: "not_found" };
	if (isRefusal(before)) return before;
	if (SPECIAL_TYPES.includes(before.eventType)) return { special: before.eventType };
	const response = await writeAnswer(
		account,
		await call(accessToken, account, {
			method: "DELETE",
			endpoint: { kind: "event", calendarId, eventId },
		}),
	);
	if (isRefusal(response)) return response;
	return { before };
}
