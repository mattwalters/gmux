/// <reference types="vite/client" />
// The Sheets guard (src/sheets-api.ts): the one function every Sheets request
// goes through. These tests hold three lines: an A1 range, which is the
// caller's own text in the middle of a path, can't reach another endpoint; no
// request can be built for an endpoint gmux doesn't use (the spreadsheet-level
// batch update above all); and no other source file talks to Sheets.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildSheetsRequest,
	isA1Range,
	isSpreadsheetId,
	RANGE_MAX,
	type SheetsEndpoint,
	SheetsGuardError,
	type SheetsMethod,
	type SheetsRequest,
	sheetsFetch,
} from "../src/sheets-api.js";

const ROOT = "https://sheets.googleapis.com/v4/spreadsheets";
const ID = "1AbC_dEf-123";
const SPREADSHEET: SheetsEndpoint = { kind: "spreadsheet", spreadsheetId: ID };
const VALUES: SheetsEndpoint = { kind: "values", spreadsheetId: ID, range: "Sheet1!A1:B2" };
const APPEND: SheetsEndpoint = { kind: "valuesAppend", spreadsheetId: ID, range: "Sheet1!A1:B2" };
const CLEAR: SheetsEndpoint = { kind: "valuesClear", spreadsheetId: ID, range: "Sheet1!A1:B2" };
const BATCH_GET: SheetsEndpoint = { kind: "valuesBatchGet", spreadsheetId: ID };
const BATCH_UPDATE: SheetsEndpoint = { kind: "valuesBatchUpdate", spreadsheetId: ID };

afterEach(() => {
	vi.restoreAllMocks();
});

/** Asserts the request is refused and that fetch never runs. */
async function refused(request: SheetsRequest) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildSheetsRequest("token", request)).toThrow(SheetsGuardError);
	await expect(sheetsFetch("token", request)).rejects.toThrow("gmux Sheets code refused");
	expect(fetchSpy).not.toHaveBeenCalled();
}

