/// <reference types="vite/client" />
// The Calendar guard (src/calendar-api.ts): the one function every Calendar
// request goes through. These tests hold three lines: a caller-supplied id
// can't reach another endpoint; as shipped no write can carry guests, ask
// Google to email anyone, or decline anyone's invitation, and the paths that
// can are reachable only with a capability passed in; and no other source
// file talks to Calendar.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildCalendarRequest,
	CALENDAR_GUESTS_ENABLED,
	CALENDAR_MANAGE_ENABLED,
	CALENDAR_NOTIFY_ENABLED,
	type CalendarCapabilities,
	type CalendarEndpoint,
	CalendarGuardError,
	type CalendarMethod,
	type CalendarRequest,
	calendarCapabilities,
	calendarFetch,
	isCalendarId,
	isEventId,
} from "../src/calendar-api.js";

const ROOT = "https://www.googleapis.com/calendar/v3";
const EVENTS: CalendarEndpoint = { kind: "events", calendarId: "primary" };
const EVENT: CalendarEndpoint = { kind: "event", calendarId: "primary", eventId: "ev1" };
const INSTANCES: CalendarEndpoint = { kind: "instances", calendarId: "primary", eventId: "ev1" };
const MOVE: CalendarEndpoint = {
	kind: "move",
	calendarId: "primary",
	eventId: "ev1",
	destination: "other@example.com",
};
const OFF: CalendarCapabilities = { guests: false, notify: false, manage: false };
const GUEST = { email: "guest@example.com" };

afterEach(() => {
	vi.restoreAllMocks();
});

/** Asserts the request is refused and that fetch never runs. */
async function refused(request: CalendarRequest) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildCalendarRequest("token", request)).toThrow(CalendarGuardError);
	await expect(calendarFetch("token", request)).rejects.toThrow("gmux Calendar code refused");
	expect(fetchSpy).not.toHaveBeenCalled();
}

describe("the paths it builds", () => {
	it.each<[CalendarRequest, string]>([
		[{ method: "GET", endpoint: { kind: "calendarList" } }, `${ROOT}/users/me/calendarList`],
		[
			{ method: "GET", endpoint: EVENTS, query: new URLSearchParams({ q: "lunch" }) },
			`${ROOT}/calendars/primary/events?q=lunch`,
		],
		[{ method: "GET", endpoint: EVENT }, `${ROOT}/calendars/primary/events/ev1`],
		[{ method: "POST", endpoint: { kind: "freeBusy" }, body: { items: [] } }, `${ROOT}/freeBusy`],
		[{ method: "POST", endpoint: EVENTS, body: { summary: "x" } }, `${ROOT}/calendars/primary/events?sendUpdates=none`],
		[
			{ method: "PATCH", endpoint: EVENT, body: { summary: "x" } },
			// GMX-30: a patch always says these two, or Google ignores a conference or attachments in it.
			`${ROOT}/calendars/primary/events/ev1?sendUpdates=none&conferenceDataVersion=1&supportsAttachments=true`,
		],
		[{ method: "DELETE", endpoint: EVENT }, `${ROOT}/calendars/primary/events/ev1?sendUpdates=none`],
		[
			{ method: "GET", endpoint: INSTANCES, query: new URLSearchParams({ maxResults: "5" }) },
			`${ROOT}/calendars/primary/events/ev1/instances?maxResults=5`,
		],
		[
			{ method: "POST", endpoint: MOVE },
			`${ROOT}/calendars/primary/events/ev1/move?destination=other%40example.com&sendUpdates=none`,
		],
		[
			{ method: "POST", endpoint: EVENTS, body: { summary: "x", conferenceData: null, attachments: [] } },
			`${ROOT}/calendars/primary/events?sendUpdates=none&conferenceDataVersion=1&supportsAttachments=true`,
		],
	])("builds %j", async (request, expected) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await calendarFetch("ya29.token", request);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe(request.method);
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
	});

	it("keeps an id with reserved characters as one encoded segment", () => {
		const { url } = buildCalendarRequest("token", {
			method: "GET",
			endpoint: {
				kind: "event",
				calendarId: "en.usa#holiday@group.v.calendar.google.com",
				eventId: "abc_20261214T140000Z",
			},
		});
		expect(url.pathname).toBe(
			"/calendar/v3/calendars/en.usa%23holiday%40group.v.calendar.google.com/events/abc_20261214T140000Z",
		);
		expect(url.hash).toBe("");
	});
});

