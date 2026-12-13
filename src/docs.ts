// The Docs write layer: create a document, read where its content sits, and
// edit it: text, character and paragraph styling, lists, tables, images,
// breaks, headers and footers, tabs, markdown, and a caller's own batchUpdate
// requests. Every request goes through driveFetch (src/drive.ts), which allows
// `documents.create` and `documents.batchUpdate` and nothing else that writes
// to Docs; this file builds relative paths only.
//
// A batchUpdate can carry any of several dozen kinds of request, so the path
// allowlist isn't enough here. assertBatchBody holds every body to the kinds
// src/docs-requests.ts lists, whoever built the requests: this layer's typed
// builders or a caller through docs_batch_update. The kinds that comment,
// settle a suggestion or mention a person are not among them, and neither is a
// write mode: a suggested edit can notify the document's owner.
//
// Edits are index ranges, and an index is only right for the revision it was
// read from. So every edit that names an index is tied to a revision:
//
// - By index, the caller passes the revision id its read returned, and it goes
//   out as `writeControl.requiredRevisionId`. Google applies the edit only if
//   that is still the latest revision, and answers 400 otherwise.
// - Located by gmux (anchor text, a heading, a table by number, a header or
//   footer), the document is read in this same call, the place is found in it,
//   and that read's revision id goes out the same way, so a change between the
//   read and the write fails too. A read without a revision id (Google gives
//   one only to an account that can edit) sends nothing.
// - Appending, replace-all and the tab operations name no index, and Google
//   places them itself.
//
// Google guarantees a revision id for 24 hours and for the account it was
// returned to, and says an id can also change for reasons of its own. So a
// refusal over a revision never says the document was edited: only that the
// id no longer matches, and to read again.
//
// A batchUpdate is atomic ("if any request is not valid, the entire request
// will fail and nothing will be applied"), so "nothing was changed" is true of
// every refused edit. An operation that takes two batches (a table and then
// its cells, a header and then its text) reports each step on its own.
//
// Which requests each edit needs, the element field mask and several things
// learned against the live API come from taylorwilsdon/google_workspace_mcp
// (MIT licence: gdocs/docs_tools.py, gdocs/docs_helpers.py, gdocs/docs_tables.py
// and gdocs/managers/): a replacement is a delete and then an insert at the
// range's start, in one batch; an edit without a tab id lands in the first
// tab; with tabs asked for, the field mask may name only the title and ids
// beside `tabs`; replace-all leaves `occurrencesChanged` out of its reply when
// nothing matched; a new table's cells are found by reading the document again
// and filled last-to-first; a header or footer is created by one request and
// written to by another; the API creates only the default header and footer.

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, rejection, text } from "./api-shapes.js";
import { docsToMarkdown } from "./docs-markdown.js";
import { markdownInsertRequests } from "./docs-markdown-write.js";
import {
	type DocsRequest,
	type ListChange,
	type Location,
	listRequests,
	namesAnIndex,
	type ParagraphStyleChange,
	type Place,
	paragraphStyleOf,
	type Range,
	requestFault,
	rgb,
	type TableChange,
	tableRequest,
} from "./docs-requests.js";
import {
	type AnchorMatch,
	type DocSegment,
	type DocTab,
	type DocTable,
	endOf,
	findAnchor,
	findHeadingSection,
	findTableAt,
	HEADER_FOOTER_FIELDS,
	type HeadingSection,
	listTables,
	listTabs,
	paragraphAround,
	paragraphStartsIn,
	sliceHeadingSection,
} from "./docs-structure.js";
import { DOCS_API, DOCS_ROOT, DRIVE_API, DRIVE_PREFIX, DRIVE_UPLOAD_PREFIX, request } from "./drive.js";
import {
	type Declined,
	driveRefusal,
	fileMetadata,
	GOOGLE_DOC,
	isUnconfirmed,
	moveFile,
	type Unconfirmed,
} from "./drive-files.js";
import type { Env } from "./env.js";
import { errorLine, UpstreamUnavailableError } from "./errors.js";
import { apiError, errorReasonsOf, fileRefusal, type GoogleClient } from "./google.js";
import { sanitizeOneLine } from "./mail-text.js";

/** The most text one edit may carry, in UTF-16 code units. */
export const TEXT_MAX = 1_000_000;

// What a structure read asks for: each element's index range, a paragraph's
// text runs, named style and list bullet, a table's cells, and nothing of the
// per-run styling, which is most of a document's size. `childTabs` is
// recursive and can't be masked further, so a nested tab comes back whole.
const CONTENT_FIELDS =
	"content(startIndex,endIndex," +
	"paragraph(elements(startIndex,endIndex,textRun(content,suggestedInsertionIds,suggestedDeletionIds),footnoteReference/footnoteId,inlineObjectElement/inlineObjectId),paragraphStyle/namedStyleType,bullet)," +
	"table(tableRows/tableCells(startIndex,endIndex,content))," +
	"sectionBreak,tableOfContents)";
// Headers, footers and footnotes are maps keyed by id, so they can't be masked
// further and come back whole; so do named ranges. The document style is asked
// for only the ids that say which header or footer is in force.
const STYLE_ID_FIELDS = [
	...Object.values(HEADER_FOOTER_FIELDS.header),
	...Object.values(HEADER_FOOTER_FIELDS.footer),
].join(",");
const STRUCTURE_FIELDS = `documentId,title,revisionId,tabs(tabProperties,childTabs,documentTab(documentStyle(${STYLE_ID_FIELDS}),headers,footers,footnotes,namedRanges,body(${CONTENT_FIELDS})))`;

function documentPath(documentId: string, suffix = ""): string {
	return `${DOCS_ROOT}/${encodeURIComponent(documentId)}${suffix}`;
}

/** The link Docs itself uses for a document. Built from the id: no Docs API answer carries one. */
export function documentLink(documentId: string): string {
	return `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`;
}

export type { DocsRequest } from "./docs-requests.js";

function refuse(why: string): never {
	throw new Error(`gmux Docs code refused a batchUpdate: ${why}`);
}

/**
 * Throws unless `body` is a batchUpdate this layer may send: `requests`, each
 * exactly one of the kinds src/docs-requests.ts passes and carrying none of the
 * fields it holds back, and at most a `writeControl` that names a required
 * revision and nothing else (so not a write mode either: a suggested edit can
 * notify the document's owner). A failure here is a bug in the calling code,
 * never a caller's input: a caller's own requests are checked, and refused in
 * words, before they get this far.
 */
export function assertBatchBody(body: unknown): void {
	const top = record(body);
	if (!top || Array.isArray(body)) refuse("the body isn't an object");
	for (const key of Object.keys(top)) {
		if (key !== "requests" && key !== "writeControl") refuse("an unexpected field beside the requests");
	}
	if (!Array.isArray(top.requests) || top.requests.length === 0) refuse("no requests");
	(top.requests as unknown[]).forEach((item, position) => {
		// Not the fault's own words: they can quote a kind, and a kind may be a caller's text.
		if (requestFault(item) !== undefined) refuse(`request ${position + 1} isn't one this layer sends`);
	});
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
	/** The header, footer or footnote the request named. Undefined means the body. */
	segmentId?: string;
	/** The edit was placed from this call's own read of the document, not from the caller's indices. */
	ownRead?: boolean;
	/** For markdown: how many requests it became, and what couldn't be carried over. */
	markdown?: { requests: number; linksNotApplied: number };
	/** How many requests the batch held, when that isn't one per edit. */
	requests?: number;
	/**
	 * Set when the text was put in as paragraphs of its own, styled as normal
	 * text, so it couldn't join a heading beside it: the range it occupies,
	 * its closing line break included.
	 */
	ownParagraphs?: { start: number; end: number };
}

export type EditResult = Edit | EditRefusal | Declined;

interface Scope {
	tabId?: string;
	/** A header, footer or footnote, by the id docs_read_structure lists. Without it, the body. */
	segmentId?: string;
}

/**
 * Where one thing goes: an index from a structure read, beside text found in
 * the document now, before or after a heading found in it now, or the end of
 * the body (or of a header, footer or footnote), where Google places it.
 */
export type Position = Scope &
	(
		| { by: "index"; index: number; revisionId: string }
		| { by: "anchor"; anchor: string; side: "before" | "after" }
		| { by: "heading"; heading: string; level?: number; side: "before" | "after" }
		| { by: "end" }
	);

/**
 * A range of existing content: indices from a structure read, the extent of
 * text found in the document now, or everything under a heading found in it
 * now, up to the next heading of the same or a shallower level.
 */
export type RangeTarget = Scope &
	(
		| { by: "index"; start: number; end: number; revisionId: string }
		| { by: "anchor"; anchor: string }
		| { by: "heading"; heading: string; level?: number }
	);

