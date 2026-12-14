/// <reference types="vite/client" />
// The People API guard (src/people-api.ts): the one function every Contacts
// request goes through. These tests hold three lines: a caller-supplied
// contact or group name can't reach another endpoint, each endpoint answers
// only to its own method and query parameters, and no other source file talks
// to the People API.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildPeopleRequest,
	contactIdOf,
	groupIdOf,
	isContactId,
	isGroupId,
	type PeopleEndpoint,
	PeopleGuardError,
	type PeopleMethod,
	type PeopleRequest,
	peopleFetch,
} from "../src/people-api.js";

const ROOT = "https://people.googleapis.com/v1";
const PERSON: PeopleEndpoint = { kind: "person", contactId: "c1" };
const GROUP: PeopleEndpoint = { kind: "contactGroup", groupId: "g1" };
const q = (init: Record<string, string>) => new URLSearchParams(init);

afterEach(() => {
	vi.restoreAllMocks();
});

/** Asserts the request is refused and that fetch never runs. */
async function refused(request: PeopleRequest) {
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	expect(() => buildPeopleRequest("token", request)).toThrow(PeopleGuardError);
	await expect(peopleFetch("token", request)).rejects.toThrow("gmux Contacts code refused");
	expect(fetchSpy).not.toHaveBeenCalled();
}

describe("the paths it builds", () => {
	it.each<[PeopleRequest, string]>([
		[
			{ method: "GET", endpoint: { kind: "searchContacts" }, query: q({ query: "sam", readMask: "names" }) },
			`${ROOT}/people:searchContacts?query=sam&readMask=names`,
		],
		[
			{ method: "GET", endpoint: { kind: "searchOtherContacts" }, query: q({ query: "", pageSize: "1" }) },
			`${ROOT}/otherContacts:search?query=&pageSize=1`,
		],
		[
			{ method: "GET", endpoint: { kind: "connections" }, query: q({ personFields: "names", pageSize: "50" }) },
			`${ROOT}/people/me/connections?personFields=names&pageSize=50`,
		],
		[
			{
				method: "GET",
				endpoint: { kind: "batchGet" },
				query: new URLSearchParams([
					["personFields", "names"],
					["resourceNames", "people/c1"],
					["resourceNames", "people/c2"],
				]),
			},
			`${ROOT}/people:batchGet?personFields=names&resourceNames=people%2Fc1&resourceNames=people%2Fc2`,
		],
		[{ method: "GET", endpoint: PERSON, query: q({ personFields: "names" }) }, `${ROOT}/people/c1?personFields=names`],
		[
			{ method: "POST", endpoint: { kind: "createContact" }, query: q({ personFields: "names" }), body: { names: [] } },
			`${ROOT}/people:createContact?personFields=names`,
		],
		[
			{
				method: "PATCH",
				endpoint: { kind: "updateContact", contactId: "c1" },
				query: q({ updatePersonFields: "names", personFields: "names" }),
				body: { etag: "e" },
			},
			`${ROOT}/people/c1:updateContact?updatePersonFields=names&personFields=names`,
		],
		[{ method: "DELETE", endpoint: { kind: "deleteContact", contactId: "c1" } }, `${ROOT}/people/c1:deleteContact`],
		[
			{ method: "PATCH", endpoint: { kind: "updateContactPhoto", contactId: "c1" }, body: { photoBytes: "aGk=" } },
			`${ROOT}/people/c1:updateContactPhoto`,
		],
		[
			{ method: "DELETE", endpoint: { kind: "deleteContactPhoto", contactId: "c1" } },
			`${ROOT}/people/c1:deleteContactPhoto`,
		],
		[
			{ method: "POST", endpoint: { kind: "batchCreateContacts" }, body: { contacts: [] } },
			`${ROOT}/people:batchCreateContacts`,
		],
		[
			{ method: "POST", endpoint: { kind: "batchUpdateContacts" }, body: { contacts: {} } },
			`${ROOT}/people:batchUpdateContacts`,
		],
		[
			{ method: "POST", endpoint: { kind: "batchDeleteContacts" }, body: { resourceNames: [] } },
			`${ROOT}/people:batchDeleteContacts`,
		],
		[
			{ method: "GET", endpoint: { kind: "contactGroups" }, query: q({ pageSize: "100" }) },
			`${ROOT}/contactGroups?pageSize=100`,
		],
		[
			{ method: "POST", endpoint: { kind: "contactGroups" }, body: { contactGroup: { name: "x" } } },
			`${ROOT}/contactGroups`,
		],
		[{ method: "GET", endpoint: GROUP, query: q({ maxMembers: "10" }) }, `${ROOT}/contactGroups/g1?maxMembers=10`],
		[{ method: "PUT", endpoint: GROUP, body: { contactGroup: { name: "x" } } }, `${ROOT}/contactGroups/g1`],
		[
			{ method: "DELETE", endpoint: GROUP, query: q({ deleteContacts: "false" }) },
			`${ROOT}/contactGroups/g1?deleteContacts=false`,
		],
		[
			{ method: "POST", endpoint: { kind: "groupMembers", groupId: "g1" }, body: { resourceNamesToAdd: [] } },
			`${ROOT}/contactGroups/g1/members:modify`,
		],
	])("builds %j", async (request, expected) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await peopleFetch("ya29.token", request);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(expected);
		expect((init as RequestInit).method).toBe(request.method);
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
		expect((init as RequestInit).body).toBe(request.body ? JSON.stringify(request.body) : undefined);
	});
});