describe("ids that would reach another endpoint", () => {
	// Each of these, spliced into a path unencoded, would name an ACL, a whole
	// calendar, events.move, another API, or another host.
	const HOSTILE = [
		"",
		".",
		"..",
		"primary/acl",
		"primary/../../users/me/settings",
		"../../../gmail/v1/users/me/messages",
		"../../../drive/v3/files",
		"primary?sendUpdates=all",
		"primary%2Facl",
		"primary%252Facl",
		"primary\\acl",
		"primary acl",
		"primary\nacl",
		"primary\u0000",
		"café",
		"//evil.example.com/x",
		"x".repeat(1025),
	];

	it.each(HOSTILE)("refuses %j as a calendar id", async (id) => {
		expect(isCalendarId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "events", calendarId: id } });
		await refused({ method: "DELETE", endpoint: { kind: "event", calendarId: id, eventId: "ev1" } });
		await refused({ method: "GET", endpoint: { kind: "instances", calendarId: id, eventId: "ev1" } });
		await refused({ method: "POST", endpoint: { ...MOVE, calendarId: id } as CalendarEndpoint });
	});

	// The destination is a query value, so encoding alone would contain it; it is held to a calendar id anyway.
	it.each(HOSTILE)("refuses %j as the calendar to move an event to", async (id) => {
		await refused({ method: "POST", endpoint: { ...MOVE, destination: id } as CalendarEndpoint });
	});

	it.each([...HOSTILE, "ev1/move", "ev1#x", "ev1/instances"])("refuses %j as an event id", async (id) => {
		expect(isEventId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "event", calendarId: "primary", eventId: id } });
		await refused({ method: "DELETE", endpoint: { kind: "event", calendarId: "primary", eventId: id } });
		await refused({ method: "GET", endpoint: { kind: "instances", calendarId: "primary", eventId: id } });
		await refused({ method: "POST", endpoint: { ...MOVE, eventId: id } as CalendarEndpoint });
	});

	it("accepts the ids Google writes", () => {
		for (const id of ["primary", "owner@example.com", "en.usa#holiday@group.v.calendar.google.com"]) {
			expect(isCalendarId(id), id).toBe(true);
		}
		for (const id of ["0a1b2c3d4e5f", "abc_20261214T140000Z", "_60q30c1g60o30e1i60o4ac1g60rj8gpl88rj2c1h84s34h9g"]) {
			expect(isEventId(id), id).toBe(true);
		}
	});
});

describe("methods", () => {
	const NOT_ALLOWED: [CalendarMethod | "PUT", CalendarEndpoint][] = [
		["POST", { kind: "calendarList" }],
		["DELETE", { kind: "calendarList" }],
		["PATCH", { kind: "calendarList" }],
		["GET", { kind: "freeBusy" }],
		["DELETE", EVENTS],
		["PATCH", EVENTS],
		// POST on one event's own path is not a thing; a move is its own endpoint kind.
		["POST", EVENT],
		["PUT", EVENT],
		["POST", INSTANCES],
		["DELETE", INSTANCES],
		["GET", MOVE],
		["PATCH", MOVE],
		["DELETE", MOVE],
		// A calendar is created (when that is switched on) and never read, changed, cleared or deleted here.
		["GET", { kind: "calendars" }],
		["PATCH", { kind: "calendars" }],
		["DELETE", { kind: "calendars" }],
	];

	it.each(NOT_ALLOWED)("refuses %s on %j", async (method, endpoint) => {
		await refused({ method: method as CalendarMethod, endpoint, body: { summary: "x" } });
	});

	it("refuses an endpoint kind it doesn't know", async () => {
		for (const kind of ["acl", "calendar", "clear", "quickAdd", "import", "watch", "settings", "colors"]) {
			await refused({ method: "GET", endpoint: { kind, calendarId: "primary" } as unknown as CalendarEndpoint });
			await refused({
				method: "POST",
				endpoint: { kind, calendarId: "primary" } as unknown as CalendarEndpoint,
				body: {},
			});
		}
	});
});