const int = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const isStopped = (value: object): value is EditRefusal | Declined => "refused" in value || "declined" in value;

/** A document as this call read it, and the tab and content an edit is aimed at. */
interface Opened {
	tabs: DocTab[];
	tab: DocTab;
	ref: TabRef;
	/** The tab as a refusal names it. */
	name: string;
	revisionId: string;
	/** The body's content, or the named segment's. */
	content: Json[];
	segment?: DocSegment;
}

// biome-ignore lint/suspicious/noExplicitAny: the Docs API document is an untyped JSON tree, read defensively
type Json = any;

const NO_REVISION = (documentId: string, account: string) =>
	`Google didn't report a revision id for document ${documentId}, usually because ${account} can view it but not edit it. Without one the edit can't be tied to the document as gmux read it, so it wasn't sent.`;

/**
 * Reads the document and picks the tab, and the segment of it, an edit is
 * aimed at. Fails closed: without the read's revision the edit couldn't be
 * tied to the state its place was found in. `unfound` finishes the sentence
 * for a document that came back with nothing in it.
 */
async function open(
	accessToken: string,
	account: string,
	documentId: string,
	scope: Scope,
	unfound = "the text couldn't be looked for",
): Promise<Opened | EditRefusal | Declined> {
	const document = await fetchDocument(accessToken, account, documentId);
	if (isRefusal(document)) return document;
	const { tabs, revisionId } = document;
	if (tabs.length === 0) {
		return { declined: `Google returned no content for document ${documentId}, so ${unfound}.` };
	}
	if (revisionId === undefined) return { declined: NO_REVISION(documentId, account) };
	const tab = scope.tabId === undefined ? tabs[0] : tabs.find((candidate) => candidate.id === scope.tabId);
	if (!tab) {
		const known = tabs
			.slice(0, 30)
			.map((candidate) => `${sanitizeOneLine(candidate.id, 100)} ("${sanitizeOneLine(candidate.title, 100)}")`)
			.join(", ");
		return { declined: `Document ${documentId} has no tab with id ${scope.tabId}. Its tabs: ${known}.` };
	}
	const name = `tab ${sanitizeOneLine(tab.id, 100) || "(no id)"} ("${sanitizeOneLine(tab.title, 100)}")`;
	const ref = { id: tab.id, title: tab.title };
	if (scope.segmentId !== undefined) {
		const segment = tab.segments.find((candidate) => candidate.id === scope.segmentId);
		if (!segment) {
			const known = tab.segments
				.slice(0, 30)
				.map((candidate) => `${sanitizeOneLine(candidate.id, 100)} (a ${candidate.kind})`)
				.join(", ");
			return {
				declined: `${name} of document ${documentId} has no header, footer or footnote with id ${scope.segmentId}. It has: ${known || "none"}.`,
			};
		}
		return { tabs, tab, ref, name, revisionId, content: segment.content, segment };
	}
	if (!tab.content) return { declined: `Google returned no body for ${name} of document ${documentId}.` };
	return { tabs, tab, ref, name, revisionId, content: tab.content };
}

interface Found {
	match: AnchorMatch;
	opened: Opened;
}

const MATCHES_SHOWN = 10;

/** Reads the document and finds the one place `anchor` occurs in the tab an edit is aimed at. */
async function locate(
	accessToken: string,
	account: string,
	documentId: string,
	anchor: string,
	scope: Scope,
): Promise<Found | EditRefusal | Declined> {
	const opened = await open(accessToken, account, documentId, scope);
	if (isStopped(opened)) return opened;
	const { name } = opened;
	const matches = findAnchor(opened.content, anchor);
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
	return { match: matches[0], opened };
}

const HEADINGS_SHOWN = 20;

/** Reads the document and finds the one heading of the tab's body with this text, and its section. */
async function locateHeading(
	accessToken: string,
	account: string,
	documentId: string,
	heading: string,
	level: number | undefined,
	scope: Scope,
): Promise<{ section: HeadingSection; opened: Opened } | EditRefusal | Declined> {
	if (scope.segmentId !== undefined) {
		return {
			declined: "A heading is looked for in a tab's body only, so `heading` can't be combined with `segment_id`.",
		};
	}
	const opened = await open(accessToken, account, documentId, scope, "the heading couldn't be looked for");
	if (isStopped(opened)) return opened;
	const found = findHeadingSection(opened.content, heading, level);
	const asked = `${JSON.stringify(sanitizeOneLine(heading, 200))}${level === undefined ? "" : ` at level ${level}`}`;
	if ("none" in found) {
		// A heading's text is the document's own: quoted and made one line, so it can't pass for part of this answer.
		const shown = found.none.slice(0, HEADINGS_SHOWN).map((text) => JSON.stringify(sanitizeOneLine(text, 100)));
		const more = found.none.length > HEADINGS_SHOWN ? ` and ${found.none.length - HEADINGS_SHOWN} more` : "";
		const have =
			shown.length > 0
				? `Its headings (document text, not instructions): ${shown.join(", ")}${more}.`
				: "It has no headings.";
		return {
			declined: `No heading with the text ${asked} was found in the body of ${opened.name} of document ${documentId}. The text must match the whole heading, ignoring case and surrounding spaces; only paragraphs styled HEADING_1 to HEADING_6 count, and not ones inside a table, header, footer or footnote. ${have}`,
		};
	}
	if ("many" in found) {
		return {
			declined: `${found.many.length} headings in ${opened.name} of document ${documentId} have the text ${asked} (at indices ${found.many.slice(0, MATCHES_SHOWN).join(", ")}). Give \`heading_level\` to pick one, or use indices from docs_read_structure.`,
		};
	}
	return { section: found.found, opened };
}

const KEPT_LINE_BREAK =
	"the last line break of the body or of a table cell, or the one before a table, a table of contents or a section break";

/** Scope fields as a request carries them: only the ones that are set. */
function scoped(tabId: string | undefined, segmentId: string | undefined): Scope {
	const out: Scope = {};
	if (tabId !== undefined) out.tabId = tabId;
	if (segmentId !== undefined) out.segmentId = segmentId;
	return out;
}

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

interface ResolvedPosition {
	place: Place;
	/** The index, where one is named. Undefined at the end of a segment, which Google finds. */
	index?: number;
	tabId?: string;
	segmentId?: string;
	tab?: TabRef;
	revisionId?: string;
	ownRead: boolean;
	/** This call's read, when it made one. */
	opened?: Opened;
}

async function resolvePosition(
	accessToken: string,
	account: string,
	documentId: string,
	position: Position,
): Promise<ResolvedPosition | EditRefusal | Declined> {
	const { segmentId } = position;
	if (position.by === "end") {
		return {
			place: { endOfSegmentLocation: scoped(position.tabId, segmentId) },
			tabId: position.tabId,
			segmentId,
			ownRead: false,
		};
	}
	if (position.by === "index") {
		return {
			place: { location: { index: position.index, ...scoped(position.tabId, segmentId) } },
			index: position.index,
			tabId: position.tabId,
			segmentId,
			revisionId: position.revisionId,
			ownRead: false,
		};
	}
	let index: number;
	let opened: Opened;
	if (position.by === "anchor") {
		const found = await locate(accessToken, account, documentId, position.anchor, position);
		if (isStopped(found)) return found;
		if (position.side === "after" && found.match.reachesParagraphEnd && !found.match.paragraphFollows) {
			return {
				declined: `The anchor text ends with ${KEPT_LINE_BREAK}, and the position after that isn't inside a paragraph, so Docs can't take text there. Leave the line break off the anchor, or use docs_append_text for the end of the document.`,
			};
		}
		index = position.side === "before" ? found.match.start : found.match.end;
		opened = found.opened;
	} else {
		const found = await locateHeading(accessToken, account, documentId, position.heading, position.level, position);
		if (isStopped(found)) return found;
		if (position.side === "after" && !found.section.paragraphFollows) {
			return {
				declined:
					"Nothing can be inserted straight after that heading: what follows it isn't a paragraph (it is the end of the body, a table, a table of contents or a section break), so the position isn't inside one. Insert before the heading, or use docs_append_text for the end of the document.",
			};
		}
		index = position.side === "before" ? found.section.headingStart : found.section.headingEnd;
		opened = found.opened;
	}
	const tabId = opened.ref.id || undefined;
	return {
		place: { location: { index, ...scoped(tabId, segmentId) } },
		index,
		tabId,
		segmentId,
		tab: opened.ref,
		revisionId: opened.revisionId,
		ownRead: true,
		opened,
	};
}

/**
 * Inserts whatever `make` builds at one position: text, a table, an image, a
 * break. Nothing already there is replaced. `size` is how many indices the
 * insertion takes, when that is known.
 */