describe("names that would reach another endpoint", () => {
	// Each of these, spliced into a path, would name the account's own profile,
	// another verb on a contact, another contact, another collection or another host.
	const HOSTILE = [
		"",
		".",
		"..",
		"me",
		"c1:deleteContact",
		"c1:updateContact",
		"c1/../c2",
		"c1/connections",
		"me/connections",
		"../contactGroups/g1",
		"c1?personFields=names",
		"c1#x",
		"c1%2F..",
		"c1%3AdeleteContact",
		"c1\\x",
		"c1 ",
		"c1\n",
		"c1\u0000",
		"//evil.example.com/x",
		`c${"1".repeat(41)}`,
	];

	it.each([...HOSTILE, "people/c1", "otherContacts/c1", "C1", "c", "123", "cabc", "g1"])(
		"refuses %j as a contact id",
		async (id) => {
			expect(isContactId(id)).toBe(false);
			await refused({ method: "GET", endpoint: { kind: "person", contactId: id } });
			await refused({ method: "PATCH", endpoint: { kind: "updateContact", contactId: id }, body: { etag: "e" } });
			await refused({ method: "DELETE", endpoint: { kind: "deleteContact", contactId: id } });
			await refused({ method: "DELETE", endpoint: { kind: "deleteContactPhoto", contactId: id } });
			await refused({
				method: "GET",
				endpoint: { kind: "batchGet" },
				query: new URLSearchParams([["resourceNames", `people/${id}`]]),
			});
		},
	);

	it.each([
		...HOSTILE.filter((id) => !/^\w+$/.test(id)),
		"x".repeat(101),
		"g1/members:modify",
		"g1:batchGet",
		"contactGroups/g1",
		"café",
	])("refuses %j as a contact group id", async (id) => {
		expect(isGroupId(id)).toBe(false);
		await refused({ method: "GET", endpoint: { kind: "contactGroup", groupId: id } });
		await refused({ method: "DELETE", endpoint: { kind: "contactGroup", groupId: id } });
		await refused({ method: "POST", endpoint: { kind: "groupMembers", groupId: id }, body: {} });
	});

	it("accepts the ids Google writes, bare or as resource names", () => {
		for (const id of ["c1", "c7571434540298318421"]) {
			expect(isContactId(id), id).toBe(true);
			expect(contactIdOf(id)).toBe(id);
			expect(contactIdOf(`people/${id}`)).toBe(id);
		}
		for (const id of ["myContacts", "starred", "1a2b3c4d5e6f7a8b"]) {
			expect(isGroupId(id), id).toBe(true);
			expect(groupIdOf(id)).toBe(id);
			expect(groupIdOf(`contactGroups/${id}`)).toBe(id);
		}
		for (const name of ["people/me", "people/people/c1", "otherContacts/c1", "contactGroups/g1", "people/"]) {
			expect(contactIdOf(name), name).toBeUndefined();
		}
		for (const name of ["contactGroups/", "contactGroups/a/b", "people/c1", "contactGroups/contactGroups/g1"]) {
			expect(groupIdOf(name), name).toBeUndefined();
		}
	});

	it("refuses a batch read that names anything but saved contacts", async () => {
		for (const name of ["people/me", "otherContacts/c1", "contactGroups/g1", "me"]) {
			await refused({
				method: "GET",
				endpoint: { kind: "batchGet" },
				query: new URLSearchParams([["resourceNames", name]]),
			});
		}
	});
});

