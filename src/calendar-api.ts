// The only place gmux builds a Google Calendar API request. Every Calendar
// call goes through calendarFetch, which takes a description of the request,
// never a path, and builds the URL itself from an allowlist: one host, seven
// path shapes, the methods each shape may be called with, the query names a
// read may carry, and the body fields a write may carry. A calendar id or
// event id is one encoded path segment, so a caller-supplied id can't reach a
// different endpoint (a calendar's ACL, calendars.delete, calendars.clear,
// another API on the same host).
//
// It also holds the rules that keep a write from emailing or involving anyone
// (GMX-16, GMX-30). The OAuth grant (`calendar.events`) can invite guests and
// email them, so this file is what withholds it:
//
//   - `sendUpdates` is set here, never by a caller, and is `none` unless the
//     request asks for more AND the notify capability is on;
//   - a write body carries `attendees` only when the guests capability is on;
//   - an out-of-office or focus-time entry may ask Google to decline
//     invitations (which answers their organisers) only when the notify
//     capability is on;
//   - creating a calendar needs a scope the grant doesn't have, so it is built
//     only when the manage capability is on.
//
// Each capability ships OFF: see the switches below. A door opens only to a
// capability object this file made, and it makes one only while that
// capability's switch is on. A stray `true` or a look-alike object elsewhere
// opens nothing. Every gated function here and in the layer takes the
// capabilities as a required argument, which is how the tests exercise the
// switched-on paths. test/calendar-api.test.ts holds the line, and scans the
// source for anyone who talks to Calendar another way.

