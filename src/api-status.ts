// Which Google APIs are enabled in the Cloud project behind this gmux's OAuth
// client, for the dashboard's "Check APIs" button. Found out by asking: one
// small read per API with a connected account's token. Google's own list of
// enabled services (the Service Usage API) needs the `cloud-platform` scope,
// which gmux doesn't request.
//
// Three answers, never collapsed. ENABLED: the API itself answered the
// request, which is a 2xx, or for the four APIs that have no list to ask for,
// its "no such file" to an id that can't exist. NOT ENABLED: Google said so,
// with `accessNotConfigured` or `SERVICE_DISABLED`. UNKNOWN: anything else,
// with the reason. Google checks that the API is enabled before it looks an id
// up, so an API that is off never answers "no such file".
//
// Whether an API is enabled is the project's, so one account's answer stands
// for all. Apps Script has a second switch, each account's own ("Google Apps
// Script API" in its Apps Script settings), so every account is asked there.
//
// Every request goes through the service's own guard, as one it already
// allows, and nothing of what Google returns is kept but the verdict.

import {
	type Account,
	CALENDAR_SCOPES,
	CHAT_READ_SCOPES,
	CONTACTS_READ_SCOPES,
	DRIVE_READ_SCOPES,
	FORMS_READ_SCOPES,
	MAIL_READ_SCOPES,
	SCRIPT_PROCESSES_SCOPES,
	type ScopeNeed,
	SLIDES_READ_SCOPES,
	TASKS_SCOPES,
} from "./accounts.js";
import { isRefusal, record } from "./api-shapes.js";
import { listCalendars } from "./calendar.js";
import { isUnavailable, listSpaces } from "./chat.js";
import { DOCS_API, DOCS_ROOT, DRIVE_API, DRIVE_PREFIX, request as driveRequest } from "./drive.js";
import type { Env } from "./env.js";
import { describeError, MisconfiguredError, UpstreamUnavailableError } from "./errors.js";
import { FormsGuardError, formsFetch } from "./forms-api.js";
import { GmailGuardError, gmailFetch } from "./gmail.js";
import { type AccessTokenResult, apiError, type GoogleClient, getAccessToken } from "./google.js";
import { PeopleGuardError, peopleFetch } from "./people-api.js";
import { refusalOf as scriptRefusal } from "./script.js";
import { ScriptGuardError, scriptFetch } from "./script-api.js";
import { SheetsGuardError, sheetsFetch } from "./sheets-api.js";
import { SlidesGuardError, slidesFetch } from "./slides-api.js";
import { TasksGuardError, tasksFetch } from "./tasks-api.js";

/**
 * The most accounts one check asks. A Worker on the free plan may make 50
 * subrequests per invocation, and each account costs two here (a token refresh
 * and the Apps Script question) beside its health on the page the result is
 * shown on.
 */
export const CHECK_ACCOUNTS = 8;
/** The most accounts asked about one API: a second one only when the first gave no verdict. */
const ATTEMPTS = 2;

/** An id in Drive's alphabet that no file has: the request that shows an API with no list to ask for is answering. */
export const NO_SUCH_FILE = "gmux-api-check-no-such-file";

export type ApiResult =
	| { state: "enabled"; note?: string }
	| { state: "disabled" }
	/** Never a guess at either of the others. `reasons` is a sentence for each thing that stood in the way. */
	| { state: "unknown"; reasons: string[] };

export interface ApiStatus {
	name: string;
	/** Where the project's owner enables it. */
	enableUrl: string;
	/** What to know before enabling it. */
	about?: string;
	result: ApiResult;
}

/** Where one account stands with Apps Script, whose API each account also has to switch on for itself. */
export interface ScriptAccount {
	email: string;
	/** `on`: Google answered for it. `off`: its own setting is off. `unknown`: couldn't be told, and `reason` says why. */
	state: "on" | "off" | "unknown";
	reason?: string;
}

export interface ApiCheck {
	apis: ApiStatus[];
	script: ScriptAccount[];
	/** Accounts whose grant couldn't be used at all, each with what to do about it. */
	unreachable: { email: string; sentence: string }[];
	/** Accounts past CHECK_ACCOUNTS, which weren't asked anything. */
	notAsked: string[];
}

