/// <reference types="vite/client" />
// The Forms guard (src/forms-api.ts): the one function every Forms request
// goes through. These tests hold three lines: a caller-supplied id can't reach
// another endpoint, the watches collection (Pub/Sub pushes) can't be reached at
// all, and no other source file talks to Forms.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createForm, setPublishState } from "../src/forms.js";
import {
	BATCH_MAX_REQUESTS,
	BATCH_REQUEST_KINDS,
	BODY_MAX_BYTES,
	buildFormsRequest,
	type FormsEndpoint,
	FormsGuardError,
	type FormsMethod,
	type FormsRequest,
	formsFetch,
	formsPublishCapability,
	formsPublishCapabilityForTests,
	isFormId,
	isFormsPublishCapability,
	isResponseId,
} from "../src/forms-api.js";
import { GOOGLE_CLIENT, resetKv, staysOff, switchOn, testEnv } from "./helpers.js";

// GMX-20 review: a request that publishes is built only with the publish capability. The guard's own tests
// below carry one, so each still fails for the reason it names.
const ON = formsPublishCapabilityForTests();

const ROOT = "https://forms.googleapis.com/v1/forms";
const FORM: FormsEndpoint = { kind: "form", formId: "form-1" };
const BATCH: FormsEndpoint = { kind: "batchUpdate", formId: "form-1" };
const PUBLISH: FormsEndpoint = { kind: "publishSettings", formId: "form-1" };
const DELETE_FIRST = { deleteItem: { location: { index: 0 } } };
const PUBLISH_BODY = {
	publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } },
	updateMask: "publishState",
};

afterEach(() => {
	vi.restoreAllMocks();
});

/** Asserts the request is refused and that fetch never runs. */
async function refused(request: FormsRequest) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildFormsRequest("token", request)).toThrow(FormsGuardError);
	await expect(formsFetch("token", request)).rejects.toThrow("gmux Forms code refused");
	expect(fetchSpy).not.toHaveBeenCalled();
}

describe("the paths it builds", () => {
	it.each<[FormsRequest, string]>([
		[
			{
				method: "POST",
				endpoint: { kind: "forms" },
				query: new URLSearchParams({ unpublished: "true" }),
				body: { info: { title: "Survey", documentTitle: "Survey file" } },
			},
			`${ROOT}?unpublished=true`,
		],
		[{ method: "GET", endpoint: FORM }, `${ROOT}/form-1`],
		[{ method: "POST", endpoint: BATCH, body: { requests: [DELETE_FIRST] } }, `${ROOT}/form-1:batchUpdate`],
		[{ method: "POST", endpoint: PUBLISH, body: PUBLISH_BODY, publish: ON }, `${ROOT}/form-1:setPublishSettings`],
		[
			{
				method: "GET",
				endpoint: { kind: "responses", formId: "form-1" },
				query: new URLSearchParams({ pageSize: "10", pageToken: "t", filter: "timestamp > 2026-01-01T00:00:00Z" }),
			},
			`${ROOT}/form-1/responses?pageSize=10&pageToken=t&filter=timestamp+%3E+2026-01-01T00%3A00%3A00Z`,
		],
		[
			{ method: "GET", endpoint: { kind: "response", formId: "form-1", responseId: "ACYDBNi-abc_1" } },
			`${ROOT}/form-1/responses/ACYDBNi-abc_1`,
		],
	])("builds %j", async (request, expected) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await formsFetch("ya29.token", request);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe(request.method);
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
		expect((init as RequestInit).body).toBe(request.body ? JSON.stringify(request.body) : undefined);
	});

	it("keeps a response id with reserved characters as one encoded segment", () => {
		const { url } = buildFormsRequest("token", {
			method: "GET",
			endpoint: { kind: "response", formId: "form-1", responseId: "a b&c=d+e".replace(" ", "~") },
		});
		expect(url.pathname).toBe("/v1/forms/form-1/responses/a~b%26c%3Dd%2Be");
		expect(url.search).toBe("");
	});
});

