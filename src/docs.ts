// The Docs write layer: create a document, read where its text sits, and
// edit that text: insert, append, replace or delete a range, replace every
// occurrence of a string, and style a range. Tables, images, paragraph
// styles, headers and footers, tab management, suggestions and comments are
// out (GMX-28). Every request goes through driveFetch (src/drive.ts), which
// allows `documents.create` and `documents.batchUpdate` and nothing else that
// writes to Docs; this file builds relative paths only.
//
// A batchUpdate can carry any of several dozen kinds of request, so the path
// allowlist isn't enough here. assertBatchBody holds the body to the four
// kinds this layer builds from typed arguments. Nothing a caller passes
// becomes a request of its own.
//
// Edits are index ranges, and an index is only right for the revision it was
// read from. So every edit that names an index is tied to a revision:
//
// - By index, the caller passes the revision id its read returned, and it goes
//   out as `writeControl.requiredRevisionId`. Google applies the edit only if
//   that is still the latest revision, and answers 400 otherwise.
// - By anchor text, the document is read in this same call, the text is found
//   in it, and that read's revision id goes out the same way, so a change
//   between the read and the write fails too.
// - Appending and replace-all name no index, and Google places them itself.
//
// A batchUpdate is atomic ("if any request is not valid, the entire request
// will fail and nothing will be applied"), so "nothing was changed" is true of
// every refused edit.
//
// Which requests each edit needs, the element field mask and several things
// learned against the live API come from taylorwilsdon/google_workspace_mcp
// (MIT licence: gdocs/docs_tools.py, gdocs/docs_helpers.py and
// gdocs/managers/batch_operation_manager.py): a replacement is a delete and
// then an insert at the range's start, in one batch; an edit without a tab id
// lands in the first tab; with tabs asked for, the field mask may name only
// the title and ids beside `tabs`; replace-all leaves `occurrencesChanged`
// out of its reply when nothing matched.

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import { type AnchorMatch, type DocTab, findAnchor, listTabs } from "./docs-structure.js";
import { DOCS_API, DOCS_ROOT, request } from "./drive.js";
import { type Declined, driveRefusal, isUnconfirmed, moveFile, type Unconfirmed } from "./drive-files.js";
import type { Env } from "./env.js";
import { errorLine, UpstreamUnavailableError } from "./errors.js";
import { apiError, errorReasonsOf, type GoogleClient } from "./google.js";
import { sanitizeOneLine } from "./mail-text.js";

/** The most text one edit may carry, in UTF-16 code units. */
export const TEXT_MAX = 1_000_000;

// What a structure read asks for: each element's index range, a paragraph's
// text runs, named style and list bullet, a table's cells, and nothing of the
// per-run styling, which is most of a document's size. `childTabs` is
// recursive and can't be masked further, so a nested tab comes back whole.
const CONTENT_FIELDS =
	"content(startIndex,endIndex," +
	"paragraph(elements(startIndex,endIndex,textRun(content,suggestedInsertionIds,suggestedDeletionIds)),paragraphStyle/namedStyleType,bullet)," +
	"table(tableRows/tableCells(startIndex,endIndex,content))," +
	"sectionBreak,tableOfContents)";
const STRUCTURE_FIELDS = `documentId,title,revisionId,tabs(tabProperties,childTabs,documentTab(body(${CONTENT_FIELDS})))`;

function documentPath(documentId: string, suffix = ""): string {
	return `${DOCS_ROOT}/${encodeURIComponent(documentId)}${suffix}`;
}

/** The link Docs itself uses for a document. Built from the id: no Docs API answer carries one. */
export function documentLink(documentId: string): string {
	return `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`;
}

interface Location {
	index: number;
	tabId?: string;
}

interface Range {
	startIndex: number;
	endIndex: number;
	tabId?: string;
}

/** The only requests a batchUpdate from gmux carries. */
export type DocsRequest =
	| { insertText: { text: string; location: Location } }
	| { insertText: { text: string; endOfSegmentLocation: { tabId?: string } } }
	| { deleteContentRange: { range: Range } }
	| {
			replaceAllText: {
				containsText: { text: string; matchCase: boolean };
				replaceText: string;
				tabsCriteria?: { tabIds: string[] };
			};
	  }
	| { updateTextStyle: { range: Range; textStyle: Record<string, unknown>; fields: string } };

