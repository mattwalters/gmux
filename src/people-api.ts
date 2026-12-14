// The only place gmux builds a request to Google's People API, which is where
// contacts live. Every call goes through peopleFetch, which takes a
// description of the request, never a path, and builds the URL itself from an
// allowlist: one host, a fixed set of path shapes, the methods each shape may
// be called with, and the query parameters each of those takes.
//
// A contact id or group id is one validated path segment, and a body that
// names other contacts (a batch delete, a batch update, a membership change)
// has each of those names checked the same way, so a caller-supplied
// name can't reach a different endpoint: not another verb on the same contact
// (the People API spells its verbs after a colon, `people/c1:deleteContact`),
// not the account's own profile (`people/me`), not the directory, and not
// another API. The one `people/me` path gmux uses is the fixed collection of
// the account's saved contacts.
//
// This guard does allow DELETE: deleting a contact, a contact's photo and a
// contact group are things gmux does. test/people-api.test.ts scans the
// source for anyone who talks to the People API another way.

const ORIGIN = "https://people.googleapis.com";
const BASE = "/v1";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class PeopleGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Contacts code refused a request: ${reason}`);
		this.name = "PeopleGuardError";
	}
}

export type PeopleMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

type FixedKind =
	| "searchContacts"
	| "searchOtherContacts"
	| "connections"
	| "batchGet"
	| "createContact"
	| "batchCreateContacts"
	| "batchUpdateContacts"
	| "batchDeleteContacts"
	| "contactGroups";
type ContactKind = "person" | "updateContact" | "deleteContact" | "updateContactPhoto" | "deleteContactPhoto";
type GroupKind = "contactGroup" | "groupMembers";

export type PeopleEndpoint =
	| { kind: FixedKind }
	| { kind: ContactKind; contactId: string }
	| { kind: GroupKind; groupId: string };

export interface PeopleRequest {
	method: PeopleMethod;
	endpoint: PeopleEndpoint;
	/** Query parameters. Only the names this endpoint and method are listed with below. */
	query?: URLSearchParams;
	/** A JSON body, for POST, PATCH and PUT. */
	body?: Record<string, unknown>;
}

// A saved contact's id as Google writes it: `c` and a decimal number. That
// alphabet has no `/`, `:`, `?`, `#`, `%` or `.`, and `me` isn't in it.
const CONTACT_ID = /^c[0-9]{1,40}$/;
// A contact group's id: hex for a user's own group, a camel-case word for a
// system one (`myContacts`, `starred`).
const GROUP_ID = /^[A-Za-z0-9_-]{1,100}$/;

const PEOPLE = "people/";
const GROUPS = "contactGroups/";

/** True for a bare contact id (`c123`). */
export function isContactId(id: string): boolean {
	return CONTACT_ID.test(id);
}

/** True for a bare contact group id (`1a2b3c`, `myContacts`). */
export function isGroupId(id: string): boolean {
	return GROUP_ID.test(id);
}

/** The bare id in `c123` or `people/c123`, or undefined when it is neither. */
export function contactIdOf(value: string): string | undefined {
	const id = value.startsWith(PEOPLE) ? value.slice(PEOPLE.length) : value;
	return isContactId(id) ? id : undefined;
}

/** The bare id in `abc` or `contactGroups/abc`, or undefined when it is neither. */
export function groupIdOf(value: string): string | undefined {
	const id = value.startsWith(GROUPS) ? value.slice(GROUPS.length) : value;
	return isGroupId(id) ? id : undefined;
}

/** A contact's resource name, as the People API's bodies and answers spell it. */
export const contactName = (contactId: string) => `${PEOPLE}${contactId}`;
/** A contact group's resource name. */
export const groupName = (groupId: string) => `${GROUPS}${groupId}`;

const NO_QUERY: readonly string[] = [];
const SEARCH_QUERY = ["query", "readMask", "pageSize"];