describe("ids that would reach another endpoint", () => {
	// Each of these, spliced into a path unencoded, would name the watches
	// collection, a custom method, another form's responses, another API or
	// another host.
	const HOSTILE = [
		"",
		".",
		"..",
		"form-1/watches",
		"form-1/responses",
		"form-1:batchUpdate",
		"form-1:setPublishSettings",
		"../../v1/forms/other",
		"../../../drive/v3/files",
		"form-1?unpublished=false",
		"form-1#x",
		"form-1%2Fwatches",
		"form-1%252Fwatches",
		"form-1\\watches",
		"form 1",
		"form\n1",
		"form\u00001",
		"café",
		"//evil.example.com/x",
		"x".repeat(501),
	];

	it.each(HOSTILE)("refuses %j as a form id", async (id) => {
		expect(isFormId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "form", formId: id } });
		await refused({ method: "GET", endpoint: { kind: "responses", formId: id } });
		await refused({
			method: "POST",
			endpoint: { kind: "batchUpdate", formId: id },
			body: { requests: [DELETE_FIRST] },
		});
		await refused({
			method: "POST",
			endpoint: { kind: "publishSettings", formId: id },
			body: PUBLISH_BODY,
			publish: ON,
		});
	});

	it.each(HOSTILE)("refuses %j as a response id", async (id) => {
		expect(isResponseId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "response", formId: "form-1", responseId: id } });
	});

	it("refuses a Drive endpoint word and a non-string in an id's place", async () => {
		for (const id of ["watch", "permissions", "export"]) expect(isFormId(id), id).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "form", formId: 7 as unknown as string } });
		await refused({
			method: "GET",
			endpoint: { kind: "response", formId: "form-1", responseId: ["a"] as unknown as string },
		});
	});

	it("accepts the ids Google writes", () => {
		for (const id of ["1FAIpQLSc_abc-DEF123", "1a2b3c"]) expect(isFormId(id), id).toBe(true);
		for (const id of ["ACYDBNi-abc_1", "2_ABaOnud..x~y"]) expect(isResponseId(id), id).toBe(true);
	});
});

describe("methods and endpoints", () => {
	const NOT_ALLOWED: [string, FormsEndpoint][] = [
		["GET", { kind: "forms" }],
		["POST", FORM],
		["PATCH", FORM],
		["PUT", FORM],
		["DELETE", FORM],
		["GET", BATCH],
		["GET", PUBLISH],
		["POST", { kind: "responses", formId: "form-1" }],
		["DELETE", { kind: "response", formId: "form-1", responseId: "r1" }],
		["POST", { kind: "response", formId: "form-1", responseId: "r1" }],
	];

	it.each(NOT_ALLOWED)("refuses %s on %j", async (method, endpoint) => {
		await refused({ method: method as FormsMethod, endpoint, body: { requests: [DELETE_FIRST] } });
		await refused({ method: method as FormsMethod, endpoint });
	});

	it.each(["watches", "watch", "renew", "constructor", "__proto__", "toString"])(
		"has no endpoint kind %j",
		async (kind) => {
			for (const method of ["GET", "POST"] as const) {
				await refused({ method, endpoint: { kind, formId: "form-1" } as unknown as FormsEndpoint });
				await refused({
					method,
					endpoint: { kind, formId: "form-1", watchId: "w1" } as unknown as FormsEndpoint,
					body: { watch: { target: { topic: { topicName: "projects/p/topics/t" } }, eventType: "RESPONSES" } },
				});
			}
		},
	);

	it("refuses a missing endpoint", async () => {
		await refused({ method: "GET", endpoint: undefined as unknown as FormsEndpoint });
	});
});