const REQUEST_KINDS = ["insertText", "deleteContentRange", "replaceAllText", "updateTextStyle"];

function refuse(why: string): never {
	throw new Error(`gmux Docs code refused a batchUpdate: ${why}`);
}

/**
 * Throws unless `body` is a batchUpdate this layer may send: `requests`, each
 * exactly one of REQUEST_KINDS, and at most a `writeControl` that names a
 * required revision and nothing else (so not a write mode either: a suggested
 * edit can notify the document's owner). A failure here is a bug in the
 * calling code, never a caller's input.
 */
export function assertBatchBody(body: unknown): void {
	const top = record(body);
	if (!top || Array.isArray(body)) refuse("the body isn't an object");
	for (const key of Object.keys(top)) {
		if (key !== "requests" && key !== "writeControl") refuse(`unexpected field ${key}`);
	}
	if (!Array.isArray(top.requests) || top.requests.length === 0) refuse("no requests");
	for (const item of top.requests as unknown[]) {
		const keys = Object.keys(record(item) ?? {});
		if (Array.isArray(item) || keys.length !== 1 || !REQUEST_KINDS.includes(keys[0])) {
			refuse(`a request of kind ${keys.join("+") || "none"}`);
		}
	}
	if (top.writeControl !== undefined) {
		const control = record(top.writeControl);
		const keys = Object.keys(control ?? {});
		if (
			!control ||
			keys.length !== 1 ||
			keys[0] !== "requiredRevisionId" ||
			typeof control.requiredRevisionId !== "string"
		) {
			refuse("a write control other than a required revision");
		}
	}
}

/**
 * The Refusal a non-2xx Docs answer is, or undefined when it is a failure for
 * apiError. A 404 and a 400 are read as the Drive layer reads them
 * (driveRefusal). A 403 is a refusal only when it is `PERMISSION_DENIED` with
 * no reason at all, which is how the Docs API says the account can't open a
 * document, or can open it but not edit it: Google's answer about this
 * document, which neither a retry nor a reconnect changes. A 403 that names a
 * reason (a missing scope, a disabled API, a rate or quota limit, billing) is
 * about the grant or the project, and is left to apiError.
 */
async function docsRefusal(response: Response): Promise<Refusal | undefined> {
	// "read": a 409 from the Docs API is a clash to retry, not Drive's "the file changed underneath".
	if (response.status !== 403) return driveRefusal(response, "read");
	if ((await errorReasonsOf(response)).length > 0) return undefined;
	let status: string | undefined;
	try {
		status = text(record(record(await response.clone().json())?.error)?.status);
	} catch {
		status = undefined;
	}
	return status === "PERMISSION_DENIED" ? rejection(response.clone()) : undefined;
}

/** A document as a structure read returns it. A field Google left out is undefined, never made up. */
export interface DocumentRead {
	documentId?: string;
	title?: string;
	/** Names this exact state of the document, for this account, for about a day. */
	revisionId?: string;
	tabs: DocTab[];
}

async function fetchDocument(
	accessToken: string,
	account: string,
	documentId: string,
): Promise<DocumentRead | EditRefusal> {
	// No suggestionsViewMode: Google's default shows an editor the document with
	// pending suggestions inline, which is the document an edit's indices count.
	const path = `${documentPath(documentId)}?includeTabsContent=true&fields=${encodeURIComponent(STRUCTURE_FIELDS)}`;
	const response = await request(accessToken, account, path);
	if (!response.ok) {
		const refusal = await docsRefusal(response);
		// A read needs only view access, so a bare 403 here is a document the account can't open.
		if (refusal) return response.status === 403 ? { ...refusal, unseen: true } : refusal;
		throw await apiError(account, response, DOCS_API);
	}
	const body = await json(response, account);
	return {
		documentId: text(body.documentId),
		title: text(body.title),
		revisionId: text(body.revisionId),
		tabs: listTabs(body),
	};
}

/** One document's tabs and the content of each, with every element's index range, and its revision id. */
export async function readDocument(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
): Promise<DocumentRead | EditRefusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	return fetchDocument(accessToken, account, documentId);
}