interface Rule {
	/** What the built pathname must look like, checked after the URL parser has resolved it. */
	shape: RegExp;
	/** The methods this path shape answers to, each with the query parameters it takes. */
	methods: Partial<Record<PeopleMethod, readonly string[]>>;
	/** For a body that names other resources: what is wrong with those names, or undefined. */
	body?: (body: Record<string, unknown>) => string | undefined;
}

/** True for a saved contact's full resource name, `people/c123`, and nothing else. */
const isContactName = (value: unknown) =>
	typeof value === "string" && value.startsWith(PEOPLE) && isContactId(value.slice(PEOPLE.length));

/** Every one of the body's `keys` that is present must be a list of saved contacts' resource names. */
const contactLists =
	(keys: string[], required: boolean) =>
	(body: Record<string, unknown>): string | undefined => {
		for (const key of keys) {
			const value = Object.hasOwn(body, key) ? body[key] : undefined;
			if (value === undefined && !required) continue;
			if (!Array.isArray(value) || !value.every(isContactName)) return `${key} must list contact resource names`;
		}
		return undefined;
	};

/** A batch update's body is keyed by the contacts it changes. */
function contactKeys(body: Record<string, unknown>): string | undefined {
	const contacts = Object.hasOwn(body, "contacts") ? body.contacts : undefined;
	if (typeof contacts !== "object" || contacts === null || Array.isArray(contacts)) {
		return "contacts must be an object keyed by contact resource name";
	}
	return Object.keys(contacts).every(isContactName) ? undefined : "contacts must be keyed by contact resource names";
}

/** Every request gmux may make to the People API. Anything else never reaches fetch. */
const RULES: Record<PeopleEndpoint["kind"], Rule> = {
	searchContacts: { shape: /^\/v1\/people:searchContacts$/, methods: { GET: SEARCH_QUERY } },
	searchOtherContacts: { shape: /^\/v1\/otherContacts:search$/, methods: { GET: SEARCH_QUERY } },
	connections: {
		shape: /^\/v1\/people\/me\/connections$/,
		methods: { GET: ["personFields", "pageSize", "pageToken", "sortOrder", "requestSyncToken", "syncToken"] },
	},
	batchGet: { shape: /^\/v1\/people:batchGet$/, methods: { GET: ["resourceNames", "personFields"] } },
	createContact: { shape: /^\/v1\/people:createContact$/, methods: { POST: ["personFields"] } },
	batchCreateContacts: { shape: /^\/v1\/people:batchCreateContacts$/, methods: { POST: NO_QUERY } },
	batchUpdateContacts: {
		shape: /^\/v1\/people:batchUpdateContacts$/,
		methods: { POST: NO_QUERY },
		body: contactKeys,
	},
	batchDeleteContacts: {
		shape: /^\/v1\/people:batchDeleteContacts$/,
		methods: { POST: NO_QUERY },
		body: contactLists(["resourceNames"], true),
	},
	person: { shape: /^\/v1\/people\/c[0-9]+$/, methods: { GET: ["personFields"] } },
	updateContact: {
		shape: /^\/v1\/people\/c[0-9]+:updateContact$/,
		methods: { PATCH: ["updatePersonFields", "personFields"] },
	},
	deleteContact: { shape: /^\/v1\/people\/c[0-9]+:deleteContact$/, methods: { DELETE: NO_QUERY } },
	updateContactPhoto: { shape: /^\/v1\/people\/c[0-9]+:updateContactPhoto$/, methods: { PATCH: NO_QUERY } },
	deleteContactPhoto: { shape: /^\/v1\/people\/c[0-9]+:deleteContactPhoto$/, methods: { DELETE: NO_QUERY } },
	contactGroups: {
		shape: /^\/v1\/contactGroups$/,
		methods: { GET: ["pageSize", "pageToken", "groupFields"], POST: NO_QUERY },
	},
	contactGroup: {
		shape: /^\/v1\/contactGroups\/[A-Za-z0-9_-]+$/,
		methods: { GET: ["maxMembers", "groupFields"], PUT: NO_QUERY, DELETE: ["deleteContacts"] },
	},
	groupMembers: {
		shape: /^\/v1\/contactGroups\/[A-Za-z0-9_-]+\/members:modify$/,
		methods: { POST: NO_QUERY },
		body: contactLists(["resourceNamesToAdd", "resourceNamesToRemove"], false),
	},
};

