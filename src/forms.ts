// The Forms layer: create a form, read one, change it through Google's batch
// update, read its responses, and set whether it is published. Every request
// goes through formsFetch (src/forms-api.ts); this file builds no Forms URL of
// its own. Finding a form is Drive's job (drive_search), and putting a new one
// in a folder is Drive's move (src/drive-files.ts).
//
// Which calls to make, and what the live API does with them, come from
// taylorwilsdon/google_workspace_mcp (MIT licence, gforms/forms_tools.py): a
// create takes a title and a document title and nothing else, so a description
// goes in a follow-up batch update whose failure must never invite a second
// create; a form's items are read as question items, grids of row questions,
// page breaks, text, images and videos; Google leaves a zero score out of a
// graded answer. The code is gmux's own.
//
// Proto3 JSON: Google leaves an empty list or map out of a Forms answer. A
// form with no `items` has none, and a response page with no `responses` has
// none. That is unlike Drive, where a missing list is an answer that can't be
// read.
//
// Nothing here emails or notifies anyone. Forms has no call that does, apart
// from watches (Pub/Sub pushes), which the guard can't reach.

import { FORMS_READ_SCOPES, FORMS_RESPONSES_SCOPES, FORMS_WRITE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, text } from "./api-shapes.js";
import { type Declined, driveRefusal, type MoveResult, moveFile, type Unconfirmed } from "./drive-files.js";
import type { Env } from "./env.js";
import { describeError, errorLine, UpstreamUnavailableError } from "./errors.js";
import {
	FormsGuardError,
	type FormsPublishCapability,
	type FormsRequest,
	formsFetch,
	isFormId,
	isFormsPublishCapability,
} from "./forms-api.js";
import { apiError, type GoogleClient } from "./google.js";

const FORMS = "Google Forms API";

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing came back. `server_error`:
 * Google answered with a 5xx, which says nothing about whether the write was
 * applied first. None is a failure to retry blind: retrying a create makes a
 * second form, and retrying a batch update applies its requests twice.
 */
export interface Unsettled {
	unconfirmed: "unreadable_answer" | "no_answer" | "server_error";
	/** The HTTP status of a `server_error`. */
	status?: number;
}

export function isUnsettled(value: object): value is Unsettled {
	return "unconfirmed" in value;
}

/** A request to Forms, with a network throw mapped to the upstream class. */
async function call(accessToken: string, account: string, request: FormsRequest): Promise<Response> {
	try {
		return await formsFetch(accessToken, request);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof FormsGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
}

/**
 * What a non-2xx Forms answer amounts to. A form is a Drive file and Forms
 * answers in the same family of statuses, so driveRefusal classifies them: a
 * 404 is an id that isn't visible, a 400 is Google rejecting the request (a
 * stale revision, an index out of range, a field it doesn't take), and a 403
 * that isn't about scope, an API that is off, or a rate limit is Google
 * refusing this for this form. Everything else is mapped by apiError, which
 * names the Google Forms API when it isn't enabled.
 */
async function answerOf(account: string, response: Response, kind: "read" | "write"): Promise<Response | Refusal> {
	if (response.ok) return response;
	const refusal = await driveRefusal(response, kind);
	if (refusal) return refusal;
	throw await apiError(account, response, FORMS);
}

/** A read: Google's refusal comes back as a value, every other failure is thrown as one of the three classes. */
async function callRead(accessToken: string, account: string, request: FormsRequest): Promise<Response | Refusal> {
	return answerOf(account, await call(accessToken, account, request), "read");
}

/**
 * A write that must not be repeated blind: a create, or a batch update. Once
 * the request is on its way, no answer and a 5xx answer both leave the outcome
 * unknown, so neither is reported as an outage to retry.
 */
async function sendOnce(
	accessToken: string,
	account: string,
	request: FormsRequest,
): Promise<Response | Refusal | Unsettled> {
	let response: Response;
	try {
		response = await formsFetch(accessToken, request);
	} catch (error) {
		if (error instanceof FormsGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	if (response.status >= 500) return { unconfirmed: "server_error", status: response.status };
	return answerOf(account, response, "write");
}

/** A 2xx answer's body as a JSON object, or undefined when it can't be read as one. */
async function readable(response: Response): Promise<Record<string, unknown> | undefined> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// fall through: the answer just can't be read
	}
	return undefined;
}

const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);