describe("endpoints", () => {
	it("refuses a kind it doesn't know, and one that only looks inherited", async () => {
		for (const kind of ["directory", "people", "me", "__proto__", "constructor", "toString", "otherContacts"]) {
			await refused({ method: "GET", endpoint: { kind } as unknown as PeopleEndpoint });
		}
	});

	it("refuses an endpoint whose kind and id don't belong together", async () => {
		await refused({
			method: "GET",
			endpoint: { kind: "searchContacts", contactId: "c1" } as unknown as PeopleEndpoint,
		});
		await refused({
			method: "DELETE",
			endpoint: { kind: "deleteContact", groupId: "g1" } as unknown as PeopleEndpoint,
		});
		await refused({ method: "GET", endpoint: { kind: "contactGroup", contactId: "c1" } as unknown as PeopleEndpoint });
		await refused({ method: "GET", endpoint: { kind: "person" } as unknown as PeopleEndpoint });
		await refused({ method: "GET", endpoint: { kind: "person", contactId: 1 } as unknown as PeopleEndpoint });
	});

	const NOT_ALLOWED: [PeopleMethod | "HEAD", PeopleEndpoint][] = [
		["POST", { kind: "searchContacts" }],
		["DELETE", { kind: "searchContacts" }],
		["POST", { kind: "searchOtherContacts" }],
		["POST", { kind: "connections" }],
		["DELETE", { kind: "connections" }],
		["POST", { kind: "batchGet" }],
		["GET", { kind: "createContact" }],
		["GET", { kind: "batchDeleteContacts" }],
		["DELETE", { kind: "batchDeleteContacts" }],
		// One contact's own path answers to GET only: every write is a colon verb.
		["DELETE", PERSON],
		["PATCH", PERSON],
		["PUT", PERSON],
		["POST", PERSON],
		["GET", { kind: "deleteContact", contactId: "c1" }],
		["POST", { kind: "deleteContact", contactId: "c1" }],
		["DELETE", { kind: "updateContact", contactId: "c1" }],
		["POST", { kind: "updateContact", contactId: "c1" }],
		["DELETE", { kind: "updateContactPhoto", contactId: "c1" }],
		["PATCH", { kind: "deleteContactPhoto", contactId: "c1" }],
		["DELETE", { kind: "contactGroups" }],
		["PUT", { kind: "contactGroups" }],
		["PATCH", GROUP],
		["POST", GROUP],
		["GET", { kind: "groupMembers", groupId: "g1" }],
		["DELETE", { kind: "groupMembers", groupId: "g1" }],
		["HEAD", PERSON],
	];

	it.each(NOT_ALLOWED)("refuses %s on %j", async (method, endpoint) => {
		await refused({ method: method as PeopleMethod, endpoint });
		await refused({ method: method as PeopleMethod, endpoint, body: { x: 1 } });
	});
});