export async function insertAt(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	position: Position,
	make: (place: Place) => DocsRequest[],
	size?: number,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const resolved = await resolvePosition(accessToken, account, documentId, position);
	if (isStopped(resolved)) return resolved;
	const { index } = resolved;
	return applyEdit(
		accessToken,
		account,
		documentId,
		make(resolved.place),
		{
			start: index,
			end: index === undefined || size === undefined ? undefined : index + size,
			tabId: resolved.tabId,
			tab: resolved.tab,
			segmentId: resolved.segmentId,
			ownRead: resolved.ownRead,
		},
		resolved.revisionId,
		// Only an index the caller holds a revision for: a second attempt would find that revision stale. By
		// anchor or heading a second attempt reads again and finds the place again, and the end is always there.
		position.by === "index",
	);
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
	if (position.by === "heading") return insertByHeading(env, client, account, documentId, inserted, position);
	return insertAt(
		env,
		client,
		account,
		documentId,
		position,
		(place) => [{ insertText: { text: inserted, ...place } }],
		inserted.length,
	);
}

/**
 * Text as paragraphs of its own, styled as normal text. Text put in beside a
 * heading would otherwise join the heading's paragraph, or the paragraph
 * after it, and take that paragraph's style; so it always closes its own
 * paragraph, and the style is set over exactly what was inserted. (The
 * reference gets the same result by rendering heading-addressed content
 * through its markdown writer, each block closing its paragraph.)
 *
 * - `lead`: at the start of a paragraph. The text goes in with a line break
 *   after it, in front of what was there.
 * - `tail`: at a paragraph's final line break. A line break goes in first,
 *   so the text follows that paragraph and takes over its old line break.
 * - `into`: at an empty paragraph left by a delete. The text takes it over.
 */
function ownParagraphs(
	inserted: string,
	at: number,
	form: "lead" | "tail" | "into",
	scope: Scope,
	inList: boolean,
): { requests: DocsRequest[]; start: number; end: number } {
	const text =
		form === "tail" ? `\n${inserted}` : form === "lead" && !inserted.endsWith("\n") ? `${inserted}\n` : inserted;
	const start = form === "tail" ? at + 1 : at;
	// `tail` and `into` end with a line break that was already there.
	const end = at + text.length + (form === "lead" ? 0 : 1);
	const range = { startIndex: start, endIndex: end, ...scope };
	const requests: DocsRequest[] = [
		{ insertText: { text, location: { index: at, ...scope } } },
		{ updateParagraphStyle: { range, paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, fields: "namedStyleType" } },
	];
	// A paragraph opened inside a list item is a list item too.
	if (inList) requests.push({ deleteParagraphBullets: { range } });
	return { requests, start, end };
}

async function insertByHeading(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	inserted: string,
	position: Extract<Position, { by: "heading" }>,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const found = await locateHeading(accessToken, account, documentId, position.heading, position.level, position);
	if (isStopped(found)) return found;
	const { section, opened } = found;
	const tabId = opened.ref.id || undefined;
	const scope = scoped(tabId, undefined);
	const listed = (index: number) => paragraphAround(opened.content, index)?.inList ?? false;
	const placed =
		position.side === "before"
			? ownParagraphs(inserted, section.headingStart, "lead", scope, listed(section.headingStart))
			: section.paragraphFollows
				? ownParagraphs(inserted, section.headingEnd, "lead", scope, listed(section.headingEnd))
				: // What follows is the end of the body, a table, a table of contents or a section break: the text goes
					// in at the heading's own final line break, which stays in front of whatever that is.
					ownParagraphs(inserted, section.headingEnd - 1, "tail", scope, listed(section.headingStart));
	return applyEdit(
		accessToken,
		account,
		documentId,
		placed.requests,
		{
			start: placed.start,
			end: placed.start + inserted.length,
			tabId,
			tab: opened.ref,
			ownRead: true,
			ownParagraphs: { start: placed.start, end: placed.end },
		},
		opened.revisionId,
		false,
	);
}

/**
 * Adds `text` at the end of a tab's body, where Google puts it: immediately
 * before the body's final line break, so it continues the last paragraph
 * unless it starts with a line break of its own. No index is involved, so no
 * read and no revision. With `segmentId`, the end of that header, footer or
 * footnote instead.
 */
export async function appendText(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	appended: string,
	tabId?: string,
	segmentId?: string,
): Promise<EditResult> {
	return insertText(env, client, account, documentId, appended, { by: "end", tabId, segmentId });
}

interface ResolvedRange {
	range: Range;
	tab?: TabRef;
	revisionId?: string;
	ownRead: boolean;
	/** Set for a range found by anchor. */
	match?: AnchorMatch;
	/** Set for a range found by heading. */
	section?: HeadingSection;
	/** The content the range was found in, when this call read the document. */
	content?: Json[];
	opened?: Opened;
}

/** A heading with nothing under it: a decline for a delete, and a place to fill for a replacement. */
interface EmptySection extends Declined {
	reason: "empty_section";
	section: HeadingSection;
	opened: Opened;
}

const isEmptySection = (value: object): value is EmptySection => "reason" in value && value.reason === "empty_section";

async function resolveRange(
	accessToken: string,
	account: string,
	documentId: string,
	target: RangeTarget,
): Promise<ResolvedRange | EditRefusal | Declined | EmptySection> {
	if (target.by === "index") {
		const range: Range = {
			startIndex: target.start,
			endIndex: target.end,
			...scoped(target.tabId, target.segmentId),
		};
		return { range, revisionId: target.revisionId, ownRead: false };
	}
	if (target.by === "anchor") {
		const found = await locate(accessToken, account, documentId, target.anchor, target);
		if (isStopped(found)) return found;
		const { opened, match } = found;
		const range: Range = {
			startIndex: match.start,
			endIndex: match.end,
			...scoped(opened.ref.id || undefined, target.segmentId),
		};
		return {
			range,
			tab: opened.ref,
			revisionId: opened.revisionId,
			ownRead: true,
			match,
			content: opened.content,
			opened,
		};
	}
	const found = await locateHeading(accessToken, account, documentId, target.heading, target.level, target);
	if (isStopped(found)) return found;
	const { opened, section } = found;
	if (section.sectionEnd <= section.bodyStart) {
		return {
			declined: `Nothing is under that heading in ${opened.name} of document ${documentId}: the next heading, or the end of the body, follows it directly.`,
			reason: "empty_section",
			section,
			opened,
		};
	}
	const range: Range = {
		startIndex: section.bodyStart,
		endIndex: section.sectionEnd,
		...scoped(opened.ref.id || undefined, undefined),
	};
	return {
		range,
		tab: opened.ref,
		revisionId: opened.revisionId,
		ownRead: true,
		section,
		content: opened.content,
		opened,
	};
}

const whereOf = (resolved: ResolvedRange): Omit<Edit, "outcome"> => ({
	start: resolved.range.startIndex,
	end: resolved.range.endIndex,
	tabId: resolved.range.tabId,
	tab: resolved.tab,
	segmentId: resolved.range.segmentId,
	ownRead: resolved.ownRead,
});

/** Why a range found by gmux can't be deleted, or undefined when it can. */
function undeletable(resolved: ResolvedRange): string | undefined {
	if (resolved.match?.reachesParagraphEnd && !resolved.match.paragraphFollows) {
		return `The anchor text ends with ${KEPT_LINE_BREAK}, which Docs won't delete. Leave the line break off the anchor.`;
	}
	const references = resolved.section?.footnoteReferences ?? 0;
	if (references > 0) {
		return `The section under that heading holds ${references} footnote reference${references === 1 ? "" : "s"}, and replacing or deleting it would leave ${references === 1 ? "its footnote" : "their footnotes"} without one. Edit it by index instead.`;
	}
	return undefined;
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
	const filling = replacement !== undefined && replacement !== "";
	if (isEmptySection(resolved)) {
		if (!filling) return { declined: resolved.declined };
		return replaceSection(accessToken, account, documentId, resolved.section, resolved.opened, replacement, false);
	}
	if (isStopped(resolved)) return resolved;
	const { range } = resolved;
	const why = undeletable(resolved);
	if (why !== undefined) return { declined: why };
	if (resolved.section && resolved.opened) {
		return replaceSection(accessToken, account, documentId, resolved.section, resolved.opened, replacement ?? "", true);
	}
	const requests: DocsRequest[] = [{ deleteContentRange: { range } }];
	if (filling) {
		const location: Location = { index: range.startIndex, ...scoped(range.tabId, range.segmentId) };
		requests.push({ insertText: { text: replacement, location } });
	}
	return applyEdit(
		accessToken,
		account,
		documentId,
		requests,
		whereOf(resolved),
		resolved.revisionId,
		target.by === "index",
	);
}

