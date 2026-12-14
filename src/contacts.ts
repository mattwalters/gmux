// The Contacts layer, over Google's People API: search an account's saved
// contacts and its "Other contacts", list contacts a page at a time (or as a
// sync), read one, and create, change and delete contacts, their photos and
// contact groups, one at a time or in batches. Every request goes through
// peopleFetch (src/people-api.ts); this file builds no URL of its own.
//
// Ported from taylorwilsdon/google_workspace_mcp (MIT), gcontacts/: the field
// masks, the search warm-up, the read-merge-write update and its merge rules,
// the single-field batch update and the batch limits are that project's
// knowledge of the live API. The code, error handling and result shapes are
// gmux's own.
//
// What the People API needs that isn't obvious:
// - Search runs against a cache Google builds lazily. A search must be
//   preceded by one with an empty query (the warm-up), or the first real
//   search can come back empty. Saved and "Other" contacts each have their own.
// - updateContact replaces every field named in its mask with what the body
//   carries, so changing one email means sending them all. An update here
//   reads the contact, merges, and writes with the etag it read.
// - A write carries the contact's etag. Google refuses one that is out of
//   date; that comes back as a `stale` refusal and is never retried blind.
//   An etag is only ever handed to Google to judge. It is never compared with
//   another here: an etag read under one field mask needn't equal one read
//   under another.

import {
	CONTACTS_READ_SCOPES,
	CONTACTS_WRITE_SCOPES,
	hasScopes,
	OTHER_CONTACTS_READ_SCOPES,
	type ScopeNeed,
} from "./accounts.js";
import { isRefusal, type Refusal, record, text } from "./api-shapes.js";
import type { Env } from "./env.js";
import { MisconfiguredError, ReauthRequiredError, UpstreamUnavailableError } from "./errors.js";
import { apiError, type GoogleClient, getAccessToken } from "./google.js";
import { contactIdOf, contactName, PeopleGuardError, type PeopleRequest, peopleFetch } from "./people-api.js";

const PEOPLE_API = "People API";

/** What a list or a search asks Google to return for each contact. */
const DEFAULT_PERSON_FIELDS = "names,nicknames,emailAddresses,phoneNumbers,organizations";
/** "Other contacts" carry only these; Google rejects a wider mask for them. */
const OTHER_CONTACT_FIELDS = "names,emailAddresses,phoneNumbers";
/** Everything a single read, a create and an update return. */
const DETAILED_PERSON_FIELDS =
	"names,nicknames,emailAddresses,phoneNumbers,organizations,biographies,addresses,birthdays,urls,userDefined,relations,photos,metadata,memberships";
const CONTACT_GROUP_FIELDS = "name,groupType,memberCount,metadata";

/** Subrequests one fan-out may spend across every account, under the free plan's 50 with margin. */
export const CONTACTS_SUBREQUEST_BUDGET = 45;
/** A list of contacts or of groups costs each account two subrequests: a token refresh and the request. */
export const LIST_ACCOUNTS = Math.floor(CONTACTS_SUBREQUEST_BUDGET / 2);
/** A search costs each account a token refresh, then a warm-up and the search itself for each source. */
export const searchAccounts = (sources: number) => Math.floor(CONTACTS_SUBREQUEST_BUDGET / (1 + 2 * sources));

/** Google's own limits on one batch request. */
export const BATCH_WRITE_MAX = 200;
export const BATCH_DELETE_MAX = 500;
/** The most contacts one membership change may name, added and removed together. */
export const MEMBERS_MODIFY_MAX = 1000;
/** The most members of a group whose names are looked up: one batch read's limit. */
export const MEMBER_DETAILS_MAX = 200;
/**
 * A contact photo's size limit, decoded. Not Google's limit but the MCP
 * transport's: a tool call's whole body may be 4 MiB, and base64 makes the
 * image a third larger on its way in.
 */
export const PHOTO_MAX_BYTES = 3_000_000;

type Raw = Record<string, unknown>;

const records = (value: unknown): Raw[] =>
	Array.isArray(value) ? value.flatMap((item) => (record(item) ? [record(item) as Raw] : [])) : [];
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const token = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);

/**
 * Google's own answer that a request can't be done as asked. `stale`: Google
 * said the etag sent is out of date, so the contact or group changed since it
 * was read. `expiredSyncToken`: a sync token too old to list changes from.
 */
export interface ContactsRefusal extends Refusal {
	stale?: true;
	expiredSyncToken?: true;
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing came back. Neither is a reach
 * failure to retry blind: retrying a create would make a second contact.
 */
export interface Unconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer";
}

export function isUnconfirmed(value: object): value is Unconfirmed {
	return "unconfirmed" in value;
}

/** A request to the People API, with a network throw mapped to the upstream class. */
async function call(accessToken: string, account: string, request: PeopleRequest): Promise<Response> {
	try {
		return await peopleFetch(accessToken, request);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof PeopleGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

interface GoogleError {
	/** The canonical status name: `FAILED_PRECONDITION`, `PERMISSION_DENIED`. */
	status?: string;
	message?: string;
	reasons: string[];
}

/** What a non-2xx answer's body says. Reads a clone, so apiError can still read the response; never throws. */
async function errorOf(response: Response): Promise<GoogleError> {
	try {
		const error = record(record(await response.clone().json())?.error);
		const reasons = [error?.errors, error?.details]
			.flatMap(records)
			.flatMap((item) => (typeof item.reason === "string" ? [item.reason] : []));
		return { status: text(error?.status), message: text(error?.message), reasons };
	} catch {
		return { reasons: [] };
	}
}

interface AnswerKind {
	/** A write that carried an etag: a rejection that names the etag means it is out of date. */
	etagWrite?: boolean;
	/** A list that carried a sync token: Google may say the token has expired. */
	sync?: boolean;
}

/**
 * What an answer amounts to: the 2xx response, Google's refusal as a value,
 * or one of the three error classes thrown.
 *
 * - 404 -> not found. 400, 409, 412 -> Google rejecting the request, quoted.
 *   On a write that carried an etag, such a rejection is `stale` only when
 *   Google's message or reason names the etag: the same statuses also answer
 *   a request that could never work, such as renaming one of Google's groups.
 * - 403 for scope -> reauth-required; for the People API not being enabled in
 *   the Cloud project -> misconfigured; for quota -> rate-limited; any other
 *   403 carrying a message is Google refusing this request, and is quoted.
 * - 429 -> rate-limited (the People API's write quota is per minute and tight).
 * - everything else -> apiError.
 */
async function answer(account: string, response: Response, kind: AnswerKind = {}): Promise<Response | ContactsRefusal> {
	if (response.ok) return response;
	const { status } = response;
	if (status === 404) return { refused: "not_found" };
	const error = await errorOf(response);
	const has = (...names: string[]) => error.reasons.some((reason) => names.includes(reason));
	if (kind.sync && (status === 410 || (status === 400 && has("EXPIRED_SYNC_TOKEN")))) {
		return { refused: "rejected", expiredSyncToken: true };
	}
	if (status === 400 || status === 409 || status === 412) {
		const namesEtag = /etag/i.test(error.message ?? "") || error.reasons.some((reason) => /etag/i.test(reason));
		return kind.etagWrite && namesEtag
			? { refused: "rejected", stale: true, detail: error.message }
			: { refused: "rejected", detail: error.message };
	}
	if (status === 403 || status === 429) {
		if (error.status === "RESOURCE_EXHAUSTED" || has("RATE_LIMIT_EXCEEDED", "quotaExceeded", "dailyLimitExceeded")) {
			throw new UpstreamUnavailableError(account, "rate_limited");
		}
	}
	// A 403 whose reason apiError knows (scope, API not enabled, rate limit) is left to it.
	const classified = has(
		"insufficientPermissions",
		"ACCESS_TOKEN_SCOPE_INSUFFICIENT",
		"accessNotConfigured",
		"SERVICE_DISABLED",
		"rateLimitExceeded",
		"userRateLimitExceeded",
	);
	if (status === 403 && !classified && error.message) {
		// The same three answers, when Google gave only its sentence and no reason code.
		if (/insufficient authentication scopes/i.test(error.message)) {
			throw new ReauthRequiredError(account, "missing_scopes");
		}
		// Google's sentence for an API that isn't switched on: "People API has not
		// been used in project 123 before or it is disabled. Enable it by ...".
		if (/\bAPI has not been used in project\b.*\bor it is disabled\b/i.test(error.message)) {
			throw new MisconfiguredError([PEOPLE_API], "enable it in your Google Cloud project");
		}
		return { refused: "rejected", detail: error.message };
	}
	throw await apiError(account, response, PEOPLE_API);
}

/** A 2xx answer's body as a JSON object, or undefined when it isn't one. */
async function bodyOf(response: Response): Promise<Raw | undefined> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Raw;
	} catch {
		// fall through: the caller decides what an unreadable answer means
	}
	return undefined;
}