/** What Google returned for an edit it applied. */
export interface Applied {
	documentId?: string;
	/** The document's revision after the edit. */
	revisionId?: string;
	replies: unknown[];
}

// A write whose outcome isn't known, in the Drive layer's shape:
// `unreadable_answer` when Google accepted it (2xx) with an answer that
// couldn't be read, so it probably happened; `no_answer` when the request went
// out and Google didn't answer or answered with a server error, so it may or
// may not have happened. Neither is a failure to retry blind.
export { isUnconfirmed, type Unconfirmed };

/** A refused edit. Nothing was changed. */
export interface EditRefusal extends Refusal {
	/**
	 * For a 400 to an edit tied to a revision: whether the document's revision
	 * is still the one the edit named. `changed` is a stale read; `same` means
	 * Google rejected the request itself; `unknown` when that couldn't be checked.
	 */
	revision?: "changed" | "same" | "unknown";
	/** A read Google answered with a bare 403: the account can't open the document. */
	unseen?: boolean;
}

/**
 * Whether `sent` is still the document's revision. Asked only after Google
 * has refused an edit, to tell a stale read from a bad request without
 * depending on the wording of Google's message. Not being able to ask is
 * `unknown`: the refusal is reported either way.
 */
async function revisionState(
	accessToken: string,
	account: string,
	documentId: string,
	sent: string,
): Promise<"changed" | "same" | "unknown"> {
	let response: Response;
	try {
		response = await request(accessToken, account, `${documentPath(documentId)}?fields=revisionId`);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("gmux Drive code")) throw error;
		return "unknown";
	}
	if (!response.ok) return "unknown";
	let now: string | undefined;
	try {
		now = text(record(await response.json())?.revisionId);
	} catch {
		now = undefined;
	}
	return now === undefined ? "unknown" : now === sent ? "same" : "changed";
}

/**
 * One batchUpdate. With `requiredRevisionId`, Google applies it only to that
 * revision.
 *
 * `repeatable` says what a request that went out and got no answer, or a
 * server error, means. An edit a caller can safely send again (one tied to a
 * revision the caller holds, which a second attempt would find stale if the
 * first had applied, or one that sets a value) fails as any reach failure
 * does. Any other edit may have been applied, and sending it again could apply
 * it twice, so it comes back as `no_answer`: not known, check first.
 */