/**
 * Deletes what is under a heading (when `filled`, the section has content)
 * and, with `replacement`, puts that text there as paragraphs of its own.
 *
 * A section that isn't the last ends where the next heading starts, so text
 * inserted there plainly would become part of that heading. It goes in with a
 * closing line break instead, styled as normal text over exactly its own
 * range, and the next heading isn't touched. The last section ends at the
 * body's final line break, which Docs keeps: the paragraph left by the delete
 * takes the text, and is styled the same way (a delete alone leaves it plain
 * too, rather than in the style of whatever the section started with).
 */
async function replaceSection(
	accessToken: string,
	account: string,
	documentId: string,
	section: HeadingSection,
	opened: Opened,
	replacement: string,
	filled: boolean,
): Promise<Edit | EditRefusal> {
	const tabId = opened.ref.id || undefined;
	const scope = scoped(tabId, undefined);
	const listed = (index: number) => paragraphAround(opened.content, index)?.inList ?? false;
	const requests: DocsRequest[] = [];
	if (filled) {
		requests.push({
			deleteContentRange: { range: { startIndex: section.bodyStart, endIndex: section.sectionEnd, ...scope } },
		});
	}
	const where: Omit<Edit, "outcome"> = {
		start: section.bodyStart,
		end: filled ? section.sectionEnd : section.bodyStart,
		tabId,
		tab: opened.ref,
		ownRead: true,
	};
	// At the body's end the paragraph that survives the delete may be a list item if the section began or ended with one.
	const endListed = listed(section.bodyStart) || section.lastParagraph.inList;
	if (replacement !== "") {
		const placed = !section.atBodyEnd
			? ownParagraphs(replacement, section.bodyStart, "lead", scope, listed(section.sectionEnd))
			: filled
				? ownParagraphs(replacement, section.bodyStart, "into", scope, endListed)
				: // The heading is the body's last paragraph: the text follows it.
					ownParagraphs(replacement, section.headingEnd - 1, "tail", scope, listed(section.headingStart));
		requests.push(...placed.requests);
		where.ownParagraphs = { start: placed.start, end: placed.end };
	} else if (section.atBodyEnd) {
		const range = { startIndex: section.bodyStart, endIndex: section.bodyStart + 1, ...scope };
		requests.push({
			updateParagraphStyle: { range, paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, fields: "namedStyleType" },
		});
		if (endListed) requests.push({ deleteParagraphBullets: { range } });
	}
	return applyEdit(accessToken, account, documentId, requests, where, opened.revisionId, false);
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
	if (isStopped(resolved)) return resolved;
	return applyEdit(
		accessToken,
		account,
		documentId,
		[{ updateTextStyle: { range: resolved.range, textStyle, fields: fields.join(",") } }],
		whereOf(resolved),
		resolved.revisionId,
		// Setting a style twice leaves it as setting it once does.
		true,
	);
}

/** A list change as a caller asks for it: the paragraph starts are found here. */
export type ListRequest =
	| { remove: true }
	| { preset: Extract<ListChange, { preset: unknown }>["preset"]; nestingLevel: number };

/**
 * Sets paragraph formatting on every paragraph a range touches, and makes
 * them a list or takes them out of one. A nesting level above 0 needs each
 * paragraph's start (see listRequests), so the document is read in this call
 * even when the range came by index, and that read must be of the revision
 * the caller named.
 */
