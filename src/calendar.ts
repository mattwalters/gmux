// The Calendar layer: list an account's calendars, list or search events in a
// time window, read one event or a series' occurrences, ask when the account
// is busy, and create, change, move, answer or delete an event, including
// out-of-office, focus-time and working-location entries. Every request goes
// through calendarFetch (src/calendar-api.ts); this file builds no Calendar
// URL of its own.
//
// Tool shapes, and what the Calendar API needs for each (the split of a
// recurring series, the answer to an invitation, the status entries' required
// fields), are modelled on taylorwilsdon/google_workspace_mcp (MIT), gcalendar/
// calendar_tools.py and calendar_helpers.py; the code is gmux's own.
//
// Guests and notifications. Three things here could email or involve another
// person: guests on an event, `sendUpdates` other than `none`, and an
// out-of-office or focus-time entry that declines invitations. Each is behind
// a capability that ships off (src/calendar-api.ts). A function that would
// need one takes the capabilities as its last argument, answers `SwitchedOff`
// before any request when it is off, and the guard refuses again underneath.
//
// Recurring events. A list expands them by default (`singleEvents=true`): a
// time window is a question about what happens in it, and the unexpanded
// series would come back once, carrying its first occurrence's time whatever
// the window. Each occurrence has its own id and names its series
// (`recurringEventId`). A write acts on the id it is given (an occurrence's id
// reaches that one occurrence, the series id the whole series) unless the
// caller names the reach, and "this and every later one" splits the series in
// two.
//
// A list over an account's calendars costs one request per calendar. A Worker
// on the free plan may make 50 subrequests per invocation, so the list takes
// an explicit budget (calendarBudget) and names every calendar it didn't read.

import { CALENDAR_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import {
	buildCalendarRequest,
	type CalendarCapabilities,
	type CalendarCapability,
	CalendarGuardError,
	type CalendarRequest,
	calendarAllows,
	calendarFetch,
	DECLINE_NONE,
	NO_CAPABILITIES,
	type Notify,
} from "./calendar-api.js";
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
async function calendarCall(
	accessToken: string,
	account: string,
	request: CalendarRequest,
	capabilities: CalendarCapabilities,
): Promise<Response> {
	try {
		return await calendarFetch(accessToken, request, capabilities);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof CalendarGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/**
 * 403 reasons that are not Google's answer about the request: the account or
 * the Cloud project has to change (a missing scope, the API switched off), or
 * the call was rate-limited or out of quota and can be tried again. apiError
 * maps each to its class. Every other 403 is Google refusing this request for
 * this calendar or event (a read-only calendar, an event only its organiser
 * may change, one that can't move to another calendar, a reason gmux has
 * never seen), and trying again as it is won't help.
 */
const NOT_A_REFUSAL = [
	"insufficientPermissions",
	"ACCESS_TOKEN_SCOPE_INSUFFICIENT",
	"accessNotConfigured",
	"SERVICE_DISABLED",
	"rateLimitExceeded",
	"userRateLimitExceeded",
	"quotaExceeded",
	"dailyLimitExceeded",
	"RATE_LIMIT_EXCEEDED",
];

/**
 * Google's own answer that a Calendar request can't be done as asked, read or
 * write. `noCalendar` is the account not being signed up for Google Calendar
 * at all.
 */
export interface CalendarRefusal extends Refusal {
	noCalendar?: true;
	/** A write held to the event as read was turned down because the event has changed since. */
	changed?: true;
}

/**
 * The refusal a non-2xx answer amounts to, or undefined when it is a reach
 * failure for apiError to map. A 400 is Google rejecting the request itself
 * (a date that doesn't exist, an unknown time zone); 403 notACalendarUser is
 * an account with no Google Calendar; any other 403 is Google refusing the
 * request, unless its reason is one of NOT_A_REFUSAL. Consumes the body only
 * when it returns a refusal.
 */
async function refusalOf(response: Response): Promise<CalendarRefusal | undefined> {
	if (response.status === 400) return rejection(response);
	if (response.status !== 403) return undefined;
	const reasons = await errorReasonsOf(response);
	if (reasons.includes("notACalendarUser")) return { refused: "rejected", noCalendar: true };
	return reasons.some((reason) => NOT_A_REFUSAL.includes(reason)) ? undefined : rejection(response);
}

/**
 * calendarCall for a read. Google's refusal comes back as a value; every other
 * non-2xx answer is mapped to one of the three error classes.
 */
async function callRead(
	accessToken: string,
	account: string,
	request: CalendarRequest,
): Promise<Response | CalendarRefusal> {
	const response = await calendarCall(accessToken, account, request, NO_CAPABILITIES);
	if (response.ok) return response;
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, CALENDAR);
}

const flag = (value: unknown) => value === true;
const strings = (value: unknown) =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const items = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const nextPage = (body: Record<string, unknown>) => {
	const token = text(body.nextPageToken);
	return token === undefined || token.length === 0 ? undefined : token;
};

/** gmux's own reason for not attempting something. No write was made. */
export interface Declined {
	declined: string;
}

export function isDeclined(value: object): value is Declined {
	return "declined" in value;
}

/**
 * Something that wasn't attempted because the capability it needs is switched
 * off (src/calendar-api.ts). No request was made.
 */
export interface SwitchedOff {
	off: CalendarCapability;
	/**
	 * Set when the event had to be read to learn the capability was needed: it
	 * has guests besides the account, and this is how many; "hidden" when Google
	 * held the guest list back; "not_organiser" when the account doesn't
	 * organise the event, whatever guests it shows. The read was made; the
	 * write wasn't.
	 */
	otherGuests?: number | "hidden" | "not_organiser";
}

export function isSwitchedOff(value: object): value is SwitchedOff {
	return "off" in value;
}

/** A reminder on an event or a calendar: `popup`, or `email` to the account itself. */
export interface Reminder {
	method: string;
	minutes: number;
}

function toReminders(raw: unknown): Reminder[] {
	return items(raw).flatMap((item) => {
		const reminder = record(item);
		const method = text(reminder?.method);
		const minutes = reminder?.minutes;
		return method !== undefined && typeof minutes === "number" ? [{ method, minutes }] : [];
	});
}

export interface CalendarEntry {
	id: string;
	/** The name the account sees: its own override when it set one, otherwise the calendar's. */
	summary: string;
	description: string;
	timeZone?: string;
	/** "owner", "writer", "reader" or "freeBusyReader" as Google reports it; empty when it didn't say. */
	accessRole: string;
	primary: boolean;
	/** Ticked in the account's Google Calendar list, so its events show there. */
	selected: boolean;
	/** Hidden from the account's list. Only listed when hidden calendars were asked for. */
	hidden: boolean;
	/** The calendar's colour in this account's list: Google's colour id, and the colour itself. */
	colorId: string;
	backgroundColor: string;
	/** The reminders an event on this calendar gets when it asks for the defaults. */
	defaultReminders: Reminder[];
}

function toEntry(raw: unknown): CalendarEntry {
	const entry = record(raw) ?? {};
	return {
		id: text(entry.id) ?? "",
		summary: text(entry.summaryOverride) ?? text(entry.summary) ?? "",
		description: text(entry.description) ?? "",
		timeZone: text(entry.timeZone),
		accessRole: text(entry.accessRole) ?? "",
		primary: flag(entry.primary),
		selected: flag(entry.selected),
		hidden: flag(entry.hidden),
		colorId: text(entry.colorId) ?? "",
		backgroundColor: text(entry.backgroundColor) ?? "",
		defaultReminders: toReminders(entry.defaultReminders),
	};
}

export interface CalendarList {
	email: string;
	/** In Google's own order. Calendars the account has hidden from its list aren't included unless asked for. */
	calendars: CalendarEntry[];
	/** Google had another page: the account has more calendars than these. */
	truncated: boolean;
	/** Google's token for that next page. */
	nextPageToken?: string;
}

export interface CalendarListOptions {
	pageToken?: string;
	/** Also list calendars the account has hidden from its list. */
	showHidden?: boolean;
}

async function calendarList(
	accessToken: string,
	account: string,
	options: CalendarListOptions = {},
): Promise<CalendarList | CalendarRefusal> {
	const query = new URLSearchParams({ maxResults: "250" });
	if (options.pageToken) query.set("pageToken", options.pageToken);
	if (options.showHidden) query.set("showHidden", "true");
	const response = await callRead(accessToken, account, { method: "GET", endpoint: { kind: "calendarList" }, query });
	if (isRefusal(response)) return response;
	const body = await json(response, account);
	const nextPageToken = nextPage(body);
	return {
		email: account,
		calendars: items(body.items).map(toEntry),
		truncated: nextPageToken !== undefined,
		nextPageToken,
	};
}

/** The calendars in one account's list. */
export async function listCalendars(
	env: Env,
	client: GoogleClient,
	account: string,
	options: CalendarListOptions = {},
): Promise<CalendarList | CalendarRefusal> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	return calendarList(accessToken, account, options);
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
	/** The note the guest left with their response. */
	comment: string;
	/** People the guest said they are bringing. */
	additionalGuests: number;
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
		comment: text(guest.comment) ?? "",
		additionalGuests: typeof guest.additionalGuests === "number" ? guest.additionalGuests : 0,
		organizer: flag(guest.organizer),
		self: flag(guest.self),
		optional: flag(guest.optional),
		resource: flag(guest.resource),
	};
}

