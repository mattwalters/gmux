// The only place gmux builds a Google Forms API request. Every Forms call goes
// through formsFetch, which takes a description of the request, never a path,
// and builds the URL itself from an allowlist: one host, six path shapes, the
// one method each answers to, and the query parameters each may carry. A form
// id or a response id is one encoded path segment, so a caller-supplied id
// can't reach a different endpoint.
//
// What is deliberately not here: the watches collection under a form. A watch
// makes Google push a Pub/Sub notification on every change or response, which
// is gmux notifying something on its own. No endpoint kind names it, so no
// request can be built for it. test/forms-api.test.ts holds that line, and
// scans the source for anyone who talks to Forms another way.
//
// It also holds the shape of each write body. A create carries a title and a
// document title and nothing else (Google refuses anything more). A batch
// update carries only the six request kinds Google documents, each request
// with exactly one of them. A publish-settings call carries the two publish
// flags and nothing else.
//
// PUBLISHING IS GATED HERE (GMX-20). A published form can be opened by people
// outside the account, so the two requests that publish one (a
// publish-settings call, and a create that doesn't ask for an unpublished
// form) are built only for a request that carries the publish capability: an
// object this file makes, and makes only for an account whose owner has
// switched "Forms: publish" on, read from that switch's own key at the moment
// of the call. A `true`, or an object that merely looks like one, is refused.
// The same design as Chat's (src/chat-api.ts).

import { isSwitchedOn } from "./capabilities.js";
import { isDriveId } from "./drive.js";
import type { Env } from "./env.js";

const ORIGIN = "https://forms.googleapis.com";
const BASE = "/v1/forms";

/** Thrown for a request this file won't build. A bug in the caller, never a reach failure. */
export class FormsGuardError extends Error {
	constructor(reason: string) {
		super(`gmux Forms code refused a request: ${reason}`);
		this.name = "FormsGuardError";
	}
}

/**
 * Leave to publish a form, or to change whether it is published or takes
 * responses. Only an object made in this file counts.
 */
export interface FormsPublishCapability {
	readonly capability: "forms-publish";
}

const MINTED = new WeakSet<object>();

function mint(): FormsPublishCapability {
	const capability: FormsPublishCapability = Object.freeze({ capability: "forms-publish" });
	MINTED.add(capability);
	return capability;
}

/**
 * The capability, for an account whose "Forms: publish" switch is on; null
 * for every other account, which is how gmux ships. The switch is read here,
 * from its own key in the store, at the moment of the call: no caller can
 * say it is on.
 */
export async function formsPublishCapability(env: Env, account: string): Promise<FormsPublishCapability | null> {
	return (await isSwitchedOn(env.GMUX_KV, account, "forms-publish")) ? mint() : null;
}

/**
 * A capability whatever the switch says, so the tests can run the path that
 * ships off. Nothing in src may call this: test/forms-api.test.ts fails if
 * anything does.
 */
export function formsPublishCapabilityForTests(): FormsPublishCapability {
	return mint();
}

/** Whether `value` is a capability this file made. */
export function isFormsPublishCapability(value: unknown): value is FormsPublishCapability {
	return typeof value === "object" && value !== null && MINTED.has(value);
}

export type FormsEndpoint =
	| { kind: "forms" }
	| { kind: "form"; formId: string }
	| { kind: "batchUpdate"; formId: string }
	| { kind: "publishSettings"; formId: string }
	| { kind: "responses"; formId: string }
	| { kind: "response"; formId: string; responseId: string };

export type FormsMethod = "GET" | "POST";

export interface FormsRequest {
	method: FormsMethod;
	endpoint: FormsEndpoint;
	/** Query parameters. Only the names QUERY allows for the endpoint. */
	query?: URLSearchParams;
	/** A JSON body, for a POST only. Its shape is checked per endpoint. */
	body?: Record<string, unknown>;
	/** The publish capability. Needed by a publish-settings call and by a create that isn't asked for unpublished. */
	publish?: FormsPublishCapability | null;
}

type Kind = FormsEndpoint["kind"];

/** The one method each path shape answers to. Anything else never reaches fetch. */
const METHODS: Record<Kind, FormsMethod> = {
	forms: "POST",
	form: "GET",
	batchUpdate: "POST",
	publishSettings: "POST",
	responses: "GET",
	response: "GET",
};

/** Every query parameter each endpoint may carry. Anything else is refused. */
const QUERY: Record<Kind, readonly string[]> = {
	forms: ["unpublished"],
	form: [],
	batchUpdate: [],
	publishSettings: [],
	responses: ["pageSize", "pageToken", "filter"],
	response: [],
};

/** A responses filter as Google documents it: submitted after, or at and after, an RFC 3339 UTC time. */
export const RESPONSE_FILTER = /^timestamp >=? \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
/** The most responses Google returns in one page. */
export const PAGE_SIZE_MAX = 5000;
/** The longest page token gmux passes on. */
export const PAGE_TOKEN_MAX = 4000;

