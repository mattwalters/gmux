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
	type CalendarCapabilities,
	type CalendarEndpoint,
	CalendarGuardError,
	type CalendarMethod,
	type CalendarRequest,
	calendarAllows,
	calendarCapabilities,
	calendarCapabilitiesForTests,
	calendarFetch,
	isCalendarId,
	isEventId,
	NO_CAPABILITIES,
} from "../src/calendar-api.js";
import { CAPABILITIES as CAPABILITY_LIST, DEFAULTS, withSwitch } from "../src/capabilities.js";
import { resetKv, saveSwitches, staysOff, testEnv, writeDefaultSwitches } from "./helpers.js";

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
const OFF: CalendarCapabilities = NO_CAPABILITIES;
const GUESTS_ON = calendarCapabilitiesForTests({ guests: true });
const NOTIFY_ON = calendarCapabilitiesForTests({ notify: true });
const MANAGE_ON = calendarCapabilitiesForTests({ manage: true });
const ALL_ON = calendarCapabilitiesForTests({ guests: true, notify: true, manage: true });
/**
 * What the tools pass for an account as it ships: the capabilities as its switches stand, with none
 * saved. GMX-20: this used to read three compile-time constants; it now reads the (empty) switch store.
 */
const SHIPPED = await calendarCapabilities(testEnv, "work@example.com");
const shipped = () => SHIPPED;
const GUEST = { email: "guest@example.com" };

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

/** Asserts the request is refused and that fetch never runs. */
async function refused(request: CalendarRequest) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildCalendarRequest("token", request, shipped())).toThrow(CalendarGuardError);
	await expect(calendarFetch("token", request, shipped())).rejects.toThrow("gmux Calendar code refused");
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
		await calendarFetch("ya29.token", request, shipped());
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe(request.method);
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
	});

	it("keeps an id with reserved characters as one encoded segment", () => {
		const { url } = buildCalendarRequest(
			"token",
			{
				method: "GET",
				endpoint: {
					kind: "event",
					calendarId: "en.usa#holiday@group.v.calendar.google.com",
					eventId: "abc_20261214T140000Z",
				},
			},
			shipped(),
		);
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
		const { url, init } = buildCalendarRequest("token", { method: "POST", endpoint: EVENTS, body }, shipped());
		expect([...url.searchParams]).toEqual([["sendUpdates", "none"]]);
		expect(JSON.parse(init.body as string)).toEqual(body);
	});
});