export interface EventAttachment {
	title: string;
	fileUrl: string;
	mimeType: string;
	fileId: string;
}

/** An out-of-office or focus-time entry's own settings, as far as Google said. */
export interface DeclineSettings {
	/** `declineNone`, `declineAllConflictingInvitations` or `declineOnlyNewConflictingInvitations`; empty when Google didn't say. */
	autoDeclineMode: string;
	declineMessage: string;
	/** Focus time only: `available` or `doNotDisturb`. */
	chatStatus: string;
}

export interface WorkingLocation {
	/** `homeOffice`, `officeLocation` or `customLocation`. */
	type: string;
	label: string;
}

const stringValues = (raw: unknown): Record<string, string> =>
	Object.fromEntries(
		Object.entries(record(raw) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);

function declineSettings(raw: unknown): DeclineSettings | undefined {
	const settings = record(raw);
	if (!settings) return undefined;
	return {
		autoDeclineMode: text(settings.autoDeclineMode) ?? "",
		declineMessage: text(settings.declineMessage) ?? "",
		chatStatus: text(settings.chatStatus) ?? "",
	};
}

/** A video link first, as the reference picks it: a conference's video entry point, then the old Meet link. */
function meetingLinkOf(event: Record<string, unknown>): string | undefined {
	for (const entry of items(record(event.conferenceData)?.entryPoints)) {
		const point = record(entry);
		const uri = text(point?.uri);
		if (point?.entryPointType === "video" && uri) return uri;
	}
	return text(event.hangoutLink) || undefined;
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
	/** On an occurrence: when the series' rule put it, whatever it has since been moved to. */
	originalStart?: EventTime;
	/** The RRULE, EXDATE and similar lines of a recurring series. Empty for anything else. */
	recurrence: string[];
	/** "default", "outOfOffice", "focusTime", "workingLocation", "birthday" or "fromGmail"; empty when Google didn't say. */
	eventType: string;
	/** "transparent" when the event doesn't block time; Google leaves it out for one that does. */
	transparency: string;
	visibility: string;
	/** Google's colour id for the event; empty when it takes its calendar's colour. */
	colorId: string;
	/** The organiser's email, or display name when there is no email. */
	organizer: string;
	/**
	 * Google's `organizer.self`: whether the organiser is the calendar this copy
	 * of the event sits on. False is a guest's copy. Undefined when Google named
	 * no organiser.
	 */
	organizerSelf?: boolean;
	/** Who created it, when Google said: an email, or a display name. */
	creator: string;
	guests: EventGuest[];
	/** Google left some guests out of its answer. */
	guestsOmitted: boolean;
	/** What guests may do, when Google said. */
	guestsCanModify?: boolean;
	guestsCanInviteOthers?: boolean;
	guestsCanSeeOtherGuests?: boolean;
	/** Undefined when Google sent no reminders at all. */
	reminders?: { useDefault: boolean; overrides: Reminder[] };
	attachments: EventAttachment[];
	/** The video link: a conference's video entry point, or the old Meet link. */
	meetingLink?: string;
	/** The conference's own name ("Google Meet", "Zoom Meeting"), when Google said. */
	conferenceName: string;
	privateProperties: Record<string, string>;
	sharedProperties: Record<string, string>;
	/** Out-of-office and focus-time settings; undefined for any other event. */
	declining?: DeclineSettings;
	workingLocation?: WorkingLocation;
	htmlLink?: string;
	hangoutLink?: string;
	/** Google's version tag for the event, used to delete it only if unchanged. */
	etag?: string;
	/** False when Google's answer had neither an id nor a start: it returned something, but not an event. */
	reported: boolean;
}

const maybeFlag = (value: unknown) => (typeof value === "boolean" ? value : undefined);

/** Lenient, as Drive's toFile is: a field Google left out falls back, it doesn't throw. */
export function toEvent(raw: unknown): CalendarEvent {
	const event = record(raw) ?? {};
	const organizer = record(event.organizer);
	const creator = record(event.creator);
	const reminders = record(event.reminders);
	const properties = record(event.extendedProperties);
	const location = record(event.workingLocationProperties);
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
		originalStart: toTime(event.originalStartTime),
		recurrence: strings(event.recurrence),
		eventType: text(event.eventType) ?? "",
		transparency: text(event.transparency) ?? "",
		visibility: text(event.visibility) ?? "",
		colorId: text(event.colorId) ?? "",
		organizer: text(organizer?.email) ?? text(organizer?.displayName) ?? "",
		organizerSelf: organizer ? flag(organizer.self) : undefined,
		creator: text(creator?.email) ?? text(creator?.displayName) ?? "",
		guests: items(event.attendees).map(toGuest),
		guestsOmitted: flag(event.attendeesOmitted),
		guestsCanModify: maybeFlag(event.guestsCanModify),
		guestsCanInviteOthers: maybeFlag(event.guestsCanInviteOthers),
		guestsCanSeeOtherGuests: maybeFlag(event.guestsCanSeeOtherGuests),
		reminders: reminders
			? { useDefault: flag(reminders.useDefault), overrides: toReminders(reminders.overrides) }
			: undefined,
		attachments: items(event.attachments).map((item) => {
			const attachment = record(item) ?? {};
			return {
				title: text(attachment.title) ?? "",
				fileUrl: text(attachment.fileUrl) ?? "",
				mimeType: text(attachment.mimeType) ?? "",
				fileId: text(attachment.fileId) ?? "",
			};
		}),
		meetingLink: meetingLinkOf(event),
		conferenceName: text(record(record(event.conferenceData)?.conferenceSolution)?.name) ?? "",
		privateProperties: stringValues(properties?.private),
		sharedProperties: stringValues(properties?.shared),
		declining: declineSettings(event.outOfOfficeProperties) ?? declineSettings(event.focusTimeProperties),
		workingLocation: location
			? {
					type: text(location.type) ?? "",
					label: text(record(location.officeLocation)?.label) ?? text(record(location.customLocation)?.label) ?? "",
				}
			: undefined,
		htmlLink: text(event.htmlLink),
		hangoutLink: text(event.hangoutLink),
		etag: text(event.etag),
		reported: id !== "" || start !== undefined,
	};
}

export type EventTypeName = "default" | "outOfOffice" | "focusTime" | "workingLocation" | "birthday" | "fromGmail";