describe("query parameters", () => {
	it.each<[FormsEndpoint, FormsMethod, Record<string, unknown> | undefined, string]>([
		[FORM, "GET", undefined, "fields"],
		[FORM, "GET", undefined, "unpublished"],
		[BATCH, "POST", { requests: [DELETE_FIRST] }, "unpublished"],
		[PUBLISH, "POST", PUBLISH_BODY, "pageToken"],
		[{ kind: "responses", formId: "form-1" }, "GET", undefined, "unpublished"],
		[{ kind: "responses", formId: "form-1" }, "GET", undefined, "alt"],
		[{ kind: "response", formId: "form-1", responseId: "r1" }, "GET", undefined, "pageSize"],
		[{ kind: "forms" }, "POST", { info: { title: "x" } }, "pageSize"],
		[{ kind: "forms" }, "POST", { info: { title: "x" } }, "key"],
	])("refuses %j %s with ?%s (body %j)", async (endpoint, method, body, name) => {
		await refused({ method, endpoint, body, query: new URLSearchParams({ [name]: "1" }) });
	});

	const RESPONSES: FormsEndpoint = { kind: "responses", formId: "form-1" };

	it.each([
		"pageSize=0",
		"pageSize=-1",
		"pageSize=5001",
		"pageSize=10.5",
		"pageSize=ten",
		"pageSize=",
		"pageSize=10&pageSize=5000",
		"pageToken=",
		"pageToken=a%20b",
		"pageToken=a%0Ab",
		`pageToken=${"t".repeat(4001)}`,
		"pageToken=a&pageToken=b",
		"filter=",
		"filter=timestamp+%3C+2026-01-01T00%3A00%3A00Z",
		"filter=timestamp+%3E+2026-01-01T00%3A00%3A00%2B01%3A00",
		"filter=timestamp+%3E+2026-01-01T00%3A00%3A00Z+OR+true",
		"filter=timestamp+%3E+2026-01-01T00%3A00%3A00Z&filter=timestamp+%3E%3D+2020-01-01T00%3A00%3A00Z",
	])("refuses the responses query %s", async (query) => {
		await refused({ method: "GET", endpoint: RESPONSES, query: new URLSearchParams(query) });
	});

	it("takes the responses query values Google documents", () => {
		for (const query of [
			"pageSize=1",
			"pageSize=5000",
			"pageToken=EhAK-abc_123%3D%3D",
			"filter=timestamp+%3E%3D+2026-01-01T00%3A00%3A00.5Z",
			"pageSize=10&pageToken=t&filter=timestamp+%3E+2026-01-01T00%3A00%3A00Z",
		]) {
			const { url } = buildFormsRequest("t", { method: "GET", endpoint: RESPONSES, query: new URLSearchParams(query) });
			expect(url.search, query).toBe(`?${query}`);
		}
	});

	it("takes `unpublished` once, as true or false", async () => {
		const create = {
			method: "POST",
			endpoint: { kind: "forms" },
			body: { info: { title: "x" } },
			publish: ON,
		} as const;
		await refused({ ...create, query: new URLSearchParams({ unpublished: "maybe" }) });
		await refused({ ...create, query: new URLSearchParams("unpublished=true&unpublished=false") });
		for (const value of ["true", "false"]) {
			const { url } = buildFormsRequest("t", { ...create, query: new URLSearchParams({ unpublished: value }) });
			expect(url.search).toBe(`?unpublished=${value}`);
		}
	});
});