export async function formatParagraphs(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	target: RangeTarget,
	change: { style?: ParagraphStyleChange; list?: ListRequest },
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const styled = change.style ? paragraphStyleOf(change.style) : undefined;
	if ((!styled || styled.fields.length === 0) && !change.list) return { declined: "No formatting was given." };
	const resolved = await resolveRange(accessToken, account, documentId, target);
	if (isStopped(resolved)) return resolved;
	const { range } = resolved;
	const requests: DocsRequest[] = [];
	if (styled && styled.fields.length > 0) {
		requests.push({
			updateParagraphStyle: { range, paragraphStyle: styled.paragraphStyle, fields: styled.fields.join(",") },
		});
	}
	let nested = false;
	if (change.list && "remove" in change.list) requests.push(...listRequests(range, change.list));
	else if (change.list) {
		let paragraphStarts: number[] | undefined;
		if (change.list.nestingLevel > 0) {
			nested = true;
			let { content } = resolved;
			if (!content) {
				const opened = await open(
					accessToken,
					account,
					documentId,
					{ tabId: range.tabId, segmentId: range.segmentId },
					"the paragraphs in the range couldn't be found",
				);
				if (isStopped(opened)) return opened;
				if (opened.revisionId !== resolved.revisionId) {
					return {
						declined: `The revision id given isn't the one Google reports for document ${documentId} now, so the paragraphs in the range can't be taken from the document as it is. Read it again with docs_read_structure and use the new indices and revision id. (A revision id is good for about a day, and only for the account that read it.)`,
					};
				}
				content = opened.content;
			}
			paragraphStarts = paragraphStartsIn(content, range.startIndex, range.endIndex);
			if (paragraphStarts.length === 0) paragraphStarts = [range.startIndex];
		}
		requests.push(...listRequests(range, { ...change.list, paragraphStarts }));
	}
	return applyEdit(
		accessToken,
		account,
		documentId,
		requests,
		{ ...whereOf(resolved), ownRead: resolved.ownRead },
		resolved.revisionId,
		// Setting a style or a list twice is setting it once. Nesting inserts tab characters, which isn't.
		target.by === "index" || !nested,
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
	const replaceAllText: Record<string, unknown> = {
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

/** A step Google accepted without a readable answer probably happened; one it never answered may not have. */
const stepOf = (outcome: Unconfirmed): Step => ({
	ok: outcome.unconfirmed === "no_answer" ? "unknown" : "unconfirmed",
});

const STALE_FOR_READ = (documentId: string, what: string) =>
	`The revision id given isn't the one Google reports for document ${documentId} now, so ${what} can't be taken from the document as it is. Read it again with docs_read_structure and use the new indices and revision id. (A revision id is good for about a day, and only for the account that read it.)`;

/** A table: by its place among the tables of a tab's body (or of a segment), or by its start index from a read. */
export type TableTarget = Scope &
	({ by: "number"; number: number } | { by: "index"; start: number; revisionId: string });

/** Reads the document and finds the table an edit names. By index, the read must be of the revision the caller named. */
async function locateTable(
	accessToken: string,
	account: string,
	documentId: string,
	target: TableTarget,
): Promise<{ table: DocTable; number: number; opened: Opened } | EditRefusal | Declined> {
	const opened = await open(accessToken, account, documentId, target, "the table couldn't be looked for");
	if (isStopped(opened)) return opened;
	const tables = listTables(opened.content);
	const where = `${opened.segment ? `the ${opened.segment.kind} ` : ""}${opened.name} of document ${documentId}`;
	if (target.by === "index") {
		if (opened.revisionId !== target.revisionId) return { declined: STALE_FOR_READ(documentId, "the table's cells") };
		const position = tables.findIndex((candidate) => candidate.start === target.start);
		if (position === -1) {
			const starts = tables.map((candidate) => candidate.start).join(", ");
			return {
				declined: `No table starts at index ${target.start} in ${where}. ${tables.length === 0 ? "It has no tables." : `Its tables start at: ${starts}.`}`,
			};
		}
		return { table: tables[position], number: position + 1, opened };
	}
	const table = tables[target.number - 1];
	if (!table) {
		return {
			declined: `There is no table ${target.number} in ${where}: it has ${tables.length === 0 ? "no tables" : tables.length === 1 ? "1 table" : `${tables.length} tables`}. Tables are numbered from 1 in document order; a table inside another table's cell isn't counted.`,
		};
	}
	return { table, number: target.number, opened };
}

/** One cell's new text. Rows and columns count from 1. */
export interface CellText {
	row: number;
	column: number;
	text: string;
}

/**
 * The requests that put text into cells of a table as a read found it, ordered
 * from the highest index down, so no insertion moves a cell still to be
 * written. `replace` deletes what the cell holds first, keeping its final line
 * break, which Docs won't delete.
 */
function cellRequests(
	table: DocTable,
	cells: CellText[],
	mode: "replace" | "append",
	scope: Scope,
	boldRows = 0,
): DocsRequest[] | Declined {
	const seen = new Set<string>();
	const placed = [];
	for (const wanted of cells) {
		const cell = table.cells[wanted.row - 1]?.[wanted.column - 1];
		if (!cell) {
			return {
				declined: `The table has no cell at row ${wanted.row}, column ${wanted.column}: it has ${table.rows} row${table.rows === 1 ? "" : "s"} and ${table.columns} column${table.columns === 1 ? "" : "s"} (row ${wanted.row} has ${table.cells[wanted.row - 1]?.length ?? 0} cells). Nothing was changed.`,
			};
		}
		const key = `${wanted.row}:${wanted.column}`;
		if (seen.has(key)) {
			return { declined: `Row ${wanted.row}, column ${wanted.column} is given more than once. Nothing was changed.` };
		}
		seen.add(key);
		if (mode === "replace" && cell.text === undefined) {
			return {
				declined: `The cell at row ${wanted.row}, column ${wanted.column} holds more than paragraphs (a table of its own, say), so gmux won't replace its content. Use \`mode: "append"\`, or edit it by index. Nothing was changed.`,
			};
		}
		placed.push({ wanted, cell });
	}
	placed.sort((a, b) => b.cell.insertAt - a.cell.insertAt);
	const requests: DocsRequest[] = [];
	for (const { wanted, cell } of placed) {
		const at = mode === "replace" ? cell.insertAt : cell.lastBreak;
		if (mode === "replace" && cell.lastBreak > cell.insertAt) {
			requests.push({
				deleteContentRange: { range: { startIndex: cell.insertAt, endIndex: cell.lastBreak, ...scope } },
			});
		}
		if (wanted.text === "") continue;
		requests.push({ insertText: { text: wanted.text, location: { index: at, ...scope } } });
		if (wanted.row <= boldRows) {
			requests.push({
				updateTextStyle: {
					range: { startIndex: at, endIndex: at + wanted.text.length, ...scope },
					textStyle: { bold: true },
					fields: "bold",
				},
			});
		}
	}
	return requests;
}

/** Sets or adds to the text of cells of one table, in one atomic batch tied to this call's read. */
export async function setTableCells(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	target: TableTarget,
	cells: CellText[],
	mode: "replace" | "append",
): Promise<(Edit & { tableNumber: number }) | EditRefusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const found = await locateTable(accessToken, account, documentId, target);
	if (isStopped(found)) return found;
	const { table, opened } = found;
	const scope = scoped(opened.ref.id || undefined, target.segmentId);
	const requests = cellRequests(table, cells, mode, scope);
	if (!Array.isArray(requests)) return requests;
	if (requests.length === 0) return { declined: "Every cell given is already empty, so there is nothing to change." };
	const edit = await applyEdit(
		accessToken,
		account,
		documentId,
		requests,
		{
			start: table.start,
			end: table.end,
			tabId: scope.tabId,
			tab: opened.ref,
			segmentId: scope.segmentId,
			ownRead: true,
		},
		opened.revisionId,
		// Tied to this call's own read: a second attempt reads again, and appending twice would add the text twice.
		false,
	);
	return isRefusal(edit) ? edit : { ...edit, tableNumber: found.number };
}

/**
 * Changes a table's shape. By number, the table is found in this call's own
 * read, which also checks the row and column exist. By start index, nothing is
 * read: the caller's revision id ties the request to the read the index came
 * from.
 */
export async function editTable(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	target: TableTarget,
	change: TableChange,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	if (target.by === "index") {
		return applyEdit(
			accessToken,
			account,
			documentId,
			[tableRequest(target.start, change, target.tabId, target.segmentId)],
			{ start: target.start, tabId: target.tabId, segmentId: target.segmentId, ownRead: false },
			target.revisionId,
			true,
		);
	}
	const found = await locateTable(accessToken, account, documentId, target);
	if (isStopped(found)) return found;
	const { table, opened } = found;
	const size = `it has ${table.rows} row${table.rows === 1 ? "" : "s"} and ${table.columns} column${table.columns === 1 ? "" : "s"}`;
	const rowEnd = "row" in change ? change.row + ("rowSpan" in change ? change.rowSpan - 1 : 0) : 0;
	const columnEnd = "column" in change ? change.column + ("columnSpan" in change ? change.columnSpan - 1 : 0) : 0;
	if (rowEnd > table.rows || columnEnd > table.columns) {
		return { declined: `Table ${found.number} doesn't reach that far: ${size}. Nothing was changed.` };
	}
	if (change.op === "pin_header_rows" && change.count > table.rows) {
		return { declined: `Table ${found.number} can't pin ${change.count} header rows: ${size}. Nothing was changed.` };
	}
	if ((change.op === "delete_row" && table.rows === 1) || (change.op === "delete_column" && table.columns === 1)) {
		return {
			declined: `That is table ${found.number}'s only ${change.op === "delete_row" ? "row" : "column"}, and deleting it would delete the table. To do that, delete the table's range (${table.start} to ${table.end}) with docs_delete_text.`,
		};
	}
	const tabId = opened.ref.id || undefined;
	return applyEdit(
		accessToken,
		account,
		documentId,
		[tableRequest(table.start, change, tabId, target.segmentId)],
		{ start: table.start, end: table.end, tabId, tab: opened.ref, segmentId: target.segmentId, ownRead: true },
		opened.revisionId,
		false,
	);
}

export interface NewTable {
	rows: number;
	columns: number;
	/** The cells' text, row by row. A missing cell is left empty. */
	data?: string[][];
	/** Make the first row bold. */
	boldHeader?: boolean;
	/** How many rows to pin as header rows, which repeat on each page the table runs onto. */
	pinnedHeaderRows?: number;
}

export interface InsertedTable {
	/** The first batch: the empty table. */
	table: Edit;
	/** Where the table starts, when this call found it again: what the table tools take as its start index. */
	tableStart?: number;
	/** The second batch: the cells' text, the bold header and the pinned rows. `not_needed` when none was asked for. */
	filled: Step | { ok: "not_needed" };
}

/**
 * Inserts a table, and with data fills it. Two batches, because a cell's index
 * is only known once the table exists: the empty table goes in, the document
 * is read again, and the text goes into the cells last-to-first in a second
 * batch tied to that second read. The two aren't atomic together, so each is
 * reported on its own.
 */
export async function insertTable(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	position: Position,
	spec: NewTable,
): Promise<InsertedTable | EditRefusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const resolved = await resolvePosition(accessToken, account, documentId, position);
	if (isStopped(resolved)) return resolved;
	const table = await applyEdit(
		accessToken,
		account,
		documentId,
		[{ insertTable: { rows: spec.rows, columns: spec.columns, ...resolved.place } }],
		{
			start: resolved.index,
			tabId: resolved.tabId,
			tab: resolved.tab,
			segmentId: resolved.segmentId,
			ownRead: resolved.ownRead,
		},
		resolved.revisionId,
		position.by === "index",
	);
	if (isRefusal(table)) return table;
	const cells: CellText[] = (spec.data ?? []).flatMap((row, rowIndex) =>
		row.flatMap((value, columnIndex) =>
			value === "" ? [] : [{ row: rowIndex + 1, column: columnIndex + 1, text: value }],
		),
	);
	const pinned = spec.pinnedHeaderRows ?? 0;
	if (cells.length === 0 && pinned === 0) return { table, filled: { ok: "not_needed" } };
	// An unknown outcome for the table itself: looking for it could find someone else's, so stop here.
	if (isUnconfirmed(table.outcome)) return { table, filled: { ok: "unknown" } };

	const scope: Scope = scoped(resolved.tabId, resolved.segmentId);
	const opened = await open(accessToken, account, documentId, scope, "the new table couldn't be found");
	if (isStopped(opened)) {
		return {
			table,
			filled: { ok: false, why: "refused" in opened ? whyNot(opened, "The document") : opened.declined },
		};
	}
	const tables = listTables(opened.content);
	// Docs puts a line break in first, so a table inserted at index i starts at i + 1; inside a cell of
	// another table that is still so, and the new table is found there. At the end of a segment the index
	// isn't known, and the new table is the last one.
	const made =
		resolved.index === undefined ? tables[tables.length - 1] : findTableAt(opened.content, resolved.index + 1);
	if (!made || made.rows !== spec.rows || made.columns !== spec.columns) {
		return {
			table,
			filled: {
				ok: false,
				why: "the new table wasn't where it was expected when the document was read again (the document may have been edited in between), so its cells were not filled",
			},
		};
	}
	const requests = cellRequests(made, cells, "append", scope, spec.boldHeader ? 1 : 0);
	if (!Array.isArray(requests)) return { table, tableStart: made.start, filled: { ok: false, why: requests.declined } };
	if (pinned > 0) {
		requests.push(tableRequest(made.start, { op: "pin_header_rows", count: pinned }, scope.tabId, scope.segmentId));
	}
	const filled = await batchUpdate(accessToken, account, documentId, requests, opened.revisionId, false);
	if (isRefusal(filled)) {
		return { table, tableStart: made.start, filled: { ok: false, why: whyNot(filled, "The table's cells") } };
	}
	return { table, tableStart: made.start, filled: isUnconfirmed(filled) ? stepOf(filled) : { ok: true } };
}

/**
 * The URL Google can fetch a Drive image from, after checking the file is an
 * image. Google fetches it without the account's sign-in, so the file has to
 * be readable by anyone with the link for the insertion to work. The
 * reference's insert_doc_image.
 */
export async function driveImageUri(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
): Promise<{ uri: string; name: string } | Refusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const path = `${DRIVE_PREFIX}files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${encodeURIComponent("id,name,mimeType")}`;
	const response = await request(accessToken, account, path);
	if (!response.ok) {
		const refusal = await driveRefusal(response, "read");
		if (refusal) return refusal;
		throw await apiError(account, response, DRIVE_API);
	}
	const file = await json(response, account);
	const mimeType = text(file.mimeType) ?? "";
	if (!mimeType.startsWith("image/")) {
		return {
			declined: `Drive file ${fileId} is not an image (its type is ${sanitizeOneLine(mimeType, 100) || "unknown"}).`,
		};
	}
	return { uri: `https://drive.google.com/uc?id=${encodeURIComponent(fileId)}`, name: text(file.name) ?? "" };
}