/** A read's 2xx body. An unreadable one is Google not answering properly. */
async function readBody(response: Response, account: string): Promise<Raw> {
	const body = await bodyOf(response);
	if (!body) throw new UpstreamUnavailableError(account, "outage", "unreadable response");
	return body;
}

/** A value with what Google calls its kind: `work`, `mobile`, or a label the account made up. */
export interface Labelled {
	value: string;
	label: string;
}

export interface Organization {
	name: string;
	title: string;
	department: string;
	jobDescription: string;
	label: string;
}

/** One contact, as Google returned it. Every list is in Google's order; nothing is merged or dropped. */
export interface Contact {
	/** `people/c123` for a saved contact, `otherContacts/c123` for an "Other contact". Empty when Google didn't say. */
	resourceName: string;
	etag?: string;
	/** Set in a sync's answer for a contact deleted since the last one. */
	deleted: boolean;
	displayName: string;
	givenName: string;
	familyName: string;
	nicknames: string[];
	emails: Labelled[];
	phones: Labelled[];
	organizations: Organization[];
	addresses: Labelled[];
	birthdays: string[];
	urls: Labelled[];
	userDefined: { key: string; value: string }[];
	relations: Labelled[];
	notes: string[];
	photos: { url: string; isDefault: boolean }[];
	/** Where Google drew the contact from: `CONTACT`, `PROFILE`, `DOMAIN_PROFILE`, `OTHER_CONTACT`. */
	sources: string[];
	/** The contact groups it belongs to, as resource names. */
	groups: string[];
	/** False when Google's answer had no resource name: it returned something, but not a contact. */
	reported: boolean;
}

const labelOf = (entry: Raw) => text(entry.formattedType) ?? text(entry.type) ?? "";
const labelled = (entries: unknown, field: string): Labelled[] =>
	records(entries).flatMap((entry) => {
		const value = text(entry[field]);
		return value ? [{ value, label: labelOf(entry) }] : [];
	});

function birthdayOf(entry: Raw): string | undefined {
	const date = record(entry.date);
	const month = count(date?.month);
	const day = count(date?.day);
	if (month === undefined || day === undefined) return text(entry.text);
	const pad = (n: number) => String(n).padStart(2, "0");
	const year = count(date?.year);
	return year ? `${year}-${pad(month)}-${pad(day)}` : `${pad(month)}-${pad(day)} (no year)`;
}

/** Lenient, as Calendar's toEvent is: a field Google left out falls back, it doesn't throw. */
export function toContact(raw: unknown): Contact {
	const person = record(raw) ?? {};
	const name = records(person.names)[0] ?? {};
	const metadata = record(person.metadata);
	const resourceName = text(person.resourceName) ?? "";
	return {
		resourceName,
		etag: token(person.etag),
		deleted: metadata?.deleted === true,
		displayName: text(name.displayName) ?? text(name.unstructuredName) ?? "",
		givenName: text(name.givenName) ?? "",
		familyName: text(name.familyName) ?? "",
		nicknames: labelled(person.nicknames, "value").map((nickname) => nickname.value),
		emails: labelled(person.emailAddresses, "value"),
		phones: labelled(person.phoneNumbers, "value"),
		organizations: records(person.organizations).map((org) => ({
			name: text(org.name) ?? "",
			title: text(org.title) ?? "",
			department: text(org.department) ?? "",
			jobDescription: text(org.jobDescription) ?? "",
			label: labelOf(org),
		})),
		addresses: labelled(person.addresses, "formattedValue"),
		birthdays: records(person.birthdays).flatMap((entry) => birthdayOf(entry) ?? []),
		urls: labelled(person.urls, "value"),
		userDefined: records(person.userDefined).flatMap((entry) => {
			const key = text(entry.key);
			return key ? [{ key, value: text(entry.value) ?? "" }] : [];
		}),
		relations: labelled(person.relations, "person"),
		notes: records(person.biographies).flatMap((entry) => text(entry.value) || []),
		photos: records(person.photos).flatMap((photo) => {
			const url = text(photo.url);
			return url ? [{ url, isDefault: photo.default === true }] : [];
		}),
		sources: records(metadata?.sources).flatMap((source) => text(source.type) ?? []),
		groups: records(person.memberships).flatMap(
			(membership) => text(record(membership.contactGroupMembership)?.contactGroupResourceName) ?? [],
		),
		reported: resourceName !== "",
	};
}

export type SearchSource = "saved" | "other";

export interface SearchSection {
	source: SearchSource;
	/** In Google's order. */
	contacts: Contact[];
	/** Google returned as many as were asked for, so more may match: a search has no next page. */
	full: boolean;
}

/**
 * A source whose search gave no results to show: the grant doesn't cover it,
 * Google refused the search, or Google couldn't be reached for it. Never an
 * empty section.
 */
export interface SectionFailure {
	source: SearchSource;
	failure: ReauthRequiredError | UpstreamUnavailableError | ContactsRefusal;
}

export function isSectionFailure(section: SearchSection | SectionFailure): section is SectionFailure {
	return "failure" in section;
}