export interface EventWindow {
	/**
	 * RFC 3339 with an offset. Events ending after this. May be left out only
	 * when recurring events aren't expanded: a series that began before the
	 * window then stays findable (a lesson the reference implementation records).
	 */
	timeMin?: string;
	/** RFC 3339 with an offset. Events starting before this. */
	timeMax?: string;
	/** Free text, matched by Google against titles, descriptions, locations and guests. */
	query?: string;
	/** The most events to ask for per calendar. */
	limit: number;
	/** Read only this calendar. Omit to read every calendar selected in the account's list. */
	calendarId?: string;
	/** The most calendars to read when none is named; see calendarBudget. */
	calendarBudget: number;
	/** False to get each recurring series once, with its rules, in place of its occurrences. */
	expand?: boolean;
	/** `updated` orders by last change. The default is by start, which Google offers only when expanding. */
	orderBy?: "startTime" | "updated";
	/** Google's token for the next page of one calendar's list. Only with `calendarId`. */
	pageToken?: string;
	/** Only these kinds of event. */
	eventTypes?: EventTypeName[];
	/** Only events carrying every one of these extended properties, as `name=value`. */
	privateProperties?: string[];
	sharedProperties?: string[];
}

export interface CalendarEvents {
	id: string;
	summary: string;
	timeZone?: string;
	/** In Google's order: by start when expanded, otherwise as Google chose. */
	events: CalendarEvent[];
	/** Google had another page: more events in the window than these. */
	truncated: boolean;
	/** Google's token for that next page. */
	nextPageToken?: string;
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
	const expand = window.expand !== false;
	const query = new URLSearchParams({ singleEvents: String(expand), maxResults: String(window.limit) });
	if (window.timeMin !== undefined) query.set("timeMin", window.timeMin);
	if (window.timeMax !== undefined) query.set("timeMax", window.timeMax);
	// Google orders by start only when recurring events are expanded; otherwise its own stable order stands.
	const orderBy = window.orderBy ?? (expand ? "startTime" : undefined);
	if (orderBy !== undefined) query.set("orderBy", orderBy);
	if (window.query) query.set("q", window.query);
	if (window.pageToken) query.set("pageToken", window.pageToken);
	for (const type of window.eventTypes ?? []) query.append("eventTypes", type);
	for (const property of window.privateProperties ?? []) query.append("privateExtendedProperty", property);
	for (const property of window.sharedProperties ?? []) query.append("sharedExtendedProperty", property);
	const response = await calendarCall(
		accessToken,
		account,
		{
			method: "GET",
			endpoint: { kind: "events", calendarId: calendar.id },
			query,
		},
		NO_CAPABILITIES,
	);
	if (response.status === 404) return { id: calendar.id, summary: calendar.summary, reason: "not_visible" };
	if (!response.ok) {
		const refusal = await refusalOf(response);
		if (!refusal) throw await apiError(account, response, CALENDAR);
		// A 400 or a missing Calendar is about the whole request; a 403 is about this one calendar.
		if (response.status === 400 || refusal.noCalendar) return refusal;
		return { id: calendar.id, summary: calendar.summary, reason: "forbidden" };
	}
	const body = await json(response, account);
	const nextPageToken = nextPage(body);
	return {
		id: calendar.id,
		summary: calendar.summary || (text(body.summary) ?? ""),
		timeZone: text(body.timeZone) ?? calendar.timeZone,
		events: items(body.items).map(toEvent),
		truncated: nextPageToken !== undefined,
		nextPageToken,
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

/** An event exactly as Google returned it, for a write that has to carry parts of it back. */
type RawEvent = Record<string, unknown>;

/**
 * One event from one calendar as Google's own JSON, or null when Google says
 * it isn't there: a 404, a 410, or an event it reports as cancelled (deleted).
 * Google's refusal to show it (a calendar the account may not read) comes back
 * as that refusal.
 */
async function fetchRaw(
	accessToken: string,
	account: string,
	calendarId: string,
	eventId: string,
): Promise<RawEvent | CalendarRefusal | null> {
	const response = await calendarCall(
		accessToken,
		account,
		{
			method: "GET",
			endpoint: { kind: "event", calendarId, eventId },
		},
		NO_CAPABILITIES,
	);
	if (response.status === 404 || response.status === 410) return null;
	if (!response.ok) {
		const refusal = await refusalOf(response);
		if (refusal) return refusal;
		throw await apiError(account, response, CALENDAR);
	}
	const raw = await json(response, account);
	return raw.status === "cancelled" ? null : raw;
}

/** `fetchRaw`, as the event gmux reports. A raw event never has `refused` of its own to confuse the two. */
async function fetchEvent(
	accessToken: string,
	account: string,
	calendarId: string,
	eventId: string,
): Promise<CalendarEvent | CalendarRefusal | null> {
	const raw = await fetchRaw(accessToken, account, calendarId, eventId);
	return raw === null || isGoogleRefusal(raw) ? raw : toEvent(raw);
}

/**
 * Whether a fetchRaw answer is the refusal gmux made, not an event. Decided
 * by identity of shape gmux alone builds: an event Google returns has no
 * `refused` key, and one that did would be read as a refusal, never as
 * something to write to.
 */
function isGoogleRefusal(value: RawEvent | CalendarRefusal): value is CalendarRefusal {
	return isRefusal(value);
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

export interface InstanceWindow {
	timeMin?: string;
	timeMax?: string;
	limit: number;
	pageToken?: string;
}

export interface InstanceList {
	/** The occurrences Google returned, each with its own id. */
	events: CalendarEvent[];
	truncated: boolean;
	nextPageToken?: string;
	timeZone?: string;
}

/**
 * The occurrences of one recurring series, as Google expands it. A `not_found`
 * refusal is the series or the calendar not being there. An event that doesn't
 * recur comes back as Google answers for it, which gmux doesn't second-guess.
 */
export async function listInstances(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
	window: InstanceWindow,
): Promise<InstanceList | CalendarRefusal> {
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const query = new URLSearchParams({ maxResults: String(window.limit) });
	if (window.timeMin !== undefined) query.set("timeMin", window.timeMin);
	if (window.timeMax !== undefined) query.set("timeMax", window.timeMax);
	if (window.pageToken) query.set("pageToken", window.pageToken);
	const response = await calendarCall(
		accessToken,
		account,
		{
			method: "GET",
			endpoint: { kind: "instances", calendarId, eventId },
			query,
		},
		NO_CAPABILITIES,
	);
	if (response.status === 404 || response.status === 410) return { refused: "not_found" };
	if (!response.ok) {
		const refusal = await refusalOf(response);
		if (refusal) return refusal;
		throw await apiError(account, response, CALENDAR);
	}
	const body = await json(response, account);
	const nextPageToken = nextPage(body);
	return {
		events: items(body.items).map(toEvent),
		truncated: nextPageToken !== undefined,
		nextPageToken,
		timeZone: text(body.timeZone),
	};
}

export interface FreeBusyQuery {
	timeMin: string;
	timeMax: string;
	/** The zone Google gives the busy times in. UTC when omitted. */
	timeZone?: string;
	/** Calendars, or groups for Google to expand into their members' calendars. */
	calendarIds: string[];
	/** The most members Google may expand one group into (100 at most); a larger group is an error on that group. */
	groupExpansionMax?: number;
	/** The most calendars Google may answer for in all (50 at most). */
	calendarExpansionMax?: number;
}

export interface BusyCalendar {
	/** The id Google answered under. */
	id: string;
	/** Busy periods as Google returned them, start inclusive and end exclusive. */
	busy: { start: string; end: string }[];
	/** Google's own reasons it couldn't answer for this calendar (`notFound`, `internalError`). */
	errors: string[];
}

/** A group Google expanded: its members' calendars are answered for under their own ids. */
export interface BusyGroup {
	id: string;
	calendars: string[];
	/** Google's reasons it couldn't expand the group (`groupTooBig`, `notFound`). */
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
	groups: BusyGroup[];
	/** Ids Google answered under with neither busy periods nor errors: nothing is known about them. */
	empty: string[];
	/** Ids asked about that Google's answer has no entry under, as a calendar or as a group. */
	unanswered: string[];
}

const errorReasonsIn = (raw: unknown) => items(raw).map((item) => text(record(item)?.reason) ?? "unknown");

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
			...(query.groupExpansionMax === undefined ? {} : { groupExpansionMax: query.groupExpansionMax }),
			...(query.calendarExpansionMax === undefined ? {} : { calendarExpansionMax: query.calendarExpansionMax }),
			items: query.calendarIds.map((id) => ({ id })),
		},
	});
	if (isRefusal(response)) return response;
	const body = await json(response, account);
	const answered = record(body.calendars) ?? {};
	const grouped = record(body.groups) ?? {};
	// Own keys only: an id such as `__proto__` must not find something Google never sent.
	// An entry that holds neither a `busy` list nor `errors` says nothing: it is not "no busy periods".
	const said = (raw: unknown) => Array.isArray(record(raw)?.busy) || items(record(raw)?.errors).length > 0;
	const calendars = Object.entries(answered)
		.filter(([, raw]) => said(raw))
		.map(([id, raw]): BusyCalendar => {
			const calendar = record(raw);
			const busy = items(calendar?.busy).flatMap((item) => {
				const start = text(record(item)?.start);
				const end = text(record(item)?.end);
				return start !== undefined && end !== undefined ? [{ start, end }] : [];
			});
			return { id, busy, errors: errorReasonsIn(calendar?.errors) };
		});
	const groups = Object.entries(grouped).map(([id, raw]): BusyGroup => {
		const group = record(raw);
		return { id, calendars: strings(group?.calendars), errors: errorReasonsIn(group?.errors) };
	});
	return {
		email: account,
		calendars,
		groups,
		empty: Object.entries(answered)
			.filter(([, raw]) => !said(raw))
			.map(([id]) => id),
		unanswered: query.calendarIds.filter((id) => !Object.hasOwn(answered, id) && !Object.hasOwn(grouped, id)),
	};
}