describe("a write", () => {
	it("takes no query from its caller, so sendUpdates can only be none", async () => {
		for (const query of [
			new URLSearchParams({ sendUpdates: "all" }),
			new URLSearchParams({ sendNotifications: "true" }),
		]) {
			await refused({ method: "POST", endpoint: EVENTS, body: { summary: "x" }, query });
			await refused({ method: "PATCH", endpoint: EVENT, body: { summary: "x" }, query });
			await refused({ method: "DELETE", endpoint: EVENT, query });
			await refused({ method: "POST", endpoint: MOVE, query });
		}
	});

	// Guests, and the fields that would speak for someone else or that Google owns. GMX-30 took
	// off this list the fields it now writes, each held to a shape below: eventType, the
	// out-of-office and focus-time settings, reminders, conferenceData, the guestsCan* rules,
	// extendedProperties and a new event's id.
	const FORBIDDEN_FIELDS = [
		"attendees",
		"organizer",
		"creator",
		"attendeesOmitted",
		"source",
		"status",
		"anyoneCanAddSelf",
		"gadget",
		"hangoutLink",
		"birthdayProperties",
		"sendUpdates",
		"sendNotifications",
		"iCalUID",
	];

	it.each(FORBIDDEN_FIELDS)("may not carry %s", async (field) => {
		await refused({ method: "POST", endpoint: EVENTS, body: { summary: "x", [field]: [] } });
		await refused({ method: "PATCH", endpoint: EVENT, body: { [field]: null } });
	});

	it("may not hide a field inside start or end", async () => {
		await refused({ method: "POST", endpoint: EVENTS, body: { start: { dateTime: "x", attendees: [] } } });
		await refused({ method: "PATCH", endpoint: EVENT, body: { end: [{ email: "guest@example.com" }] } });
	});

	it("needs a body to create or change, and takes none to delete", async () => {
		await refused({ method: "POST", endpoint: EVENTS });
		await refused({ method: "PATCH", endpoint: EVENT });
		await refused({ method: "DELETE", endpoint: EVENT, body: { summary: "x" } });
	});

	it("carries the allowed fields as given", () => {
		const body = {
			summary: "Lunch",
			description: "d",
			location: "l",
			start: { dateTime: "2026-12-14T12:00:00Z", timeZone: "Europe/London", date: null },
			end: { date: "2026-12-15" },
			recurrence: ["RRULE:FREQ=DAILY"],
			transparency: "transparent",
			visibility: "private",
			colorId: "7",
			reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 10 }] },
			extendedProperties: { private: { a: "1" }, shared: { b: null } },
			guestsCanModify: false,
			guestsCanInviteOthers: true,
			guestsCanSeeOtherGuests: true,
			id: "abcdef0123456789",
		};
		const { url, init } = buildCalendarRequest("token", { method: "POST", endpoint: EVENTS, body });
		expect([...url.searchParams]).toEqual([["sendUpdates", "none"]]);
		expect(JSON.parse(init.body as string)).toEqual(body);
	});
});