export interface ContactSearch {
	email: string;
	/** One per source asked for, in the order asked. At least one is a SearchSection. */
	sections: (SearchSection | SectionFailure)[];
}

const SEARCH_ENDPOINT = { saved: "searchContacts", other: "searchOtherContacts" } as const;
const SEARCH_SCOPES: Record<SearchSource, readonly ScopeNeed[]> = {
	saved: CONTACTS_READ_SCOPES,
	other: OTHER_CONTACTS_READ_SCOPES,
};

/** hasScopes' own test, against a grant already in hand. */
const covers = (granted: readonly string[], needs: readonly ScopeNeed[]) =>
	needs.every((need) =>
		typeof need === "string" ? granted.includes(need) : need.some((scope) => granted.includes(scope)),
	);

/**
 * The empty-query search Google asks for before a real one, so its search
 * cache is fresh. Its outcome is deliberately not looked at: the search that
 * follows reports whatever is wrong with the account. A Worker keeps no
 * memory between calls, so every search pays for it.
 *
 * Google's documentation says to wait a few seconds between the warm-up and
 * the search. Like the reference project, this doesn't wait: so a search
 * that finds nothing may have run against a cache still being built, and the
 * tool says so rather than reporting it as a definite "no matches".
 */
async function warmUp(accessToken: string, source: SearchSource): Promise<void> {
	try {
		const response = await peopleFetch(accessToken, {
			method: "GET",
			endpoint: { kind: SEARCH_ENDPOINT[source] },
			query: new URLSearchParams({ query: "", readMask: "names", pageSize: "1" }),
		});
		await response.body?.cancel();
	} catch (error) {
		if (error instanceof PeopleGuardError) throw error;
	}
}

async function searchSource(
	accessToken: string,
	account: string,
	source: SearchSource,
	query: string,
	limit: number,
): Promise<SearchSection | ContactsRefusal> {
	await warmUp(accessToken, source);
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "GET",
			endpoint: { kind: SEARCH_ENDPOINT[source] },
			query: new URLSearchParams({
				query,
				readMask: source === "other" ? OTHER_CONTACT_FIELDS : DEFAULT_PERSON_FIELDS,
				pageSize: String(limit),
			}),
		}),
	);
	if (isRefusal(response)) return response;
	const results = records((await readBody(response, account)).results);
	return { source, contacts: results.map((result) => toContact(result.person)), full: results.length >= limit };
}

/**
 * One account's contacts matching `query`, as Google's own search matches it
 * (a prefix of a name, nickname, email address, phone number or
 * organisation). Saved contacts and "Other contacts" are separate
 * collections, searched separately and kept apart.
 *
 * Each source stands or falls alone: one the grant doesn't cover, or whose
 * search Google refused or didn't answer, comes back as a SectionFailure
 * beside the other's results. The scopes are checked against the grant here,
 * not with hasScopes, so that an account connected before gmux asked for
 * "Other contacts" still has its saved contacts searched. Only when no source
 * gave results does the account fail as a whole, with the first failure.
 */
export async function searchContacts(
	env: Env,
	client: GoogleClient,
	account: string,
	query: string,
	limit: number,
	sources: SearchSource[],
): Promise<ContactSearch | ContactsRefusal> {
	const { accessToken, scopes: granted } = await getAccessToken(env, client, account);
	const sections = await Promise.all(
		sources.map(async (source): Promise<SearchSection | SectionFailure> => {
			if (!covers(granted, SEARCH_SCOPES[source])) {
				return { source, failure: new ReauthRequiredError(account, "missing_scopes") };
			}
			try {
				const section = await searchSource(accessToken, account, source, query, limit);
				return isRefusal(section) ? { source, failure: section } : section;
			} catch (error) {
				// A misconfigured deployment, the guard's refusal and anything unrecognised aren't one source's failure.
				if (error instanceof ReauthRequiredError || error instanceof UpstreamUnavailableError) {
					return { source, failure: error };
				}
				throw error;
			}
		}),
	);
	if (sections.some((section) => !isSectionFailure(section))) return { email: account, sections };
	const failures = sections.filter(isSectionFailure).map((section) => section.failure);
	const thrown = failures.find((failure) => failure instanceof Error);
	if (thrown) throw thrown;
	return failures[0] as ContactsRefusal;
}

export type SortOrder =
	| "LAST_MODIFIED_ASCENDING"
	| "LAST_MODIFIED_DESCENDING"
	| "FIRST_NAME_ASCENDING"
	| "LAST_NAME_ASCENDING";

export interface ListOptions {
	limit: number;
	pageToken?: string;
	sortOrder?: SortOrder;
	/** Start a full sync: the last page carries a sync token. */
	requestSyncToken: boolean;
	/** List only what changed since the sync that returned this token. */
	syncToken?: string;
}

export interface ContactPage {
	email: string;
	contacts: Contact[];
	/** How many contacts the account has, as Google counts them. */
	total?: number;
	nextPageToken?: string;
	/** On the last page of a sync only. */
	nextSyncToken?: string;
	syncing: boolean;
}

/** One page of an account's saved contacts, in the order asked for or Google's own. */
export async function listContacts(
	env: Env,
	client: GoogleClient,
	account: string,
	options: ListOptions,
): Promise<ContactPage | ContactsRefusal> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_READ_SCOPES);
	const syncing = options.requestSyncToken || options.syncToken !== undefined;
	const query = new URLSearchParams({
		// A sync marks deleted contacts in `metadata`.
		personFields: syncing ? `${DEFAULT_PERSON_FIELDS},metadata` : DEFAULT_PERSON_FIELDS,
		pageSize: String(options.limit),
	});
	if (options.pageToken) query.set("pageToken", options.pageToken);
	if (options.sortOrder) query.set("sortOrder", options.sortOrder);
	if (syncing) query.set("requestSyncToken", "true");
	if (options.syncToken) query.set("syncToken", options.syncToken);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "GET", endpoint: { kind: "connections" }, query }),
		{ sync: options.syncToken !== undefined },
	);
	if (isRefusal(response)) return response;
	const body = await readBody(response, account);
	return {
		email: account,
		contacts: records(body.connections).map(toContact),
		total: count(body.totalPeople) ?? count(body.totalItems),
		nextPageToken: token(body.nextPageToken),
		nextSyncToken: token(body.nextSyncToken),
		syncing,
	};
}

async function fetchContact(
	accessToken: string,
	account: string,
	contactId: string,
	personFields: string,
): Promise<Raw | ContactsRefusal> {
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "GET",
			endpoint: { kind: "person", contactId },
			query: new URLSearchParams({ personFields }),
		}),
	);
	return isRefusal(response) ? response : readBody(response, account);
}

/** One saved contact in full. */
export async function readContact(
	env: Env,
	client: GoogleClient,
	account: string,
	contactId: string,
): Promise<Contact | ContactsRefusal> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_READ_SCOPES);
	const person = await fetchContact(accessToken, account, contactId, DETAILED_PERSON_FIELDS);
	return isRefusal(person) ? person : toContact(person);
}