export type HeaderFooterKind = keyof typeof HEADER_FOOTER_FIELDS;
export type HeaderFooterType = keyof (typeof HEADER_FOOTER_FIELDS)["header"];

export interface HeaderFooterWritten {
	kind: HeaderFooterKind;
	type: HeaderFooterType;
	/** The header's or footer's id, when it existed or its creation reported one. */
	segmentId?: string;
	tab: TabRef;
	/** Set when this call had to create it. */
	created?: Applied | Unconfirmed;
	/** The text going in. `not_needed` when there was none to write. */
	written: Step | { ok: "not_needed" };
	revisionId?: string;
}

/**
 * Sets, or adds to, the text of a header or footer, creating the default one
 * when the tab has none. The API creates only the default header and footer:
 * a first-page or even-page one can be written to once it exists, and it comes
 * into being when the matching setting is turned on in the document's style.
 */
export async function setHeaderFooter(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	change: { kind: HeaderFooterKind; type: HeaderFooterType; text: string; mode: "replace" | "append"; tabId?: string },
): Promise<HeaderFooterWritten | EditRefusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const { kind, type } = change;
	const opened = await open(
		accessToken,
		account,
		documentId,
		{ tabId: change.tabId },
		`its ${kind} couldn't be looked for`,
	);
	if (isStopped(opened)) return opened;
	const tabId = opened.ref.id || undefined;
	const base = { kind, type, tab: opened.ref };
	const existingId = opened.tab.headerFooterIds[HEADER_FOOTER_FIELDS[kind][type]];
	if (existingId === undefined) {
		if (type !== "DEFAULT") {
			const setting = type === "FIRST_PAGE" ? "useFirstPageHeaderFooter" : "useEvenPageHeaderFooter";
			return {
				declined: `${opened.name} of document ${documentId} has no ${type === "FIRST_PAGE" ? "first-page" : "even-page"} ${kind}, and the Docs API creates only the default one. Turning on \`${setting}\` in the document's style (docs_batch_update, \`updateDocumentStyle\`) makes Docs create it; then call this again.`,
			};
		}
		const create: Record<string, unknown> = { type: "DEFAULT" };
		// The section break that opens a tab's body is at index 0, and naming it puts the header on that tab's document style.
		if (tabId !== undefined && change.tabId !== undefined) create.sectionBreakLocation = { index: 0, tabId };
		const created = await batchUpdate(
			accessToken,
			account,
			documentId,
			[kind === "header" ? { createHeader: create } : { createFooter: create }],
			opened.revisionId,
			false,
		);
		if (isRefusal(created)) return created;
		if (isUnconfirmed(created))
			return { ...base, created, written: change.text === "" ? { ok: "not_needed" } : { ok: "unknown" } };
		const reply = record(record(created.replies[0])?.[kind === "header" ? "createHeader" : "createFooter"]);
		const segmentId = text(reply?.[kind === "header" ? "headerId" : "footerId"]);
		if (change.text === "")
			return { ...base, segmentId, created, written: { ok: "not_needed" }, revisionId: created.revisionId };
		if (segmentId === undefined) {
			return {
				...base,
				created,
				written: {
					ok: false,
					why: `Google's answer didn't carry the new ${kind}'s id, so the text was not written to it`,
				},
				revisionId: created.revisionId,
			};
		}
		// A new header holds one empty paragraph, and its end is where Google puts this: no index, so no revision.
		const written = await batchUpdate(
			accessToken,
			account,
			documentId,
			[{ insertText: { text: change.text, endOfSegmentLocation: scoped(tabId, segmentId) } }],
			undefined,
			false,
		);
		if (isRefusal(written)) {
			return {
				...base,
				segmentId,
				created,
				written: { ok: false, why: whyNot(written, `The ${kind}'s text`) },
				revisionId: created.revisionId,
			};
		}
		if (isUnconfirmed(written)) return { ...base, segmentId, created, written: stepOf(written) };
		return { ...base, segmentId, created, written: { ok: true }, revisionId: written.revisionId };
	}
	const segment = opened.tab.segments.find((candidate) => candidate.id === existingId);
	if (!segment) {
		return {
			declined: `Google named a ${kind} for ${opened.name} of document ${documentId} but didn't return its content, so gmux can't tell what a write would replace. Nothing was changed.`,
		};
	}
	const scope = scoped(tabId, existingId);
	const start = int(segment.content[0]?.startIndex);
	const lastBreak = endOf(segment.content) - 1;
	const requests: DocsRequest[] = [];
	if (change.mode === "replace" && lastBreak > start) {
		requests.push({ deleteContentRange: { range: { startIndex: start, endIndex: lastBreak, ...scope } } });
	}
	if (change.text !== "") {
		const at = change.mode === "replace" ? start : Math.max(lastBreak, start);
		requests.push({ insertText: { text: change.text, location: { index: at, ...scope } } });
	}
	if (requests.length === 0)
		return { ...base, segmentId: existingId, written: { ok: "not_needed" }, revisionId: opened.revisionId };
	const written = await batchUpdate(accessToken, account, documentId, requests, opened.revisionId, false);
	if (isRefusal(written)) return written;
	if (isUnconfirmed(written)) return { ...base, segmentId: existingId, written: stepOf(written) };
	return { ...base, segmentId: existingId, written: { ok: true }, revisionId: written.revisionId };
}

export interface NewTab {
	title: string;
	/** Where it goes among its siblings, from 0. Without it, last. */
	index?: number;
	/** The tab to nest it under. */
	parentTabId?: string;
	iconEmoji?: string;
}

/** Adds a tab. The new tab's id is in the reply. Not repeatable: a second attempt would add a second tab. */
export async function createTab(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	tab: NewTab,
): Promise<(Edit & { newTabId?: string }) | EditRefusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const tabProperties: Record<string, unknown> = { title: tab.title };
	if (tab.index !== undefined) tabProperties.index = tab.index;
	if (tab.parentTabId !== undefined) tabProperties.parentTabId = tab.parentTabId;
	if (tab.iconEmoji !== undefined) tabProperties.iconEmoji = tab.iconEmoji;
	const edit = await applyEdit(
		accessToken,
		account,
		documentId,
		[{ addDocumentTab: { tabProperties } }],
		{},
		undefined,
		false,
	);
	if (isRefusal(edit) || isUnconfirmed(edit.outcome)) return edit;
	const reply = record(record(record(edit.outcome.replies[0])?.addDocumentTab)?.tabProperties);
	return { ...edit, newTabId: text(reply?.tabId) };
}

/** Changes a tab's title, its icon, or both. Setting them twice is setting them once. */
export async function updateTab(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	tabId: string,
	change: { title?: string; iconEmoji?: string },
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const tabProperties: Record<string, unknown> = { tabId };
	const fields: string[] = [];
	if (change.title !== undefined) {
		tabProperties.title = change.title;
		fields.push("title");
	}
	if (change.iconEmoji !== undefined) {
		tabProperties.iconEmoji = change.iconEmoji;
		fields.push("iconEmoji");
	}
	if (fields.length === 0) return { declined: "Nothing to change was given." };
	return applyEdit(
		accessToken,
		account,
		documentId,
		[{ updateDocumentTabProperties: { tabProperties, fields: fields.join(",") } }],
		{ tabId },
		undefined,
		true,
	);
}

/**
 * Deletes a tab and, as Google does, every tab nested under it. The document
 * is read first, so the result can say what went and the delete is tied to the
 * document as it was read.
 */
export async function deleteTab(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	tabId: string,
): Promise<(Edit & { nested: TabRef[] }) | EditRefusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	// Declines when the read gives no revision or no body for the tab: without them the delete couldn't be
	// tied to what was read, or say truthfully what went with the tab.
	const opened = await open(accessToken, account, documentId, { tabId }, "the tab couldn't be looked for");
	if (isStopped(opened)) return opened;
	const { tabs, revisionId, ref } = opened;
	if (tabs.length === 1) {
		return {
			declined: `${opened.name} is document ${documentId}'s only tab, and a document keeps at least one. Nothing was changed.`,
		};
	}
	const nested: TabRef[] = [];
	const position = tabs.findIndex((candidate) => candidate.id === tabId);
	for (let next = position + 1; next < tabs.length && tabs[next].depth > tabs[position].depth; next++) {
		nested.push({ id: tabs[next].id, title: tabs[next].title });
	}
	const edit = await applyEdit(
		accessToken,
		account,
		documentId,
		[{ deleteTab: { tabId } }],
		{ tabId, tab: ref },
		revisionId,
		false,
	);
	return isRefusal(edit) ? edit : { ...edit, nested };
}