/** A guest as a write names one. */
export interface GuestInput {
	email: string;
	displayName?: string;
	optional?: boolean;
	responseStatus?: "needsAction" | "declined" | "tentative" | "accepted";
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
	/** Google's event colour id, "1" to "11"; null on an update takes the colour off. */
	colorId?: string | null;
	reminders?: { useDefault: boolean; overrides?: { method: "popup" | "email"; minutes: number }[] };
	/** A conference to make or attach (meetRequest, addOnConference), or null on an update to take it off. */
	conferenceData?: Record<string, unknown> | null;
	/** Drive files linked from the event. On an update the list given replaces the one there. */
	attachments?: { fileUrl: string; title: string; mimeType: string }[];
	extendedProperties?: { private?: Record<string, string | null>; shared?: Record<string, string | null> };
	guestsCanModify?: boolean;
	guestsCanInviteOthers?: boolean;
	guestsCanSeeOtherGuests?: boolean;
	/** The whole guest list. Needs the guests capability. */
	attendees?: GuestInput[];
}

/** A request for a new Google Meet link on the event. Creating one tells nobody. */
export function meetRequest(): Record<string, unknown> {
	return { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } } };
}

const SOLUTION_NAMES: Record<string, string> = {
	zoom: "Zoom Meeting",
	webex: "Webex",
	teams: "Microsoft Teams",
	"microsoft teams": "Microsoft Teams",
};

/**
 * A conference held somewhere else (Zoom, Webex, Teams), as the add-on shape
 * Calendar takes for one: the reference implementation's
 * `_build_addon_conference_data`.
 */
export function addOnConference(conference: {
	provider: string;
	uri: string;
	passcode?: string;
	conferenceId?: string;
}): Record<string, unknown> {
	const provider = conference.provider.trim();
	const name = SOLUTION_NAMES[provider.toLowerCase()] ?? provider;
	return {
		conferenceSolution: { key: { type: "addOn" }, name },
		entryPoints: [
			{
				entryPointType: "video",
				uri: conference.uri.trim(),
				label: name,
				...(conference.passcode ? { passcode: conference.passcode } : {}),
			},
		],
		...(conference.conferenceId ? { conferenceId: conference.conferenceId } : {}),
	};
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing came back, so it may or may
 * not have happened. `error_answer`: a write that isn't safe to repeat was
 * answered with a server error (`status`), which Google can send after it has
 * applied the write. None is a reach failure to retry blind: retrying a
 * create would make a second event. The same shape as Sheets' (src/sheets.ts).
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
 * What a write's answer amounts to. A 404 or 410 is the calendar or event not
 * being there; a 400, 409 or 412 is Google rejecting the request itself (an
 * end before its start, a malformed recurrence rule, an event changed since it
 * was read); a 403 that refusalOf takes is Google refusing it for this calendar or
 * event. All come back as a refusal. Every other failure is mapped by
 * apiError.
 */
async function writeAnswer(account: string, response: Response): Promise<Response | CalendarRefusal> {
	if (response.ok) return response;
	if (response.status === 404 || response.status === 410) return { refused: "not_found" };
	// 412 is the etag a write was held to no longer matching: the event changed after it was read.
	if (response.status === 412) return { ...(await rejection(response)), changed: true };
	if (response.status === 409) return rejection(response);
	const refusal = await refusalOf(response);
	if (refusal) return refusal;
	throw await apiError(account, response, CALENDAR);
}

/**
 * A write that isn't safe to repeat (a create, a move): once the request is
 * on its way, a network failure is `no_answer` and a 5xx is `error_answer`,
 * because Google may have done it before failing to say so. Neither is ever
 * an outage to retry. What Google turned down before doing anything keeps its
 * meaning: a refusal, and through apiError a 401, a 429 and a 403 with a
 * reason.
 */
async function calendarSendOnce(
	accessToken: string,
	account: string,
	request: CalendarRequest,
	capabilities: CalendarCapabilities,
): Promise<Response | CalendarRefusal | Unconfirmed> {
	let sent: Response;
	try {
		sent = await calendarFetch(accessToken, request, capabilities);
	} catch (error) {
		if (error instanceof CalendarGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	if (sent.status >= 500) return { unconfirmed: "error_answer", status: sent.status };
	return writeAnswer(account, sent);
}

/** The JSON object in a write's 2xx answer, or `unreadable_answer` when the body isn't one. */
async function writtenRaw(response: Response): Promise<RawEvent | Unconfirmed> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as RawEvent;
	} catch {
		// fall through: the write was accepted, its answer just can't be read
	}
	return { unconfirmed: "unreadable_answer" };
}

/** The event in a write's 2xx answer, or `unreadable_answer`. */
async function writtenEvent(response: Response): Promise<CalendarEvent | Unconfirmed> {
	const raw = await writtenRaw(response);
	return isUnconfirmed(raw) ? raw : toEvent(raw);
}

export interface WriteOptions {
	/** Who Google may email about the change. Anything but `none` needs the notify capability. */
	notify?: Notify;
}

/** The capability a write needs that is off, if any: guests for a guest list, notify to email anyone. */
function neededOff(
	fields: { attendees?: unknown },
	notify: Notify | undefined,
	capabilities: CalendarCapabilities,
): SwitchedOff | undefined {
	if (fields.attendees !== undefined && !calendarAllows(capabilities, "guests")) return { off: "guests" };
	if (notify !== undefined && notify !== "none" && !calendarAllows(capabilities, "notify")) return { off: "notify" };
	return undefined;
}

/**
 * What stops a delete, a move, a change of time or a split of an event as
 * read, when the guests capability is off: other people are on the event, so
 * the write would change their calendars or what they are told.
 *
 * An event is the account's own only when Google says the account organises
 * it AND shows a guest list with nobody else on it. On someone else's event
 * the guest list can be hidden (it may show only the account itself), and
 * deleting this calendar's copy reads to the organiser as a decline. A guest
 * list Google held back counts as guests: it can't be shown to be empty.
 */
function guestsTouched(before: CalendarEvent, capabilities: CalendarCapabilities): SwitchedOff | undefined {
	if (calendarAllows(capabilities, "guests")) return undefined;
	if (before.organizerSelf !== true) return { off: "guests", otherGuests: "not_organiser" };
	if (before.guestsOmitted) return { off: "guests", otherGuests: "hidden" };
	const others = before.guests.reduce((sum, guest) => sum + guest.additionalGuests + (guest.self ? 0 : 1), 0);
	return others > 0 ? { off: "guests", otherGuests: others } : undefined;
}

/** Whether a change moves an event in time: its start, its end or its recurrence. */
function retimes(fields: EventFields): boolean {
	return fields.start !== undefined || fields.end !== undefined || fields.recurrence !== undefined;
}

/**
 * Creates an event on one calendar. With the capabilities as shipped it has
 * no guests and Google is asked to notify nobody. A create isn't idempotent,
 * so once the request is on its way a failure to hear back is `Unconfirmed`,
 * not an outage to retry.
 */
export async function createEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	fields: EventFields,
	options: WriteOptions = {},
	capabilities: CalendarCapabilities,
): Promise<CalendarEvent | CalendarRefusal | Unconfirmed | SwitchedOff> {
	const off = neededOff(fields, options.notify, capabilities);
	if (off) return off;
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const response = await calendarSendOnce(
		accessToken,
		account,
		{ method: "POST", endpoint: { kind: "events", calendarId }, body: { ...fields }, notify: options.notify },
		capabilities,
	);
	return response instanceof Response ? writtenEvent(response) : response;
}