interface BatchRead {
	/** Each contact Google returned, under its own resource name. */
	found: Map<string, Raw>;
	/** A name asked for that Google answered under another (a merged contact): asked -> actual. */
	moved: Map<string, string>;
}

/**
 * The most characters of resource names one batch read's URL carries. A batch
 * read is a GET with every name in its query string, and 200 names make a URL
 * of some 10,000 characters; the reference project's client turns such a
 * request into a POST above 2,048. This keeps each URL under about 2,000 by
 * splitting the names over several requests instead.
 */
const BATCH_GET_NAME_CHARS = 1_800;
/** What one name adds to the query string: `&resourceNames=people%2F` and the id. */
const nameCost = (contactId: string) => 24 + contactId.length;

/** `contactIds` in order, in runs that each fit one batch read's URL. */
export function batchGetChunks(contactIds: string[]): string[][] {
	const chunks: string[][] = [];
	let room = 0;
	for (const id of contactIds) {
		if (chunks.length === 0 || nameCost(id) > room) {
			chunks.push([]);
			room = BATCH_GET_NAME_CHARS;
		}
		chunks[chunks.length - 1].push(id);
		room -= nameCost(id);
	}
	return chunks;
}

/**
 * Several contacts by name, at most BATCH_WRITE_MAX of them. That is at most
 * eight requests (a contact id is at most 41 characters), made together; with
 * the token refresh and one write, a call stays far inside
 * CONTACTS_SUBREQUEST_BUDGET. Any request Google refuses refuses the read.
 */
async function batchGet(
	accessToken: string,
	account: string,
	contactIds: string[],
	personFields: string,
): Promise<BatchRead | ContactsRefusal> {
	const read: BatchRead = { found: new Map(), moved: new Map() };
	const bodies = await Promise.all(
		batchGetChunks(contactIds).map(async (chunk) => {
			const query = new URLSearchParams({ personFields });
			for (const id of chunk) query.append("resourceNames", contactName(id));
			const response = await answer(
				account,
				await call(accessToken, account, { method: "GET", endpoint: { kind: "batchGet" }, query }),
			);
			return isRefusal(response) ? response : readBody(response, account);
		}),
	);
	for (const body of bodies) {
		if (isRefusal(body)) return body;
		for (const item of records(body.responses)) {
			const person = record(item.person);
			const name = text(person?.resourceName);
			if (!person || !name) continue;
			read.found.set(name, person);
			const asked = text(item.requestedResourceName) ?? name;
			if (asked !== name) read.moved.set(asked, name);
		}
	}
	return read;
}

export interface ContactGroup {
	resourceName: string;
	name: string;
	/** `USER_CONTACT_GROUP` for one the account made, `SYSTEM_CONTACT_GROUP` for Google's own. */
	groupType: string;
	memberCount?: number;
	etag?: string;
	/** Member contacts' resource names, when the read asked for them. */
	members: string[];
	reported: boolean;
}

export function toGroup(raw: unknown): ContactGroup {
	const group = record(raw) ?? {};
	const resourceName = text(group.resourceName) ?? "";
	return {
		resourceName,
		name: text(group.formattedName) ?? text(group.name) ?? "",
		groupType: text(group.groupType) ?? "",
		memberCount: count(group.memberCount),
		etag: token(group.etag),
		members: (Array.isArray(group.memberResourceNames) ? group.memberResourceNames : []).filter(
			(member): member is string => typeof member === "string",
		),
		reported: resourceName !== "",
	};
}

export interface GroupPage {
	email: string;
	groups: ContactGroup[];
	nextPageToken?: string;
}

/** One page of an account's contact groups (the labels in Google Contacts), system groups included. */
export async function listGroups(
	env: Env,
	client: GoogleClient,
	account: string,
	limit: number,
	pageToken?: string,
): Promise<GroupPage | ContactsRefusal> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_READ_SCOPES);
	const query = new URLSearchParams({ pageSize: String(limit), groupFields: CONTACT_GROUP_FIELDS });
	if (pageToken) query.set("pageToken", pageToken);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "GET", endpoint: { kind: "contactGroups" }, query }),
	);
	if (isRefusal(response)) return response;
	const body = await readBody(response, account);
	return { email: account, groups: records(body.contactGroups).map(toGroup), nextPageToken: token(body.nextPageToken) };
}

async function fetchGroup(
	accessToken: string,
	account: string,
	groupId: string,
	maxMembers: number,
): Promise<ContactGroup | ContactsRefusal> {
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "GET",
			endpoint: { kind: "contactGroup", groupId },
			query: new URLSearchParams({ maxMembers: String(maxMembers), groupFields: CONTACT_GROUP_FIELDS }),
		}),
	);
	return isRefusal(response) ? response : toGroup(await readBody(response, account));
}

export interface GroupDetail {
	group: ContactGroup;
	/** The members whose names were looked up, by the resource name the group lists them under. */
	people: Map<string, Contact>;
	/** How many of the listed members were looked up: the first MEMBER_DETAILS_MAX at most. */
	lookedUp: number;
}

/**
 * One contact group and up to `maxMembers` of its members. With
 * `memberDetails`, one more request names the first MEMBER_DETAILS_MAX of
 * them; a group answers with resource names only.
 */
export async function readGroup(
	env: Env,
	client: GoogleClient,
	account: string,
	groupId: string,
	maxMembers: number,
	memberDetails: boolean,
): Promise<GroupDetail | ContactsRefusal> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_READ_SCOPES);
	const group = await fetchGroup(accessToken, account, groupId, maxMembers);
	if (isRefusal(group)) return group;
	const people = new Map<string, Contact>();
	const ids = group.members.flatMap((member) => contactIdOf(member) ?? []).slice(0, MEMBER_DETAILS_MAX);
	if (!memberDetails || ids.length === 0) return { group, people, lookedUp: 0 };
	const read = await batchGet(accessToken, account, ids, "names,emailAddresses");
	if (isRefusal(read)) return read;
	for (const id of ids) {
		const name = contactName(id);
		const person = read.found.get(read.moved.get(name) ?? name);
		if (person) people.set(name, toContact(person));
	}
	return { group, people, lookedUp: ids.length };
}

// --- Writing a contact ------------------------------------------------------

export type Mode = "merge" | "replace" | "remove";

/** The fields a write may set. Undefined leaves a field alone; an empty list or string clears it. */
export interface ContactFields {
	givenName?: string;
	familyName?: string;
	phones?: { number: string; type?: string }[];
	emails?: { address: string; type?: string }[];
	organizations?: { name?: string; title?: string; department?: string; jobDescription?: string; type?: string }[];
	nicknames?: { value: string; type?: string }[];
	urls?: { value: string; type?: string }[];
	userDefined?: { key: string; value?: string }[];
	relations?: { person: string; type?: string }[];
	notes?: string;
	/** One street address as free text; it replaces every address the contact has. */
	address?: string;
	/** `YYYY-MM-DD`, `MM-DD` for no year, or `clear`. */
	birthday?: string;
}