describe("what a write's fields may hold", () => {
	const create = (body: Record<string, unknown>): CalendarRequest => ({ method: "POST", endpoint: EVENTS, body });
	const patch = (body: Record<string, unknown>): CalendarRequest => ({ method: "PATCH", endpoint: EVENT, body });

	it("asks for a Meet link and nothing else, and says so in the query", async () => {
		const meet = { createRequest: { requestId: "r1", conferenceSolutionKey: { type: "hangoutsMeet" } } };
		const { url } = buildCalendarRequest("token", create({ summary: "x", conferenceData: meet }), shipped());
		expect([...url.searchParams]).toEqual([
			["sendUpdates", "none"],
			["conferenceDataVersion", "1"],
		]);
		await refused(create({ conferenceData: { createRequest: { conferenceSolutionKey: { type: "addOn" } } } }));
		await refused(create({ conferenceData: { ...meet, hangoutLink: "https://meet.example.com" } }));
		await refused(create({ conferenceData: "x" }));
	});

	it("says nothing of conferences or attachments on a create that carries neither", () => {
		const { url } = buildCalendarRequest("token", create({ summary: "x" }), shipped());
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
		expect(JSON.parse(buildCalendarRequest("token", create(body), shipped()).init.body as string)).toEqual(body);
	});

	it("takes an etag only on a delete, and only a plain one", async () => {
		const { init } = buildCalendarRequest(
			"token",
			{
				method: "DELETE",
				endpoint: EVENT,
				ifMatch: '"3181161784712000"',
			},
			shipped(),
		);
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
	// GMX-20: the three constants are gone. Guests and notify are the account's stored switches, off unless
	// its owner saved them on; manage is no switch at all, and is never handed out.
	it("are all off: with no switches saved, and with the defaults", async () => {
		expect(shipped()).toEqual({ guests: null, notify: null, manage: null });
		await writeDefaultSwitches(testEnv.GMUX_KV, "work@example.com");
		const stored = await calendarCapabilities(testEnv, "work@example.com");
		expect(stored).toEqual({ guests: null, notify: null, manage: null });
		for (const which of ["guests", "notify", "manage"] as const) {
			expect(calendarAllows(stored, which), which).toBe(false);
		}
	});

	it("are handed out one at a time, for the account whose owner switched each on, and manage never", async () => {
		await saveSwitches(testEnv.GMUX_KV, "work@example.com", withSwitch(DEFAULTS, "calendar-guests", true));
		const guests = await calendarCapabilities(testEnv, "work@example.com");
		expect(calendarAllows(guests, "guests")).toBe(true);
		expect(calendarAllows(guests, "notify")).toBe(false);
		expect(calendarAllows(guests, "manage")).toBe(false);
		const other = await calendarCapabilities(testEnv, "home@example.com");
		for (const which of ["guests", "notify", "manage"] as const) expect(calendarAllows(other, which)).toBe(false);
		// Every switch there is, on: creating a calendar still isn't handed out, because the grant can't do it.
		let all = DEFAULTS;
		for (const capability of CAPABILITY_LIST) all = withSwitch(all, capability.id, true);
		await saveSwitches(testEnv.GMUX_KV, "work@example.com", all);
		const everything = await calendarCapabilities(testEnv, "work@example.com");
		expect(calendarAllows(everything, "guests")).toBe(true);
		expect(calendarAllows(everything, "notify")).toBe(true);
		expect(everything.manage).toBeNull();
		// GMX-20 review: each switch has a key of its own, and nothing but that key holding this gmux's own "on" opens it.
		await testEnv.GMUX_KV.delete("switch:work@example.com:calendar-notify");
		expect(
			await staysOff(
				"work@example.com",
				"calendar-guests",
				async () => (await calendarCapabilities(testEnv, "work@example.com")).guests !== null,
			),
		).toEqual([]);
		expect(await calendarCapabilities(testEnv, "work@example.com")).toEqual({
			guests: null,
			notify: null,
			manage: null,
		});
	});

	it.each(INVOLVING)("refuses %s, and no request is made", async (_name, request) => {
		await refused(request);
		expect(() => buildCalendarRequest("token", request, OFF)).toThrow(CalendarGuardError);
	});

	it("refuses a value sendUpdates doesn't take, whatever is switched on", () => {
		const on = ALL_ON;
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
		const guests = GUESTS_ON;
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
		const guests = GUESTS_ON;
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
		const notify = NOTIFY_ON;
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
		const { init } = buildCalendarRequest("token", request, NOTIFY_ON);
		expect(body(init).outOfOfficeProperties).toEqual(properties);
		expect(() => buildCalendarRequest("token", request, GUESTS_ON)).toThrow("declining invitations is switched off");
	});

	it("manage creates a calendar from a name, a description and a zone, and nothing else", () => {
		const manage = MANAGE_ON;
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

	it("is the only way: as the switches stand, each involving request is refused", () => {
		for (const [name, request] of INVOLVING) {
			expect(() => buildCalendarRequest("token", request, shipped()), name).toThrow(CalendarGuardError);
		}
	});

	// A capability is an object the guard made. Nothing that merely looks like one opens anything.
	const STRAY: [string, unknown][] = [
		["true for each", { guests: true, notify: true, manage: true }],
		[
			"a look-alike of each",
			{
				guests: Object.freeze({ capability: "calendar-guests" }),
				notify: Object.freeze({ capability: "calendar-notify" }),
				manage: Object.freeze({ capability: "calendar-manage" }),
			},
		],
		[
			"a copy of the real ones",
			{
				guests: { ...ALL_ON.guests },
				notify: { ...ALL_ON.notify },
				manage: { ...ALL_ON.manage },
			},
		],
		["each real one in another's place", { guests: ALL_ON.notify, notify: ALL_ON.manage, manage: ALL_ON.guests }],
		["true", true],
		["a string", "guests"],
		["null", null],
		["undefined", undefined],
		["an array of the real ones", [ALL_ON.guests, ALL_ON.notify, ALL_ON.manage]],
	];

	it.each(STRAY)("%s opens nothing", (_name, stray) => {
		for (const which of ["guests", "notify", "manage"] as const) expect(calendarAllows(stray, which)).toBe(false);
		const capabilities = stray as CalendarCapabilities;
		for (const [name, request] of INVOLVING) {
			expect(() => buildCalendarRequest("token", request, capabilities), name).toThrow(CalendarGuardError);
		}
		const calendars: CalendarRequest = { method: "POST", endpoint: { kind: "calendars" }, body: { summary: "Trips" } };
		expect(() => buildCalendarRequest("token", calendars, capabilities)).toThrow(CalendarGuardError);
		// What needs no capability still builds, so a bad bundle is a closed door and not a crash.
		expect(() => buildCalendarRequest("token", { method: "GET", endpoint: EVENT }, capabilities)).not.toThrow();
	});

	it("the real ones are frozen, each opens its own door only, and a spread of the bundle keeps them", () => {
		expect(Object.isFrozen(ALL_ON) && Object.isFrozen(ALL_ON.guests)).toBe(true);
		expect(calendarAllows(GUESTS_ON, "guests")).toBe(true);
		expect(calendarAllows(GUESTS_ON, "notify")).toBe(false);
		expect(calendarAllows(GUESTS_ON, "manage")).toBe(false);
		expect(calendarAllows(NOTIFY_ON, "guests")).toBe(false);
		expect(calendarAllows(MANAGE_ON, "manage")).toBe(true);
		// The members are what is checked, so they open their doors wherever they are carried; a
		// member can only come from the guard.
		expect(calendarAllows({ ...GUESTS_ON }, "guests")).toBe(true);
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
		const { url } = buildCalendarRequest("token", { method: "GET", endpoint: EVENTS, query: allowed }, shipped());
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

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Every call of `name(` in `text`, as the list of its top-level arguments. The same reader as test/script-api.test.ts. */
function callsOf(text: string, name: string): string[][] {
	const calls: string[][] = [];
	const pattern = new RegExp(`(?<![\\w.$])${name}\\(`, "g");
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		// A definition is `function name(`; everything else is a call.
		if (/function\s+$/.test(text.slice(0, match.index))) continue;
		const args: string[] = [];
		let depth = 1;
		let current = "";
		for (let index = match.index + match[0].length; index < text.length; index++) {
			const char = text[index];
			if ("([{".includes(char)) depth++;
			if (")]}".includes(char)) depth--;
			if (depth === 0) break;
			if (char === "," && depth === 1) {
				args.push(current.trim());
				current = "";
			} else current += char;
		}
		if (current.trim()) args.push(current.trim());
		calls.push(args);
	}
	return calls;
}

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

	const LAYER_SRC = "../src/calendar.ts";
	const TOOLS_SRC = "../src/calendar-tools.ts";
	const SWITCHES = ["CALENDAR_GUESTS_ENABLED", "CALENDAR_NOTIFY_ENABLED", "CALENDAR_MANAGE_ENABLED"];
	const code = Object.fromEntries(Object.entries(sources).map(([path, text]) => [path, stripComments(text)]));

	// GMX-20: was "ships every switch off, and reads each in the guard alone", over three constants.
	it("has no switch constant left, and reads the stored switches in the guard alone", () => {
		for (const [path, text] of Object.entries(code)) {
			for (const name of SWITCHES) expect(text, `${path} uses ${name}`).not.toContain(name);
		}
		const api = code[API_SRC];
		expect(api).not.toMatch(/_ENABLED\b/);
		// GMX-20 review: each of the two switches is read from its own key (isSwitchedOn), never from the whole record.
		expect(api).not.toMatch(/readSwitches\(/);
		expect(api.match(/isSwitchedOn\(/g)).toHaveLength(2);
		for (const path of [LAYER_SRC, TOOLS_SRC]) expect(code[path], path).not.toMatch(/isSwitchedOn|readSwitches/);
	});

	it("hands out a capability only while its switch is on, and from one function", () => {
		const api = code[API_SRC];
		expect(api).toMatch(
			/const \[guests, notify\] = await Promise\.all\(\[\s+isSwitchedOn\(env\.GMUX_KV, account, "calendar-guests"\),\s+isSwitchedOn\(env\.GMUX_KV, account, "calendar-notify"\),\s+\]\);\s+return mint\(\{ guests, notify, manage: false \}\);/,
		);
		// Two functions mint: the real one and the test-only one. Nothing else adds to the set.
		expect(api.match(/\bmint\(/g)).toHaveLength(3); // its definition and the two calls
		expect(api.match(/MINTED/g)).toHaveLength(3);
		expect(api.match(/MINTED\.add\(/g)).toHaveLength(1);
		expect(api.match(/MINTED\.has\(/g)).toHaveLength(1);
		for (const [path, text] of Object.entries(sources)) {
			const named = text.split("calendarCapabilitiesForTests").length - 1;
			expect(named, `${path} names the test-only mint`).toBe(path === API_SRC ? 1 : 0);
		}
		// The real one is called from the tools only, for the account the call is acting in, each time on the spot.
		for (const [path, text] of Object.entries(code)) {
			const calls = callsOf(text, "calendarCapabilities");
			expect(calls, `${path} asks for the capabilities`).toHaveLength(path === TOOLS_SRC ? 9 : 0);
			for (const args of calls) expect(args).toEqual(["env", "account.email"]);
			if (path !== API_SRC && path !== TOOLS_SRC) expect(text, path).not.toMatch(/\bcalendarCapabilities\b/);
			// No file builds a bundle of its own or keeps one: the only bundles are the guard's.
			if (path !== API_SRC) {
				expect(text, path).not.toMatch(/:\s*CalendarCapabilities\s*=/);
				expect(text, path).not.toMatch(/\bas\s+(unknown\s+as\s+)?CalendarCapabilit/);
				// GMX-20: "calendar-guests" and "calendar-notify" are now also the names of the stored switches,
				// which the tools and src/capabilities.ts spell. What stays forbidden is making a look-alike.
				expect(text, path).not.toMatch(/capability:\s*[`"']calendar-/);
			}
		}
	});

	// Every gated function: where it is defined, which files call it and how often, and what each call
	// passes as the capabilities, always the last argument. A call anywhere else in src, or with
	// anything else in that place, fails.
	const CAPABILITIES = "capabilities";
	const MINTING = "await calendarCapabilities(env, account.email)";
	const NONE = "NO_CAPABILITIES";
	const GATED: { name: string; defined: string; calls: Record<string, number>; passes: string[] }[] = [
		{ name: "buildCalendarRequest", defined: API_SRC, calls: { [API_SRC]: 1, [LAYER_SRC]: 1 }, passes: [CAPABILITIES] },
		{ name: "calendarFetch", defined: API_SRC, calls: { [LAYER_SRC]: 2 }, passes: [CAPABILITIES] },
		{ name: "calendarCall", defined: LAYER_SRC, calls: { [LAYER_SRC]: 8 }, passes: [CAPABILITIES, NONE] },
		{ name: "calendarSendOnce", defined: LAYER_SRC, calls: { [LAYER_SRC]: 6 }, passes: [CAPABILITIES] },
		{ name: "neededOff", defined: LAYER_SRC, calls: { [LAYER_SRC]: 5 }, passes: [CAPABILITIES] },
		{ name: "splitSeries", defined: LAYER_SRC, calls: { [LAYER_SRC]: 1 }, passes: [CAPABILITIES] },
		{ name: "updateStatusEvent", defined: LAYER_SRC, calls: { [LAYER_SRC]: 1 }, passes: [CAPABILITIES] },
		...[
			"createEvent",
			"updateEvent",
			"deleteEvent",
			"moveEvent",
			"respondToEvent",
			"createStatusEvent",
			"createCalendar",
		].map((name) => ({ name, defined: LAYER_SRC, calls: { [TOOLS_SRC]: 1 }, passes: [MINTING] })),
	];

	it.each(GATED)("$name is defined once, called only where it should be, with $passes as the capabilities", (gated) => {
		for (const [path, text] of Object.entries(code)) {
			const definitions = text.match(new RegExp(`function ${gated.name}\\(`, "g")) ?? [];
			expect(definitions, `${path} defines ${gated.name}`).toHaveLength(path === gated.defined ? 1 : 0);
			const calls = callsOf(text, gated.name);
			expect(calls, `${path} calls ${gated.name}`).toHaveLength(gated.calls[path] ?? 0);
			for (const args of calls) {
				expect(gated.passes, `${gated.name}(${args.join(", ")})`).toContain(args.at(-1));
			}
			// Nor is it reached by another name: no alias, no property access, no re-export.
			if (path !== gated.defined && !Object.hasOwn(gated.calls, path)) {
				expect(text, `${path} names ${gated.name}`).not.toMatch(new RegExp(`\\b${gated.name}\\b`));
			}
		}
	});

	it("a read is made with no capability, and only a read", () => {
		const layer = code[LAYER_SRC];
		// NO_CAPABILITIES is passed to the four reads through calendarCall and nowhere else.
		expect(layer.match(/\bNO_CAPABILITIES\b/g)).toHaveLength(5); // the import and four calls
		for (const args of callsOf(layer, "calendarCall").filter((args) => args.at(-1) === "NO_CAPABILITIES")) {
			expect(args.join(" "), "a write made with no capability is fine; a read with one is not").not.toMatch(
				/"(PATCH|DELETE)"/,
			);
		}
		expect(code[TOOLS_SRC]).not.toMatch(/\bNO_CAPABILITIES\b/);
	});

	it("decides nowhere but the guard: every other file asks calendarAllows about what it was handed", () => {
		for (const [path, text] of Object.entries(code)) {
			const asked = callsOf(text, "calendarAllows");
			if (path === API_SRC) {
				expect(asked.map((args) => args.join(", ")).sort()).toEqual(
					[
						'capabilities, "manage"',
						'capabilities, "notify"',
						'context.capabilities, "guests"',
						'context.capabilities, "notify"',
					].sort(),
				);
			} else if (path === LAYER_SRC) {
				expect(asked.length).toBeGreaterThan(0);
				for (const args of asked) expect(args.join(", ")).toMatch(/^capabilities, "(guests|notify|manage)"$/);
			} else if (path === TOOLS_SRC) {
				// Two since GMX-20: one check serves both create and update (guestsRefused), and one is for declining.
				expect(asked).toHaveLength(2);
				for (const args of asked) {
					expect(args.join(", ")).toMatch(/^await calendarCapabilities\(env, account\.email\), "(guests|notify)"$/);
				}
			} else {
				expect(text, path).not.toMatch(/\bcalendarAllows\b/);
			}
		}
		// Neither the layer nor the tools reads a member of the bundle, compares it, or assigns it.
		for (const path of [LAYER_SRC, TOOLS_SRC]) {
			// GMX-20: `(?<!\/)` lets the import of "./capabilities.js" (the switch store) through; nothing else changed.
			expect(code[path], path).not.toMatch(/(?<!\/)\bcapabilities\s*(\.|\[|===|!==|==|!=|\|\||&&|\?)/);
			expect(code[path], path).not.toMatch(/\bcapabilities\s*=[^=>]/);
			expect(code[path], path).not.toMatch(/[!]\s*capabilities\b/);
		}
		// Every capabilities parameter is required: none is optional or defaulted.
		for (const path of [API_SRC, LAYER_SRC]) {
			const parameters = code[path].match(/\bcapabilities(\?)?: CalendarCapabilities[^,;)\n]*/g) ?? [];
			expect(parameters.length, path).toBeGreaterThanOrEqual(path === API_SRC ? 2 : 12);
			for (const parameter of parameters) expect(parameter, path).toBe("capabilities: CalendarCapabilities");
		}
		expect(code[API_SRC]).toMatch(
			/attendees: \(value, path, context\) => \{\s+if \(!calendarAllows\(context\.capabilities, "guests"\)\) refuse\(/,
		);
	});

	it("would catch a stray capability", () => {
		expect(callsOf("await createEvent(env, client, email, id, { a: [1, 2] }, {}, true);", "createEvent")).toEqual([
			["env", "client", "email", "id", "{ a: [1, 2] }", "{}", "true"],
		]);
		expect(callsOf("export async function createEvent(a, b) {}", "createEvent")).toEqual([]);
		expect(callsOf("x.createEvent(a); mycreateEvent(b);", "createEvent")).toEqual([]);
		expect(callsOf("calendarFetch(token, { a }, { guests: true })", "calendarFetch").at(0)?.at(-1)).toBe(
			"{ guests: true }",
		);
	});
});