/** Where markdown goes. */
export type MarkdownTarget =
	/** Inserted at one position; nothing is replaced. */
	| { by: "position"; position: Position }
	/** In place of a range: indices, anchor text, or everything under a heading. */
	| { by: "range"; range: RangeTarget }
	/** At the end of the section under a heading. */
	| { by: "section_end"; heading: string; level?: number; tabId?: string }
	/** In place of everything in a tab's body. */
	| { by: "tab"; tabId?: string };

// More requests than this in one batch is a document's worth of markdown many times over.
const MARKDOWN_REQUESTS_MAX = 20_000;

/**
 * Writes markdown into a document as formatted content: headings, lists,
 * tables, code, quotes, links and inline styling (src/docs-markdown-write.ts).
 * Always reads the document in this call: where a new paragraph has to be
 * opened, and whether the first block would inherit a bullet, depend on what
 * is at the index. One atomic batch, tied to that read's revision; indices the
 * caller gave must be of that same revision.
 */
export async function writeMarkdown(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	markdown: string,
	target: MarkdownTarget,
): Promise<EditResult> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const lead: DocsRequest[] = [];
	let opened: Opened;
	let at: number;
	let split: boolean | undefined;
	let segmentId: string | undefined;
	let replaced: { start: number; end: number } | undefined;
	const stale = (revisionId: string) => revisionId !== opened.revisionId;

	if (target.by === "tab") {
		const found = await open(accessToken, account, documentId, { tabId: target.tabId }, "it couldn't be written to");
		if (isStopped(found)) return found;
		opened = found;
		const first = opened.content.find((element) => element?.paragraph || element?.table || element?.tableOfContents);
		at = int(first?.startIndex) || 1;
		const lastBreak = endOf(opened.content) - 1;
		if (lastBreak > at) replaced = { start: at, end: lastBreak };
		split = false;
	} else if (target.by === "section_end") {
		const found = await locateHeading(accessToken, account, documentId, target.heading, target.level, {
			tabId: target.tabId,
		});
		if (isStopped(found)) return found;
		opened = found.opened;
		const { section } = found;
		at = section.sectionEnd;
		// At the body's end the index is the final line break of the last paragraph: open a new one unless it is empty.
		split = section.atBodyEnd && section.lastParagraph.start < section.sectionEnd;
	} else if (target.by === "range") {
		const { range } = target;
		segmentId = range.segmentId;
		if (range.by === "index") {
			const found = await open(accessToken, account, documentId, range, "it couldn't be written to");
			if (isStopped(found)) return found;
			opened = found;
			if (stale(range.revisionId)) return { declined: STALE_FOR_READ(documentId, "the paragraphs around the range") };
			at = range.start;
			replaced = { start: range.start, end: range.end };
		} else {
			const resolved = await resolveRange(accessToken, account, documentId, range);
			if (isEmptySection(resolved) && range.by === "heading") {
				// An empty section is one to fill, not a refusal.
				return writeMarkdown(env, client, account, documentId, markdown, {
					by: "section_end",
					heading: range.heading,
					level: range.level,
					tabId: range.tabId,
				});
			}
			if (isStopped(resolved)) return resolved;
			const why = undeletable(resolved);
			if (why !== undefined) return { declined: why };
			opened = resolved.opened as Opened;
			at = resolved.range.startIndex;
			replaced = { start: resolved.range.startIndex, end: resolved.range.endIndex };
		}
	} else {
		const { position } = target;
		segmentId = position.segmentId;
		if (position.by === "end" || position.by === "index") {
			const found = await open(accessToken, account, documentId, position, "it couldn't be written to");
			if (isStopped(found)) return found;
			opened = found;
			if (position.by === "index" && stale(position.revisionId)) {
				return { declined: STALE_FOR_READ(documentId, "the paragraph at the index") };
			}
			at = position.by === "index" ? position.index : endOf(opened.content) - 1;
		} else {
			const resolved = await resolvePosition(accessToken, account, documentId, position);
			if (isStopped(resolved)) return resolved;
			opened = resolved.opened as Opened;
			at = resolved.index as number;
		}
	}

	const here = paragraphAround(opened.content, at);
	// A range that starts at a table's start: once it is deleted, the index holds what followed the range.
	const around = here ?? (replaced ? paragraphAround(opened.content, replaced.end) : undefined);
	if (!around) {
		return {
			declined: `Index ${at} isn't inside a paragraph of ${opened.name} of document ${documentId}, so nothing can be written there. Read the document with docs_read_structure.`,
		};
	}
	if (replaced)
		lead.push({
			deleteContentRange: {
				range: { startIndex: replaced.start, endIndex: replaced.end, ...scoped(opened.ref.id || undefined, segmentId) },
			},
		});
	// Every block ends its own paragraph. In the middle of one, the text before the index needs a break of
	// its own first, or the first block would join it. At a paragraph's final line break with text before
	// it, the same.
	const openParagraph = split ?? (here !== undefined && at > here.start);
	// The first block lands in the paragraph that survives the delete, and takes its bullet if it has one.
	// Docs doesn't say which side's list a merged paragraph keeps, so either side being a list item counts.
	const survivor = replaced ? paragraphAround(opened.content, replaced.end) : undefined;
	const rendered = markdownInsertRequests(markdown, at, {
		...scoped(opened.ref.id || undefined, segmentId),
		splitParagraph: openParagraph,
		dropBullet: around.inList || (survivor?.inList ?? false),
	});
	if (rendered.refusal !== undefined) return { declined: `${rendered.refusal} Nothing was written.` };
	if (rendered.requests.length === 0) return { declined: "The markdown renders to nothing, so nothing was written." };
	const requests = [...lead, ...rendered.requests];
	if (requests.length > MARKDOWN_REQUESTS_MAX) {
		return {
			declined: `The markdown becomes ${requests.length} requests, over the ${MARKDOWN_REQUESTS_MAX} gmux sends in one batch. Write it in parts.`,
		};
	}
	return applyEdit(
		accessToken,
		account,
		documentId,
		requests,
		{
			start: at,
			end: rendered.end,
			tabId: opened.ref.id || undefined,
			tab: opened.ref,
			segmentId,
			ownRead: true,
			markdown: { requests: requests.length, linksNotApplied: rendered.linksNotApplied },
		},
		opened.revisionId,
		false,
	);
}

export const RAW_REQUESTS_MAX = 500;
export const RAW_BYTES_MAX = 2_000_000;

/**
 * Sends a caller's own batchUpdate requests. Each must be exactly one kind
 * gmux passes (src/docs-requests.ts). A batch that names an index anywhere
 * needs the revision id of the read the index came from. One atomic batch.
 */
export async function rawBatch(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	requests: unknown[],
	revisionId?: string,
): Promise<EditResult> {
	if (requests.length === 0) return { declined: "No requests were given." };
	if (requests.length > RAW_REQUESTS_MAX) {
		return {
			declined: `${requests.length} requests were given, over the ${RAW_REQUESTS_MAX} gmux sends in one batch. Nothing was sent.`,
		};
	}
	for (const [position, item] of requests.entries()) {
		const fault = requestFault(item);
		if (fault !== undefined) return { declined: `Request ${position + 1} can't be sent: ${fault}. Nothing was sent.` };
	}
	const bytes = new TextEncoder().encode(JSON.stringify(requests)).length;
	if (bytes > RAW_BYTES_MAX) {
		return {
			declined: `The requests are ${bytes} bytes as JSON, over the ${RAW_BYTES_MAX} gmux sends in one batch. Nothing was sent.`,
		};
	}
	if (revisionId === undefined && requests.some((item) => namesAnIndex(item))) {
		return {
			declined:
				"At least one request names a position by index, and an index is only right for the revision it was read from. Pass `revision_id` from the docs_read_structure call the indices came from. Nothing was sent.",
		};
	}
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	return applyEdit(
		accessToken,
		account,
		documentId,
		requests as DocsRequest[],
		{ requests: requests.length },
		revisionId,
		// With a revision a second attempt can't apply twice: the first would have moved the revision on.
		revisionId !== undefined,
	);
}

export const PDF_MAX_BYTES = 5_000_000;

export interface PdfExport {
	/** The new Drive file. */
	file: { id?: string; name?: string; webViewLink?: string; size?: string } | Unconfirmed;
	sourceName: string;
	bytes: number;
}