/** The People API's names for the fields a write may touch, in the order an update's mask lists them. */
export const WRITABLE_FIELDS = [
	"names",
	"emailAddresses",
	"phoneNumbers",
	"organizations",
	"nicknames",
	"urls",
	"userDefined",
	"relations",
	"biographies",
	"addresses",
	"birthdays",
] as const;
export type WritableField = (typeof WRITABLE_FIELDS)[number];

/** The list fields an update merges into, or removes from, what the contact already has. */
const LIST_FIELDS = [
	"emailAddresses",
	"phoneNumbers",
	"organizations",
	"nicknames",
	"urls",
	"userDefined",
	"relations",
] as const;
export type ListField = (typeof LIST_FIELDS)[number];
export type Modes = Partial<Record<ListField, Mode>>;

/** A birthday as the People API wants it, or a sentence saying what is wrong with it. */
function parseBirthday(value: string): Raw | string {
	const parts = value.trim().split("-");
	const invalid = `\`birthday\` must be YYYY-MM-DD, or MM-DD for no year, or \`clear\`: "${value.trim().slice(0, 40)}" is neither.`;
	if ((parts.length !== 2 && parts.length !== 3) || !parts.every((part) => /^\d{1,4}$/.test(part))) return invalid;
	const numbers = parts.map(Number);
	const year = numbers.length === 3 ? numbers[0] : undefined;
	const [month, day] = numbers.slice(-2);
	// A date with no year is checked against a leap year, so 29 February stands.
	const check = new Date(Date.UTC(2000, month - 1, day));
	check.setUTCFullYear(year ?? 2000);
	const real = check.getUTCMonth() === month - 1 && check.getUTCDate() === day && (year === undefined || year >= 1);
	if (!real) return `\`birthday\` isn't a date that exists: "${value.trim().slice(0, 40)}".`;
	return { date: year === undefined ? { month, day } : { year, month, day } };
}

/** `{ <field>, type? }` entries from what the caller gave, trimmed, with empty ones dropped. */
function typed(entries: { value: string; type?: string }[], field: string): Raw[] {
	return entries.flatMap((entry) => {
		const value = entry.value.trim();
		if (!value) return [];
		return [{ [field]: value, ...(entry.type?.trim() ? { type: entry.type.trim() } : {}) }];
	});
}

/**
 * The People API person a create or an update is built from: only the fields
 * the caller gave, each as a whole list. A string is a sentence saying which
 * input is wrong; nothing has been sent when it comes back.
 */
export function personBody(fields: ContactFields): Raw | string {
	const body: Raw = {};
	const name: Raw = {};
	if (fields.givenName !== undefined) name.givenName = fields.givenName;
	if (fields.familyName !== undefined) name.familyName = fields.familyName;
	if (Object.keys(name).length > 0) body.names = [name];
	if (fields.emails) {
		body.emailAddresses = typed(
			fields.emails.map((email) => ({ value: email.address, type: email.type })),
			"value",
		);
	}
	if (fields.phones) {
		body.phoneNumbers = typed(
			fields.phones.map((phone) => ({ value: phone.number, type: phone.type })),
			"value",
		);
	}
	if (fields.organizations) {
		body.organizations = fields.organizations.flatMap((org) => {
			const entry: Raw = {};
			for (const key of ["name", "title", "department", "jobDescription", "type"] as const) {
				const value = org[key]?.trim();
				if (value) entry[key] = value;
			}
			return Object.keys(entry).length > 0 ? [entry] : [];
		});
	}
	if (fields.nicknames) body.nicknames = typed(fields.nicknames, "value");
	if (fields.urls) body.urls = typed(fields.urls, "value");
	if (fields.userDefined) {
		body.userDefined = fields.userDefined.flatMap((entry) => {
			const key = entry.key.trim();
			const value = (entry.value ?? "").trim();
			return key ? [{ key, ...(value ? { value } : {}) }] : [];
		});
	}
	if (fields.relations) {
		body.relations = typed(
			fields.relations.map((relation) => ({ value: relation.person, type: relation.type })),
			"person",
		);
	}
	// An empty string clears the field: an empty list under a mask that names it.
	if (fields.notes !== undefined) {
		body.biographies = fields.notes ? [{ value: fields.notes, contentType: "TEXT_PLAIN" }] : [];
	}
	if (fields.address !== undefined) body.addresses = fields.address ? [{ formattedValue: fields.address }] : [];
	if (fields.birthday !== undefined) {
		const wanted = fields.birthday.trim().toLowerCase();
		if (wanted === "" || wanted === "clear") {
			body.birthdays = [];
		} else {
			const birthday = parseBirthday(fields.birthday);
			if (typeof birthday === "string") return birthday;
			body.birthdays = [birthday];
		}
	}
	return body;
}

const lower = (value: unknown) => (text(value) ?? "").trim().toLowerCase();
/** A phone number with everything but digits and `+` removed. */
const phoneKey = (value: unknown) => (text(value) ?? "").replace(/[^\d+]/g, "");

