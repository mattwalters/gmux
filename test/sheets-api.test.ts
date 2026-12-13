/// <reference types="vite/client" />
// The Sheets guard (src/sheets-api.ts): the one function every Sheets request
// goes through. These tests hold three lines: an A1 range, which is the
// caller's own text in the middle of a path, can't reach another endpoint; no
// request can be built for an endpoint, a field mask or a body gmux doesn't
// use (the spreadsheet-level batch update above all: the one such request is
// "add a tab", whose body the guard writes itself); and no other source file
// talks to Sheets.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildSheetsRequest,
	CREATED_FIELDS,
	isA1Range,
	isSpreadsheetId,
	isTabTitle,
	type NewTab,
	RANGE_MAX,
	type SheetsEndpoint,
	SheetsGuardError,
	type SheetsMethod,
	type SheetsRequest,
	SPREADSHEET_FIELDS,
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
		[
			{
				method: "POST",
				endpoint: { kind: "create" },
				query: new URLSearchParams({ fields: CREATED_FIELDS }),
				body: { properties: { title: "x" }, sheets: [{ properties: { title: "Income" } }] },
			},
			`${ROOT}?${new URLSearchParams({ fields: CREATED_FIELDS })}`,
		],
		[{ method: "POST", endpoint: { kind: "create" }, body: { properties: { title: "x" } } }, ROOT],
		[
			{ method: "GET", endpoint: SPREADSHEET, query: new URLSearchParams({ fields: SPREADSHEET_FIELDS }) },
			`${ROOT}/${ID}?${new URLSearchParams({ fields: SPREADSHEET_FIELDS })}`,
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
		[
			{
				method: "POST",
				endpoint: BATCH_UPDATE,
				body: { valueInputOption: "RAW", data: [{ range: "'Q1'!A1", values: [["a", 1, true, null]] }] },
			},
			`${ROOT}/${ID}/values:batchUpdate`,
		],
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
				body: method === "GET" ? undefined : kind === "valuesClear" ? {} : { values: [[1]] },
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

describe("the values a parameter may have", () => {
	it.each<[SheetsMethod, SheetsEndpoint, string, string]>([
		// The field mask is one of two constants, so no read can ask for cells, grid data or everything.
		["GET", SPREADSHEET, "fields", "*"],
		["GET", SPREADSHEET, "fields", "sheets(data)"],
		["GET", SPREADSHEET, "fields", `${SPREADSHEET_FIELDS},sheets(data)`],
		["GET", SPREADSHEET, "fields", CREATED_FIELDS],
		["GET", SPREADSHEET, "fields", ""],
		["POST", { kind: "create" }, "fields", "*"],
		["POST", { kind: "create" }, "fields", SPREADSHEET_FIELDS],
		["GET", VALUES, "valueRenderOption", "EVERYTHING"],
		["GET", VALUES, "dateTimeRenderOption", "x"],
		["GET", BATCH_GET, "ranges", ""],
		["GET", BATCH_GET, "ranges", ".."],
		["GET", BATCH_GET, "ranges", "a\nb"],
		["PUT", VALUES, "valueInputOption", "INPUT_VALUE_OPTION_UNSPECIFIED"],
		["POST", APPEND, "valueInputOption", "user_entered"],
		["POST", APPEND, "insertDataOption", "x"],
	])("%s %j refuses %s=%j", async (method, endpoint, name, value) => {
		const body =
			method === "GET" ? undefined : endpoint.kind === "create" ? { properties: { title: "x" } } : { values: [[1]] };
		await refused({ method, endpoint, query: new URLSearchParams({ [name]: value }), body });
	});

	it("takes a parameter once, except ranges", async () => {
		await refused({
			method: "GET",
			endpoint: SPREADSHEET,
			query: new URLSearchParams([
				["fields", SPREADSHEET_FIELDS],
				["fields", SPREADSHEET_FIELDS],
			]),
		});
		await refused({
			method: "PUT",
			endpoint: VALUES,
			query: new URLSearchParams([
				["valueInputOption", "RAW"],
				["valueInputOption", "USER_ENTERED"],
			]),
			body: { values: [[1]] },
		});
	});

	it("the masks ask for no cell data", () => {
		for (const mask of [SPREADSHEET_FIELDS, CREATED_FIELDS]) {
			expect(mask).not.toMatch(/data|rowData|values|userEntered|effective|\*/);
		}
	});
});

// A body is one of a few fixed shapes. Nothing else can ride along in it.
describe("the shape of a body", () => {
	const CREATE: SheetsEndpoint = { kind: "create" };

	it.each<[string, SheetsEndpoint, SheetsMethod, unknown]>([
		["a create with no title", CREATE, "POST", {}],
		["a create with named ranges", CREATE, "POST", { properties: { title: "x" }, namedRanges: [] }],
		["a create with a locale", CREATE, "POST", { properties: { title: "x", locale: "en" } }],
		["a create with a title that isn't text", CREATE, "POST", { properties: { title: ["x"] } }],
		["a create whose tabs aren't a list", CREATE, "POST", { properties: { title: "x" }, sheets: {} }],
		[
			"a create with cell data",
			CREATE,
			"POST",
			{ properties: { title: "x" }, sheets: [{ properties: { title: "t" }, data: [] }] },
		],
		[
			"a create with a tab id",
			CREATE,
			"POST",
			{ properties: { title: "x" }, sheets: [{ properties: { title: "t", sheetId: 1 } }] },
		],
		["a create with an untitled tab", CREATE, "POST", { properties: { title: "x" }, sheets: [{ properties: {} }] }],
		["a create with developer metadata", CREATE, "POST", { properties: { title: "x" }, developerMetadata: [] }],
		["a write with no values", VALUES, "PUT", {}],
		["a write with requests", VALUES, "PUT", { values: [[1]], requests: [{ deleteSheet: { sheetId: 0 } }] }],
		["a write with values that aren't rows", VALUES, "PUT", { values: "a" }],
		["a write with a row that isn't a list", VALUES, "PUT", { values: [1] }],
		["a write with an object for a cell", VALUES, "PUT", { values: [[{ formulaValue: "=1" }]] }],
		["a write with a list for a cell", VALUES, "PUT", { values: [[["a"]]] }],
		["a write naming another range", VALUES, "PUT", { range: "Other!A1", values: [[1]] }],
		["a write with an unknown dimension", VALUES, "PUT", { values: [[1]], majorDimension: "DIAGONAL" }],
		["an append with requests", APPEND, "POST", { values: [[1]], requests: [] }],
		["an append naming another range", APPEND, "POST", { range: "Other!A1", values: [[1]] }],
		["a clear with anything in it", CLEAR, "POST", { ranges: ["A1"] }],
		["a batch with no input option", BATCH_UPDATE, "POST", { data: [] }],
		["a batch with an unknown input option", BATCH_UPDATE, "POST", { valueInputOption: "x", data: [] }],
		["a batch with no ranges", BATCH_UPDATE, "POST", { valueInputOption: "RAW" }],
		[
			"a batch that asks for values back",
			BATCH_UPDATE,
			"POST",
			{ valueInputOption: "RAW", data: [], includeValuesInResponse: true },
		],
		["a batch with requests", BATCH_UPDATE, "POST", { valueInputOption: "RAW", data: [], requests: [] }],
		["a batch range with no range", BATCH_UPDATE, "POST", { valueInputOption: "RAW", data: [{ values: [[1]] }] }],
		[
			"a batch range that can't be a range",
			BATCH_UPDATE,
			"POST",
			{ valueInputOption: "RAW", data: [{ range: "..", values: [[1]] }] },
		],
		[
			"a batch range with a data filter",
			BATCH_UPDATE,
			"POST",
			{ valueInputOption: "RAW", data: [{ range: "A1", values: [[1]], dataFilter: {} }] },
		],
		[
			"a batch range with an object for a cell",
			BATCH_UPDATE,
			"POST",
			{ valueInputOption: "RAW", data: [{ range: "A1", values: [[{}]] }] },
		],
		["a body that is a list", VALUES, "PUT", [[1]]],
	])("refuses %s", async (_, endpoint, method, body) => {
		await refused({ method, endpoint, body: body as Record<string, unknown> });
	});

	it("takes the shapes gmux sends", () => {
		const ok: SheetsRequest[] = [
			{
				method: "PUT",
				endpoint: VALUES,
				body: { range: "Sheet1!A1:B2", majorDimension: "ROWS", values: [["a", 1, true, null, ""], []] },
			},
			{ method: "POST", endpoint: APPEND, body: { values: [[1]] } },
			{ method: "POST", endpoint: CLEAR, body: {} },
			{
				method: "POST",
				endpoint: BATCH_UPDATE,
				body: { valueInputOption: "USER_ENTERED", data: [{ range: "A1", values: [[1]] }] },
			},
		];
		for (const request of ok) expect(() => buildSheetsRequest("token", request), JSON.stringify(request)).not.toThrow();
	});
});

// The spreadsheet-level batch update can do anything to a spreadsheet. The
// guard sends exactly one such request, and writes all of it.
describe("adding a tab", () => {
	const addTab = (tab: NewTab): SheetsRequest => ({
		method: "POST",
		endpoint: { kind: "addTab", spreadsheetId: ID, tab },
	});
	const sent = (tab: NewTab) => {
		const { url, init } = buildSheetsRequest("token", addTab(tab));
		return { url: String(url), body: JSON.parse(init.body as string) as unknown };
	};

	it("is one addSheet request with a title and nothing else", () => {
		expect(sent({ title: "Q1 'plan'" })).toEqual({
			url: `${ROOT}/${ID}:batchUpdate`,
			body: { requests: [{ addSheet: { properties: { title: "Q1 'plan'" } } }] },
		});
	});

	it("carries a position and a grid size when given", () => {
		expect(sent({ title: "t", index: 0, rows: 50, columns: 8 }).body).toEqual({
			requests: [
				{ addSheet: { properties: { title: "t", index: 0, gridProperties: { rowCount: 50, columnCount: 8 } } } },
			],
		});
		expect(sent({ title: "t", columns: 3 }).body).toEqual({
			requests: [{ addSheet: { properties: { title: "t", gridProperties: { columnCount: 3 } } } }],
		});
	});

	// Whatever else is on the object it is given, the body holds the four typed fields and no more.
	it("copies nothing else into the body", () => {
		const hostile = {
			title: "t",
			requests: [{ deleteSheet: { sheetId: 0 } }],
			sheetId: 0,
			hidden: true,
			properties: { title: "other" },
			gridProperties: { frozenRowCount: 5 },
			deleteSheet: { sheetId: 0 },
		} as unknown as NewTab;
		const { body } = sent(hostile);
		expect(body).toEqual({ requests: [{ addSheet: { properties: { title: "t" } } }] });
		expect(JSON.stringify(body)).not.toMatch(/deleteSheet|sheetId|hidden|frozen|other/);
	});

	it("takes no body from its caller", async () => {
		for (const body of [{}, { requests: [{ deleteSheet: { sheetId: 0 } }] }, { requests: [] }]) {
			await refused({ ...addTab({ title: "t" }), body });
		}
	});

	it("takes no query, and no method but POST", async () => {
		await refused({ ...addTab({ title: "t" }), query: new URLSearchParams({ fields: "*" }) });
		await refused({ ...addTab({ title: "t" }), query: new URLSearchParams({ includeSpreadsheetInResponse: "true" }) });
		await refused({ ...addTab({ title: "t" }), method: "GET" });
		await refused({ ...addTab({ title: "t" }), method: "PUT" });
	});

	it.each<[string, unknown]>([
		["no title", {}],
		["an empty title", { title: "" }],
		["a title that isn't text", { title: { toString: () => "t" } }],
		["a title with a line break", { title: "a\nb" }],
		["a title over 100 characters", { title: "x".repeat(101) }],
		["a negative index", { title: "t", index: -1 }],
		["a fractional index", { title: "t", index: 1.5 }],
		["an index that isn't a number", { title: "t", index: "0" }],
		["no rows", { title: "t", rows: 0 }],
		["rows that aren't a number", { title: "t", rows: { valueOf: () => 5 } }],
		["no columns", { title: "t", columns: 0 }],
		["columns that aren't finite", { title: "t", columns: Number.POSITIVE_INFINITY }],
		["nothing at all", undefined],
		["a list", [{ title: "t" }]],
	])("refuses a tab with %s", async (_, tab) => {
		await refused(addTab(tab as NewTab));
	});

	it("knows a tab title", () => {
		for (const title of ["Sheet2", "Q1 'plan'", "a/b?c#d", "values:batchUpdate", "x".repeat(100)]) {
			expect(isTabTitle(title), title).toBe(true);
		}
		for (const title of ["", "a\tb", "x".repeat(101)]) expect(isTabTitle(title), title).toBe(false);
	});

	it("can't be reached through an id", async () => {
		for (const id of [`${ID}/values`, `${ID}:batchUpdate`, "..", `${ID}?x=y`]) {
			await refused({ method: "POST", endpoint: { kind: "addTab", spreadsheetId: id, tab: { title: "t" } } });
		}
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
		// Sheets' own spellings only: Docs, Slides and Forms have a `:batchUpdate` of their own, in their own guards.
		const needles = ["sheets.googleapis.com", "v4/spreadsheets", "/values/", "/values:", "values:batch"];
		// A Sheets custom method on a spreadsheet, a range or a tab, however the path before it is built.
		const shapes = [/spreadsheets[^\s"'`]*:batchupdate/, /values[^\s"'`]*:(append|clear)/, /sheets\/[^\s"'`]*:copyto/];
		for (const [path, text] of others) {
			const lower = text.toLowerCase();
			for (const needle of needles) expect(lower, `${path} contains ${needle}`).not.toContain(needle);
			for (const shape of shapes) expect(lower, `${path} matches ${shape}`).not.toMatch(shape);
		}
	});

	it("would catch a Sheets path spelled in another file", () => {
		const shapes = [/spreadsheets[^\s"'`]*:batchupdate/, /values[^\s"'`]*:(append|clear)/, /sheets\/[^\s"'`]*:copyto/];
		const spelled = (text: string) => shapes.some((shape) => shape.test(text.toLowerCase()));
		const hole = [String.fromCharCode(36), "{id}"].join("");
		expect(spelled(`/spreadsheets/${hole}:batchUpdate`)).toBe(true);
		expect(spelled(`/values/${hole}:append`)).toBe(true);
		expect(spelled(`/values/${hole}:clear`)).toBe(true);
		expect(spelled(`/sheets/${hole}:copyTo`)).toBe(true);
		// Another API's own batch update is not a Sheets path.
		expect(spelled(`/v1/documents/${hole}:batchUpdate`)).toBe(false);
		expect(spelled(`/v1/presentations/${hole}:batchUpdate`)).toBe(false);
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
	});

	// The spreadsheet-level batch update: reachable in one place, with one body, which the guard writes.
	it("spells the spreadsheet-level batch update only to add a tab, with a body it builds itself", () => {
		const api = (sources[API_SRC] ?? "").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
		// Set the values batch update aside; what is left is the spreadsheet-level one.
		const rest = api.replaceAll("values:batchUpdate", "").replaceAll("valuesBatchUpdate", "");
		const lines = rest.split("\n").filter((line) => /batchupdate/i.test(line));
		// The two lines as the source spells them: a backtick, and a template's placeholder.
		const tick = String.fromCharCode(96);
		const dollar = String.fromCharCode(36);
		const hole = (name: string) => [dollar, "{", name, "}"].join("");
		expect(lines.map((line) => line.trim())).toEqual([
			["addTab: new RegExp(", tick, "^/v4/spreadsheets/", hole("ID"), ":batchUpdate", dollar, tick, "),"].join(""),
			['if (endpoint.kind === "addTab") return ', tick, hole("spreadsheet"), ":batchUpdate", tick, ";"].join(""),
		]);
		// One body for it, written out once: a single addSheet with properties built field by field.
		expect(api.match(/requests/g)).toHaveLength(1);
		expect(api.match(/addSheet/g)).toHaveLength(1);
		expect(api).toContain("return { requests: [{ addSheet: { properties } }] };");
		expect(api).toContain("body = addTabBody(endpoint.tab);");
		expect(api.match(/addTabBody\(/g)).toHaveLength(2);
		// A caller's body goes out only after assertBody, and never for addTab.
		expect(api.match(/body = request\.body;/g)).toHaveLength(1);
		expect(api).toContain("assertBody(endpoint, request.body);\n\t\tbody = request.body;");
		expect(api.match(/init\.body = /g)).toHaveLength(1);
		// And it names no other kind of request.
		for (const needle of [
			"deleteSheet",
			"duplicateSheet",
			"updateSheetProperties",
			"updateSpreadsheetProperties",
			"updateCells",
			"appendCells",
			"repeatCell",
			"deleteDimension",
			"insertDimension",
			"deleteRange",
			"addNamedRange",
			"deleteNamedRange",
			"addProtectedRange",
			"addConditionalFormatRule",
			"findReplace",
			"pasteData",
			"copyPaste",
			"cutPaste",
			"mergeCells",
			"includeSpreadsheetInResponse",
		]) {
			expect(api, needle).not.toContain(needle);
		}
	});
});