const FIXED_PATHS: Record<FixedKind, string> = {
	searchContacts: "people:searchContacts",
	searchOtherContacts: "otherContacts:search",
	connections: "people/me/connections",
	batchGet: "people:batchGet",
	createContact: "people:createContact",
	batchCreateContacts: "people:batchCreateContacts",
	batchUpdateContacts: "people:batchUpdateContacts",
	batchDeleteContacts: "people:batchDeleteContacts",
	contactGroups: "contactGroups",
};

function pathOf(endpoint: PeopleEndpoint): string {
	if ("contactId" in endpoint) {
		if (typeof endpoint.contactId !== "string" || !isContactId(endpoint.contactId)) {
			throw new PeopleGuardError("not a contact id");
		}
		const person = `${BASE}/${PEOPLE}${encodeURIComponent(endpoint.contactId)}`;
		return endpoint.kind === "person" ? person : `${person}:${endpoint.kind}`;
	}
	if ("groupId" in endpoint) {
		if (typeof endpoint.groupId !== "string" || !isGroupId(endpoint.groupId)) {
			throw new PeopleGuardError("not a contact group id");
		}
		const group = `${BASE}/${GROUPS}${encodeURIComponent(endpoint.groupId)}`;
		return endpoint.kind === "contactGroup" ? group : `${group}/members:modify`;
	}
	if (!Object.hasOwn(FIXED_PATHS, endpoint.kind)) throw new PeopleGuardError("unknown endpoint");
	return `${BASE}/${FIXED_PATHS[endpoint.kind]}`;
}

/**
 * The exact URL and init for a People API request, or a PeopleGuardError.
 * Exported so the tests can see what would be sent without sending it.
 */
export function buildPeopleRequest(accessToken: string, request: PeopleRequest): { url: URL; init: RequestInit } {
	const { method, endpoint } = request;
	if (!Object.hasOwn(RULES, endpoint.kind)) throw new PeopleGuardError("unknown endpoint");
	const rule = RULES[endpoint.kind];
	const allowedQuery = Object.hasOwn(rule.methods, method) ? rule.methods[method] : undefined;
	if (!allowedQuery) throw new PeopleGuardError(`${method} is not allowed on ${endpoint.kind}`);

	const url = new URL(pathOf(endpoint), ORIGIN);
	if (url.origin !== ORIGIN || !rule.shape.test(url.pathname)) {
		throw new PeopleGuardError(`${url.hostname}${url.pathname} is not a People API path gmux uses`);
	}
	for (const [name, value] of request.query ?? []) {
		if (!allowedQuery.includes(name)) throw new PeopleGuardError(`${endpoint.kind} takes no "${name}" parameter`);
		// The one parameter that names other resources: each must be a saved contact.
		if (name === "resourceNames" && contactIdOf(value) === undefined) {
			throw new PeopleGuardError("not a contact resource name");
		}
	}
	url.search = request.query?.toString() ?? "";

	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };
	if (method === "GET" || method === "DELETE") {
		if (request.body) throw new PeopleGuardError(`a ${method} takes no body`);
	} else {
		const { body } = request;
		if (typeof body !== "object" || body === null || Array.isArray(body)) {
			throw new PeopleGuardError(`${method} needs a body`);
		}
		const problem = rule.body?.(body);
		if (problem) throw new PeopleGuardError(problem);
		headers.set("Content-Type", "application/json");
		init.body = JSON.stringify(body);
	}
	return { url, init };
}

/** Calls the People API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function peopleFetch(accessToken: string, request: PeopleRequest): Promise<Response> {
	const { url, init } = buildPeopleRequest(accessToken, request);
	return fetch(url, init);
}