/** The two publish flags as a write sets them. */
export interface PublishFlags {
	isPublished: boolean;
	isAcceptingResponses: boolean;
}

export type PublishFlag = keyof PublishFlags;

/**
 * Whether a form is published and taking responses, as far as Google said. A
 * flag is undefined when Google sent something there that isn't true or
 * false. A flag Google left out is read as false, because that is how proto3
 * JSON writes false, and `absent` names it so a result can show the inference.
 */
export interface PublishState {
	isPublished?: boolean;
	isAcceptingResponses?: boolean;
	/** The flags Google's answer didn't carry, read here as false. */
	absent: PublishFlag[];
}

function toPublishState(raw: unknown): PublishState | undefined {
	const settings = record(raw);
	// No publish settings at all is a legacy form, or an answer that doesn't say.
	if (!settings) return undefined;
	const state = record(settings.publishState) ?? {};
	const absent: PublishFlag[] = [];
	const read = (name: PublishFlag) => {
		if (!Object.hasOwn(state, name)) {
			absent.push(name);
			return false;
		}
		return flag(state[name]);
	};
	return { isPublished: read("isPublished"), isAcceptingResponses: read("isAcceptingResponses"), absent };
}

/** A form as Google's answer describes it. A field Google left out is undefined, never made up. */
export interface Form {
	formId?: string;
	title?: string;
	documentTitle?: string;
	description?: string;
	/** The revision this answer describes, for a batch update's write control. */
	revisionId?: string;
	/** The link people fill the form in at. */
	responderUri?: string;
	/** The Google Sheet responses are copied into, when there is one. */
	linkedSheetId?: string;
	/**
	 * Undefined when Google's answer has no publish settings. Google says that
	 * is a legacy form, one made before forms could be published and
	 * unpublished: it takes responses whenever its own settings say so.
	 */
	publish?: PublishState;
	/** The form's settings as Google returned them (quiz, email collection). */
	settings?: Record<string, unknown>;
	/** Every item, in form order, as Google returned it. Empty when the answer listed none. */
	items: Record<string, unknown>[];
}

/** Lenient, as Drive's readers are: a field Google left out falls back, it doesn't throw. */
export function toForm(raw: Record<string, unknown>): Form {
	const info = record(raw.info);
	return {
		formId: text(raw.formId),
		title: text(info?.title),
		documentTitle: text(info?.documentTitle),
		description: text(info?.description),
		revisionId: text(raw.revisionId),
		responderUri: text(raw.responderUri),
		linkedSheetId: text(raw.linkedSheetId),
		publish: toPublishState(raw.publishSettings),
		settings: record(raw.settings),
		items: (Array.isArray(raw.items) ? raw.items : []).map((item) => record(item) ?? {}),
	};
}

/** What a question id in a response refers to: its item's title, and for a grid, the row's. */
export interface QuestionLabel {
	title: string;
	row?: string;
}

/**
 * Every question id in a form, with the title it was asked under. A grid's
 * rows are questions of their own, each under the grid's title and its row's.
 * A plain object would let an id such as `__proto__` find something Google
 * never sent, so this is a Map.
 */
export function questionLabels(form: Form): Map<string, QuestionLabel> {
	const labels = new Map<string, QuestionLabel>();
	for (const item of form.items) {
		const title = text(item.title) ?? "";
		const question = record(record(item.questionItem)?.question);
		const id = text(question?.questionId);
		if (id !== undefined) labels.set(id, { title });
		const group = record(item.questionGroupItem);
		for (const raw of Array.isArray(group?.questions) ? group.questions : []) {
			const row = record(raw);
			const rowId = text(row?.questionId);
			if (rowId !== undefined) labels.set(rowId, { title, row: text(record(row?.rowQuestion)?.title) ?? "" });
		}
	}
	return labels;
}