/** The entry types that carry a status of the account's own, with settings a plain event doesn't have. */
export const STATUS_TYPES = ["outOfOffice", "focusTime", "workingLocation"] as const;
export type StatusType = (typeof STATUS_TYPES)[number];
const isStatusType = (type: string): type is StatusType => (STATUS_TYPES as readonly string[]).includes(type);

/** A write that wasn't attempted because the event is a status entry (or, for a status write, isn't one). */
export interface SpecialEvent {
	special: string;
}

export function isSpecial(value: object): value is SpecialEvent {
	return "special" in value;
}

/** Which occurrences of a recurring event a change reaches. */
export type Reach = "this_event" | "whole_series" | "this_and_following";

export interface ChangedEvent {
	/** The event as it stood just before the write. */
	before: CalendarEvent;
	/**
	 * The event as Google returned it after an update, or that its answer
	 * couldn't be read. Absent after a delete, which returns nothing.
	 */
	after?: CalendarEvent | Unconfirmed;
	/** The id the write went to, when that isn't the id asked about: the series of an occurrence. */
	writtenId?: string;
}

/**
 * A series split in two so a change reaches one occurrence and every later
 * one. `original` is the series that now ends before that occurrence;
 * `created` is the new series that starts at it.
 */
export interface SplitSeries {
	split: { originalId: string; before: CalendarEvent; created: CalendarEvent | Unconfirmed };
}

/**
 * A split that didn't finish. `recurrence` is always the original series'
 * rules, exactly as they were read. `stage` says how far it got and how much
 * is known:
 *
 * - `shorten_unknown`: the first write (ending the original before the
 *   occurrence) went out and wasn't confirmed, so the original may or may not
 *   be shortened. Nothing else was written.
 * - `new_refused`: the original was shortened and Google then turned the new
 *   series down, so it certainly doesn't exist. `restored` says whether the
 *   original got its rules back.
 * - `new_not_found`: the create wasn't confirmed, and a read of `newId` right
 *   after found nothing, so the original was given its rules back (`restored`
 *   says whether that worked). The new series may still turn up.
 * - `new_unknown`: the create wasn't confirmed and the read of `newId` failed
 *   too. Nothing was restored: restoring while the new series exists would
 *   leave two.
 */
export interface SplitFailed {
	splitFailed: {
		originalId: string;
		recurrence: string[];
		stage: "shorten_unknown" | "new_refused" | "new_not_found" | "new_unknown";
		/** What the original's rules were being changed to. */
		shortened: string[];
		/** The id the new series was created under, from `new_refused` on. */
		newId?: string;
		restored?: boolean;
		refusal?: CalendarRefusal;
		/** How the unconfirmed write went unanswered. */
		unconfirmed?: Unconfirmed;
	};
}

export function isSplit(value: object): value is SplitSeries {
	return "split" in value;
}

export function isSplitFailed(value: object): value is SplitFailed {
	return "splitFailed" in value;
}

export interface UpdateOptions extends WriteOptions {
	/** Omitted, the id decides: an occurrence's id reaches that occurrence, a series id the series. */
	reach?: Reach;
}

export type UpdateOutcome = ChangedEvent | SplitSeries | SplitFailed | CalendarRefusal | SwitchedOff | Declined;

/**
 * What a caller asked to change. `fields` is for an ordinary event and
 * `status` for a status entry; which of the two the event is isn't known
 * until it is read. `ordinaryOnly` and `statusOnly` name the arguments given
 * that apply to one kind only, so the ones that don't apply to what the event
 * turns out to be are a `Declined`, never dropped.
 */
export interface EventChange {
	fields: EventFields;
	status: StatusFields;
	ordinaryOnly: string[];
	statusOnly: string[];
}

const ticked = (names: string[]) => names.map((name) => `\`${name}\``).join(", ");

/**
 * Changes the given fields of one event and leaves the rest alone (a patch).
 * The event is read first: a status entry takes the path with the rules those
 * need (updateStatusEvent), and the reach the caller named is checked against
 * what the id is.
 */
export async function updateEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
	change: EventChange,
	options: UpdateOptions = {},
	capabilities: CalendarCapabilities,
): Promise<UpdateOutcome> {
	const off = neededOff(change.fields, options.notify, capabilities);
	if (off) return off;
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	if (options.reach === "this_and_following" && change.statusOnly.length === 0) {
		return splitSeries(accessToken, account, calendarId, eventId, change.fields, options.notify, capabilities);
	}
	const before = await fetchEvent(accessToken, account, calendarId, eventId);
	if (!before) return { refused: "not_found" };
	if (isRefusal(before)) return before;
	if (isStatusType(before.eventType)) {
		const reach = options.reach !== undefined && options.reach !== "this_event" ? ["apply_to"] : [];
		const unusable = [...change.ordinaryOnly, ...reach];
		if (unusable.length > 0) {
			return {
				declined: `This is a ${before.eventType} entry, which gmux changes only by title, time, recurrence and its own settings: ${ticked(unusable)} can't be set on it.`,
			};
		}
		return updateStatusEvent(accessToken, account, calendarId, eventId, before, change.status, capabilities);
	}
	if (change.statusOnly.length > 0) {
		return {
			declined: `This is an ordinary event: ${ticked(change.statusOnly)} can be set only on an out-of-office, focus-time or working-location entry.`,
		};
	}
	// Re-timing an event other people are on moves it on their calendars: that needs the guests capability.
	if (retimes(change.fields)) {
		const touched = guestsTouched(before, capabilities);
		if (touched) return touched;
	}
	// "The whole series", asked about one occurrence, is a write to the series that occurrence names.
	const target = options.reach === "whole_series" && before.recurringEventId ? before.recurringEventId : eventId;
	const response = await writeAnswer(
		account,
		await calendarCall(
			accessToken,
			account,
			{
				method: "PATCH",
				endpoint: { kind: "event", calendarId, eventId: target },
				body: { ...change.fields },
				notify: options.notify,
			},
			capabilities,
		),
	);
	if (isRefusal(response)) return response;
	return { before, after: await writtenEvent(response), ...(target === eventId ? {} : { writtenId: target }) };
}