describe("what a write's fields may hold", () => {
	const create = (body: Record<string, unknown>): CalendarRequest => ({ method: "POST", endpoint: EVENTS, body });
	const patch = (body: Record<string, unknown>): CalendarRequest => ({ method: "PATCH", endpoint: EVENT, body });

	it("asks for a Meet link and nothing else, and says so in the query", async () => {
		const meet = { createRequest: { requestId: "r1", conferenceSolutionKey: { type: "hangoutsMeet" } } };
		const { url } = buildCalendarRequest("token", create({ summary: "x", conferenceData: meet }));
		expect([...url.searchParams]).toEqual([
			["sendUpdates", "none"],
			["conferenceDataVersion", "1"],
		]);
		await refused(create({ conferenceData: { createRequest: { conferenceSolutionKey: { type: "addOn" } } } }));
		await refused(create({ conferenceData: { ...meet, hangoutLink: "https://meet.example.com" } }));
		await refused(create({ conferenceData: "x" }));
	});

	it("says nothing of conferences or attachments on a create that carries neither", () => {
		const { url } = buildCalendarRequest("token", create({ summary: "x" }));
		expect([...url.searchParams.keys()]).toEqual(["sendUpdates"]);
	});

	it("holds reminders to popup or email, five at most", async () => {
		const many = Array.from({ length: 6 }, () => ({ method: "popup", minutes: 1 }));
		await refused(create({ reminders: { useDefault: false, overrides: many } }));
		await refused(create({ reminders: { useDefault: false, overrides: [{ method: "sms", minutes: 1 }] } }));
		await refused(create({ reminders: { useDefault: false, overrides: [{ method: "popup", minutes: -1 }] } }));
		await refused(create({ reminders: { overrides: [{ method: "popup", minutes: 1, attendees: [GUEST] }] } }));
	});

	it("holds an attachment to an https link, 25 at most", async () => {
		await refused(create({ attachments: [{ fileUrl: "http://example.com/x" }] }));
		await refused(create({ attachments: [{ fileUrl: "https://example.com/x", attendees: [] }] }));
		await refused(create({ attachments: Array.from({ length: 26 }, () => ({ fileUrl: "https://example.com/x" })) }));
	});

	it("holds extended properties to strings", async () => {
		await refused(create({ extendedProperties: { private: { a: { attendees: [GUEST] } } } }));
		await refused(create({ extendedProperties: { other: {} } }));
	});

	it("lets only a create choose an event's type or id", async () => {
		await refused(patch({ eventType: "outOfOffice" }));
		await refused(patch({ id: "abcdef0123456789" }));
		await refused(create({ id: "has/slash" }));
		await refused(create({ id: "UPPER" }));
		await refused(create({ eventType: "birthday" }));
		await refused(create({ eventType: "fromGmail" }));
	});

	it("needs an out-of-office or focus-time entry to say how it answers invitations", async () => {
		// Left out, Google picks the mode, and its choice may be to decline.
		await refused(create({ eventType: "outOfOffice" }));
		await refused(create({ eventType: "focusTime" }));
		await refused(create({ eventType: "workingLocation" }));
		await refused(create({ eventType: "outOfOffice", outOfOfficeProperties: {} }));
		await refused(patch({ focusTimeProperties: { chatStatus: "available" } }));
		const body = { eventType: "outOfOffice", outOfOfficeProperties: { autoDeclineMode: "declineNone" } };
		expect(JSON.parse(buildCalendarRequest("token", create(body)).init.body as string)).toEqual(body);
	});

	it("takes an etag only on a delete, and only a plain one", async () => {
		const { init } = buildCalendarRequest("token", {
			method: "DELETE",
			endpoint: EVENT,
			ifMatch: '"3181161784712000"',
		});
		expect(new Headers(init.headers).get("If-Match")).toBe('"3181161784712000"');
		await refused({ method: "DELETE", endpoint: EVENT, ifMatch: "a\r\nX-Other: 1" });
		await refused({ method: "DELETE", endpoint: EVENT, ifMatch: "" });
		await refused(patch({ summary: "x" }) && { ...patch({ summary: "x" }), ifMatch: '"1"' });
		await refused({ method: "GET", endpoint: EVENT, ifMatch: '"1"' });
	});

	it("takes no body on a move", async () => {
		await refused({ method: "POST", endpoint: MOVE, body: { summary: "x" } });
	});
});