describe("bodies", () => {
	const create = (body: unknown): FormsRequest => ({
		method: "POST",
		endpoint: { kind: "forms" },
		query: new URLSearchParams({ unpublished: "true" }),
		body: body as Record<string, unknown>,
	});
	const batch = (body: unknown): FormsRequest => ({
		method: "POST",
		endpoint: BATCH,
		body: body as Record<string, unknown>,
	});
	const publish = (body: unknown): FormsRequest => ({
		method: "POST",
		endpoint: PUBLISH,
		body: body as Record<string, unknown>,
		publish: ON,
	});

	it.each([
		undefined,
		[],
		{},
		{ info: {} },
		{ info: { title: "" } },
		{ info: { title: 5 } },
		{ info: { title: "x", description: "y" } },
		{ info: { title: "x", documentTitle: 5 } },
		{ info: { title: "x" }, items: [] },
		{ info: { title: "x" }, settings: { quizSettings: { isQuiz: true } } },
		{ info: { title: "x" }, publishSettings: { publishState: { isPublished: true } } },
	])("refuses a create carrying %j", async (body) => {
		await refused(create(body));
	});

	it("accepts each documented batch request kind, alone", () => {
		for (const kind of BATCH_REQUEST_KINDS) {
			expect(() => buildFormsRequest("t", batch({ requests: [{ [kind]: {} }] }))).not.toThrow();
		}
		expect([...BATCH_REQUEST_KINDS].sort()).toEqual(
			["createItem", "deleteItem", "moveItem", "updateFormInfo", "updateItem", "updateSettings"].sort(),
		);
	});

	it.each([
		undefined,
		{},
		{ requests: [] },
		{ requests: "deleteItem" },
		{ requests: [{}] },
		{ requests: [{ createWatch: {} }] },
		{ requests: [{ setPublishSettings: {} }] },
		{ requests: [{ deleteItem: {}, createItem: {} }] },
		{ requests: [{ deleteItem: null }] },
		{ requests: [{ deleteItem: [] }] },
		{ requests: ["deleteItem"] },
		{ requests: [null] },
		{ requests: [DELETE_FIRST, { __proto__: null, toString: {} }] },
		{ requests: Array.from({ length: BATCH_MAX_REQUESTS + 1 }, () => DELETE_FIRST) },
		{ requests: [DELETE_FIRST], includeFormInResponse: "yes" },
		{ requests: [DELETE_FIRST], writeControl: {} },
		{ requests: [DELETE_FIRST], writeControl: { requiredRevisionId: "" } },
		{ requests: [DELETE_FIRST], writeControl: { requiredRevisionId: 3 } },
		{ requests: [DELETE_FIRST], writeControl: { requiredRevisionId: "a", targetRevisionId: "b" } },
		{ requests: [DELETE_FIRST], writeControl: { anyRevisionId: "a" } },
		{ requests: [DELETE_FIRST], watch: {} },
	])("refuses a batch update carrying %j", async (body) => {
		await refused(batch(body));
	});

	it("allows a full batch, with either write control", () => {
		const requests = Array.from({ length: BATCH_MAX_REQUESTS }, () => DELETE_FIRST);
		for (const writeControl of [{ requiredRevisionId: "0000002a" }, { targetRevisionId: "0000002a" }]) {
			const { init } = buildFormsRequest("t", batch({ requests, includeFormInResponse: true, writeControl }));
			expect(JSON.parse(init.body as string)).toEqual({ requests, includeFormInResponse: true, writeControl });
			expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
		}
	});

	it("refuses a body over the size limit, measured in bytes", async () => {
		const item = (title: string) => ({ createItem: { item: { title, textItem: {} }, location: { index: 0 } } });
		expect(() => buildFormsRequest("t", batch({ requests: [item("x".repeat(BODY_MAX_BYTES - 200))] }))).not.toThrow();
		await refused(batch({ requests: [item("x".repeat(BODY_MAX_BYTES))] }));
		// Half as many characters, but two bytes each.
		await refused(batch({ requests: [item("é".repeat(BODY_MAX_BYTES / 2))] }));
	});

	it.each([
		undefined,
		{},
		{ publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } } },
		{ ...PUBLISH_BODY, updateMask: "*" },
		{ publishSettings: { publishState: { isPublished: true } }, updateMask: "publishState" },
		{
			publishSettings: { publishState: { isPublished: "true", isAcceptingResponses: true } },
			updateMask: "publishState",
		},
		{ publishSettings: {}, updateMask: "publishState" },
		{
			publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true, notify: true } },
			updateMask: "publishState",
		},
		{
			publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true }, responders: ["anyone"] },
			updateMask: "publishState",
		},
		{ ...PUBLISH_BODY, sendNotificationEmail: true },
	])("refuses a publish-settings call carrying %j", async (body) => {
		await refused(publish(body));
	});

	it("refuses a body on a GET", async () => {
		await refused({ method: "GET", endpoint: FORM, body: {} });
		await refused({ method: "GET", endpoint: { kind: "responses", formId: "form-1" }, body: { requests: [] } });
	});
});