const URL_HEAD = /^(?:([a-z][a-z0-9+.-]*:)(?!\/\/)|((?:[a-z][a-z0-9+.-]*:)?\/\/)?([^/?#@]*@)?([^/?#]*))/i;

/** A URL with its scheme and host lower-cased and one trailing slash dropped; the path keeps its case. */
function urlKey(value: unknown): string {
	const stripped = (text(value) ?? "").trim();
	const match = URL_HEAD.exec(stripped);
	if (!match) return stripped;
	const [head, opaque = "", scheme = "", userinfo = "", host = ""] = match;
	const normalized = `${(opaque + scheme).toLowerCase()}${userinfo}${host.toLowerCase()}${stripped.slice(head.length)}`;
	return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * What makes two entries of a list field the same entry, for merging and
 * removing. An existing phone answers to both the number as stored and
 * Google's canonical form of it.
 */
const ENTRY_KEYS: Record<ListField, (entry: Raw) => string[]> = {
	emailAddresses: (entry) => [lower(entry.value)],
	phoneNumbers: (entry) => [phoneKey(entry.canonicalForm), phoneKey(entry.value)].filter((key) => key !== ""),
	organizations: (entry) => [
		JSON.stringify(
			[entry.name, entry.title, entry.department, entry.jobDescription ?? entry.description, entry.type].map(lower),
		),
	],
	nicknames: (entry) => [lower(entry.value)],
	urls: (entry) => [urlKey(entry.value)],
	userDefined: (entry) => [lower(entry.key)],
	relations: (entry) => [JSON.stringify([lower(entry.person), lower(entry.formattedType ?? entry.type)])],
};

/**
 * One list field after an update. `replace`: the new entries are the list.
 * `remove`: existing entries matching a new one are dropped. `merge`: new
 * entries not already there are appended; a custom field with a key already
 * there takes the new value in place. Existing entries go back to Google as
 * it returned them.
 */
export function mergeEntries(field: ListField, existing: Raw[], incoming: Raw[], mode: Mode): Raw[] {
	if (mode === "replace") return incoming;
	const keysOf = ENTRY_KEYS[field];
	if (mode === "remove") {
		const gone = new Set(incoming.flatMap(keysOf));
		// A relation given without a type removes that person whatever the relation is.
		const anyType =
			field === "relations"
				? new Set(incoming.filter((entry) => !lower(entry.type)).map((entry) => lower(entry.person)))
				: new Set<string>();
		return existing.filter((entry) => !keysOf(entry).some((key) => gone.has(key)) && !anyType.has(lower(entry.person)));
	}
	if (field === "userDefined") {
		const fresh = new Map(incoming.map((entry) => [lower(entry.key), entry]));
		const merged = existing.map((entry) => {
			const given = fresh.get(lower(entry.key));
			// A key given with the value it already has is the entry as Google holds it.
			return given && (text(given.value) ?? "") !== (text(entry.value) ?? "") ? given : entry;
		});
		const had = new Set(existing.map((entry) => lower(entry.key)));
		return [...merged, ...[...fresh].filter(([key]) => !had.has(key)).map(([, entry]) => entry)];
	}
	const merged = [...existing];
	const seen = new Set(existing.flatMap(keysOf));
	for (const entry of incoming) {
		const keys = keysOf(entry);
		if (keys.some((key) => seen.has(key))) continue;
		merged.push(entry);
		for (const key of keys) seen.add(key);
	}
	return merged;
}

/** Name fields Google derives from the structured parts. Sent back beside an edited part, they would override the edit. */
const DERIVED_NAME_FIELDS = ["metadata", "displayName", "displayNameLastFirst", "unstructuredName"];
const NAME_PARTS = ["honorificPrefix", "givenName", "middleName", "familyName", "honorificSuffix"];

/**
 * The given name parts laid over the contact's own name, so changing one part
 * keeps the rest (a middle name, a suffix). Undefined when the contact's name
 * is free text its structured parts don't add up to: overlaying one part
 * would then silently rewrite the rest.
 */
function mergeNames(existing: Raw[], incoming: Raw): Raw[] | undefined {
	const current = existing.find((name) => record(record(name.metadata)?.source)?.type === "CONTACT") ?? {};
	const unstructured = text(current.unstructuredName);
	const fromParts = NAME_PARTS.flatMap((part) => text(current[part]) || []).join(" ");
	if (unstructured && unstructured !== fromParts) return undefined;
	const kept = Object.fromEntries(Object.entries(current).filter(([key]) => !DERIVED_NAME_FIELDS.includes(key)));
	return [{ ...kept, ...incoming }];
}

/** The contact in a write's 2xx answer, or `unreadable_answer` when the body isn't a JSON object. */
async function writtenContact(response: Response, inside?: string): Promise<Contact | Unconfirmed> {
	const body = await bodyOf(response);
	if (!body) return { unconfirmed: "unreadable_answer" };
	return toContact(inside ? body[inside] : body);
}

/**
 * Creates a contact. A create isn't idempotent, so a network failure once the
 * request is on its way is `no_answer`, not an outage to retry.
 */
export async function createContact(
	env: Env,
	client: GoogleClient,
	account: string,
	person: Raw,
): Promise<Contact | ContactsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	let sent: Response;
	try {
		sent = await peopleFetch(accessToken, {
			method: "POST",
			endpoint: { kind: "createContact" },
			query: new URLSearchParams({ personFields: DETAILED_PERSON_FIELDS }),
			body: person,
		});
	} catch (error) {
		if (error instanceof PeopleGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	const response = await answer(account, sent);
	return isRefusal(response) ? response : writtenContact(response);
}

/** An update that wasn't attempted, and why. */
export interface NotAttempted {
	/**
	 * `no_etag`: Google's read of the contact carried no etag to write with.
	 * `free_text_name`: the contact's name can't be changed a part at a time.
	 * `no_change`: every field given was a list to merge into or remove from,
	 * and none of them would have changed; `unchanged` names them.
	 */
	problem: "no_etag" | "free_text_name" | "no_change";
	unchanged?: ListField[];
}

export function isNotAttempted(value: object): value is NotAttempted | GroupNotAttempted {
	return "problem" in value;
}

/** An update Google accepted. */
export interface Updated {
	written: Contact | Unconfirmed;
	/** List fields given to merge or remove that would not have changed, and so were left out of the write. */
	unchanged: ListField[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether applying `person` under `modes` needs the contact as it stands now. */
function needsCurrent(person: Raw, modes: Modes): boolean {
	return "names" in person || LIST_FIELDS.some((field) => field in person && (modes[field] ?? "merge") !== "replace");
}

/**
 * Changes the fields `person` carries on one contact and leaves the rest.
 * The contact is read first and each list field merged as `modes` says, then
 * written with the etag that read returned. With `etag` (from an earlier
 * read) that etag is the one sent, so Google makes the write only if the
 * contact hasn't changed since; when nothing needs merging, no read is made.
 * A contact that changed in between is a `stale` refusal, never an overwrite.
 *
 * A list whose merge added nothing, or whose removal matched nothing, is left
 * out of the write and named in `unchanged`; when that leaves nothing to
 * write, no write is made.
 */
export async function updateContact(
	env: Env,
	client: GoogleClient,
	account: string,
	contactId: string,
	person: Raw,
	modes: Modes,
	etag?: string,
): Promise<Updated | ContactsRefusal | NotAttempted> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const body: Raw = { ...person };
	const unchanged: ListField[] = [];
	let writeEtag = etag;
	if (etag === undefined || needsCurrent(person, modes)) {
		const current = await fetchContact(accessToken, account, contactId, DETAILED_PERSON_FIELDS);
		if (isRefusal(current)) return current;
		// The caller's etag, when given, is the one Google judges: the write is
		// refused if the contact changed since the caller read it, even though
		// the merge below is against the contact as it stands now.
		writeEtag = etag ?? token(current.etag);
		if (!writeEtag) return { problem: "no_etag" };
		if ("names" in person) {
			const names = mergeNames(records(current.names), records(person.names)[0] ?? {});
			if (!names) return { problem: "free_text_name" };
			body.names = names;
		}
		for (const field of LIST_FIELDS) {
			if (!(field in person)) continue;
			const mode = modes[field] ?? "merge";
			const existing = records(current[field]);
			const merged = mergeEntries(field, existing, records(person[field]), mode);
			if (mode !== "replace" && same(merged, existing)) {
				unchanged.push(field);
				delete body[field];
			} else {
				body[field] = merged;
			}
		}
	}
	if (!WRITABLE_FIELDS.some((field) => field in body)) return { problem: "no_change", unchanged };
	body.etag = writeEtag;
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "PATCH",
			endpoint: { kind: "updateContact", contactId },
			query: new URLSearchParams({
				updatePersonFields: WRITABLE_FIELDS.filter((field) => field in body).join(","),
				personFields: DETAILED_PERSON_FIELDS,
			}),
			body,
		}),
		{ etagWrite: true },
	);
	return isRefusal(response) ? response : { written: await writtenContact(response), unchanged };
}

/**
 * Deletes one contact. Read first, so the result can say who it was: Google's
 * own answer to a delete is empty.
 */
export async function deleteContact(
	env: Env,
	client: GoogleClient,
	account: string,
	contactId: string,
): Promise<{ before: Contact } | ContactsRefusal> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const before = await fetchContact(accessToken, account, contactId, DEFAULT_PERSON_FIELDS);
	if (isRefusal(before)) return before;
	const response = await answer(
		account,
		await call(accessToken, account, { method: "DELETE", endpoint: { kind: "deleteContact", contactId } }),
	);
	return isRefusal(response) ? response : { before: toContact(before) };
}

/** Sets a contact's photo from base64 JPEG or PNG bytes, and nothing else on the contact. */
export async function setContactPhoto(
	env: Env,
	client: GoogleClient,
	account: string,
	contactId: string,
	photoBase64: string,
): Promise<Contact | ContactsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "PATCH",
			endpoint: { kind: "updateContactPhoto", contactId },
			body: { photoBytes: photoBase64, personFields: "photos", sources: ["READ_SOURCE_TYPE_CONTACT"] },
		}),
	);
	return isRefusal(response) ? response : writtenContact(response, "person");
}