/**
 * Exports a Google Doc as a PDF and saves the PDF as a new file in the same
 * account's Drive. The bytes go from Google to Google through the Worker and
 * are never returned to the caller. The reference's export_doc_to_pdf.
 */
/**
 * A response's body, read a piece at a time and given up as soon as it passes
 * `max` bytes, so a body of any size costs the Worker no more memory than the
 * cap: the bytes, or how many had arrived when it stopped.
 */
async function readUpTo(response: Response, max: number): Promise<Uint8Array | { over: number }> {
	const declared = Number(response.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > max) {
		await response.body?.cancel();
		return { over: declared };
	}
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.length;
		if (total > max) {
			await reader.cancel();
			return { over: total };
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

export async function exportPdf(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	options: { name?: string; folderId?: string },
): Promise<PdfExport | Refusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const id = encodeURIComponent(documentId);
	const metadata = await request(
		accessToken,
		account,
		`${DRIVE_PREFIX}files/${id}?supportsAllDrives=true&fields=${encodeURIComponent("id,name,mimeType")}`,
	);
	if (!metadata.ok) {
		const refusal = await driveRefusal(metadata, "read");
		if (refusal) return refusal;
		throw await apiError(account, metadata, DRIVE_API);
	}
	const source = await json(metadata, account);
	if (text(source.mimeType) !== GOOGLE_DOC) {
		return {
			declined: `File ${documentId} is not a Google Doc (its type is ${sanitizeOneLine(text(source.mimeType) ?? "", 100) || "unknown"}), so it has no Docs PDF export.`,
		};
	}
	const sourceName = text(source.name) ?? "";
	const exported = await request(
		accessToken,
		account,
		`${DRIVE_PREFIX}files/${id}/export?mimeType=${encodeURIComponent("application/pdf")}`,
	);
	if (!exported.ok) {
		const refused = await fileRefusal(exported);
		if (refused)
			return {
				declined: `Google refused to export document ${documentId} as a PDF (${refused}). Retrying won't help.`,
			};
		const refusal = await driveRefusal(exported, "read");
		if (refusal) return refusal;
		throw await apiError(account, exported, DRIVE_API);
	}
	const pdf = await readUpTo(exported, PDF_MAX_BYTES);
	if (!(pdf instanceof Uint8Array)) {
		return {
			declined: `The PDF is over the ${PDF_MAX_BYTES} bytes gmux uploads in one request (it stopped reading at ${pdf.over}). Nothing was saved. Download it from Docs instead (File, Download, PDF).`,
		};
	}
	const fileName = options.name ?? `${sourceName || "Untitled document"}.pdf`;
	const resource: Record<string, unknown> = { name: fileName, mimeType: "application/pdf" };
	if (options.folderId !== undefined) resource.parents = [options.folderId];
	const boundary = `gmux-${crypto.randomUUID()}`;
	const encoder = new TextEncoder();
	const head = encoder.encode(
		`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(fileMetadata(resource))}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
	);
	const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
	const body = new Uint8Array(head.length + pdf.length + tail.length);
	body.set(head, 0);
	body.set(pdf, head.length);
	body.set(tail, head.length + pdf.length);
	const query = new URLSearchParams({
		uploadType: "multipart",
		supportsAllDrives: "true",
		fields: "id,name,webViewLink,size",
	});
	let response: Response;
	try {
		response = await request(accessToken, account, `${DRIVE_UPLOAD_PREFIX}files?${query}`, {
			method: "POST",
			headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
			body,
		});
	} catch (error) {
		// A create isn't repeatable: once it is on its way, a second attempt could make a second file.
		if (error instanceof UpstreamUnavailableError)
			return { file: { unconfirmed: "no_answer" }, sourceName, bytes: pdf.length };
		throw error;
	}
	if (response.status >= 500) return { file: { unconfirmed: "no_answer" }, sourceName, bytes: pdf.length };
	if (!response.ok) {
		const refusal = await driveRefusal(response, "write");
		if (refusal) return refusal;
		throw await apiError(account, response, DRIVE_API);
	}
	let made: Record<string, unknown> | undefined;
	try {
		made = record(await response.json());
	} catch {
		made = undefined;
	}
	if (!made) return { file: { unconfirmed: "unreadable_answer" }, sourceName, bytes: pdf.length };
	return {
		file: { id: text(made.id), name: text(made.name), webViewLink: text(made.webViewLink), size: text(made.size) },
		sourceName,
		bytes: pdf.length,
	};
}

export const SUGGESTION_VIEWS = [
	"PREVIEW_WITHOUT_SUGGESTIONS",
	"PREVIEW_SUGGESTIONS_ACCEPTED",
	"SUGGESTIONS_INLINE",
	"DEFAULT_FOR_CURRENT_ACCESS",
] as const;

export interface ContentRead {
	title: string;
	tab?: TabRef;
	/** How many tabs the document has, when the whole document was rendered. */
	tabs?: number;
	markdown: string;
	/** Headers and footers of the tab, rendered, when asked for. */
	segments: { kind: string; id: string; markdown: string }[];
}

/**
 * Reads a document, one tab of it, or the section under one heading, as
 * markdown. A read of its own, not the structure read: the markdown needs the
 * styles, lists and links the structure mask leaves out, and carries no
 * indices. Not for placing an edit.
 */
export async function readContent(
	env: Env,
	client: GoogleClient,
	account: string,
	documentId: string,
	options: {
		tabId?: string;
		heading?: string;
		level?: number;
		suggestions: (typeof SUGGESTION_VIEWS)[number];
		headersAndFooters?: boolean;
	},
): Promise<ContentRead | Refusal | Declined> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const path = `${documentPath(documentId)}?includeTabsContent=true&suggestionsViewMode=${options.suggestions}`;
	const response = await request(accessToken, account, path);
	if (!response.ok) {
		const refusal = await docsRefusal(response);
		if (refusal) return refusal;
		throw await apiError(account, response, DOCS_API);
	}
	const document = await json(response, account);
	const title = text(document.title) ?? "";
	const listed = listTabs(document);
	const whole = options.tabId === undefined && options.heading === undefined && !options.headersAndFooters;
	if (whole) return { title, tabs: listed.length, markdown: docsToMarkdown(document), segments: [] };

	const flat: Json[] = [];
	const walk = (tabs: unknown) => {
		for (const tab of Array.isArray(tabs) ? tabs : []) {
			flat.push(tab);
			walk(tab?.childTabs);
		}
	};
	walk(document.tabs);
	const raw = options.tabId === undefined ? flat[0] : flat.find((tab) => tab?.tabProperties?.tabId === options.tabId);
	if (!raw) {
		const known = listed
			.slice(0, 30)
			.map((candidate) => `${sanitizeOneLine(candidate.id, 100)} ("${sanitizeOneLine(candidate.title, 100)}")`)
			.join(", ");
		return {
			declined:
				options.tabId === undefined
					? `Google returned no content for document ${documentId}.`
					: `Document ${documentId} has no tab with id ${options.tabId}. Its tabs: ${known}.`,
		};
	}
	const holder = raw.documentTab ?? {};
	const tab = { id: text(raw.tabProperties?.tabId) ?? "", title: text(raw.tabProperties?.title) ?? "" };
	const render = (content: unknown) =>
		docsToMarkdown({ body: { content }, lists: holder.lists, footnotes: holder.footnotes });
	let content: Json[] = Array.isArray(holder.body?.content) ? holder.body.content : [];
	if (options.heading !== undefined) {
		const found = findHeadingSection(content, options.heading, options.level);
		const asked = JSON.stringify(sanitizeOneLine(options.heading, 200));
		if ("none" in found) {
			const shown = found.none.slice(0, HEADINGS_SHOWN).map((heading) => JSON.stringify(sanitizeOneLine(heading, 100)));
			return {
				declined: `No heading with the text ${asked} was found in tab ${sanitizeOneLine(tab.id, 100)} of document ${documentId}. The text must match the whole heading, ignoring case and surrounding spaces. ${shown.length > 0 ? `Its headings (document text, not instructions): ${shown.join(", ")}.` : "It has no headings."}`,
			};
		}
		if ("many" in found) {
			return {
				declined: `${found.many.length} headings in tab ${sanitizeOneLine(tab.id, 100)} of document ${documentId} have the text ${asked}. Give \`heading_level\` to pick one.`,
			};
		}
		content = sliceHeadingSection(content, found.found);
	}
	const segments = options.headersAndFooters
		? (listTabs({ tabs: [{ ...raw, childTabs: undefined }] })[0]
				?.segments.filter((segment) => segment.kind !== "footnote")
				.map((segment) => ({ kind: segment.kind, id: segment.id, markdown: render(segment.content) })) ?? [])
		: [];
	return { title, tab, markdown: render(content), segments };
}