/** The fields of a series that a split carries over to the new one. Everything else is Google's to set. */
const CARRIED = [
	"summary",
	"description",
	"location",
	"colorId",
	"transparency",
	"visibility",
	"reminders",
	"recurrence",
	"extendedProperties",
	"attachments",
	"guestsCanModify",
	"guestsCanInviteOthers",
	"guestsCanSeeOtherGuests",
];

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/** `recurrence` with every RRULE ending just before the split point: the reference's `_truncate_recurrence`. */
function truncateRecurrence(recurrence: string[], splitAt: { date?: string; instant?: number }): string[] {
	let until: string;
	if (splitAt.date !== undefined) {
		const day = new Date(Date.parse(`${splitAt.date}T00:00:00Z`) - 86_400_000);
		until = `${pad(day.getUTCFullYear(), 4)}${pad(day.getUTCMonth() + 1)}${pad(day.getUTCDate())}`;
	} else {
		const last = new Date((splitAt.instant ?? 0) - 1000);
		until = `${pad(last.getUTCFullYear(), 4)}${pad(last.getUTCMonth() + 1)}${pad(last.getUTCDate())}T${pad(last.getUTCHours())}${pad(last.getUTCMinutes())}${pad(last.getUTCSeconds())}Z`;
	}
	return recurrence.map((line) => {
		if (!line.toUpperCase().startsWith("RRULE:")) return line;
		const parts = line
			.slice("RRULE:".length)
			.split(";")
			.filter((part) => !/^(COUNT|UNTIL)=/i.test(part));
		return `RRULE:${[...parts, `UNTIL=${until}`].join(";")}`;
	});
}

/** A start or end as a point to compare and add to: a date for an all-day event, otherwise an instant. */
function pointOf(raw: unknown): { date?: string; instant?: number } | undefined {
	const time = toTime(raw);
	if (time?.dateTime !== undefined) {
		const instant = Date.parse(time.dateTime);
		return Number.isNaN(instant) ? undefined : { instant };
	}
	if (time?.date !== undefined)
		return Number.isNaN(Date.parse(`${time.date}T00:00:00Z`)) ? undefined : { date: time.date };
	return undefined;
}

/**
 * Applies `changes` to one occurrence of a series and every later one, the
 * way Google Calendar itself does and the reference implementation's
 * `_split_recurring_event` does: end the original series just before the
 * occurrence, then create a copy that starts at it. Two writes, so it can
 * stop half way, and neither is safe to repeat blind: SplitFailed says how far
 * it got, what is and isn't known, and what was put back.
 */
async function splitSeries(
	accessToken: string,
	account: string,
	calendarId: string,
	instanceId: string,
	changes: EventFields,
	notify: Notify | undefined,
	capabilities: CalendarCapabilities,
): Promise<SplitSeries | SplitFailed | CalendarRefusal | Declined | SwitchedOff> {
	const instance = await fetchRaw(accessToken, account, calendarId, instanceId);
	if (!instance) return { refused: "not_found" };
	if (isGoogleRefusal(instance)) return instance;
	const seriesId = text(instance.recurringEventId);
	const splitAt = pointOf(instance.originalStartTime);
	if (seriesId === undefined || splitAt === undefined) {
		return {
			declined:
				"`this_and_following` needs the id of one occurrence of a recurring series, and this id isn't one. Get an occurrence's id from calendar_list_events or calendar_list_instances.",
		};
	}
	const series = await fetchRaw(accessToken, account, calendarId, seriesId);
	if (!series) return { refused: "not_found" };
	if (isGoogleRefusal(series)) return series;
	const before = toEvent(series);
	if (isStatusType(before.eventType)) {
		return {
			declined: `This is a ${before.eventType} series, which gmux doesn't split. Change one entry, or the whole series.`,
		};
	}

	const first = pointOf(series.start);
	const last = pointOf(series.end);
	if (first === undefined || last === undefined) {
		return { declined: "Google didn't report when the series starts and ends, so it can't be split." };
	}
	if (first.date === splitAt.date && first.instant === splitAt.instant) {
		return {
			declined: `This is the first occurrence of its series, so "this and every later one" is the whole series: change series ${seriesId} with \`apply_to\` set to whole_series.`,
		};
	}
	const recurrence = strings(series.recurrence);
	const upper = recurrence.map((line) => line.toUpperCase());
	if (upper.some((line) => line.startsWith("RDATE"))) {
		return { declined: "This series lists extra dates (RDATE), which can't be split. Change the whole series." };
	}
	if (changes.recurrence === undefined && upper.some((line) => line.includes("COUNT="))) {
		return {
			declined:
				"This series ends after a fixed number of occurrences (COUNT), so the later part needs its own rule: give `recurrence` for the occurrences from this one on.",
		};
	}
	// A split ends the series early and starts a new one that carries its guests: every guest's calendar changes.
	const touched = guestsTouched(before, capabilities);
	if (touched) return touched;

	let end: Record<string, unknown>;
	if (splitAt.date !== undefined && first.date !== undefined && last.date !== undefined) {
		const span = Date.parse(`${last.date}T00:00:00Z`) - Date.parse(`${first.date}T00:00:00Z`);
		end = { date: new Date(Date.parse(`${splitAt.date}T00:00:00Z`) + span).toISOString().slice(0, 10) };
	} else if (splitAt.instant !== undefined && first.instant !== undefined && last.instant !== undefined) {
		// The instant, in UTC, beside the series' own zone: the zone is what the rule repeats in.
		end = { ...record(series.end), dateTime: new Date(splitAt.instant + (last.instant - first.instant)).toISOString() };
	} else {
		return { declined: "The series and its occurrence disagree about being all-day, so it can't be split." };
	}
	const startZone = text(record(series.start)?.timeZone);
	const start = { ...(startZone ? { timeZone: startZone } : {}), ...record(instance.originalStartTime) };
	const conference = record(series.conferenceData);
	const copy: Record<string, unknown> = Object.fromEntries(
		CARRIED.filter((field) => Object.hasOwn(series, field)).map((field) => [field, series[field]]),
	);
	// The link itself is carried over; the request that once made it is not a thing to send again.
	if (conference?.conferenceId !== undefined) {
		copy.conferenceData = Object.fromEntries(Object.entries(conference).filter(([key]) => key !== "createRequest"));
	}
	// Reached with guests only when the guests capability is on (guestsTouched, above).
	const guests = items(series.attendees);
	if (guests.length > 0) copy.attendees = guests;
	const newId = crypto.randomUUID().replaceAll("-", "");
	const body: Record<string, unknown> = { ...copy, id: newId, start, end, ...changes };
	// A new time given without a zone keeps the series' own, as the reference does: a recurring event needs one.
	for (const key of ["start", "end"] as const) {
		const zone = text(record(series[key])?.timeZone);
		const side = record(body[key]);
		if (zone && side && typeof side.dateTime === "string" && typeof side.timeZone !== "string") {
			body[key] = { ...side, timeZone: zone };
		}
	}

	const create: CalendarRequest = { method: "POST", endpoint: { kind: "events", calendarId }, body, notify };
	// Built once here, before anything is written, so the guard can't turn the copy down after the
	// original has been shortened. It throws, as for any request this file shouldn't have made.
	buildCalendarRequest(accessToken, create, capabilities);

	const shortened = truncateRecurrence(recurrence, splitAt);
	const failed = (rest: Omit<SplitFailed["splitFailed"], "originalId" | "recurrence" | "shortened">): SplitFailed => ({
		splitFailed: { originalId: seriesId, recurrence, shortened, ...rest },
	});
	const setRules = (rules: string[]) =>
		calendarSendOnce(
			accessToken,
			account,
			{
				method: "PATCH",
				endpoint: { kind: "event", calendarId, eventId: seriesId },
				body: { recurrence: rules },
				notify,
			},
			capabilities,
		);
	/** Puts the original's rules back. True only when Google's answer shows them back. */
	const restore = async (): Promise<boolean> => {
		try {
			const answer = await setRules(recurrence);
			return answer instanceof Response;
		} catch {
			return false;
		}
	};

	// The first write. A refusal, or a failure Google reports before doing anything (thrown by
	// calendarSendOnce), leaves the series as it was. Anything else is not known to have happened or not.
	const firstWrite = await setRules(shortened);
	if (isRefusal(firstWrite)) return firstWrite;
	if (isUnconfirmed(firstWrite)) return failed({ stage: "shorten_unknown", unconfirmed: firstWrite });
	const echoed = await writtenRaw(firstWrite);
	if (isUnconfirmed(echoed)) return failed({ stage: "shorten_unknown", unconfirmed: echoed });

	// The second write. From here the original is shortened.
	let created: Response | CalendarRefusal | Unconfirmed;
	try {
		created = await calendarSendOnce(accessToken, account, create, capabilities);
	} catch (error) {
		// Turned down before Google did anything (a revoked token, a rate limit): the new series
		// doesn't exist. With the original put back nothing has changed, and the failure is the answer.
		if (await restore()) throw error;
		return failed({ stage: "new_refused", newId, restored: false });
	}
	if (created instanceof Response) {
		return { split: { originalId: seriesId, before, created: await writtenEvent(created) } };
	}
	if (isRefusal(created)) return failed({ stage: "new_refused", newId, restored: await restore(), refusal: created });
	// Not known to exist: look for it under the id it was given.
	let found: Awaited<ReturnType<typeof fetchEvent>>;
	try {
		found = await fetchEvent(accessToken, account, calendarId, newId);
	} catch {
		return failed({ stage: "new_unknown", newId, unconfirmed: created });
	}
	if (found && !isRefusal(found)) return { split: { originalId: seriesId, before, created: found } };
	if (found) return failed({ stage: "new_unknown", newId, unconfirmed: created });
	return failed({ stage: "new_not_found", newId, restored: await restore(), unconfirmed: created });
}

