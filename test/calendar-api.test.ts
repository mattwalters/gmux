/// <reference types="vite/client" />
// The Calendar guard (src/calendar-api.ts): the one function every Calendar
// request goes through. These tests hold three lines: a caller-supplied id
// can't reach another endpoint, no write can carry guests or notify anyone,
// and no other source file talks to Calendar.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildCalendarRequest,
	type CalendarEndpoint,
	CalendarGuardError,
	type CalendarMethod,
	type CalendarRequest,
	calendarFetch,
	isCalendarId,
	isEventId,
} from "../src/calendar-api.js";

const ROOT = "https://www.googleapis.com/calendar/v3";
const EVENTS: CalendarEndpoint = { kind: "events", calendarId: "primary" };
const EVENT: CalendarEndpoint = { kind: "event", calendarId: "primary", eventId: "ev1" };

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
			`${ROOT}/calendars/primary/events/ev1?sendUpdates=none`,
		],
		[{ method: "DELETE", endpoint: EVENT }, `${ROOT}/calendars/primary/events/ev1?sendUpdates=none`],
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
	});

	it.each([...HOSTILE, "ev1/move", "ev1#x", "ev1/instances"])("refuses %j as an event id", async (id) => {
		expect(isEventId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "event", calendarId: "primary", eventId: id } });
		await refused({ method: "DELETE", endpoint: { kind: "event", calendarId: "primary", eventId: id } });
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
		// POST on one event's path shape is where events.move and quickAdd live.
		["POST", EVENT],
		["PUT", EVENT],
	];

	it.each(NOT_ALLOWED)("refuses %s on %j", async (method, endpoint) => {
		await refused({ method: method as CalendarMethod, endpoint, body: { summary: "x" } });
	});

	it("refuses an endpoint kind it doesn't know", async () => {
		await refused({ method: "GET", endpoint: { kind: "acl", calendarId: "primary" } as unknown as CalendarEndpoint });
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
		}
	});

	// Guests, and the other fields that could make Google email or involve someone.
	const FORBIDDEN_FIELDS = [
		"attendees",
		"organizer",
		"creator",
		"eventType",
		"outOfOfficeProperties",
		"focusTimeProperties",
		"reminders",
		"conferenceData",
		"guestsCanInviteOthers",
		"guestsCanModify",
		"attendeesOmitted",
		"source",
		"extendedProperties",
		"id",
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
		};
		const { url, init } = buildCalendarRequest("token", { method: "POST", endpoint: EVENTS, body });
		expect([...url.searchParams]).toEqual([["sendUpdates", "none"]]);
		expect(JSON.parse(init.body as string)).toEqual(body);
	});
});

describe("a read", () => {
	it("takes no body", async () => {
		await refused({ method: "GET", endpoint: EVENTS, body: { summary: "x" } });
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

	it("names no endpoint gmux doesn't use, and sends updates to nobody", () => {
		const api = (sources[API_SRC] ?? "").replace(/\/\/.*$/gm, "");
		for (const needle of ["/acl", "/move", "/import", "quickAdd", "/watch", "/settings", "sendNotifications"]) {
			expect(api, needle).not.toContain(needle);
		}
		expect(api).toContain('const SEND_UPDATES = "none";');
		expect(api).not.toMatch(/"attendees"/);
	});
});