async function batchUpdate(
	accessToken: string,
	account: string,
	documentId: string,
	requests: DocsRequest[],
	requiredRevisionId: string | undefined,
	repeatable: boolean,
): Promise<Applied | Unconfirmed | EditRefusal> {
	const body: Record<string, unknown> = { requests };
	if (requiredRevisionId !== undefined) body.writeControl = { requiredRevisionId };
	assertBatchBody(body);
	let response: Response;
	try {
		response = await request(accessToken, account, documentPath(documentId, ":batchUpdate"), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	} catch (error) {
		// `request` throws this class only for a fetch that threw; the guard's refusals are plain errors.
		if (!repeatable && error instanceof UpstreamUnavailableError) return { unconfirmed: "no_answer" };
		throw error;
	}
	if (!repeatable && response.status >= 500) return { unconfirmed: "no_answer" };
	if (response.ok) {
		let answer: Record<string, unknown> | undefined;
		try {
			answer = record(await response.json());
		} catch {
			answer = undefined;
		}
		if (!answer || Array.isArray(answer)) return { unconfirmed: "unreadable_answer" };
		return {
			documentId: text(answer.documentId),
			revisionId: text(record(answer.writeControl)?.requiredRevisionId),
			replies: Array.isArray(answer.replies) ? answer.replies : [],
		};
	}
	const refusal = await docsRefusal(response);
	if (!refusal) throw await apiError(account, response, DOCS_API);
	if (response.status === 400 && requiredRevisionId !== undefined) {
		return { ...refusal, revision: await revisionState(accessToken, account, documentId, requiredRevisionId) };
	}
	return refusal;
}

/** A tab as a read named it. */
export interface TabRef {
	id: string;
	title: string;
}

/** An edit Google applied, or accepted with an unreadable answer, and where it was aimed. */
export interface Edit {
	outcome: Applied | Unconfirmed;
	/** The index the edit starts at, and for a range the index just past it. Undefined where Google chose the place. */
	start?: number;
	end?: number;
	/** The tab id the request carried. Undefined means Google's default, the first tab. */
	tabId?: string;
	/** The tab as this call's own read named it, when it made one. */
	tab?: TabRef;
}

export type EditResult = Edit | EditRefusal | Declined;

/** Where one piece of text goes: an index from a structure read, or beside text found in the document now. */
export type Position = { tabId?: string } & (
	| { by: "index"; index: number; revisionId: string }
	| { by: "anchor"; anchor: string; side: "before" | "after" }
);

/** A range of existing text: indices from a structure read, or the extent of text found in the document now. */
export type RangeTarget = { tabId?: string } & (
	| { by: "index"; start: number; end: number; revisionId: string }
	| { by: "anchor"; anchor: string }
);

interface Found {
	match: AnchorMatch;
	tab: TabRef;
	revisionId: string;
}

const MATCHES_SHOWN = 10;

/** Reads the document and finds the one place `anchor` occurs in the tab an edit is aimed at. */
async function locate(
	accessToken: string,
	account: string,
	documentId: string,
	anchor: string,
	tabId: string | undefined,
): Promise<Found | EditRefusal | Declined> {
	const document = await fetchDocument(accessToken, account, documentId);
	if (isRefusal(document)) return document;
	const { tabs, revisionId } = document;
	if (tabs.length === 0) {
		return { declined: `Google returned no content for document ${documentId}, so the text couldn't be looked for.` };
	}
	// Fail closed: without the read's revision the edit couldn't be tied to the state the text was found in.
	if (revisionId === undefined) {
		return {
			declined: `Google didn't report a revision id for document ${documentId}, usually because ${account} can view it but not edit it. Without one the edit can't be tied to the document as gmux read it, so it wasn't sent.`,
		};
	}
	const tab = tabId === undefined ? tabs[0] : tabs.find((candidate) => candidate.id === tabId);
	if (!tab) {
		const known = tabs
			.slice(0, 30)
			.map((candidate) => `${sanitizeOneLine(candidate.id, 100)} ("${sanitizeOneLine(candidate.title, 100)}")`)
			.join(", ");
		return { declined: `Document ${documentId} has no tab with id ${tabId}. Its tabs: ${known}.` };
	}
	const name = `tab ${sanitizeOneLine(tab.id, 100) || "(no id)"} ("${sanitizeOneLine(tab.title, 100)}")`;
	if (!tab.content) return { declined: `Google returned no body for ${name} of document ${documentId}.` };
	const matches = findAnchor(tab.content, anchor);
	if (matches.length === 0) {
		return {
			declined: `The anchor text was not found in ${name} of document ${documentId}. It must match exactly, case and punctuation included (Docs often holds curly quotes), inside one paragraph. Read the text with docs_read_structure.`,
		};
	}
	if (matches.length > 1) {
		const at = matches
			.slice(0, MATCHES_SHOWN)
			.map((match) => match.start)
			.join(", ");
		const more = matches.length > MATCHES_SHOWN ? ` and ${matches.length - MATCHES_SHOWN} more` : "";
		return {
			declined: `The anchor text occurs ${matches.length} times in ${name} of document ${documentId} (at indices ${at}${more}). Give a longer anchor that occurs once, or use indices from docs_read_structure.`,
		};
	}
	return { match: matches[0], tab: { id: tab.id, title: tab.title }, revisionId };
}

const KEPT_LINE_BREAK =
	"the last line break of the body or of a table cell, or the one before a table, a table of contents or a section break";

async function applyEdit(
	accessToken: string,
	account: string,
	documentId: string,
	requests: DocsRequest[],
	where: Omit<Edit, "outcome">,
	revisionId: string | undefined,
	repeatable: boolean,
): Promise<Edit | EditRefusal> {
	const outcome = await batchUpdate(accessToken, account, documentId, requests, revisionId, repeatable);
	return isRefusal(outcome) ? outcome : { outcome, ...where };
}

/** Inserts `text` at one position. Nothing already there is replaced. */
export async function insertText(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	inserted: string,
	position: Position,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	let index: number;
	let tabId = position.tabId;
	let tab: TabRef | undefined;
	let revisionId: string | undefined;
	if (position.by === "index") {
		index = position.index;
		revisionId = position.revisionId;
	} else {
		const found = await locate(accessToken, account, documentId, position.anchor, position.tabId);
		if ("refused" in found || "declined" in found) return found;
		if (position.side === "after" && found.match.reachesParagraphEnd && !found.match.paragraphFollows) {
			return {
				declined: `The anchor text ends with ${KEPT_LINE_BREAK}, and the position after that isn't inside a paragraph, so Docs can't take text there. Leave the line break off the anchor, or use docs_append_text for the end of the document.`,
			};
		}
		index = position.side === "before" ? found.match.start : found.match.end;
		tab = found.tab;
		tabId = found.tab.id || undefined;
		revisionId = found.revisionId;
	}
	const location: Location = tabId === undefined ? { index } : { index, tabId };
	return applyEdit(
		accessToken,
		account,
		documentId,
		[{ insertText: { text: inserted, location } }],
		{ start: index, end: index + inserted.length, tabId, tab },
		revisionId,
		// By anchor a second attempt reads again and would find the anchor again: not repeatable.
		position.by === "index",
	);
}

/**
 * Adds `text` at the end of a tab's body, where Google puts it: immediately
 * before the body's final line break, so it continues the last paragraph
 * unless it starts with a line break of its own. No index is involved, so no
 * read and no revision.
 */
export async function appendText(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	appended: string,
	tabId?: string,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const endOfSegmentLocation = tabId === undefined ? {} : { tabId };
	return applyEdit(
		accessToken,
		account,
		documentId,
		[{ insertText: { text: appended, endOfSegmentLocation } }],
		{ tabId },
		undefined,
		false,
	);
}

interface ResolvedRange {
	range: Range;
	tab?: TabRef;
	revisionId?: string;
	/** Set for a range found by anchor. */
	match?: AnchorMatch;
}

async function resolveRange(
	accessToken: string,
	account: string,
	documentId: string,
	target: RangeTarget,
): Promise<ResolvedRange | EditRefusal | Declined> {
	if (target.by === "index") {
		const range: Range = { startIndex: target.start, endIndex: target.end };
		if (target.tabId !== undefined) range.tabId = target.tabId;
		return { range, revisionId: target.revisionId };
	}
	const found = await locate(accessToken, account, documentId, target.anchor, target.tabId);
	if ("refused" in found || "declined" in found) return found;
	const range: Range = { startIndex: found.match.start, endIndex: found.match.end };
	if (found.tab.id) range.tabId = found.tab.id;
	return { range, tab: found.tab, revisionId: found.revisionId, match: found.match };
}

/**
 * Deletes a range, and with `replacement` puts that text where it was: a
 * delete and then an insert at the range's start, in one atomic batch. The
 * text outside the range isn't touched.
 */
export async function replaceRange(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	target: RangeTarget,
	replacement?: string,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const resolved = await resolveRange(accessToken, account, documentId, target);
	if ("refused" in resolved || "declined" in resolved) return resolved;
	const { range, match } = resolved;
	if (match?.reachesParagraphEnd && !match.paragraphFollows) {
		return {
			declined: `The anchor text ends with ${KEPT_LINE_BREAK}, which Docs won't delete. Leave the line break off the anchor.`,
		};
	}
	const requests: DocsRequest[] = [{ deleteContentRange: { range } }];
	if (replacement !== undefined && replacement !== "") {
		const location: Location = { index: range.startIndex };
		if (range.tabId !== undefined) location.tabId = range.tabId;
		requests.push({ insertText: { text: replacement, location } });
	}
	return applyEdit(
		accessToken,
		account,
		documentId,
		requests,
		{ start: range.startIndex, end: range.endIndex, tabId: range.tabId, tab: resolved.tab },
		resolved.revisionId,
		target.by === "index",
	);
}

/** The character styling one call may set. Whatever is left out stays as it is. */
export interface TextStyleChange {
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strikethrough?: boolean;
	smallCaps?: boolean;
	/** Points. */
	fontSize?: number;
	fontFamily?: string;
	/** 100 to 900 in hundreds. Docs takes a weight only together with a family. */
	fontWeight?: number;
	/** `#RRGGBB`. */
	textColor?: string;
	backgroundColor?: string;
	linkUrl?: string;
	/** Takes the link off the range. */
	clearLink?: boolean;
	baselineOffset?: "NONE" | "SUPERSCRIPT" | "SUBSCRIPT";
}

function rgb(hex: string) {
	const channel = (at: number) => Number.parseInt(hex.slice(at, at + 2), 16) / 255;
	return { color: { rgbColor: { red: channel(1), green: channel(3), blue: channel(5) } } };
}

/**
 * The `textStyle` and field mask of an updateTextStyle. A field in the mask
 * with no value in the style is reset, which is how a link is cleared.
 */
export function textStyleOf(change: TextStyleChange): { textStyle: Record<string, unknown>; fields: string[] } {
	const textStyle: Record<string, unknown> = {};
	const fields: string[] = [];
	const set = (field: string, value: unknown) => {
		if (value === undefined) return;
		textStyle[field] = value;
		fields.push(field);
	};
	set("bold", change.bold);
	set("italic", change.italic);
	set("underline", change.underline);
	set("strikethrough", change.strikethrough);
	set("fontSize", change.fontSize === undefined ? undefined : { magnitude: change.fontSize, unit: "PT" });
	if (change.fontFamily !== undefined) {
		const family: Record<string, unknown> = { fontFamily: change.fontFamily };
		if (change.fontWeight !== undefined) family.weight = change.fontWeight;
		set("weightedFontFamily", family);
	}
	set("foregroundColor", change.textColor === undefined ? undefined : rgb(change.textColor));
	set("backgroundColor", change.backgroundColor === undefined ? undefined : rgb(change.backgroundColor));
	if (change.linkUrl !== undefined) set("link", { url: change.linkUrl });
	else if (change.clearLink) fields.push("link");
	set("baselineOffset", change.baselineOffset);
	set("smallCaps", change.smallCaps);
	return { textStyle, fields };
}

/** Styles a range of existing text. The text itself isn't changed. */
export async function formatRange(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	target: RangeTarget,
	change: TextStyleChange,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const { textStyle, fields } = textStyleOf(change);
	if (fields.length === 0) return { declined: "No styling was given." };
	const resolved = await resolveRange(accessToken, account, documentId, target);
	if ("refused" in resolved || "declined" in resolved) return resolved;
	const { range } = resolved;
	return applyEdit(
		accessToken,
		account,
		documentId,
		[{ updateTextStyle: { range, textStyle, fields: fields.join(",") } }],
		{ start: range.startIndex, end: range.endIndex, tabId: range.tabId, tab: resolved.tab },
		resolved.revisionId,
		// Setting a style twice leaves it as setting it once does.
		true,
	);
}

export interface ReplaceAll {
	find: string;
	replacement: string;
	matchCase: boolean;
	/** Only this tab. Without it Google replaces in every tab. */
	tabId?: string;
}

/** Replaces every occurrence of a string, which Google finds itself: no index, so no read and no revision. */
export async function replaceAll(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	change: ReplaceAll,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const replaceAllText: Extract<DocsRequest, { replaceAllText: unknown }>["replaceAllText"] = {
		containsText: { text: change.find, matchCase: change.matchCase },
		replaceText: change.replacement,
	};
	if (change.tabId !== undefined) replaceAllText.tabsCriteria = { tabIds: [change.tabId] };
	return applyEdit(accessToken, account, documentId, [{ replaceAllText }], { tabId: change.tabId }, undefined, false);
}

/**
 * How many occurrences a replace-all changed, from its reply. Google leaves
 * the count out when it is zero, so a reply without one is 0; no reply at all
 * is undefined, which is "Google didn't say".
 */
export function occurrencesChanged(applied: Applied): number | undefined {
	const reply = record(record(applied.replies[0])?.replaceAllText);
	if (!reply) return undefined;
	const count = reply.occurrencesChanged;
	return typeof count === "number" ? count : count === undefined ? 0 : undefined;
}

/**
 * How a step after the document's creation went. `unconfirmed`: Google
 * accepted it with an answer that couldn't be read, so it probably happened.
 * `unknown`: Google didn't answer, or answered with a server error, so it may
 * or may not have happened.
 */
export type Step = { ok: true } | { ok: false; why: string } | { ok: "unconfirmed" } | { ok: "unknown" };

export interface CreatedDocument {
	documentId?: string;
	title?: string;
	revisionId?: string;
	firstTab?: TabRef;
	/** The move into the folder asked for. Undefined when none was asked for, or there was no id to move. */
	placed?: Step;
	/** The insertion of the initial text. Undefined when none was given, or there was no id to write to. */
	inserted?: Step;
}

function whyNot(refusal: EditRefusal | Refusal, what: string): string {
	const said = sanitizeOneLine(refusal.detail ?? "", 300);
	if (refusal.refused === "not_found") return `Google found no ${what}${said ? ` (${said})` : ""}`;
	return `Google refused it: ${said || "it gave no reason"}`;
}

/**
 * Creates a Google Doc, then moves it into `parent` and inserts `content` when
 * those were asked for. The Docs API creates only at the top of My Drive and
 * only empty, so those are separate requests after the document exists: each
 * is tried whatever happened to the other, and each reports how it went, so a
 * failure in one never hides the id of a document that was created.
 */
export async function createDocument(
	env: Env,
	client: GoogleClient,
	account: string,
	document: { title: string; content?: string; parent?: string },
): Promise<CreatedDocument | Refusal | Unconfirmed> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	let response: Response;
	try {
		response = await request(accessToken, account, DOCS_ROOT, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: document.title }),
		});
	} catch (error) {
		// The request went out: a second one could make a second document.
		if (error instanceof UpstreamUnavailableError) return { unconfirmed: "no_answer" };
		throw error;
	}
	if (response.status >= 500) return { unconfirmed: "no_answer" };
	if (!response.ok) {
		const refusal = await docsRefusal(response);
		if (refusal) return refusal;
		throw await apiError(account, response, DOCS_API);
	}
	let answer: Record<string, unknown> | undefined;
	try {
		answer = record(await response.json());
	} catch {
		answer = undefined;
	}
	if (!answer || Array.isArray(answer)) return { unconfirmed: "unreadable_answer" };
	const first = listTabs(answer)[0];
	const created: CreatedDocument = {
		documentId: text(answer.documentId),
		title: text(answer.title),
		revisionId: text(answer.revisionId),
		firstTab: first ? { id: first.id, title: first.title } : undefined,
	};
	const id = created.documentId;
	if (id === undefined) return created;

	// From here the document exists. A failure is reported beside its id, never thrown past it.
	if (document.parent !== undefined) {
		try {
			const moved = await moveFile(env, client, account, id, { to: document.parent });
			if ("refused" in moved) {
				created.placed = { ok: false, why: whyNot(moved, "such folder, or lost sight of the document") };
			} else if ("declined" in moved) created.placed = { ok: false, why: moved.declined };
			else if (isUnconfirmed(moved)) created.placed = { ok: "unconfirmed" };
			else created.placed = { ok: true };
		} catch (error) {
			// Google not answering, or answering with a server error, may have come after the move was sent.
			created.placed =
				error instanceof UpstreamUnavailableError && error.reason === "outage"
					? { ok: "unknown" }
					: { ok: false, why: errorLine(error) };
		}
	}
	if (document.content !== undefined && document.content !== "") {
		// A new document's body is one empty paragraph at index 1. No revision is
		// named: nobody else has the id yet, and the move above may itself count as a change.
		try {
			const outcome = await batchUpdate(
				accessToken,
				account,
				id,
				[{ insertText: { text: document.content, location: { index: 1 } } }],
				undefined,
				false,
			);
			if (isRefusal(outcome)) created.inserted = { ok: false, why: whyNot(outcome, "document with that id") };
			else if (isUnconfirmed(outcome)) {
				created.inserted = { ok: outcome.unconfirmed === "no_answer" ? "unknown" : "unconfirmed" };
			} else {
				created.inserted = { ok: true };
				created.revisionId = outcome.revisionId;
			}
		} catch (error) {
			created.inserted = { ok: false, why: errorLine(error) };
		}
	}
	return created;
}