async function fetchForm(accessToken: string, account: string, formId: string): Promise<Form | Refusal> {
	const response = await callRead(accessToken, account, { method: "GET", endpoint: { kind: "form", formId } });
	return isRefusal(response) ? response : toForm(await json(response, account));
}

/** One form: its info, settings, publish state, revision and every item. */
export async function readForm(
	env: Env,
	client: GoogleClient,
	account: string,
	formId: string,
): Promise<Form | Refusal> {
	const accessToken = await hasScopes(env, client, account, FORMS_READ_SCOPES);
	return fetchForm(accessToken, account, formId);
}

/** How a batch update should treat a form that changed since the caller read it. */
export type WriteControl = { requiredRevisionId: string } | { targetRevisionId: string };

export interface BatchResult {
	/** One reply per request, in order, as Google returned them. Empty when the answer listed none. */
	replies: Record<string, unknown>[];
	/** The form after the change, which gmux always asks for. Undefined when the answer didn't carry it. */
	form?: Form;
	/** The revision the write produced, from the answer's own write control. */
	revisionId?: string;
}

async function sendBatch(
	accessToken: string,
	account: string,
	formId: string,
	requests: unknown[],
	writeControl: WriteControl | undefined,
): Promise<BatchResult | Refusal | Unsettled> {
	const answer = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "batchUpdate", formId },
		// gmux always asks for the form back: every later edit is by index, and the answer is what shows the new order.
		body: { requests, includeFormInResponse: true, ...(writeControl ? { writeControl } : {}) },
	});
	if (!(answer instanceof Response)) return answer;
	const body = await readable(answer);
	if (!body) return { unconfirmed: "unreadable_answer" };
	const form = record(body.form);
	const control = record(body.writeControl);
	return {
		replies: (Array.isArray(body.replies) ? body.replies : []).map((reply) => record(reply) ?? {}),
		form: form ? toForm(form) : undefined,
		revisionId: text(control?.requiredRevisionId) ?? text(control?.targetRevisionId),
	};
}

/**
 * Applies Google's own batch-update requests to one form, in order, all or
 * none. Not repeatable: see Unsettled.
 */
export async function batchUpdateForm(
	env: Env,
	client: GoogleClient,
	account: string,
	formId: string,
	requests: unknown[],
	writeControl?: WriteControl,
): Promise<BatchResult | Refusal | Unsettled> {
	const accessToken = await hasScopes(env, client, account, FORMS_WRITE_SCOPES);
	return sendBatch(accessToken, account, formId, requests, writeControl);
}

export interface AppendedItem {
	/** Where the item was asked to go. */
	index: number;
	result: BatchResult;
}

/** gmux's own reason for not attempting a write. No write was made. */
export interface NotAttempted {
	declined: string;
}

/**
 * Adds one item to a form. Without `index` it goes at the end: the form is
 * read first for its item count, and the write is then tied to the revision
 * that was read, so a form someone changed in between is refused by Google
 * and the item never lands at a stale position. When that read reports no
 * revision there is nothing to tie the write to, and it is declined, not sent
 * untied.
 */
export async function appendItem(
	env: Env,
	client: GoogleClient,
	account: string,
	formId: string,
	item: Record<string, unknown>,
	index?: number,
): Promise<AppendedItem | Refusal | Unsettled | NotAttempted> {
	const accessToken = await hasScopes(env, client, account, FORMS_WRITE_SCOPES);
	let at = index;
	let writeControl: WriteControl | undefined;
	if (at === undefined) {
		const form = await fetchForm(accessToken, account, formId);
		if (isRefusal(form)) return form;
		at = form.items.length;
		if (!form.revisionId) {
			return {
				declined:
					"Google's answer for this form carried no revision id, so the end of the form can't be pinned: someone else's change could move it between the read and the write. Give `index` to say where the question goes.",
			};
		}
		writeControl = { requiredRevisionId: form.revisionId };
	}
	const request = { createItem: { item, location: { index: at } } };
	const result = await sendBatch(accessToken, account, formId, [request], writeControl);
	return isRefusal(result) || isUnsettled(result) ? result : { index: at, result };
}

/**
 * Why a step after the create didn't confirm. The form exists either way, so
 * none of these is the create failing.
 */