/** A connected account with a fresh token. */
interface Asker extends AccessTokenResult {
	account: Account;
}

/** What one request showed: the API answered it, or it didn't and this is why that settles nothing. */
type Answer = { served: true; note?: string } | { served: false; reason: string };

interface Probe {
	name: string;
	/** The API's name in the Cloud Console's library. */
	library: string;
	about?: string;
	scopes: readonly ScopeNeed[];
	/** Throws one of the error classes when Google couldn't be asked, or says the API is off. */
	ask: (asker: Asker, env: Env, client: GoogleClient) => Promise<Answer>;
}

const SCRIPT = "Google Apps Script API";

// Each of these is a request built here from constants, so a guard refusing one is a bug and not Google being away.
const GUARD_ERRORS = [
	FormsGuardError,
	GmailGuardError,
	PeopleGuardError,
	ScriptGuardError,
	SheetsGuardError,
	SlidesGuardError,
	TasksGuardError,
];

/** The response to a request, with a network failure mapped to the upstream class. */
async function reach(account: string, send: () => Promise<Response>): Promise<Response> {
	try {
		return await send();
	} catch (error) {
		if (GUARD_ERRORS.some((guard) => error instanceof guard)) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/** Whether an answer is the API's own JSON "not found", rather than a 404 from something in front of it. */
async function saysNotFound(response: Response): Promise<boolean> {
	if (response.status !== 404) return false;
	try {
		return record(record(await response.clone().json())?.error)?.code === 404;
	} catch {
		return false;
	}
}

/** Reads an answer to a list (`missing` false) or to NO_SUCH_FILE (`missing` true). */
async function verdict(account: string, response: Response, name: string, missing = false): Promise<Answer> {
	if (response.ok || (missing && (await saysNotFound(response)))) {
		await response.body?.cancel();
		return { served: true };
	}
	throw await apiError(account, response, name);
}

const onePage = (name: string) => new URLSearchParams({ [name]: "1" });

const list =
	(name: string, send: (token: string) => Promise<Response>, missing = false): Probe["ask"] =>
	async ({ account, accessToken }) =>
		verdict(account.email, await reach(account.email, () => send(accessToken)), name, missing);

/** A path through Drive's guard, which maps a network failure itself. */
const drive =
	(name: string, path: string, missing = false): Probe["ask"] =>
	async ({ account, accessToken }) =>
		verdict(account.email, await driveRequest(accessToken, account.email, path), name, missing);

const CHAT_SETUP = "open its Configuration tab and save a name, an avatar and a description";

/** Every API with one answer for the whole project, in the order the setup page lists them. Apps Script is asked apart. */
const PROBES: readonly Probe[] = [
	{
		name: "Gmail API",
		library: "gmail",
		scopes: MAIL_READ_SCOPES,
		ask: list("Gmail API", (token) => gmailFetch(token, "/gmail/v1/users/me/labels")),
	},
	{
		name: DRIVE_API,
		library: "drive",
		scopes: DRIVE_READ_SCOPES,
		ask: drive(DRIVE_API, `${DRIVE_PREFIX}files?pageSize=1&fields=files(id)`),
	},
	{
		name: DOCS_API,
		library: "docs",
		scopes: DRIVE_READ_SCOPES,
		ask: drive(DOCS_API, `${DOCS_ROOT}/${NO_SUCH_FILE}?fields=documentId`, true),
	},
	{
		name: "Google Sheets API",
		library: "sheets",
		scopes: DRIVE_READ_SCOPES,
		ask: list(
			"Google Sheets API",
			(token) => sheetsFetch(token, { method: "GET", endpoint: { kind: "spreadsheet", spreadsheetId: NO_SUCH_FILE } }),
			true,
		),
	},
	{
		name: "Google Slides API",
		library: "slides",
		scopes: SLIDES_READ_SCOPES,
		ask: list(
			"Google Slides API",
			(token) => slidesFetch(token, { endpoint: { kind: "presentation", presentationId: NO_SUCH_FILE } }),
			true,
		),
	},
	{
		name: "Google Forms API",
		library: "forms",
		scopes: FORMS_READ_SCOPES,
		ask: list(
			"Google Forms API",
			(token) => formsFetch(token, { method: "GET", endpoint: { kind: "form", formId: NO_SUCH_FILE } }),
			true,
		),
	},
	{
		name: "Google Calendar API",
		library: "calendar-json",
		scopes: CALENDAR_SCOPES,
		// Through the Calendar layer, the only file that may call its guard.
		ask: async ({ account }, env, client) => {
			const listed = await listCalendars(env, client, account.email);
			return isRefusal(listed)
				? { served: false, reason: `Google refused the question for ${account.email}.` }
				: { served: true };
		},
	},
	{
		name: "Google Tasks API",
		library: "tasks",
		scopes: TASKS_SCOPES,
		ask: list("Google Tasks API", (token) =>
			tasksFetch(token, { method: "GET", endpoint: { kind: "taskLists" }, query: onePage("maxResults") }),
		),
	},
	{
		name: "People API",
		library: "people",
		about: "The one for contacts.",
		scopes: CONTACTS_READ_SCOPES,
		ask: list("People API", (token) =>
			peopleFetch(token, { method: "GET", endpoint: { kind: "contactGroups" }, query: onePage("pageSize") }),
		),
	},
];

const CHAT_PROBE: Probe = {
	name: "Google Chat API",
	library: "chat",
	about: "Optional, and for Google Workspace accounts only.",
	scopes: CHAT_READ_SCOPES,
	// Through the Chat layer, which knows Chat's own ways of saying no. Two of them come from the Chat API
	// itself, so it is enabled: with it off, a personal account with no Chat app set up is told SERVICE_DISABLED.
	ask: async ({ account }, env, client) => {
		const listed = await listSpaces(env, client, account, { kind: "all", limit: 1, nameBudget: 0 });
		if (isUnavailable(listed)) {
			if (listed.unavailable === "no_chat_access") {
				return { served: true, note: `${account.email} isn't a Google Workspace account, so it can't use Chat.` };
			}
			if (listed.unavailable === "app_not_found") {
				return {
					served: true,
					note: `Google found no Chat app for this project when asked as ${account.email}. If you haven't set one up, ${CHAT_SETUP}. An account that isn't a Google Workspace one can be told this too.`,
				};
			}
			return { served: false, reason: `${account.email} hasn't granted gmux the Chat permissions.` };
		}
		return isRefusal(listed)
			? { served: false, reason: `Google refused the question for ${account.email}.` }
			: { served: true };
	},
};

const covers = (granted: readonly string[], needs: readonly ScopeNeed[]) =>
	needs.every((need) =>
		typeof need === "string" ? granted.includes(need) : need.some((scope) => granted.includes(scope)),
	);

/** Google's word that this API is off in the project. A rejected OAuth client is the same class, and says nothing about an API. */
const saysDisabled = (error: unknown, name: string) =>
	error instanceof MisconfiguredError && error.missing.includes(name);

/** What to tell the owner about a failure. Anything that isn't one of the three classes is a bug, and is rethrown. */
function sentenceOf(error: unknown, email: string): string {
	const described = describeError(error);
	if (!described) throw error;
	return described.sentence.includes(email) ? described.sentence : `${email}: ${described.sentence}`;
}

const NOBODY = "No connected account could be asked.";

async function checkOne(probe: Probe, askers: readonly Asker[], env: Env, client: GoogleClient): Promise<ApiResult> {
	if (askers.length === 0) return { state: "unknown", reasons: [NOBODY] };
	const able = askers.filter(({ scopes }) => covers(scopes, probe.scopes));
	if (able.length === 0) {
		return { state: "unknown", reasons: ["No account that could be asked has granted the permission this needs."] };
	}
	const reasons: string[] = [];
	for (const asker of able.slice(0, ATTEMPTS)) {
		try {
			const answer = await probe.ask(asker, env, client);
			if (answer.served) return { state: "enabled", ...(answer.note ? { note: answer.note } : {}) };
			reasons.push(answer.reason);
		} catch (error) {
			if (saysDisabled(error, probe.name)) return { state: "disabled" };
			reasons.push(sentenceOf(error, asker.account.email));
		}
	}
	return { state: "unknown", reasons };
}

const SETTING_OFF = 'its own "Google Apps Script API" setting is off';

/** One account's Apps Script answer, and whether it was Google saying the project hasn't enabled the API. */
async function checkScript(asker: Asker): Promise<ScriptAccount & { disabled?: true }> {
	const { email } = asker.account;
	if (!covers(asker.scopes, SCRIPT_PROCESSES_SCOPES)) {
		return { email, state: "unknown", reason: "it hasn't granted gmux the Apps Script permissions" };
	}
	try {
		const response = await reach(email, () =>
			scriptFetch(asker.accessToken, {
				method: "GET",
				endpoint: { kind: "processes" },
				query: onePage("pageSize"),
			}),
		);
		if (response.ok) {
			await response.body?.cancel();
			return { email, state: "on" };
		}
		const refusal = await scriptRefusal(response);
		if (refusal?.settingOff === "said") return { email, state: "off", reason: SETTING_OFF };
		if (refusal?.settingOff === "likely") {
			return { email, state: "unknown", reason: `Google answered with an error it also sends when ${SETTING_OFF}` };
		}
		if (refusal) return { email, state: "unknown", reason: "Google refused the question" };
		throw await apiError(email, response, SCRIPT);
	} catch (error) {
		if (saysDisabled(error, SCRIPT)) {
			return { email, state: "unknown", reason: "can't be told until the API is enabled", disabled: true };
		}
		return { email, state: "unknown", reason: sentenceOf(error, email) };
	}
}

/** The project's side of Apps Script, from every account's answer. An account's own setting being off proves neither way. */
function scriptResult(answers: readonly (ScriptAccount & { disabled?: true })[]): ApiResult {
	if (answers.some(({ state }) => state === "on")) return { state: "enabled" };
	if (answers.some(({ disabled }) => disabled)) return { state: "disabled" };
	return {
		state: "unknown",
		reasons: [answers.length === 0 ? NOBODY : "No account got an answer that settles it. Each account's is below."],
	};
}

/** Asks Google about every API gmux calls. Keeps nothing: a check is as good as the moment it was made. */
export async function checkApis(env: Env, client: GoogleClient, accounts: readonly Account[]): Promise<ApiCheck> {
	const askers: Asker[] = [];
	const unreachable: ApiCheck["unreachable"] = [];
	const asked = accounts.slice(0, CHECK_ACCOUNTS);
	const grants = await Promise.all(
		asked.map(async (account) => {
			try {
				return { account, ...(await getAccessToken(env, client, account.email)) };
			} catch (error) {
				return { email: account.email, sentence: sentenceOf(error, account.email) };
			}
		}),
	);
	for (const grant of grants) {
		if (grant.sentence !== undefined) unreachable.push(grant);
		else askers.push(grant);
	}

	const [project, answers, chat] = await Promise.all([
		Promise.all(PROBES.map((probe) => checkOne(probe, askers, env, client))),
		Promise.all(askers.map(checkScript)),
		checkOne(CHAT_PROBE, askers, env, client),
	]);
	const status = (probe: Pick<Probe, "name" | "library" | "about">, result: ApiResult): ApiStatus => ({
		name: probe.name,
		enableUrl: `https://console.cloud.google.com/apis/library/${probe.library}.googleapis.com`,
		...(probe.about ? { about: probe.about } : {}),
		result,
	});
	return {
		apis: [
			...PROBES.map((probe, index) => status(probe, project[index])),
			status({ name: SCRIPT, library: "script" }, scriptResult(answers)),
			status(CHAT_PROBE, chat),
		],
		script: answers.map(({ email, state, reason }) => ({ email, state, ...(reason ? { reason } : {}) })),
		unreachable,
		notAsked: accounts.slice(CHECK_ACCOUNTS).map(({ email }) => email),
	};
}