// Every way a request could involve another person, each with the capabilities as shipped.
const INVOLVING: [string, CalendarRequest][] = [
	["guests on a create", { method: "POST", endpoint: EVENTS, body: { summary: "x", attendees: [GUEST] } }],
	["guests on a change", { method: "PATCH", endpoint: EVENT, body: { attendees: [GUEST] } }],
	["an emptied guest list", { method: "PATCH", endpoint: EVENT, body: { attendees: [] } }],
	["emailing guests of a create", { method: "POST", endpoint: EVENTS, body: { summary: "x" }, notify: "all" }],
	[
		"emailing outside guests of a change",
		{ method: "PATCH", endpoint: EVENT, body: { summary: "x" }, notify: "externalOnly" },
	],
	["emailing guests of a delete", { method: "DELETE", endpoint: EVENT, notify: "all" }],
	["emailing guests of a move", { method: "POST", endpoint: MOVE, notify: "all" }],
	[
		"an out-of-office entry that declines everything",
		{
			method: "POST",
			endpoint: EVENTS,
			body: {
				eventType: "outOfOffice",
				outOfOfficeProperties: { autoDeclineMode: "declineAllConflictingInvitations" },
			},
		},
	],
	[
		"a focus-time entry that declines new invitations",
		{
			method: "POST",
			endpoint: EVENTS,
			body: {
				eventType: "focusTime",
				focusTimeProperties: { autoDeclineMode: "declineOnlyNewConflictingInvitations" },
			},
		},
	],
	[
		"a decline message",
		{
			method: "PATCH",
			endpoint: EVENT,
			body: { outOfOfficeProperties: { autoDeclineMode: "declineNone", declineMessage: "Away" } },
		},
	],
	[
		"an entry changed to decline",
		{
			method: "PATCH",
			endpoint: EVENT,
			body: { focusTimeProperties: { autoDeclineMode: "declineAllConflictingInvitations" } },
		},
	],
];

describe("the capabilities, as shipped", () => {
	it("are all off", () => {
		expect(CALENDAR_GUESTS_ENABLED).toBe(false);
		expect(CALENDAR_NOTIFY_ENABLED).toBe(false);
		expect(CALENDAR_MANAGE_ENABLED).toBe(false);
		expect(calendarCapabilities()).toEqual(OFF);
	});

	it.each(INVOLVING)("refuses %s, and no request is made", async (_name, request) => {
		await refused(request);
		expect(() => buildCalendarRequest("token", request, OFF)).toThrow(CalendarGuardError);
	});

	it("refuses a value sendUpdates doesn't take, whatever is switched on", () => {
		const on = { guests: true, notify: true, manage: true };
		for (const notify of ["ALL", "true", "none&x=1", ""]) {
			const request = { method: "DELETE", endpoint: EVENT, notify } as unknown as CalendarRequest;
			expect(() => buildCalendarRequest("token", request, on), notify).toThrow(CalendarGuardError);
		}
	});

	it("refuses to create a calendar", async () => {
		await refused({ method: "POST", endpoint: { kind: "calendars" }, body: { summary: "Trips" } });
	});

	it("says who to notify only on an event write", async () => {
		await refused({ method: "GET", endpoint: EVENT, notify: "none" });
		await refused({ method: "POST", endpoint: { kind: "freeBusy" }, body: {}, notify: "none" });
	});
});