export type StepFailure =
	| { refusal: Refusal }
	| { declined: string }
	| { unsettled: Unsettled }
	/** One of the three error classes, as its one-line form. */
	| { error: string }
	/** Anything else thrown: a bug in gmux, kept here so it can't hide the id of a form that now exists. */
	| { bug: string }
	/** The step was never started. */
	| { skipped: true };

/** A publish gmux didn't attempt because the account's "Forms: publish" switch is off. No request was built. */
export interface SwitchedOff {
	switchedOff: "forms-publish";
}

export function isSwitchedOff(value: unknown): value is SwitchedOff {
	return typeof value === "object" && value !== null && (value as SwitchedOff).switchedOff === "forms-publish";
}

export interface NewForm {
	title: string;
	documentTitle?: string;
	description?: string;
	/** True to create it published. Otherwise gmux asks Google for an unpublished form. */
	publish: boolean;
	/** A Drive folder to move the new form into. */
	folderId?: string;
}

export interface CreatedForm {
	/** The form as the create's answer describes it, with the description step's answer on top when that was read. */
	form: Form;
	/** Set when a description was asked for: whether it was applied. */
	description?: "applied" | StepFailure;
	/** Set when a folder was asked for: Drive's move result, or why it didn't happen. */
	moved?: MoveResult | StepFailure;
	/**
	 * True when the id in Google's answer isn't one gmux will put in a request
	 * path. The form exists, and no later step was started.
	 */
	unusableId?: true;
}

/**
 * A thrown error as a step failure. Everywhere else an unrecognised error is
 * rethrown; here the create has already succeeded, and rethrowing would lose
 * the new form's id, so the bug is reported beside it.
 */
function stepError(error: unknown): StepFailure {
	if (describeError(error)) return { error: errorLine(error) };
	return { bug: error instanceof Error ? `${error.name}: ${error.message}` : "an unknown error" };
}

function moveOutcome(moved: MoveResult | Refusal | Declined | Unconfirmed): MoveResult | StepFailure {
	if ("refused" in moved) return { refusal: moved };
	if ("declined" in moved) return { declined: moved.declined };
	if ("unconfirmed" in moved) return { unsettled: { unconfirmed: moved.unconfirmed } };
	return moved;
}

/**
 * Creates a form. Google's create takes the title and the document title and
 * refuses everything else, so a description is applied by a second request,
 * and a folder by a Drive move after that. Once the create has answered, the
 * form exists: a later step that fails is reported beside the form's id, never
 * as the create failing.
 *
 * Unless `publish` is set the create asks for an unpublished form
 * (`unpublished=true`), which doesn't take responses until
 * forms_set_publish_settings publishes it. The create itself isn't repeatable:
 * see Unsettled.
 */
export async function createForm(
	env: Env,
	client: GoogleClient,
	account: string,
	form: NewForm,
	capability: FormsPublishCapability | null,
): Promise<CreatedForm | Refusal | Unsettled | SwitchedOff> {
	// Checked before anything else, a token refresh included: creating a form published is publishing.
	if (form.publish && !isFormsPublishCapability(capability)) return { switchedOff: "forms-publish" };
	const accessToken = await hasScopes(env, client, account, FORMS_WRITE_SCOPES);
	const answer = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "forms" },
		query: new URLSearchParams({ unpublished: form.publish ? "false" : "true" }),
		publish: form.publish ? capability : null,
		body: { info: { title: form.title, ...(form.documentTitle ? { documentTitle: form.documentTitle } : {}) } },
	});
	if (!(answer instanceof Response)) return answer;
	const body = await readable(answer);
	if (!body) return { unconfirmed: "unreadable_answer" };
	const created: CreatedForm = { form: toForm(body) };
	const formId = created.form.formId;
	// Without an id there is nothing to describe or move. The tool says so.
	if (formId === undefined) return created;
	// Checked once, here: an id the guard would refuse must not turn the later steps into thrown errors.
	if (!isFormId(formId)) {
		created.unusableId = true;
		if (form.description) created.description = { skipped: true };
		if (form.folderId) created.moved = { skipped: true };
		return created;
	}

	if (form.description) {
		try {
			const request = { updateFormInfo: { info: { description: form.description }, updateMask: "description" } };
			const described = await sendBatch(accessToken, account, formId, [request], undefined);
			if (isRefusal(described)) created.description = { refusal: described };
			else if (isUnsettled(described)) created.description = { unsettled: described };
			else {
				created.description = "applied";
				// The newer answer wins, but a field it left out keeps what the create said.
				if (described.form) {
					const newer = Object.fromEntries(Object.entries(described.form).filter(([, value]) => value !== undefined));
					created.form = { ...created.form, ...newer, publish: described.form.publish ?? created.form.publish };
				}
			}
		} catch (error) {
			created.description = stepError(error);
		}
	}
	if (form.folderId) {
		try {
			created.moved = moveOutcome(await moveFile(env, client, account, formId, { to: form.folderId }));
		} catch (error) {
			created.moved = stepError(error);
		}
	}
	return created;
}