/** What each query parameter's value must look like. A name with no entry here is refused. */
const QUERY_VALUE: Record<string, (value: string) => boolean> = {
	unpublished: (value) => value === "true" || value === "false",
	pageSize: (value) => /^[1-9]\d{0,3}$/.test(value) && Number(value) <= PAGE_SIZE_MAX,
	pageToken: (value) => value.length > 0 && value.length <= PAGE_TOKEN_MAX && /^[\x21-\x7e]+$/.test(value),
	filter: (value) => RESPONSE_FILTER.test(value),
};

// The custom methods Google hangs off a form's id after a colon. Joined to the
// id here and nowhere else.
const VERBS = { batchUpdate: "batchUpdate", publishSettings: "setPublishSettings" } as const;

const FORM = "[A-Za-z0-9_-]+";
/** What the built pathname must look like, checked after the URL parser has resolved it. */
const PATH_SHAPE: Record<Kind, RegExp> = {
	forms: /^\/v1\/forms$/,
	form: new RegExp(`^/v1/forms/${FORM}$`),
	batchUpdate: new RegExp(`^/v1/forms/${FORM}:${VERBS.batchUpdate}$`),
	publishSettings: new RegExp(`^/v1/forms/${FORM}:${VERBS.publishSettings}$`),
	responses: new RegExp(`^/v1/forms/${FORM}/responses$`),
	response: new RegExp(`^/v1/forms/${FORM}/responses/[^/]+$`),
};

/** The request kinds a batch update may carry: Google's whole documented list, and nothing it adds later until it is added here. */
export const BATCH_REQUEST_KINDS = [
	"updateFormInfo",
	"updateSettings",
	"createItem",
	"moveItem",
	"deleteItem",
	"updateItem",
] as const;

/** The most requests one batch update may carry. */
export const BATCH_MAX_REQUESTS = 200;
/** The most bytes one request body may be, as the UTF-8 JSON that is sent. */
export const BODY_MAX_BYTES = 1_000_000;

/** A form id: a Drive file id, since a form is a Drive file. */
export function isFormId(id: string): boolean {
	return isDriveId(id);
}

/**
 * A response id. Google documents no format for one, so this accepts printable
 * ASCII and refuses whatever could end or re-open a path segment, start a
 * query or a fragment, or spell a custom method.
 */
export function isResponseId(id: string): boolean {
	if (id.length === 0 || id.length > 500 || id === "." || id === "..") return false;
	for (let i = 0; i < id.length; i++) {
		const code = id.charCodeAt(i);
		if (code <= 0x20 || code >= 0x7f || "/\\?%#:".includes(id[i])) return false;
	}
	return true;
}