describe("query parameters", () => {
	it("takes only the parameters an endpoint is listed with", async () => {
		// `sources` could widen a read to the directory; `resourceName` could re-aim it.
		await refused({ method: "GET", endpoint: PERSON, query: q({ sources: "READ_SOURCE_TYPE_DOMAIN_CONTACT" }) });
		await refused({ method: "GET", endpoint: { kind: "searchContacts" }, query: q({ sources: "x" }) });
		await refused({ method: "GET", endpoint: { kind: "connections" }, query: q({ resourceName: "people/c1" }) });
		await refused({ method: "GET", endpoint: GROUP, query: q({ deleteContacts: "true" }) });
		await refused({ method: "PUT", endpoint: GROUP, body: {}, query: q({ deleteContacts: "true" }) });
		await refused({ method: "DELETE", endpoint: GROUP, query: q({ maxMembers: "1" }) });
		await refused({ method: "DELETE", endpoint: { kind: "deleteContact", contactId: "c1" }, query: q({ x: "1" }) });
		await refused({ method: "POST", endpoint: { kind: "contactGroups" }, body: {}, query: q({ pageSize: "1" }) });
		await refused({ method: "POST", endpoint: { kind: "batchDeleteContacts" }, body: {}, query: q({ alt: "json" }) });
		await refused({
			method: "PATCH",
			endpoint: { kind: "updateContact", contactId: "c1" },
			body: {},
			query: q({ access_token: "x" }),
		});
	});

	it("keeps a value with reserved characters inside its parameter", () => {
		const { url } = buildPeopleRequest("token", {
			method: "GET",
			endpoint: { kind: "searchContacts" },
			query: q({ query: "a&readMask=x#y/../z" }),
		});
		expect(url.pathname).toBe("/v1/people:searchContacts");
		expect(url.hash).toBe("");
		expect([...url.searchParams]).toEqual([["query", "a&readMask=x#y/../z"]]);
	});
});