describe("a capability passed in", () => {
	const body = (init: RequestInit) => JSON.parse(init.body as string);

	it("guests alone writes the guest list and still asks Google to email nobody", () => {
		const guests = { ...OFF, guests: true };
		const request: CalendarRequest = { method: "POST", endpoint: EVENTS, body: { summary: "x", attendees: [GUEST] } };
		const { url, init } = buildCalendarRequest("token", request, guests);
		expect(url.searchParams.get("sendUpdates")).toBe("none");
		expect(body(init).attendees).toEqual([GUEST]);
		for (const notify of ["all", "externalOnly"] as const) {
			expect(() => buildCalendarRequest("token", { ...request, notify }, guests)).toThrow(
				"notifying guests is switched off",
			);
		}
	});

	it("guests holds a guest to the fields of a guest", () => {
		const guests = { ...OFF, guests: true };
		for (const attendees of [
			[{ email: "g@example.com", sendUpdates: "all" }],
			[{ email: 1 }],
			"g@example.com",
			[["x"]],
		]) {
			const request: CalendarRequest = { method: "PATCH", endpoint: EVENT, body: { attendees } };
			expect(() => buildCalendarRequest("token", request, guests)).toThrow(CalendarGuardError);
		}
	});

	it("notify alone lets sendUpdates be all or externalOnly, and still no guests", () => {
		const notify = { ...OFF, notify: true };
		for (const [request, value] of [
			[{ method: "POST", endpoint: EVENTS, body: { summary: "x" }, notify: "all" }, "all"],
			[{ method: "PATCH", endpoint: EVENT, body: { summary: "x" }, notify: "externalOnly" }, "externalOnly"],
			[{ method: "DELETE", endpoint: EVENT, notify: "all" }, "all"],
			[{ method: "POST", endpoint: MOVE, notify: "all" }, "all"],
		] as [CalendarRequest, string][]) {
			expect(buildCalendarRequest("token", request, notify).url.searchParams.get("sendUpdates")).toBe(value);
		}
		const invite: CalendarRequest = { method: "POST", endpoint: EVENTS, body: { attendees: [GUEST] }, notify: "all" };
		expect(() => buildCalendarRequest("token", invite, notify)).toThrow("guests are switched off");
	});

	it("notify lets an entry decline invitations", () => {
		const properties = { autoDeclineMode: "declineAllConflictingInvitations", declineMessage: "Away" };
		const request: CalendarRequest = {
			method: "POST",
			endpoint: EVENTS,
			body: { eventType: "outOfOffice", outOfOfficeProperties: properties },
		};
		const { init } = buildCalendarRequest("token", request, { ...OFF, notify: true });
		expect(body(init).outOfOfficeProperties).toEqual(properties);
		expect(() => buildCalendarRequest("token", request, { ...OFF, guests: true })).toThrow(
			"declining invitations is switched off",
		);
	});

	it("manage creates a calendar from a name, a description and a zone, and nothing else", () => {
		const manage = { ...OFF, manage: true };
		const calendars: CalendarEndpoint = { kind: "calendars" };
		const { url, init } = buildCalendarRequest(
			"token",
			{ method: "POST", endpoint: calendars, body: { summary: "Trips", timeZone: "Europe/London" } },
			manage,
		);
		expect(String(url)).toBe(`${ROOT}/calendars`);
		expect(body(init)).toEqual({ summary: "Trips", timeZone: "Europe/London" });
		for (const extra of [{ id: "x" }, { acl: [] }, { conferenceProperties: {} }]) {
			const request: CalendarRequest = { method: "POST", endpoint: calendars, body: { summary: "x", ...extra } };
			expect(() => buildCalendarRequest("token", request, manage)).toThrow(CalendarGuardError);
		}
		expect(() => buildCalendarRequest("token", { method: "DELETE", endpoint: calendars }, manage)).toThrow(
			CalendarGuardError,
		);
	});

	it("is the only way: with none passed, each involving request is refused", () => {
		for (const [name, request] of INVOLVING) {
			expect(() => buildCalendarRequest("token", request), name).toThrow(CalendarGuardError);
		}
	});
});