describe("the paths it builds", () => {
	it.each<[SheetsRequest, string]>([
		[{ method: "POST", endpoint: { kind: "create" }, body: { properties: { title: "x" } } }, ROOT],
		[
			{ method: "GET", endpoint: SPREADSHEET, query: new URLSearchParams({ fields: "spreadsheetId" }) },
			`${ROOT}/${ID}?fields=spreadsheetId`,
		],
		[
			{ method: "GET", endpoint: VALUES, query: new URLSearchParams({ valueRenderOption: "FORMULA" }) },
			`${ROOT}/${ID}/values/Sheet1!A1%3AB2?valueRenderOption=FORMULA`,
		],
		[
			{
				method: "GET",
				endpoint: BATCH_GET,
				query: new URLSearchParams([
					["ranges", "A1"],
					["ranges", "B:B"],
				]),
			},
			`${ROOT}/${ID}/values:batchGet?ranges=A1&ranges=B%3AB`,
		],
		[
			{
				method: "PUT",
				endpoint: VALUES,
				query: new URLSearchParams({ valueInputOption: "RAW" }),
				body: { values: [[1]] },
			},
			`${ROOT}/${ID}/values/Sheet1!A1%3AB2?valueInputOption=RAW`,
		],
		[{ method: "POST", endpoint: BATCH_UPDATE, body: { data: [] } }, `${ROOT}/${ID}/values:batchUpdate`],
		[
			{
				method: "POST",
				endpoint: APPEND,
				query: new URLSearchParams({ valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" }),
				body: { values: [[1]] },
			},
			`${ROOT}/${ID}/values/Sheet1!A1%3AB2:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
		],
		[{ method: "POST", endpoint: CLEAR, body: {} }, `${ROOT}/${ID}/values/Sheet1!A1%3AB2:clear`],
	])("builds %j", async (request, expected) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await sheetsFetch("ya29.token", request);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe(request.method);
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
		if (request.body) {
			expect(new Headers((init as RequestInit).headers).get("Content-Type")).toBe("application/json");
			expect(JSON.parse((init as RequestInit).body as string)).toEqual(request.body);
		} else {
			expect((init as RequestInit).body).toBeUndefined();
		}
	});
});

// A tab can be named almost anything, so a range is hostile text by default.
// Whatever it holds, the request must still be the values request that was
// asked for, on the same spreadsheet, with the range as one path segment.
describe("a range that would reach another endpoint", () => {
	const HOSTILE = [
		"values:batchUpdate",
		"x:batchUpdate",
		":batchUpdate",
		"Sheet1!A1:append",
		"Sheet1!A1:clear",
		"A1:clear:append",
		"../values:batchUpdate",
		`../../${ID}:batchUpdate`,
		"../../../drive/v3/files",
		"../../../gmail/v1/users/me/messages",
		"x/../../y",
		"a/b",
		"a//b",
		"/",
		"a\\b",
		"a?valueInputOption=RAW",
		"a?fields=*",
		"a#b",
		"#",
		"a%2Fb",
		"a%252Fb",
		"%2e%2e",
		"%2E%2E/%2E%2E",
		"..%2F..",
		"a b",
		"'My Sheet'!A1:B2",
		"'It''s \"quoted\"'!A1",
		"Sheet1!$A$1:$B$2",
		"Ünïcode tab 表!A1",
		"🙂!A1",
		"a;b",
		"a@evil.example.com",
		"//evil.example.com/x",
		"https://evil.example.com/x",
		"a&ranges=b",
		"developerMetadata",
		"sheets/0:copyTo",
		"x".repeat(RANGE_MAX),
	];
	const KINDS: [SheetsMethod, "values" | "valuesAppend" | "valuesClear", string][] = [
		["GET", "values", ""],
		["PUT", "values", ""],
		["POST", "valuesAppend", ":append"],
		["POST", "valuesClear", ":clear"],
	];

	describe.each(KINDS)("%s %s", (method, kind, verb) => {
		it.each(HOSTILE)("%j stays one segment of the same request", (range) => {
			expect(isA1Range(range)).toBe(true);
			const { url } = buildSheetsRequest("token", {
				method,
				endpoint: { kind, spreadsheetId: ID, range },
				body: method === "GET" ? undefined : {},
			});
			expect(url.origin).toBe("https://sheets.googleapis.com");
			expect(url.search).toBe("");
			expect(url.hash).toBe("");
			expect(url.username + url.password).toBe("");
			const prefix = `/v4/spreadsheets/${ID}/values/`;
			expect(url.pathname.startsWith(prefix)).toBe(true);
			const segment = url.pathname.slice(prefix.length);
			// One segment, whose only raw colon is the verb gmux put there itself.
			expect(segment).not.toContain("/");
			expect(segment.endsWith(verb)).toBe(true);
			const encoded = verb ? segment.slice(0, -verb.length) : segment;
			expect(encoded).not.toContain(":");
			// And it is the caller's range, exactly, once decoded.
			expect(decodeURIComponent(encoded)).toBe(range);
			expect(url.pathname).not.toMatch(/values:batch|spreadsheets\/[^/]+:|\/\.\.?(\/|$)/);
		});
	});

	// These can't be sent as a range at all.
	const UNSENDABLE = [
		"",
		".",
		"..",
		"a\nb",
		"a\rb",
		"a\tb",
		`a${String.fromCharCode(0)}b`,
		`a${String.fromCharCode(0x7f)}`,
		`a${String.fromCharCode(0xd800)}`,
		"x".repeat(RANGE_MAX + 1),
	];

	it.each(UNSENDABLE)("refuses %j as a range", async (range) => {
		expect(isA1Range(range)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "values", spreadsheetId: ID, range } });
		await refused({ method: "PUT", endpoint: { kind: "values", spreadsheetId: ID, range }, body: {} });
		await refused({ method: "POST", endpoint: { kind: "valuesAppend", spreadsheetId: ID, range }, body: {} });
		await refused({ method: "POST", endpoint: { kind: "valuesClear", spreadsheetId: ID, range }, body: {} });
	});

	it("refuses a range that isn't a string", async () => {
		const range = ["a"] as unknown as string;
		await refused({ method: "GET", endpoint: { kind: "values", spreadsheetId: ID, range } });
	});
});

describe("ids that would reach another endpoint", () => {
	const HOSTILE = [
		"",
		".",
		"..",
		`${ID}:batchUpdate`,
		`${ID}/values:batchUpdate`,
		`${ID}/sheets/0:copyTo`,
		`${ID}/developerMetadata/1`,
		`${ID}:getByDataFilter`,
		"../../drive/v3/files",
		`${ID}?fields=*`,
		`${ID}#`,
		`${ID}%2Fvalues`,
		`${ID}%3AbatchUpdate`,
		`${ID} `,
		`${ID}\n`,
		`${ID}\\x`,
		"café",
		"//evil.example.com/x",
		"x".repeat(201),
	];

	it.each(HOSTILE)("refuses %j as a spreadsheet id", async (id) => {
		expect(isSpreadsheetId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "spreadsheet", spreadsheetId: id } });
		await refused({ method: "GET", endpoint: { kind: "values", spreadsheetId: id, range: "A1" } });
		await refused({ method: "GET", endpoint: { kind: "valuesBatchGet", spreadsheetId: id } });
		await refused({ method: "POST", endpoint: { kind: "valuesBatchUpdate", spreadsheetId: id }, body: {} });
		await refused({ method: "POST", endpoint: { kind: "valuesAppend", spreadsheetId: id, range: "A1" }, body: {} });
		await refused({ method: "POST", endpoint: { kind: "valuesClear", spreadsheetId: id, range: "A1" }, body: {} });
	});

	it("refuses an id that isn't a string", async () => {
		const id = { toString: () => ID } as unknown as string;
		await refused({ method: "GET", endpoint: { kind: "spreadsheet", spreadsheetId: id } });
	});

	it("accepts the ids Google writes", () => {
		for (const id of ["1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms", "abc-DEF_123"]) {
			expect(isSpreadsheetId(id), id).toBe(true);
		}
	});
});

describe("methods", () => {
	const NOT_ALLOWED: [string, SheetsEndpoint][] = [
		["GET", { kind: "create" }],
		["PUT", { kind: "create" }],
		["DELETE", { kind: "create" }],
		// POST on a spreadsheet's own path shape is one colon away from its batch update.
		["POST", SPREADSHEET],
		["PUT", SPREADSHEET],
		["PATCH", SPREADSHEET],
		["DELETE", SPREADSHEET],
		["POST", VALUES],
		["PATCH", VALUES],
		["DELETE", VALUES],
		["POST", BATCH_GET],
		["GET", BATCH_UPDATE],
		["PUT", BATCH_UPDATE],
		["GET", APPEND],
		["PUT", APPEND],
		["GET", CLEAR],
		["DELETE", CLEAR],
	];

	it.each(NOT_ALLOWED)("refuses %s on %j", async (method, endpoint) => {
		await refused({ method: method as SheetsMethod, endpoint, body: {} });
		await refused({ method: method as SheetsMethod, endpoint });
	});

	it.each([
		"batchUpdate",
		"developerMetadata",
		"copyTo",
		"getByDataFilter",
		"valuesBatchClear",
		"valuesBatchGetByDataFilter",
		"__proto__",
		"constructor",
		"toString",
	])("refuses the endpoint kind %s, which it doesn't have", async (kind) => {
		const endpoint = { kind, spreadsheetId: ID, range: "A1" } as unknown as SheetsEndpoint;
		for (const method of ["GET", "POST", "PUT"] as const) {
			await refused({ method, endpoint });
			await refused({ method, endpoint, body: {} });
		}
	});
});

describe("the query", () => {
	it.each<[SheetsMethod, SheetsEndpoint, string]>([
		// Grid data and ranges on a spreadsheet read are how cell formatting and notes come back: GMX-29's.
		["GET", SPREADSHEET, "includeGridData"],
		["GET", SPREADSHEET, "ranges"],
		["GET", VALUES, "fields"],
		["GET", VALUES, "valueInputOption"],
		["GET", VALUES, "majorDimension"],
		["GET", BATCH_GET, "dataFilters"],
		["PUT", VALUES, "includeValuesInResponse"],
		["PUT", VALUES, "insertDataOption"],
		["POST", BATCH_UPDATE, "valueInputOption"],
		["POST", APPEND, "includeValuesInResponse"],
		["POST", CLEAR, "valueInputOption"],
		["POST", { kind: "create" }, "access_token"],
		["GET", VALUES, "access_token"],
		["GET", VALUES, "alt"],
		["GET", VALUES, "$.xgafv"],
		["GET", VALUES, "key"],
	])("%s %j takes no %s parameter", async (method, endpoint, name) => {
		await refused({
			method,
			endpoint,
			query: new URLSearchParams({ [name]: "x" }),
			body: method === "GET" ? undefined : {},
		});
	});

	it("can't be smuggled in through a range", () => {
		const { url } = buildSheetsRequest("token", {
			method: "PUT",
			endpoint: { kind: "values", spreadsheetId: ID, range: "A1?valueInputOption=USER_ENTERED&x=y" },
			query: new URLSearchParams({ valueInputOption: "RAW" }),
			body: { values: [["=1+1"]] },
		});
		expect([...url.searchParams]).toEqual([["valueInputOption", "RAW"]]);
	});
});

describe("the body", () => {
	it("a read takes none", async () => {
		await refused({ method: "GET", endpoint: VALUES, body: { values: [[1]] } });
		await refused({ method: "GET", endpoint: SPREADSHEET, body: {} });
		await refused({ method: "GET", endpoint: BATCH_GET, body: {} });
	});

	it("a write needs one", async () => {
		await refused({ method: "PUT", endpoint: VALUES });
		await refused({ method: "POST", endpoint: APPEND });
		await refused({ method: "POST", endpoint: CLEAR });
		await refused({ method: "POST", endpoint: BATCH_UPDATE });
		await refused({ method: "POST", endpoint: { kind: "create" } });
	});
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("the source", () => {
	const API_SRC = "../src/sheets-api.ts";
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		expect(Object.keys(sources)).toContain(API_SRC);
		expect(Object.keys(sources)).toContain("../src/sheets.ts");
		expect(Object.keys(sources)).toContain("../src/sheets-tools.ts");
	});

	it("spells no Sheets host and no Sheets API path outside src/sheets-api.ts", () => {
		const needles = [
			"sheets.googleapis.com",
			"v4/spreadsheets",
			"/values/",
			"values:batch",
			":batchupdate",
			":append",
			":clear",
			":copyto",
		];
		for (const [path, text] of others) {
			for (const needle of needles) expect(text.toLowerCase(), `${path} contains ${needle}`).not.toContain(needle);
		}
	});

	it("calls fetch on Sheets in one place only", () => {
		const api = sources[API_SRC] ?? "";
		expect(api.match(/\bfetch\(/g)).toHaveLength(1);
		for (const path of ["../src/sheets.ts", "../src/sheets-tools.ts"]) {
			expect(sources[path], path).not.toMatch(/\bfetch\(/);
		}
	});

	it("names no endpoint gmux doesn't use", () => {
		const api = (sources[API_SRC] ?? "").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
		for (const needle of [
			"developerMetadata",
			"copyTo",
			"DataFilter",
			"batchClear",
			"/sheets/",
			"includeGridData",
			"DELETE",
			"PATCH",
			"drive",
			"gmail",
			"calendar",
			"www.googleapis.com",
		]) {
			expect(api, needle).not.toContain(needle);
		}
		// The only batch update it can spell is the values one: never the spreadsheet-level one.
		const batchUpdates = api.match(/.{0,7}batchupdate/gi) ?? [];
		expect(batchUpdates.length).toBeGreaterThan(0);
		for (const found of batchUpdates) expect(found.toLowerCase()).toMatch(/values:?batchupdate$/);
	});
});