export interface PublishChange {
	/** The form as it stood just before the write. */
	before: Form;
	/** What was asked for. */
	asked: PublishFlags;
	/** The publish state in Google's answer to the write, or undefined when the answer didn't carry one. */
	after?: PublishState;
}

/**
 * Sets whether a form is published and whether it takes responses. The form is
 * read first, so the result can say what changed and name the form.
 *
 * Setting the same state twice leaves it as it is, so the call is safe to
 * repeat. Its outcome still matters when it isn't known: after a publish that
 * got no answer, or a 5xx, the form may be live. So the write goes through
 * sendOnce, and those come back as Unsettled for the tool to say so, not as an
 * outage.
 *
 * Publishing makes a form reachable by people outside the account, so this
 * takes the publish capability (src/forms-api.ts), which exists only for an
 * account whose "Forms: publish" switch is on, and checks it first.
 */
export async function setPublishState(
	env: Env,
	client: GoogleClient,
	account: string,
	formId: string,
	asked: PublishFlags,
	capability: FormsPublishCapability | null,
): Promise<PublishChange | Refusal | Unsettled | SwitchedOff> {
	// Checked before anything else, a token refresh and the read of the form included.
	if (!isFormsPublishCapability(capability)) return { switchedOff: "forms-publish" };
	const accessToken = await hasScopes(env, client, account, FORMS_WRITE_SCOPES);
	const before = await fetchForm(accessToken, account, formId);
	if (isRefusal(before)) return before;
	const answer = await sendOnce(accessToken, account, {
		method: "POST",
		endpoint: { kind: "publishSettings", formId },
		body: { publishSettings: { publishState: { ...asked } }, updateMask: "publishState" },
		publish: capability,
	});
	if (!(answer instanceof Response)) return answer;
	const body = await readable(answer);
	if (!body) return { unconfirmed: "unreadable_answer" };
	return { before, asked, after: toPublishState(body.publishSettings) };
}

/** One uploaded file in an answer: a Drive file, named and never fetched. */
export interface UploadedFile {
	fileId?: string;
	fileName?: string;
	mimeType?: string;
}

/** One answer of a response, as Google returned it. */
export interface Answer {
	/** The key Google filed the answer under: the question's id. */
	questionId: string;
	/** Text values, one per choice ticked. Undefined when the answer isn't text. */
	values?: string[];
	/** Uploaded files. Undefined when the answer isn't a file upload. */
	files?: UploadedFile[];
	/** The quiz grade, when the form is a quiz and the answer was graded. Google leaves a zero score out. */
	grade?: { score?: number; correct?: boolean; feedback?: string };
}

/** One submission. Other people's data: nothing here is interpreted. */
export interface FormResponse {
	responseId?: string;
	createTime?: string;
	lastSubmittedTime?: string;
	/** The respondent's address, when the form collects it. */
	respondentEmail?: string;
	/** Set only for a graded quiz response, and left out by Google when it is zero. */
	totalScore?: number;
	/** In the order Google's answer lists them. Empty when it listed none. */
	answers: Answer[];
}

const number = (value: unknown) => (typeof value === "number" ? value : undefined);