describe("bodies", () => {
	it("takes none on a GET or a DELETE", async () => {
		await refused({ method: "GET", endpoint: PERSON, body: { x: 1 } });
		await refused({ method: "DELETE", endpoint: { kind: "deleteContact", contactId: "c1" }, body: { x: 1 } });
		await refused({ method: "DELETE", endpoint: GROUP, body: { x: 1 } });
	});

	it("needs an object on a POST, PATCH or PUT", async () => {
		await refused({ method: "POST", endpoint: { kind: "createContact" } });
		await refused({ method: "PATCH", endpoint: { kind: "updateContact", contactId: "c1" } });
		await refused({ method: "PUT", endpoint: GROUP });
		await refused({
			method: "POST",
			endpoint: { kind: "batchDeleteContacts" },
			body: ["people/c1"] as unknown as Record<string, unknown>,
		});
	});

	const NOT_CONTACT_NAMES: unknown[] = [
		"c1",
		"people/me",
		"people/c1:deleteContact",
		"people/c1/../c2",
		"otherContacts/c1",
		"contactGroups/g1",
		"people/",
		"",
		7,
		null,
		["people/c1"],
	];

	it.each(NOT_CONTACT_NAMES)("refuses a body that names %j where a saved contact belongs", async (name) => {
		await refused({
			method: "POST",
			endpoint: { kind: "batchDeleteContacts" },
			body: { resourceNames: ["people/c1", name] },
		});
		for (const key of ["resourceNamesToAdd", "resourceNamesToRemove"]) {
			await refused({
				method: "POST",
				endpoint: { kind: "groupMembers", groupId: "g1" },
				body: { [key]: ["people/c1", name] },
			});
		}
		if (typeof name === "string") {
			await refused({
				method: "POST",
				endpoint: { kind: "batchUpdateContacts" },
				body: { contacts: { "people/c1": {}, [name]: {} }, updateMask: "names" },
			});
		}
	});

	it("needs a batch's names to be there, and in the shape Google takes", async () => {
		await refused({ method: "POST", endpoint: { kind: "batchDeleteContacts" }, body: {} });
		await refused({ method: "POST", endpoint: { kind: "batchDeleteContacts" }, body: { resourceNames: "people/c1" } });
		await refused({ method: "POST", endpoint: { kind: "batchUpdateContacts" }, body: { updateMask: "names" } });
		await refused({ method: "POST", endpoint: { kind: "batchUpdateContacts" }, body: { contacts: ["people/c1"] } });
		await refused({
			method: "POST",
			endpoint: { kind: "groupMembers", groupId: "g1" },
			body: { resourceNamesToAdd: "people/c1" },
		});
	});

	it("builds a body whose names are all saved contacts", () => {
		const names = ["people/c1", "people/c22"];
		const built = (request: PeopleRequest) => JSON.parse(String(buildPeopleRequest("token", request).init.body));
		expect(
			built({ method: "POST", endpoint: { kind: "batchDeleteContacts" }, body: { resourceNames: names } }),
		).toEqual({ resourceNames: names });
		expect(
			built({
				method: "POST",
				endpoint: { kind: "groupMembers", groupId: "g1" },
				body: { resourceNamesToRemove: names },
			}),
		).toEqual({ resourceNamesToRemove: names });
		const contacts = { "people/c1": { etag: "e" } };
		expect(
			built({ method: "POST", endpoint: { kind: "batchUpdateContacts" }, body: { contacts, updateMask: "names" } }),
		).toEqual({ contacts, updateMask: "names" });
	});
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("the source", () => {
	const API_SRC = "../src/people-api.ts";
	const others = Object.entries(sources).filter(([path]) => path !== API_SRC);

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		expect(Object.keys(sources)).toContain(API_SRC);
		expect(Object.keys(sources)).toContain("../src/contacts.ts");
		expect(Object.keys(sources)).toContain("../src/contacts-tools.ts");
	});

	it("spells the People API host, and its paths and verbs, nowhere but src/people-api.ts", () => {
		// People-specific spellings only. A generic one (`:batchGet`, `/connections`)
		// is another API's too: Sheets has `values:batchGet`.
		const needles = [
			"people.googleapis.com",
			"/v1/contactgroups",
			"/v1/othercontacts",
			"people/me/connections",
			"people:searchcontacts",
			":searchcontacts",
			"othercontacts:search",
			"people:batchget",
			"people:createcontact",
			":createcontact",
			":updatecontact",
			":deletecontact",
			":batchcreatecontacts",
			":batchupdatecontacts",
			":batchdeletecontacts",
			"/members:modify",
		];
		// What another API's guard may spell without being taken for a People request.
		for (const allowed of ["values:batchGet", "/v4/spreadsheets/x/values:batchGet", "/v1/people-finder"]) {
			for (const needle of needles) expect(allowed.toLowerCase(), allowed).not.toContain(needle);
		}
		for (const [path, text] of others) {
			for (const needle of needles) expect(text.toLowerCase(), `${path} contains ${needle}`).not.toContain(needle);
		}
	});

	it("calls fetch on the People API in one place only", () => {
		const api = sources[API_SRC] ?? "";
		expect(api.match(/\bfetch\(/g)).toHaveLength(1);
		for (const path of ["../src/contacts.ts", "../src/contacts-tools.ts"]) {
			expect(sources[path], path).not.toMatch(/\bfetch\(/);
		}
	});

	it("names no endpoint gmux doesn't use", () => {
		const api = (sources[API_SRC] ?? "").replace(/\/\/.*$/gm, "");
		for (const needle of [
			"listDirectoryPeople",
			"searchDirectoryPeople",
			"copyOtherContactToMyContactsGroup",
			'otherContacts"',
			"contactGroups:batchGet",
			'people/me"',
		]) {
			expect(api, needle).not.toContain(needle);
		}
		// The account's own profile is reachable only as the fixed owner of its connections list.
		expect(api.match(/people\/me/g)).toHaveLength(1);
		expect(api).toContain('connections: "people/me/connections"');
	});
});