const ORIGIN = "https://www.googleapis.com";
const BASE = "/calendar/v3";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class CalendarGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Calendar code refused a request: ${reason}`);
		this.name = "CalendarGuardError";
	}
}

// ---------------------------------------------------------------------------
// THE THREE SWITCHES. All ship off. These three constants are the only thing
// that decides, and they are read in one place: calendarCapabilities, below.
// GMX-20 turns them into per-account switches in the admin: calendarCapabilities
// then takes the account and decides by its stored switches, and the tools,
// which already ask it at every gated call, pass the account along. Every
// layer under them already takes the capabilities as a required argument.
// ---------------------------------------------------------------------------

/**
 * Adding, removing or changing an event's guests, and answering an invitation
 * (which rewrites the account's own entry in someone else's guest list). With
 * this on and notify off, guests are written and Google is still asked to
 * email nobody. OFF.
 */
export const CALENDAR_GUESTS_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch
/**
 * Letting Google email people: `sendUpdates=all` or `externalOnly` on a write,
 * and an out-of-office or focus-time entry that declines invitations. OFF.
 */
export const CALENDAR_NOTIFY_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch
/**
 * Creating a calendar. OFF because the connect grant has no scope that allows
 * it (`calendar.calendars` or `calendar`), not because it notifies anyone: a
 * scopes ticket adds the scope, then this can go on.
 */
export const CALENDAR_MANAGE_ENABLED = false as boolean; // GMX-20 turns this into a per-account switch

export type CalendarCapability = "guests" | "notify" | "manage";

/** What each capability ships at. Read in one place: calendarCapabilities, just below. */
const SHIPPED: Readonly<Record<CalendarCapability, boolean>> = {
	guests: CALENDAR_GUESTS_ENABLED,
	notify: CALENDAR_NOTIFY_ENABLED,
	manage: CALENDAR_MANAGE_ENABLED,
};

/**
 * Leave to use one capability. Not a boolean: it is an object this file made,
 * and it makes one only while that capability's switch is on. The same design
 * as Chat's (src/chat-api.ts) and Apps Script's (src/script-api.ts).
 */
export interface CalendarCapabilityOf<C extends CalendarCapability> {
	readonly capability: `calendar-${C}`;
}

/**
 * The three capabilities a Calendar call is made with: each one the object
 * this file made for it, or null while it is off. A gated function checks
 * each member with calendarAllows, so a bundle built anywhere else, whatever
 * it holds, opens nothing.
 */
export interface CalendarCapabilities {
	readonly guests: CalendarCapabilityOf<"guests"> | null;
	readonly notify: CalendarCapabilityOf<"notify"> | null;
	readonly manage: CalendarCapabilityOf<"manage"> | null;
}

const MINTED = new WeakSet<object>();

function mint(on: Readonly<Record<CalendarCapability, boolean>>): CalendarCapabilities {
	const one = <C extends CalendarCapability>(which: C): CalendarCapabilityOf<C> | null => {
		if (on[which] !== true) return null;
		const capability: CalendarCapabilityOf<C> = Object.freeze({ capability: `calendar-${which}` as const });
		MINTED.add(capability);
		return capability;
	};
	return Object.freeze({ guests: one("guests"), notify: one("notify"), manage: one("manage") });
}

/** The capabilities as the switches stand: each null while its switch is off, which is how gmux ships. */
export function calendarCapabilities(): CalendarCapabilities {
	return mint(SHIPPED);
}

/**
 * Capabilities whatever the switches say, so the tests can run the paths
 * behind them. TEST-ONLY: no file in src may name this function, and
 * test/calendar-api.test.ts fails if one does.
 */
export function calendarCapabilitiesForTests(on: Partial<Record<CalendarCapability, boolean>>): CalendarCapabilities {
	return mint({ guests: on.guests === true, notify: on.notify === true, manage: on.manage === true });
}

/** No capability at all: what a read is made with. */
export const NO_CAPABILITIES: CalendarCapabilities = Object.freeze({ guests: null, notify: null, manage: null });

/** Whether `capabilities` holds the capability this file made for `which`. Anything else, `true` included, is no. */
export function calendarAllows(capabilities: unknown, which: CalendarCapability): boolean {
	if (typeof capabilities !== "object" || capabilities === null) return false;
	const held: unknown = (capabilities as Record<string, unknown>)[which];
	return (
		typeof held === "object" &&
		held !== null &&
		MINTED.has(held) &&
		(held as { capability?: unknown }).capability === `calendar-${which}`
	);
}

/** Who a write asks Google to email. Anything but `none` needs the notify capability. */
export type Notify = "none" | "all" | "externalOnly";
const NOTIFY_VALUES: readonly Notify[] = ["none", "all", "externalOnly"];
/** What a write's result may say about notifying people: what gmux asked for, not what Google then did. */
export const ASKED_TO_NOTIFY_NOBODY = "gmux asked Google to notify nobody (sendUpdates=none)";
/** The one auto-decline mode that answers nobody. */
export const DECLINE_NONE = "declineNone";
// ---------------------------------------------------------------------------

export type CalendarEndpoint =
	| { kind: "calendarList" }
	| { kind: "calendars" }
	| { kind: "freeBusy" }
	| { kind: "events"; calendarId: string }
	| { kind: "event"; calendarId: string; eventId: string }
	| { kind: "instances"; calendarId: string; eventId: string }
	| { kind: "move"; calendarId: string; eventId: string; destination: string };

export type CalendarMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface CalendarRequest {
	method: CalendarMethod;
	endpoint: CalendarEndpoint;
	/** Query parameters, for a GET only, from the names its endpoint allows. A write's query is set here, not by the caller. */
	query?: URLSearchParams;
	/** A JSON body: the event fields for a write, the query for free/busy, the new calendar. */
	body?: Record<string, unknown>;
	/** Who Google may email about an event write. Omitted is `none`. */
	notify?: Notify;
	/** A delete only: the etag the event must still have, so it goes only if unchanged since it was read. */
	ifMatch?: string;
}

/** Which methods each path shape answers to. Anything else never reaches fetch. */
const METHODS: Record<CalendarEndpoint["kind"], readonly CalendarMethod[]> = {
	calendarList: ["GET"],
	calendars: ["POST"],
	freeBusy: ["POST"],
	events: ["GET", "POST"],
	event: ["GET", "PATCH", "DELETE"],
	instances: ["GET"],
	move: ["POST"],
};

/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<CalendarEndpoint["kind"], RegExp> = {
	calendarList: /^\/calendar\/v3\/users\/me\/calendarList$/,
	calendars: /^\/calendar\/v3\/calendars$/,
	freeBusy: /^\/calendar\/v3\/freeBusy$/,
	events: /^\/calendar\/v3\/calendars\/[^/]+\/events$/,
	event: /^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+$/,
	instances: /^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+\/instances$/,
	move: /^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+\/move$/,
};

/** The query names a GET may carry, per path shape. */
const READ_QUERY: Partial<Record<CalendarEndpoint["kind"], readonly string[]>> = {
	calendarList: ["maxResults", "pageToken", "showHidden"],
	events: [
		"timeMin",
		"timeMax",
		"singleEvents",
		"orderBy",
		"maxResults",
		"q",
		"pageToken",
		"eventTypes",
		"privateExtendedProperty",
		"sharedExtendedProperty",
	],
	event: [],
	instances: ["timeMin", "timeMax", "maxResults", "pageToken"],
};

function isSafeId(id: string, alsoRefused: string): boolean {
	if (typeof id !== "string" || id.length === 0 || id.length > 1024 || id === "." || id === "..") return false;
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
	if (endpoint.kind === "calendars") return `${BASE}/calendars`;
	if (endpoint.kind === "freeBusy") return `${BASE}/freeBusy`;
	if (!["events", "event", "instances", "move"].includes(endpoint.kind))
		throw new CalendarGuardError("unknown endpoint");
	if (!isCalendarId(endpoint.calendarId)) throw new CalendarGuardError("not a calendar id");
	const events = `${BASE}/calendars/${encodeURIComponent(endpoint.calendarId)}/events`;
	if (endpoint.kind === "events") return events;
	if (!isEventId(endpoint.eventId)) throw new CalendarGuardError("not an event id");
	const event = `${events}/${encodeURIComponent(endpoint.eventId)}`;
	if (endpoint.kind === "event") return event;
	return `${event}/${endpoint.kind === "instances" ? "instances" : "move"}`;
}

// --- What a write body may hold ----------------------------------------------

interface Context {
	method: CalendarMethod;
	capabilities: CalendarCapabilities;
}
type Check = (value: unknown, path: string, context: Context) => void;

const refuse = (reason: string): never => {
	throw new CalendarGuardError(reason);
};
const isPlain = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const string: Check = (value, path) => {
	if (typeof value !== "string") refuse(`"${path}" must be a string`);
};
const boolean: Check = (value, path) => {
	if (typeof value !== "boolean") refuse(`"${path}" must be true or false`);
};
const wholeNumber: Check = (value, path) => {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) refuse(`"${path}" must be a whole number`);
};
/** Google's own data, copied from one event to another (a conference's entry points): any JSON. */
const copied: Check = () => {};
const oneOf =
	(...allowed: string[]): Check =>
	(value, path) => {
		if (typeof value !== "string" || !allowed.includes(value)) refuse(`"${path}" must be one of ${allowed.join(", ")}`);
	};
const orNull =
	(check: Check): Check =>
	(value, path, context) => {
		if (value !== null) check(value, path, context);
	};
const shape =
	(fields: Record<string, Check>): Check =>
	(value, path, context) => {
		if (!isPlain(value)) return refuse(`"${path}" must be an object`);
		for (const [key, inner] of Object.entries(value)) {
			if (!Object.hasOwn(fields, key)) refuse(`a write may not carry "${path}.${key}"`);
			fields[key](inner, `${path}.${key}`, context);
		}
	};
const list =
	(item: Check, max: number): Check =>
	(value, path, context) => {
		if (!Array.isArray(value) || value.length > max) return refuse(`"${path}" must be a list of at most ${max}`);
		value.forEach((inner, index) => {
			item(inner, `${path}[${index}]`, context);
		});
	};
/** Extended properties: string keys to string values, or null to remove one. */
const stringMap: Check = (value, path) => {
	if (!isPlain(value)) return refuse(`"${path}" must be an object`);
	for (const [key, inner] of Object.entries(value)) {
		if (inner !== null && typeof inner !== "string") refuse(`"${path}.${key}" must be a string or null`);
	}
};

const time = shape({ date: orNull(string), dateTime: orNull(string), timeZone: orNull(string) });

/**
 * An out-of-office or focus-time entry's own settings. Declining invitations
 * answers their organisers, so any mode but `declineNone`, and a decline
 * message, need the notify capability. The mode must be stated: left out,
 * Google picks one.
 */
const declining =
	(extra: Record<string, Check>): Check =>
	(value, path, context) => {
		shape({ autoDeclineMode: string, declineMessage: string, ...extra })(value, path, context);
		const properties = value as Record<string, unknown>;
		const mode = properties.autoDeclineMode;
		if (
			!["declineNone", "declineAllConflictingInvitations", "declineOnlyNewConflictingInvitations"].includes(
				mode as string,
			)
		) {
			refuse(`"${path}.autoDeclineMode" must be stated`);
		}
		const declines = mode !== DECLINE_NONE || (properties.declineMessage ?? "") !== "";
		if (declines && !calendarAllows(context.capabilities, "notify")) refuse("declining invitations is switched off");
	};

/** A field only a create may carry. */
const onCreate =
	(check: Check): Check =>
	(value, path, context) => {
		if (context.method !== "POST") refuse(`only a create may carry "${path}"`);
		check(value, path, context);
	};

// The only event fields a write may carry. No `organizer`, no `creator`, no
// `source`, no `status`, no `anyoneCanAddSelf`, no `gadget`.
const EVENT_FIELDS: Record<string, Check> = {
	summary: string,
	description: string,
	location: string,
	start: time,
	end: time,
	recurrence: list(string, 50),
	transparency: oneOf("opaque", "transparent"),
	visibility: oneOf("default", "public", "private", "confidential"),
	colorId: orNull(string),
	// A reminder reaches only the account whose calendar this is, by popup or by email to itself.
	reminders: shape({
		useDefault: boolean,
		overrides: list(shape({ method: oneOf("popup", "email"), minutes: wholeNumber }), 5),
	}),
	// A new Meet link, a link that already exists, or null to take one off. None of them tells anyone.
	conferenceData: orNull(
		shape({
			createRequest: shape({ requestId: string, conferenceSolutionKey: shape({ type: oneOf("hangoutsMeet") }) }),
			conferenceSolution: copied,
			entryPoints: copied,
			conferenceId: string,
			signature: string,
			notes: string,
			parameters: copied,
		}),
	),
	attachments: list(
		shape({
			fileUrl: (value, path) => {
				if (typeof value !== "string" || !value.startsWith("https://")) refuse(`"${path}" must be an https link`);
			},
			title: string,
			mimeType: string,
			iconLink: string,
			fileId: string,
		}),
		25,
	),
	extendedProperties: shape({ private: stringMap, shared: stringMap }),
	// What guests may do. They matter only on an event that has guests, and changing them tells nobody.
	guestsCanModify: boolean,
	guestsCanInviteOthers: boolean,
	guestsCanSeeOtherGuests: boolean,
	eventType: onCreate(oneOf("default", "outOfOffice", "focusTime", "workingLocation")),
	outOfOfficeProperties: declining({}),
	focusTimeProperties: declining({ chatStatus: oneOf("available", "doNotDisturb") }),
	workingLocationProperties: shape({
		type: oneOf("homeOffice", "officeLocation", "customLocation"),
		homeOffice: shape({}),
		customLocation: shape({ label: string }),
		officeLocation: shape({
			label: string,
			buildingId: string,
			floorId: string,
			floorSectionId: string,
			deskId: string,
		}),
	}),
	// The id of a new event, chosen so a create whose answer is lost can be looked for.
	id: onCreate((value, path) => {
		if (typeof value !== "string" || !/^[a-v0-9]{5,1024}$/.test(value))
			refuse(`"${path}" is not an event id Google accepts`);
	}),
	// GUESTS: inviting a guest puts the event on their calendar, and with notify on emails them.
	attendees: (value, path, context) => {
		if (!calendarAllows(context.capabilities, "guests")) refuse("guests are switched off");
		list(
			shape({
				email: string,
				displayName: string,
				optional: boolean,
				responseStatus: oneOf("needsAction", "declined", "tentative", "accepted"),
				comment: string,
				additionalGuests: wholeNumber,
				resource: boolean,
				organizer: boolean,
				self: boolean,
				id: string,
			}),
			2000,
		)(value, path, context);
	},
};

/** An event type's own settings must come with it: left out, Google would choose how invitations are answered. */
const TYPE_PROPERTIES: Record<string, string> = {
	outOfOffice: "outOfOfficeProperties",
	focusTime: "focusTimeProperties",
	workingLocation: "workingLocationProperties",
};

function assertWritableEvent(body: Record<string, unknown>, context: Context): void {
	for (const [field, value] of Object.entries(body)) {
		if (!Object.hasOwn(EVENT_FIELDS, field)) throw new CalendarGuardError(`a write may not carry "${field}"`);
		EVENT_FIELDS[field](value, field, context);
	}
	const needed = typeof body.eventType === "string" ? TYPE_PROPERTIES[body.eventType] : undefined;
	if (needed !== undefined && !Object.hasOwn(body, needed)) {
		throw new CalendarGuardError(`a ${String(body.eventType)} entry must carry "${needed}"`);
	}
}

const NEW_CALENDAR = shape({ summary: string, description: string, timeZone: string });
const FREE_BUSY = shape({
	timeMin: string,
	timeMax: string,
	timeZone: string,
	groupExpansionMax: wholeNumber,
	calendarExpansionMax: wholeNumber,
	items: list(shape({ id: string }), 50),
});

/**
 * The exact URL and init for a Calendar request, or a CalendarGuardError.
 * Exported so the tests can see what would be sent without sending it.
 * `capabilities` is what is switched on, always passed: the tools pass what
 * calendarCapabilities() says, and a read passes NO_CAPABILITIES.
 */
export function buildCalendarRequest(
	accessToken: string,
	request: CalendarRequest,
	capabilities: CalendarCapabilities,
): { url: URL; init: RequestInit } {
	const { method, endpoint } = request;
	if (!Object.hasOwn(METHODS, endpoint.kind) || !METHODS[endpoint.kind].includes(method)) {
		throw new CalendarGuardError(`${method} is not allowed on ${endpoint.kind}`);
	}
	const url = new URL(pathOf(endpoint), ORIGIN);
	if (url.origin !== ORIGIN || !PATH_SHAPE[endpoint.kind].test(url.pathname)) {
		throw new CalendarGuardError(`${url.hostname}${url.pathname} is not a Calendar path gmux uses`);
	}
	const context: Context = { method, capabilities };
	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };
	const eventWrite =
		method !== "GET" && (endpoint.kind === "events" || endpoint.kind === "event" || endpoint.kind === "move");
	if (request.notify !== undefined && !eventWrite)
		throw new CalendarGuardError("only an event write says who to notify");
	if (request.ifMatch !== undefined && method !== "DELETE") throw new CalendarGuardError("only a delete takes an etag");

	if (method === "GET") {
		if (request.body) throw new CalendarGuardError("a GET takes no body");
		const allowed = READ_QUERY[endpoint.kind] ?? [];
		for (const name of request.query?.keys() ?? []) {
			if (!allowed.includes(name)) throw new CalendarGuardError(`a ${endpoint.kind} read takes no "${name}"`);
		}
		url.search = request.query?.toString() ?? "";
		return { url, init };
	}
	if (request.query) throw new CalendarGuardError("only a GET takes a query of the caller's");

	if (eventWrite) {
		const notify = request.notify ?? "none";
		if (!NOTIFY_VALUES.includes(notify)) throw new CalendarGuardError("not a value sendUpdates takes");
		if (notify !== "none" && !calendarAllows(capabilities, "notify"))
			throw new CalendarGuardError("notifying guests is switched off");
		if (endpoint.kind === "move") {
			if (!isCalendarId(endpoint.destination)) throw new CalendarGuardError("not a calendar id");
			url.searchParams.set("destination", endpoint.destination);
		}
		url.searchParams.set("sendUpdates", notify);
		if (method === "DELETE" || endpoint.kind === "move") {
			if (request.body) throw new CalendarGuardError(`a ${endpoint.kind === "move" ? "move" : "delete"} takes no body`);
			if (request.ifMatch !== undefined) {
				if (!/^[\x21-\x7e]{1,200}$/.test(request.ifMatch)) throw new CalendarGuardError("not an etag");
				headers.set("If-Match", request.ifMatch);
			}
		} else {
			if (!request.body) throw new CalendarGuardError(`${method} needs a body`);
			assertWritableEvent(request.body, context);
			// Without these Google ignores `conferenceData` and `attachments` in the body. A patch
			// always says both, as the reference implementation does.
			if (method === "PATCH" || Object.hasOwn(request.body, "conferenceData")) {
				url.searchParams.set("conferenceDataVersion", "1");
			}
			if (method === "PATCH" || Object.hasOwn(request.body, "attachments")) {
				url.searchParams.set("supportsAttachments", "true");
			}
		}
	} else {
		if (!request.body) throw new CalendarGuardError(`${endpoint.kind} takes a body`);
		if (endpoint.kind === "calendars") {
			if (!calendarAllows(capabilities, "manage")) throw new CalendarGuardError("creating a calendar is switched off");
			NEW_CALENDAR(request.body, "calendar", context);
		} else {
			FREE_BUSY(request.body, "freeBusy", context);
		}
	}
	if (request.body) {
		headers.set("Content-Type", "application/json");
		init.body = JSON.stringify(request.body);
	}
	return { url, init };
}

/** Calls the Calendar API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function calendarFetch(
	accessToken: string,
	request: CalendarRequest,
	capabilities: CalendarCapabilities,
): Promise<Response> {
	const { url, init } = buildCalendarRequest(accessToken, request, capabilities);
	return fetch(url, init);
}