function toAnswer(questionId: string, raw: unknown): Answer {
	const answer = record(raw) ?? {};
	const texts = record(answer.textAnswers);
	const uploads = record(answer.fileUploadAnswers);
	const grade = record(answer.grade);
	return {
		questionId,
		values: texts
			? (Array.isArray(texts.answers) ? texts.answers : []).map((item) => text(record(item)?.value) ?? "")
			: undefined,
		files: uploads
			? (Array.isArray(uploads.answers) ? uploads.answers : []).map((item) => {
					const file = record(item);
					return { fileId: text(file?.fileId), fileName: text(file?.fileName), mimeType: text(file?.mimeType) };
				})
			: undefined,
		grade: grade
			? { score: number(grade.score), correct: flag(grade.correct), feedback: text(record(grade.feedback)?.text) }
			: undefined,
	};
}

export function toResponse(raw: unknown): FormResponse {
	const response = record(raw) ?? {};
	return {
		responseId: text(response.responseId),
		createTime: text(response.createTime),
		lastSubmittedTime: text(response.lastSubmittedTime),
		respondentEmail: text(response.respondentEmail),
		totalScore: number(response.totalScore),
		// Own keys only, in Google's order.
		answers: Object.entries(record(response.answers) ?? {}).map(([id, answer]) => toAnswer(id, answer)),
	};
}

/**
 * The question titles for a response's answers, from one more read of the
 * form, or why that read gave none. Never a reason to fail the responses read
 * itself: the answers are still keyed by question id.
 */
export type Labels = Map<string, QuestionLabel> | { unjoined: string };

async function labelsOf(accessToken: string, account: string, formId: string): Promise<Labels> {
	try {
		const form = await fetchForm(accessToken, account, formId);
		if (!isRefusal(form)) return questionLabels(form);
		return { unjoined: form.refused === "not_found" ? "Google found no such form" : "Google refused to show the form" };
	} catch (error) {
		if (!describeError(error)) throw error;
		return { unjoined: errorLine(error) };
	}
}

export interface ResponsePage {
	responses: FormResponse[];
	/** Google's token for the next page: more responses exist. */
	nextPageToken?: string;
	labels: Labels;
}

export interface ResponseQuery {
	pageSize: number;
	pageToken?: string;
	/** Google's own filter: `timestamp > N` or `timestamp >= N`, N in RFC 3339 UTC. */
	filter?: string;
}

/**
 * One page of a form's responses, in Google's order, and the form's question
 * titles from a second read made alongside. Needs the full `drive` scope:
 * Google doesn't serve responses to drive.readonly.
 */
export async function listResponses(
	env: Env,
	client: GoogleClient,
	account: string,
	formId: string,
	query: ResponseQuery,
): Promise<ResponsePage | Refusal> {
	const accessToken = await hasScopes(env, client, account, FORMS_RESPONSES_SCOPES);
	const params = new URLSearchParams({ pageSize: String(query.pageSize) });
	if (query.pageToken) params.set("pageToken", query.pageToken);
	if (query.filter) params.set("filter", query.filter);
	const [response, labels] = await Promise.all([
		callRead(accessToken, account, { method: "GET", endpoint: { kind: "responses", formId }, query: params }),
		labelsOf(accessToken, account, formId),
	]);
	if (isRefusal(response)) return response;
	const body = await json(response, account);
	return {
		responses: (Array.isArray(body.responses) ? body.responses : []).map(toResponse),
		nextPageToken: text(body.nextPageToken) || undefined,
		labels,
	};
}

export interface OneResponse {
	response: FormResponse;
	labels: Labels;
}

/** One response of one form, with the form's question titles from a second read made alongside. */
export async function readResponse(
	env: Env,
	client: GoogleClient,
	account: string,
	formId: string,
	responseId: string,
): Promise<OneResponse | Refusal> {
	const accessToken = await hasScopes(env, client, account, FORMS_RESPONSES_SCOPES);
	const [response, labels] = await Promise.all([
		callRead(accessToken, account, { method: "GET", endpoint: { kind: "response", formId, responseId } }),
		labelsOf(accessToken, account, formId),
	]);
	if (isRefusal(response)) return response;
	return { response: toResponse(await json(response, account)), labels };
}