/** Removes a contact's photo, and nothing else on the contact. */
export async function deleteContactPhoto(
	env: Env,
	client: GoogleClient,
	account: string,
	contactId: string,
): Promise<{ deleted: true } | ContactsRefusal> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, { method: "DELETE", endpoint: { kind: "deleteContactPhoto", contactId } }),
	);
	return isRefusal(response) ? response : { deleted: true };
}

// --- Batches ----------------------------------------------------------------

/** What became of one item of a batch. Every item asked for has exactly one. */
export interface BatchItem {
	/** The contact's resource name: the one asked for, or the one Google gave a created contact. */
	name?: string;
	/**
	 * `done`: Google's answer confirms it. `failed`: Google's answer says this
	 * one failed. `skipped`: gmux didn't send it. `unconfirmed`: sent and
	 * accepted, but Google's answer doesn't account for it.
	 */
	state: "done" | "failed" | "skipped" | "unconfirmed";
	contact?: Contact;
	/** Why it failed or was skipped. Google's own words for a failure: untrusted. */
	why?: string;
}

export interface BatchOutcome {
	/** One per item asked for, in the order asked. */
	items: BatchItem[];
	/** False when no write request was made at all. */
	sent: boolean;
}

/** One item's fate from Google's per-item answer (`{ httpStatusCode, person, status }`). */
function itemOf(raw: Raw | undefined, name?: string): BatchItem {
	if (!raw) return { name, state: "unconfirmed" };
	const code = count(raw.httpStatusCode);
	const status = record(raw.status);
	const failed = (code !== undefined && code >= 300) || (count(status?.code) ?? 0) !== 0;
	if (failed) return { name, state: "failed", why: text(status?.message) ?? `HTTP ${code ?? "error"}` };
	const contact = toContact(raw.person);
	return contact.reported ? { name: contact.resourceName, state: "done", contact } : { name, state: "unconfirmed" };
}

/**
 * Creates up to BATCH_WRITE_MAX contacts in one request. Google answers with
 * one entry per contact, in the order sent; an entry it left out is
 * `unconfirmed`, never assumed created.
 */
export async function batchCreateContacts(
	env: Env,
	client: GoogleClient,
	account: string,
	people: Raw[],
): Promise<BatchOutcome | ContactsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	let sent: Response;
	try {
		sent = await peopleFetch(accessToken, {
			method: "POST",
			endpoint: { kind: "batchCreateContacts" },
			body: { contacts: people.map((contactPerson) => ({ contactPerson })), readMask: DEFAULT_PERSON_FIELDS },
		});
	} catch (error) {
		if (error instanceof PeopleGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	const response = await answer(account, sent);
	if (isRefusal(response)) return response;
	const body = await bodyOf(response);
	if (!body) return { unconfirmed: "unreadable_answer" };
	const created = records(body.createdPeople);
	return { sent: true, items: people.map((_, index) => itemOf(created[index])) };
}

export interface BatchUpdate {
	contactId: string;
	/** The person fields for this contact; only `field` is used. */
	person: Raw;
	/** An etag from an earlier read of this contact. */
	etag?: string;
}

/**
 * Updates one field on up to BATCH_WRITE_MAX contacts in one request. One
 * field per call, as the reference project found necessary: a mask naming
 * several fields is applied to every contact in the batch, and would clear a
 * field on each contact whose update didn't carry it.
 *
 * The contacts are read first for their etags and the field's current
 * entries, which `mode` merges into. When every update carries its own etag
 * and nothing needs merging, that read is skipped. A contact that can't be
 * found, that Google answers under another name (merged into another
 * contact), whose update doesn't carry the field, or whose merge or removal
 * would change nothing, is skipped and said so.
 *
 * An etag the caller gave is sent as it is, in place of the one read here,
 * and Google judges it: the two are never compared, because the caller's came
 * from a read under a different field mask and needn't equal this one even
 * for an unchanged contact. Whether it was out of date is in Google's answer,
 * for the item or for the whole batch.
 */
export async function batchUpdateContacts(
	env: Env,
	client: GoogleClient,
	account: string,
	field: WritableField,
	mode: Mode,
	updates: BatchUpdate[],
): Promise<BatchOutcome | ContactsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const merging = field === "names" || ((LIST_FIELDS as readonly string[]).includes(field) && mode !== "replace");
	let read: BatchRead | undefined;
	if (merging || updates.some((update) => update.etag === undefined)) {
		const result = await batchGet(
			accessToken,
			account,
			updates.map((update) => update.contactId),
			`metadata,${field}`,
		);
		if (isRefusal(result)) return result;
		read = result;
	}

	/** The person to send for one update, or the reason it is skipped. */
	const prepare = (update: BatchUpdate, name: string): Raw | string => {
		if (!(field in update.person)) return `its update carries no ${field}`;
		const value = update.person[field];
		if (!read) return { etag: update.etag, [field]: value };
		const moved = read.moved.get(name);
		if (moved) {
			// Google's own text: shown only when it is a contact's resource name and nothing else.
			const under = contactIdOf(moved) === undefined ? "another resource name" : moved;
			return `Google answers for it under ${under}: it was merged into that contact`;
		}
		const current = read.found.get(name);
		if (!current) return "not found";
		const etag = update.etag ?? token(current.etag);
		if (!etag) return "Google returned no etag for it";
		if (field === "names") {
			const names = mergeNames(records(current.names), records(value)[0] ?? {});
			return names ? { etag, names } : "its name is free text that can't be changed a part at a time";
		}
		if (!merging) return { etag, [field]: value };
		const existing = records(current[field]);
		const merged = mergeEntries(field as ListField, existing, records(value), mode);
		if (same(merged, existing)) {
			return mode === "remove"
				? "nothing to change: none of the entries given is on it"
				: "nothing to change: every entry given is already on it";
		}
		return { etag, [field]: merged };
	};

	const items: BatchItem[] = [];
	const contacts: Raw = {};
	for (const update of updates) {
		const name = contactName(update.contactId);
		const prepared = prepare(update, name);
		if (typeof prepared === "string") {
			items.push({ name, state: "skipped", why: prepared });
		} else {
			contacts[name] = prepared;
			items.push({ name, state: "unconfirmed" });
		}
	}
	if (Object.keys(contacts).length === 0) return { sent: false, items };

	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "POST",
			endpoint: { kind: "batchUpdateContacts" },
			body: { contacts, updateMask: field, readMask: DEFAULT_PERSON_FIELDS },
		}),
		{ etagWrite: true },
	);
	if (isRefusal(response)) return response;
	const body = await bodyOf(response);
	if (!body) return { unconfirmed: "unreadable_answer" };
	const results = record(body.updateResult) ?? {};
	return {
		sent: true,
		items: items.map((item) => {
			if (item.state !== "unconfirmed" || item.name === undefined) return item;
			// Own keys only: a name must not find something Google never sent.
			const result = Object.hasOwn(results, item.name) ? record(results[item.name]) : undefined;
			return { ...itemOf(result, item.name), name: item.name };
		}),
	};
}