describe("a read", () => {
	it("takes no body", async () => {
		await refused({ method: "GET", endpoint: EVENTS, body: { summary: "x" } });
	});

	it("takes only the query names its endpoint allows", async () => {
		const query = (text: string) => new URLSearchParams(text);
		for (const name of ["sendUpdates", "showDeleted", "iCalUID", "alwaysIncludeEmail", "syncToken", "fields", "key"]) {
			await refused({ method: "GET", endpoint: EVENTS, query: query(`${name}=x`) });
		}
		await refused({ method: "GET", endpoint: EVENT, query: query("maxAttendees=1") });
		await refused({ method: "GET", endpoint: INSTANCES, query: query("q=x") });
		await refused({ method: "GET", endpoint: INSTANCES, query: query("showDeleted=true") });
		await refused({ method: "GET", endpoint: { kind: "calendarList" }, query: query("minAccessRole=owner") });
		const allowed = query("eventTypes=focusTime&eventTypes=outOfOffice&privateExtendedProperty=a%3D1&pageToken=p");
		const { url } = buildCalendarRequest("token", { method: "GET", endpoint: EVENTS, query: allowed });
		expect(url.searchParams.getAll("eventTypes")).toEqual(["focusTime", "outOfOffice"]);
		expect(url.searchParams.get("privateExtendedProperty")).toBe("a=1");
	});

	it("holds a free/busy query to its own fields", async () => {
		const freeBusy: CalendarEndpoint = { kind: "freeBusy" };
		await refused({ method: "POST", endpoint: freeBusy, body: { items: [{ id: "primary", attendees: [] }] } });
		await refused({ method: "POST", endpoint: freeBusy, body: { sendUpdates: "all" } });
		const items = Array.from({ length: 51 }, () => ({ id: "primary" }));
		await refused({ method: "POST", endpoint: freeBusy, body: { items } });
	});

	it("free/busy takes a body and no query", async () => {
		await refused({ method: "POST", endpoint: { kind: "freeBusy" } });
		await refused({ method: "POST", endpoint: { kind: "freeBusy" }, body: {}, query: new URLSearchParams("a=b") });
	});
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("the source", () => {
	const API_SRC = "../src/calendar-api.ts";
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		expect(Object.keys(sources)).toContain(API_SRC);
		expect(Object.keys(sources)).toContain("../src/calendar.ts");
	});

	it("spells no Calendar API path, and no notification parameter, outside src/calendar-api.ts", () => {
		const needles = ["calendar/v3", "/calendars/", "calendarlist?", "/freebusy", "sendupdates=", "sendnotifications"];
		for (const [path, text] of others) {
			for (const needle of needles) expect(text.toLowerCase(), `${path} contains ${needle}`).not.toContain(needle);
		}
	});

	it("calls fetch on Calendar in one place only", () => {
		const api = sources[API_SRC] ?? "";
		expect(api.match(/\bfetch\(/g)).toHaveLength(1);
		for (const path of ["../src/calendar.ts", "../src/calendar-tools.ts"]) {
			expect(sources[path], path).not.toMatch(/\bfetch\(/);
		}
	});

	it("names no endpoint gmux doesn't use, and decides who is notified in one place", () => {
		const api = (sources[API_SRC] ?? "").replace(/\/\/.*$/gm, "");
		// GMX-30 uses events.move, so `/move` left this list; quick-add, ACLs and the rest stay out.
		for (const needle of [
			"/acl",
			"/import",
			"quickAdd",
			"/watch",
			"/settings",
			"/clear",
			"/colors",
			"sendNotifications",
		]) {
			expect(api, needle).not.toContain(needle);
		}
		// One statement puts sendUpdates on a URL, and nothing else in src spells the parameter's name.
		expect(api.match(/"sendUpdates"/g)).toHaveLength(1);
		expect(api).toContain('url.searchParams.set("sendUpdates", notify);');
		for (const [path, text] of others) expect(text, path).not.toMatch(/["']sendUpdates["']/);
	});

	it("ships every capability off, and reads each in one function only", () => {
		const api = sources[API_SRC] ?? "";
		for (const name of ["CALENDAR_GUESTS_ENABLED", "CALENDAR_NOTIFY_ENABLED", "CALENDAR_MANAGE_ENABLED"]) {
			expect(api, name).toContain(`export const ${name} = false;`);
			// Its declaration, and its one read in calendarCapabilities().
			expect(api.match(new RegExp(name, "g")), name).toHaveLength(2);
			for (const [path, text] of others) expect(text, `${path} reads ${name}`).not.toContain(name);
		}
		// The guest list is written to a body in one place: the guard's own check, behind the capability.
		expect(api).toMatch(/attendees: \(value, path, context\) => \{\s+if \(!context\.capabilities\.guests\) refuse\(/);
	});
});