export interface DeleteOptions extends WriteOptions {
	/**
	 * Delete only if the event has no guests besides the account, checked
	 * against the event as just read and held to it by its etag: the
	 * reference's `only_if_no_attendees`.
	 */
	onlyIfNoGuests?: boolean;
}

/**
 * Deletes one event, or one occurrence, or a whole series, as its id says.
 * Read first so the result can say what was deleted (Google's own answer to a
 * delete is empty) and whether it had guests.
 */
export async function deleteEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
	options: DeleteOptions = {},
	capabilities: CalendarCapabilities,
): Promise<ChangedEvent | CalendarRefusal | SwitchedOff | Declined> {
	const off = neededOff({}, options.notify, capabilities);
	if (off) return off;
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const before = await fetchEvent(accessToken, account, calendarId, eventId);
	if (!before) return { refused: "not_found" };
	if (isRefusal(before)) return before;
	// Deleting an event other people are on takes it off their calendars, or tells its organiser this account declined.
	const touched = guestsTouched(before, capabilities);
	if (touched) return touched;
	let ifMatch: string | undefined;
	if (options.onlyIfNoGuests) {
		if (before.recurrence.length > 0) {
			return {
				declined:
					"`only_if_no_guests` can't check every occurrence of a recurring series: an occurrence can have guests the series doesn't. Delete occurrences one at a time, or leave the option out.",
			};
		}
		// A guest's copy may not show the guest list at all, and deleting it reads to the organiser as a decline.
		if (before.organizerSelf !== true) {
			return {
				declined:
					"`only_if_no_guests` deletes only an event this account organises, and Google doesn't say this is one. On someone else's event the guest list may be hidden from this account, and deleting this calendar's copy tells the organiser the account declined.",
			};
		}
		if (before.guestsOmitted) {
			return { declined: "Google didn't return this event's guest list, so it can't be shown to have no guests." };
		}
		const others = before.guests.reduce((sum, guest) => sum + guest.additionalGuests + (guest.self ? 0 : 1), 0);
		if (others > 0) {
			return { declined: `The event has ${others} guest${others === 1 ? "" : "s"} besides this account.` };
		}
		if (before.etag === undefined) {
			return {
				declined: "Google didn't give the event a version tag, so the delete can't be held to the event as read.",
			};
		}
		ifMatch = before.etag;
	}
	const response = await writeAnswer(
		account,
		await calendarCall(
			accessToken,
			account,
			{ method: "DELETE", endpoint: { kind: "event", calendarId, eventId }, notify: options.notify, ifMatch },
			capabilities,
		),
	);
	if (isRefusal(response)) return response;
	return { before };
}

/**
 * Moves an event to another calendar of the same account, which makes that
 * calendar its organiser. Google moves only ordinary events, so a status
 * entry is turned down here before any write. Not safe to repeat blind: once
 * moved, the event is no longer on the calendar it was asked for on.
 */
export async function moveEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
	destination: string,
	options: WriteOptions = {},
	capabilities: CalendarCapabilities,
): Promise<ChangedEvent | CalendarRefusal | SpecialEvent | SwitchedOff | Unconfirmed> {
	const off = neededOff({}, options.notify, capabilities);
	if (off) return off;
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const before = await fetchEvent(accessToken, account, calendarId, eventId);
	if (!before) return { refused: "not_found" };
	if (isRefusal(before)) return before;
	if (before.eventType !== "" && before.eventType !== "default") return { special: before.eventType };
	// Moving an event changes its organiser, which every guest sees.
	const touched = guestsTouched(before, capabilities);
	if (touched) return touched;
	const response = await calendarSendOnce(
		accessToken,
		account,
		{ method: "POST", endpoint: { kind: "move", calendarId, eventId, destination }, notify: options.notify },
		capabilities,
	);
	if (!(response instanceof Response)) return response;
	return { before, after: await writtenEvent(response) };
}

export type ResponseStatus = "accepted" | "declined" | "tentative" | "needsAction";

/**
 * Answers an invitation: sets the account's own response on an event someone
 * else organises. It rewrites the account's entry in the event's guest list,
 * which the organiser and the other guests then see, so it needs the guests
 * capability; emailing the organiser about it needs notify as well. The
 * checks and the patch are the reference implementation's `_rsvp_event_impl`.
 */
export async function respondToEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	eventId: string,
	answer: { response: ResponseStatus; comment?: string },
	options: WriteOptions = {},
	capabilities: CalendarCapabilities,
): Promise<ChangedEvent | CalendarRefusal | SwitchedOff | Declined> {
	const off = neededOff({ attendees: [] }, options.notify, capabilities);
	if (off) return off;
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const raw = await fetchRaw(accessToken, account, calendarId, eventId);
	if (!raw) return { refused: "not_found" };
	if (isGoogleRefusal(raw)) return raw;
	const before = toEvent(raw);
	const guests = items(raw.attendees);
	if (guests.length === 0) return { declined: "This event has no guest list, so there is no invitation to answer." };
	if (before.guestsOmitted) {
		return { declined: "Google left guests out of its answer, so the guest list can't be written back whole." };
	}
	if (before.organizerSelf) {
		return { declined: "This account organises the event. An organiser doesn't answer their own invitation." };
	}
	const self = guests.findIndex((guest) => record(guest)?.self === true);
	if (self < 0) return { declined: "This account isn't in the event's guest list." };
	const attendees = guests.map((guest, index) =>
		index === self
			? {
					...record(guest),
					responseStatus: answer.response,
					...(answer.comment === undefined ? {} : { comment: answer.comment }),
				}
			: guest,
	);
	const response = await writeAnswer(
		account,
		await calendarCall(
			accessToken,
			account,
			{
				method: "PATCH",
				endpoint: { kind: "event", calendarId, eventId },
				body: { attendees },
				notify: options.notify,
			},
			capabilities,
		),
	);
	if (isRefusal(response)) return response;
	return { before, after: await writtenEvent(response) };
}

export type AutoDecline = "declineNone" | "declineAllConflictingInvitations" | "declineOnlyNewConflictingInvitations";

/** What a status entry is given: the fields the three kinds share, and each kind's own. */
export interface StatusFields {
	summary?: string;
	/** Focus time only. */
	description?: string;
	start?: EventFields["start"];
	end?: EventFields["end"];
	recurrence?: string[];
	/** Out of office and focus time. Anything but `declineNone` needs the notify capability. */
	autoDecline?: AutoDecline;
	/** The message Google sends with a decline. Needs the notify capability. */
	declineMessage?: string;
	/** Focus time only. */
	chatStatus?: "available" | "doNotDisturb";
	/** Working location only. */
	workingLocation?: {
		type: "homeOffice" | "officeLocation" | "customLocation";
		label?: string;
		buildingId?: string;
		floorId?: string;
		floorSectionId?: string;
		deskId?: string;
	};
}