// GMX-20 review: publishing is minted like the other sensitive capabilities. Only an object src/forms-api.ts
// made opens it, it is made only for an account whose own "Forms: publish" key says on, the two functions that
// publish take it as a required argument and check it before anything else, and the guard refuses to build
// either publishing request without it.
describe("the publish capability", () => {
	const WORK = "work@example.com";
	const CREATE: FormsRequest = { method: "POST", endpoint: { kind: "forms" }, body: { info: { title: "x" } } };
	const SETTINGS: FormsRequest = { method: "POST", endpoint: PUBLISH, body: PUBLISH_BODY };
	const published = new URLSearchParams({ unpublished: "false" });
	// Everything that isn't a capability this file made: `true` above all, and objects made to look like one.
	const NOT_A_CAPABILITY: unknown[] = [
		undefined,
		null,
		true,
		1,
		"forms-publish",
		{},
		{ capability: "forms-publish" },
		Object.freeze({ capability: "forms-publish" }),
		{ ...ON },
		Object.create(ON),
		[ON],
	];

	afterEach(async () => {
		await resetKv();
	});

	it("is handed out for the account whose owner switched publishing on, and for nothing else", async () => {
		expect(await formsPublishCapability(testEnv, WORK)).toBeNull();
		await switchOn(WORK, "forms-publish");
		expect(isFormsPublishCapability(await formsPublishCapability(testEnv, WORK))).toBe(true);
		expect(await formsPublishCapability(testEnv, "home@example.com")).toBeNull();
		expect(
			await staysOff(WORK, "forms-publish", async () => (await formsPublishCapability(testEnv, WORK)) !== null),
		).toEqual([]);
	});

	it.each(NOT_A_CAPABILITY)("%j is not one: no publishing request is built with it", async (value) => {
		expect(isFormsPublishCapability(value)).toBe(false);
		const publish = value as FormsRequest["publish"];
		await refused({ ...SETTINGS, publish });
		await refused({ ...CREATE, query: published, publish });
		// A create that doesn't say `unpublished=true` could come back published, so it needs the capability too.
		await refused({ ...CREATE, publish });
		// An unpublished create needs none.
		expect(() =>
			buildFormsRequest("t", { ...CREATE, query: new URLSearchParams({ unpublished: "true" }), publish }),
		).not.toThrow();
	});

	it.each(NOT_A_CAPABILITY)(
		"%j opens neither layer function: switched off, with no token refresh and no request",
		async (value) => {
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			const capability = value as null;
			expect(await createForm(testEnv, GOOGLE_CLIENT, WORK, { title: "Survey", publish: true }, capability)).toEqual({
				switchedOff: "forms-publish",
			});
			expect(
				await setPublishState(
					testEnv,
					GOOGLE_CLIENT,
					WORK,
					"form-1",
					{ isPublished: true, isAcceptingResponses: true },
					capability,
				),
			).toEqual({ switchedOff: "forms-publish" });
			// Unpublishing is behind it as well: it is the same request.
			expect(
				await setPublishState(
					testEnv,
					GOOGLE_CLIENT,
					WORK,
					"form-1",
					{ isPublished: false, isAcceptingResponses: false },
					capability,
				),
			).toEqual({ switchedOff: "forms-publish" });
			expect(fetchSpy).not.toHaveBeenCalled();
		},
	);
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("the source", () => {
	const API_SRC = "../src/forms-api.ts";
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		expect(Object.keys(sources)).toContain(API_SRC);
		expect(Object.keys(sources)).toContain("../src/forms.ts");
		expect(Object.keys(sources)).toContain("../src/forms-tools.ts");
	});

	it("spells no Forms API host or path outside src/forms-api.ts", () => {
		// Specific to the Forms API: the links gmux shows people are on docs.google.com/forms, which is neither.
		const needles = ["forms.googleapis.com", "googleapis.com/v1/forms", "/v1/forms", ":setpublishsettings"];
		for (const [path, text] of others) {
			for (const needle of needles) expect(text.toLowerCase(), `${path} contains ${needle}`).not.toContain(needle);
		}
	});

	it("calls fetch on Forms in one place only", () => {
		const api = sources[API_SRC] ?? "";
		expect(api.match(/\bfetch\(/g)).toHaveLength(1);
		for (const path of ["../src/forms.ts", "../src/forms-tools.ts"]) {
			expect(sources[path], path).not.toMatch(/\bfetch\(/);
		}
	});

	it("mints the publish capability in one place, reads its own switch there, and hands it to two calls", () => {
		const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
		const api = strip(sources[API_SRC] ?? "");
		expect(api.match(/\bmint\(/g)).toHaveLength(3); // its definition, the real one and the test-only one
		expect(api.match(/MINTED\.add\(/g)).toHaveLength(1);
		expect(api).toMatch(/return \(await isSwitchedOn\(env\.GMUX_KV, account, "forms-publish"\)\) \? mint\(\) : null;/);
		expect(api.match(/isSwitchedOn\(/g)).toHaveLength(1);
		for (const [path, text] of Object.entries(sources)) {
			const code = strip(text);
			expect(code, path).not.toMatch(path === API_SRC ? /\0never/ : /formsPublishCapabilityForTests/);
			// The real one is called from the Forms tools alone: once for a create asked to publish, once for the publish tool.
			expect(code.match(/\bformsPublishCapability\(/g) ?? [], path).toHaveLength(
				path === API_SRC ? 1 : path === "../src/forms-tools.ts" ? 2 : 0,
			);
			// Nothing reads the switch itself any more.
			if (path.includes("forms") && path !== API_SRC) expect(code, path).not.toMatch(/isSwitchedOn|readSwitches/);
		}
		const tools = strip(sources["../src/forms-tools.ts"] ?? "");
		expect(tools).toMatch(/args\.publish \? await formsPublishCapability\(env, email\) : null,/);
		expect(tools).toMatch(/asked,\s+await formsPublishCapability\(env, email\),/);
		// Each layer function checks what it was handed before anything else.
		const layer = strip(sources["../src/forms.ts"] ?? "");
		expect(layer).toMatch(
			/capability: FormsPublishCapability \| null,\s*\): Promise<CreatedForm \| Refusal \| Unsettled \| SwitchedOff> \{\s+if \(form\.publish && !isFormsPublishCapability\(capability\)\) return \{ switchedOff: "forms-publish" \};/,
		);
		expect(layer).toMatch(
			/capability: FormsPublishCapability \| null,\s*\): Promise<PublishChange \| Refusal \| Unsettled \| SwitchedOff> \{\s+if \(!isFormsPublishCapability\(capability\)\) return \{ switchedOff: "forms-publish" \};/,
		);
	});

	it("names no watch endpoint in the guard's code", () => {
		const api = (sources[API_SRC] ?? "").replace(/\/\/.*$/gm, "");
		for (const needle of ["watch", "renew", "pubsub", "topic"]) expect(api.toLowerCase(), needle).not.toContain(needle);
		expect(sources[API_SRC]).toContain('const ORIGIN = "https://forms.googleapis.com";');
	});
});