function pathOf(endpoint: FormsEndpoint): string {
	if (endpoint.kind === "forms") return BASE;
	if (!Object.hasOwn(METHODS, endpoint.kind)) throw new FormsGuardError("unknown endpoint");
	if (typeof endpoint.formId !== "string" || !isFormId(endpoint.formId)) throw new FormsGuardError("not a form id");
	const form = `${BASE}/${encodeURIComponent(endpoint.formId)}`;
	if (endpoint.kind === "form") return form;
	if (endpoint.kind === "batchUpdate" || endpoint.kind === "publishSettings") return `${form}:${VERBS[endpoint.kind]}`;
	if (endpoint.kind === "responses") return `${form}/responses`;
	if (typeof endpoint.responseId !== "string" || !isResponseId(endpoint.responseId)) {
		throw new FormsGuardError("not a response id");
	}
	return `${form}/responses/${encodeURIComponent(endpoint.responseId)}`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Throws unless `value` is an object whose keys are all in `allowed`. */
function onlyKeys(value: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
	if (!isObject(value)) throw new FormsGuardError(`${what} must be an object`);
	const stranger = Object.keys(value).find((key) => !allowed.includes(key));
	if (stranger !== undefined) throw new FormsGuardError(`${what} may not carry "${stranger}"`);
	return value;
}

/** A create carries `info.title` and `info.documentTitle` only: Google refuses every other field of a form here. */
function assertCreateBody(body: Record<string, unknown>): void {
	const info = onlyKeys(onlyKeys(body, ["info"], "a create").info, ["title", "documentTitle"], "a create's info");
	if (typeof info.title !== "string" || info.title === "") throw new FormsGuardError("a create needs a title");
	if (info.documentTitle !== undefined && typeof info.documentTitle !== "string") {
		throw new FormsGuardError("a document title must be a string");
	}
}

function assertBatchBody(body: Record<string, unknown>): void {
	onlyKeys(body, ["requests", "includeFormInResponse", "writeControl"], "a batch update");
	const { requests, includeFormInResponse, writeControl } = body;
	if (!Array.isArray(requests) || requests.length === 0) throw new FormsGuardError("a batch update needs requests");
	if (requests.length > BATCH_MAX_REQUESTS) throw new FormsGuardError("too many requests in one batch update");
	for (const request of requests) {
		const keys = isObject(request) ? Object.keys(request) : [];
		if (keys.length !== 1 || !(BATCH_REQUEST_KINDS as readonly string[]).includes(keys[0])) {
			throw new FormsGuardError("each batch request must be exactly one known kind");
		}
		if (!isObject((request as Record<string, unknown>)[keys[0]])) {
			throw new FormsGuardError("a batch request's value must be an object");
		}
	}
	if (includeFormInResponse !== undefined && typeof includeFormInResponse !== "boolean") {
		throw new FormsGuardError("includeFormInResponse must be a boolean");
	}
	if (writeControl !== undefined) {
		const control = onlyKeys(writeControl, ["requiredRevisionId", "targetRevisionId"], "a write control");
		const values = Object.values(control);
		if (values.length !== 1 || typeof values[0] !== "string" || values[0] === "") {
			throw new FormsGuardError("a write control names exactly one revision id");
		}
	}
}

/** The two publish flags, under the mask that replaces exactly them. */
function assertPublishBody(body: Record<string, unknown>): void {
	onlyKeys(body, ["publishSettings", "updateMask"], "a publish-settings call");
	if (body.updateMask !== "publishState") throw new FormsGuardError("the update mask must be publishState");
	const settings = onlyKeys(body.publishSettings, ["publishState"], "publish settings");
	const state = onlyKeys(settings.publishState, ["isPublished", "isAcceptingResponses"], "a publish state");
	if (typeof state.isPublished !== "boolean" || typeof state.isAcceptingResponses !== "boolean") {
		throw new FormsGuardError("a publish state needs both flags");
	}
}

const BODY_CHECKS: Partial<Record<Kind, (body: Record<string, unknown>) => void>> = {
	forms: assertCreateBody,
	batchUpdate: assertBatchBody,
	publishSettings: assertPublishBody,
};

/**
 * The exact URL and init for a Forms request, or a FormsGuardError. Exported
 * so the tests can see what would be sent without sending it.
 */
export function buildFormsRequest(accessToken: string, request: FormsRequest): { url: URL; init: RequestInit } {
	const { method, endpoint } = request;
	if (!isObject(endpoint) || !Object.hasOwn(METHODS, endpoint.kind) || METHODS[endpoint.kind] !== method) {
		throw new FormsGuardError(`${method} is not allowed on ${isObject(endpoint) ? endpoint.kind : "that"}`);
	}
	const url = new URL(pathOf(endpoint), ORIGIN);
	if (url.origin !== ORIGIN || !PATH_SHAPE[endpoint.kind].test(url.pathname) || url.hash !== "") {
		throw new FormsGuardError(`${url.hostname}${url.pathname} is not a Forms path gmux uses`);
	}
	const seen = new Set<string>();
	for (const [name, value] of request.query ?? []) {
		if (!QUERY[endpoint.kind].includes(name)) {
			throw new FormsGuardError(`${endpoint.kind} takes no query parameter "${name}"`);
		}
		if (seen.has(name)) throw new FormsGuardError(`the query parameter "${name}" is given twice`);
		seen.add(name);
		if (!QUERY_VALUE[name]?.(value)) throw new FormsGuardError(`"${name}" has a value Forms doesn't take`);
	}
	url.search = request.query?.toString() ?? "";
	// The two requests that can leave a form published. A create is one unless it says `unpublished=true`.
	const publishes =
		endpoint.kind === "publishSettings" || (endpoint.kind === "forms" && request.query?.get("unpublished") !== "true");
	if (publishes && !isFormsPublishCapability(request.publish)) {
		throw new FormsGuardError("publishing needs the publish capability");
	}

	const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
	const init: RequestInit = { method, headers };
	const check = BODY_CHECKS[endpoint.kind];
	if (!check) {
		if (request.body !== undefined) throw new FormsGuardError("a GET takes no body");
		return { url, init };
	}
	if (!isObject(request.body)) throw new FormsGuardError(`${endpoint.kind} needs a body`);
	check(request.body);
	const body = JSON.stringify(request.body);
	if (new TextEncoder().encode(body).length > BODY_MAX_BYTES) throw new FormsGuardError("the body is too large");
	headers.set("Content-Type", "application/json");
	init.body = body;
	return { url, init };
}

/** Calls the Forms API with `accessToken`. Anything outside the allowlist throws before fetch runs. */
export async function formsFetch(accessToken: string, request: FormsRequest): Promise<Response> {
	const { url, init } = buildFormsRequest(accessToken, request);
	return fetch(url, init);
}