const DEFAULT_TITLE: Record<StatusType, string> = {
	outOfOffice: "Out of office",
	focusTime: "Focus time",
	workingLocation: "Working location",
};

function workingLocationProperties(location: NonNullable<StatusFields["workingLocation"]>): Record<string, unknown> {
	if (location.type === "homeOffice") return { type: "homeOffice", homeOffice: {} };
	if (location.type === "customLocation") {
		return { type: "customLocation", customLocation: location.label ? { label: location.label } : {} };
	}
	const office: Record<string, string> = {};
	for (const key of ["label", "buildingId", "floorId", "floorSectionId", "deskId"] as const) {
		const value = location[key];
		if (value) office[key] = value;
	}
	return { type: "officeLocation", officeLocation: office };
}

/** Whether these settings would have Google answer anybody's invitation. */
const declines = (mode: string, message: string) => mode !== DECLINE_NONE || message !== "";

/**
 * Creates an out-of-office, focus-time or working-location entry, with the
 * fields Google requires of each (the Calendar "status events" guide, and the
 * reference implementation's `_create_ooo_event_impl` and
 * `_create_focus_time_event_impl`). Unlike the reference, an entry declines no
 * invitations unless asked to, and asking needs the notify capability:
 * declining answers the people who sent them.
 */
export async function createStatusEvent(
	env: Env,
	client: GoogleClient,
	account: string,
	calendarId: string,
	type: StatusType,
	fields: StatusFields,
	capabilities: CalendarCapabilities,
): Promise<CalendarEvent | CalendarRefusal | Unconfirmed | SwitchedOff> {
	const mode = fields.autoDecline ?? DECLINE_NONE;
	const message = fields.declineMessage ?? "";
	const body: Record<string, unknown> = { eventType: type, start: fields.start, end: fields.end };
	if (type === "workingLocation") {
		const location = fields.workingLocation ?? { type: "homeOffice" as const };
		body.workingLocationProperties = workingLocationProperties(location);
		body.summary =
			fields.summary ?? (location.label || (location.type === "homeOffice" ? "Home" : DEFAULT_TITLE[type]));
		body.visibility = "public";
		body.transparency = "transparent";
	} else {
		if (declines(mode, message) && !calendarAllows(capabilities, "notify")) return { off: "notify" };
		body.summary = fields.summary ?? DEFAULT_TITLE[type];
		body.transparency = "opaque";
		if (type === "outOfOffice") {
			body.outOfOfficeProperties = { autoDeclineMode: mode, declineMessage: message };
		} else {
			body.focusTimeProperties = {
				autoDeclineMode: mode,
				declineMessage: message,
				chatStatus: fields.chatStatus ?? "doNotDisturb",
			};
			if (fields.description !== undefined) body.description = fields.description;
		}
	}
	if (fields.recurrence !== undefined) body.recurrence = fields.recurrence;
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const response = await calendarSendOnce(
		accessToken,
		account,
		{ method: "POST", endpoint: { kind: "events", calendarId }, body },
		capabilities,
	);
	return response instanceof Response ? writtenEvent(response) : response;
}

/**
 * Changes a status entry. Its type can't change. For an out-of-office or
 * focus-time entry the settings are sent whole, merged with what it has, as
 * the reference does. While the entry declines invitations, any change to it
 * needs the notify capability: moving it has Google decline what it newly
 * covers. Turning declining off in the same call is always allowed.
 */
async function updateStatusEvent(
	accessToken: string,
	account: string,
	calendarId: string,
	eventId: string,
	before: CalendarEvent,
	fields: StatusFields,
	capabilities: CalendarCapabilities,
): Promise<ChangedEvent | CalendarRefusal | SwitchedOff | Declined> {
	const type = before.eventType;
	const given = (names: [string, unknown][]) => names.filter(([, value]) => value !== undefined).map(([name]) => name);
	const misplaced =
		type === "workingLocation"
			? given([
					["auto_decline", fields.autoDecline],
					["decline_message", fields.declineMessage],
					["chat_status", fields.chatStatus],
					["description", fields.description],
				])
			: given([
					["working_location", fields.workingLocation],
					...(type === "focusTime"
						? []
						: ([
								["chat_status", fields.chatStatus],
								["description", fields.description],
							] as [string, unknown][])),
				]);
	if (misplaced.length > 0) return { declined: `A ${type} entry has no ${ticked(misplaced)}.` };
	const body: Record<string, unknown> = {};
	if (fields.summary !== undefined) body.summary = fields.summary;
	if (fields.start !== undefined) body.start = fields.start;
	if (fields.end !== undefined) body.end = fields.end;
	if (fields.recurrence !== undefined) body.recurrence = fields.recurrence;
	if (type === "workingLocation") {
		if (fields.workingLocation !== undefined) {
			body.workingLocationProperties = workingLocationProperties(fields.workingLocation);
		}
	} else {
		if (fields.description !== undefined) body.description = fields.description;
		const mode = fields.autoDecline ?? before.declining?.autoDeclineMode ?? "";
		if (mode === "") {
			return {
				declined:
					"Google didn't report whether this entry declines invitations, so gmux can't tell what changing it would do. Give `auto_decline` to set it.",
			};
		}
		// Declining nothing carries no message: one left behind would read as if it were still sent.
		const message =
			mode === DECLINE_NONE && !calendarAllows(capabilities, "notify")
				? ""
				: (fields.declineMessage ?? before.declining?.declineMessage ?? "");
		if ((declines(mode, message) || (fields.declineMessage ?? "") !== "") && !calendarAllows(capabilities, "notify"))
			return { off: "notify" };
		const stated =
			fields.autoDecline !== undefined || fields.declineMessage !== undefined || fields.chatStatus !== undefined;
		if (stated) {
			const settings: Record<string, string> = { autoDeclineMode: mode, declineMessage: message };
			if (type === "focusTime") {
				const chat = fields.chatStatus ?? before.declining?.chatStatus;
				if (chat) settings.chatStatus = chat;
			}
			body[type === "focusTime" ? "focusTimeProperties" : "outOfOfficeProperties"] = settings;
		}
	}
	if (Object.keys(body).length === 0) return { declined: "Nothing to change: give at least one field to set." };
	const response = await writeAnswer(
		account,
		await calendarCall(
			accessToken,
			account,
			{ method: "PATCH", endpoint: { kind: "event", calendarId, eventId }, body },
			capabilities,
		),
	);
	if (isRefusal(response)) return response;
	return { before, after: await writtenEvent(response) };
}

export interface NewCalendar {
	summary: string;
	description?: string;
	timeZone?: string;
}

export interface CreatedCalendar {
	id: string;
	summary: string;
	timeZone?: string;
	/** False when Google's answer named no calendar. */
	reported: boolean;
}

/**
 * Creates a secondary calendar in the account: the reference implementation's
 * `_create_calendar`. Not available, and not a switch (GMX-20): the grant gmux
 * asks for has no scope that allows it, so no request is ever made.
 */
export async function createCalendar(
	env: Env,
	client: GoogleClient,
	account: string,
	calendar: NewCalendar,
	capabilities: CalendarCapabilities,
): Promise<CreatedCalendar | CalendarRefusal | Unconfirmed | SwitchedOff> {
	if (!calendarAllows(capabilities, "manage")) return { off: "manage" };
	const accessToken = await hasScopes(env, client, account, CALENDAR_SCOPES);
	const response = await calendarSendOnce(
		accessToken,
		account,
		{ method: "POST", endpoint: { kind: "calendars" }, body: { ...calendar } },
		capabilities,
	);
	if (!(response instanceof Response)) return response;
	const raw = await writtenRaw(response);
	if (isUnconfirmed(raw)) return raw;
	const id = text(raw.id) ?? "";
	return { id, summary: text(raw.summary) ?? "", timeZone: text(raw.timeZone), reported: id !== "" };
}