/**
 * Deletes up to BATCH_DELETE_MAX contacts in one request. Google's answer to
 * it is empty: a 2xx is its acceptance of the whole list, not a per-contact
 * confirmation.
 */
export async function batchDeleteContacts(
	env: Env,
	client: GoogleClient,
	account: string,
	contactIds: string[],
): Promise<{ deleted: true } | ContactsRefusal> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "POST",
			endpoint: { kind: "batchDeleteContacts" },
			body: { resourceNames: contactIds.map(contactName) },
		}),
	);
	return isRefusal(response) ? response : { deleted: true };
}

// --- Contact groups ---------------------------------------------------------

/** The group in a write's 2xx answer, or `unreadable_answer`. */
async function writtenGroup(response: Response): Promise<ContactGroup | Unconfirmed> {
	const body = await bodyOf(response);
	return body ? toGroup(body) : { unconfirmed: "unreadable_answer" };
}

/** Creates a contact group. Like any create, a network failure mid-request is `no_answer`. */
export async function createGroup(
	env: Env,
	client: GoogleClient,
	account: string,
	name: string,
): Promise<ContactGroup | ContactsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	let sent: Response;
	try {
		sent = await peopleFetch(accessToken, {
			method: "POST",
			endpoint: { kind: "contactGroups" },
			body: { contactGroup: { name } },
		});
	} catch (error) {
		if (error instanceof PeopleGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	const response = await answer(account, sent);
	return isRefusal(response) ? response : writtenGroup(response);
}

export interface RenamedGroup {
	/** The group as it stood just before the write; absent when an etag was given and no read was made. */
	before?: ContactGroup;
	after: ContactGroup | Unconfirmed;
}

/** A group write that wasn't attempted, and why. */
export interface GroupNotAttempted {
	/**
	 * `system_group`: it is one of Google's own groups (`myContacts`,
	 * `starred`), which can't be renamed or deleted.
	 * `no_etag`: Google's read of the group carried no etag to write with.
	 */
	problem: "system_group" | "no_etag";
	group: ContactGroup;
}

const SYSTEM_GROUP = "SYSTEM_CONTACT_GROUP";

/**
 * Renames a contact group. It is read first for its etag, and so the result
 * can say what it was called; with `etag` from an earlier read, that is used
 * and no read is made. Google refuses an etag that is out of date. A group
 * the read shows to be Google's own, or that came back with no etag, isn't
 * written to.
 */
export async function renameGroup(
	env: Env,
	client: GoogleClient,
	account: string,
	groupId: string,
	name: string,
	etag?: string,
): Promise<RenamedGroup | ContactsRefusal | GroupNotAttempted> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	let before: ContactGroup | undefined;
	let writeEtag = etag;
	if (etag === undefined) {
		const current = await fetchGroup(accessToken, account, groupId, 0);
		if (isRefusal(current)) return current;
		if (current.groupType === SYSTEM_GROUP) return { problem: "system_group", group: current };
		if (!current.etag) return { problem: "no_etag", group: current };
		before = current;
		writeEtag = current.etag;
	}
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "PUT",
			endpoint: { kind: "contactGroup", groupId },
			body: { contactGroup: { name, etag: writeEtag } },
		}),
		{ etagWrite: true },
	);
	if (isRefusal(response)) return response;
	return { before, after: await writtenGroup(response) };
}

/** The most members read, and so listed, before a group is deleted with its contacts. */
export const DELETED_MEMBERS_LISTED = 1000;

/**
 * Deletes a contact group; with `deleteContacts`, the contacts in it too. Read
 * first, so the result can say what it was and how many members it had, and
 * so one of Google's own groups is declined before anything is sent. With
 * `deleteContacts` that read also lists up to DELETED_MEMBERS_LISTED members:
 * the contacts about to be deleted, as they stood just before.
 */
export async function deleteGroup(
	env: Env,
	client: GoogleClient,
	account: string,
	groupId: string,
	deleteContacts: boolean,
): Promise<{ before: ContactGroup } | ContactsRefusal | GroupNotAttempted> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const before = await fetchGroup(accessToken, account, groupId, deleteContacts ? DELETED_MEMBERS_LISTED : 0);
	if (isRefusal(before)) return before;
	if (before.groupType === SYSTEM_GROUP) return { problem: "system_group", group: before };
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "DELETE",
			endpoint: { kind: "contactGroup", groupId },
			query: new URLSearchParams({ deleteContacts: String(deleteContacts) }),
		}),
	);
	return isRefusal(response) ? response : { before };
}

export interface MembersChange {
	/** Names Google says don't exist: neither added nor removed. */
	notFound: string[];
	/** Contacts Google wouldn't remove, because this is the last group they are in. */
	cannotRemove: string[];
}

/** Adds contacts to a group and removes contacts from it, in one request. */
export async function modifyGroupMembers(
	env: Env,
	client: GoogleClient,
	account: string,
	groupId: string,
	addIds: string[],
	removeIds: string[],
): Promise<MembersChange | ContactsRefusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, CONTACTS_WRITE_SCOPES);
	const response = await answer(
		account,
		await call(accessToken, account, {
			method: "POST",
			endpoint: { kind: "groupMembers", groupId },
			body: {
				...(addIds.length > 0 ? { resourceNamesToAdd: addIds.map(contactName) } : {}),
				...(removeIds.length > 0 ? { resourceNamesToRemove: removeIds.map(contactName) } : {}),
			},
		}),
	);
	if (isRefusal(response)) return response;
	const body = await bodyOf(response);
	if (!body) return { unconfirmed: "unreadable_answer" };
	const names = (value: unknown) =>
		(Array.isArray(value) ? value : []).filter((name): name is string => typeof name === "string");
	return {
		notFound: names(body.notFoundResourceNames),
		cannotRemove: names(body.canNotRemoveLastContactGroupResourceNames),
	};
}
