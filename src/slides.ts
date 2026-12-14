// The Slides layer: read a presentation or one of its pages, render a page to
// an image, create a presentation, and apply a batch update. Every request
// goes through slidesFetch (src/slides-api.ts); this file builds no Slides URL
// of its own. Finding presentations is Drive's job (drive_search), and so is
// putting a new one in a folder (moveFile in src/drive-files.ts).
//
// Which calls to make, their field masks, and the check on where insertText
// may point come from taylorwilsdon/google_workspace_mcp (MIT licence,
// gslides/slides_tools.py and gslides/slides_helpers.py). The code is gmux's.
//
// A create and a batch update are not safe to repeat: a second create makes a
// second presentation, and a second batch applies its edits twice. So a
// network failure, a 5xx or any other status that doesn't settle the matter,
// once such a request is on its way, is reported as
// unconfirmed (it may or may not have happened), never as "try again".

import { hasScopes, SLIDES_READ_SCOPES, SLIDES_WRITE_SCOPES } from "./accounts.js";
import { isRefusal, json, type Refusal } from "./api-shapes.js";
import { type Declined, driveRefusal } from "./drive-files.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, type GoogleClient } from "./google.js";
import {
	fetchThumbnailImage,
	SlidesGuardError,
	type SlidesRequest,
	slidesFetch,
	type ThumbnailImage,
	type ThumbnailSize,
	type ThumbnailUnavailable,
} from "./slides-api.js";
import { type Json, list, obj, str } from "./slides-markup.js";

const SLIDES = "Google Slides API";

// What the deck view needs: every slide whole (its elements, text and notes),
// and of each layout and master only its name and which placeholders it has.
// Layouts and masters are most of a deck's bulk, and none of the rest is shown.
const DECK_FIELDS =
	"presentationId,title,locale,pageSize,revisionId,slides,layouts(objectId,layoutProperties,pageElements(objectId,shape(placeholder))),masters(objectId,masterProperties,pageElements(objectId,shape(placeholder)))";
// What the layout list needs: which layout and master each slide uses, and each layout's name and placeholders.
const LAYOUTS_FIELDS =
	"presentationId,slides(objectId,slideProperties(layoutObjectId,masterObjectId)),layouts(objectId,layoutProperties,pageElements(objectId,shape(placeholder))),masters(objectId,masterProperties)";
// What one page's views need from the deck: the page size, and the elements
// its layout and master draw that are not placeholders.
const PAGE_CONTEXT_FIELDS =
	"presentationId,pageSize,layouts(objectId,pageElements(objectId,shape(placeholder))),masters(objectId,pageElements(objectId,shape(placeholder)))";
// Every page's id, and each notes page's speaker notes shape.
const PAGE_ID_FIELDS =
	"presentationId,slides(objectId,slideProperties(notesPage(objectId,notesProperties(speakerNotesObjectId)))),masters(objectId),layouts(objectId),notesMaster(objectId)";

/**
 * Google's own answer that a request can't be done as asked. `stale`: Google
 * turned the revision id down. That is not proof the deck changed: a revision
 * id is good for about a day, belongs to the account that read it, and can
 * change for Google's own reasons.
 */
export interface SlidesRefusal extends Refusal {
	stale?: true;
}

/**
 * A write whose outcome isn't known. `unreadable_answer`: Google accepted it
 * (2xx) but its answer couldn't be read, so the change probably happened.
 * `no_answer`: the request went out and nothing usable came back (a network
 * failure, or the `status` Google answered with when it is neither a refusal
 * nor a class known not to apply the write), so it may or may not have
 * happened.
 */
export interface SlidesUnconfirmed {
	unconfirmed: "unreadable_answer" | "no_answer";
	status?: number;
}

export function isUnconfirmed(value: object): value is SlidesUnconfirmed {
	return "unconfirmed" in value;
}

/** A read: a network throw is the upstream class, and what Slides refuses comes back as a value. */
async function callRead(accessToken: string, account: string, request: SlidesRequest): Promise<Json | SlidesRefusal> {
	let response: Response;
	try {
		response = await slidesFetch(accessToken, request);
	} catch (error) {
		// The guard's own refusal is a bug in this file, not a reach failure.
		if (error instanceof SlidesGuardError) throw error;
		throw new UpstreamUnavailableError(account);
	}
	if (response.ok) return json(response, account);
	// Slides files are Drive files, and Slides answers in the same statuses: 404, 400 and a file-level 403.
	const refusal = await driveRefusal(response, "read");
	if (refusal) return refusal;
	throw await apiError(account, response, SLIDES);
}

/** A write that must not be repeated blind: see SlidesUnconfirmed. */
async function callWrite(
	accessToken: string,
	account: string,
	request: SlidesRequest,
): Promise<{ answer: Json } | SlidesRefusal | SlidesUnconfirmed> {
	let response: Response;
	try {
		response = await slidesFetch(accessToken, request);
	} catch (error) {
		if (error instanceof SlidesGuardError) throw error;
		return { unconfirmed: "no_answer" };
	}
	if (response.ok) {
		try {
			const answer = obj(await response.json());
			if (answer) return { answer };
		} catch {
			// fall through: the write was accepted, its answer just can't be read
		}
		return { unconfirmed: "unreadable_answer" };
	}
	const refusal = await driveRefusal(response, "write");
	if (refusal) return refusal;
	// What is known not to have been applied: a token Google turned away (401),
	// a 403 that isn't about the file (scope, API not enabled, rate limit), and
	// a 429. Any other status, a 5xx or a 408 among them, says nothing about
	// whether the write landed.
	if (response.status === 401 || response.status === 403 || response.status === 429) {
		throw await apiError(account, response, SLIDES);
	}
	return { unconfirmed: "no_answer", status: response.status };
}

/**
 * One masked read of a presentation. Every mask here asks for
 * `presentationId`, so a 2xx answer without it, or with another deck's, is
 * not an answer about this presentation: it is thrown as Google not answering
 * properly, never rendered as an empty deck.
 */
async function readDeck(
	accessToken: string,
	account: string,
	presentationId: string,
	fields: string,
): Promise<Json | SlidesRefusal> {
	const deck = await callRead(accessToken, account, {
		endpoint: { kind: "presentation", presentationId },
		query: new URLSearchParams({ fields }),
	});
	if (isRefusal(deck)) return deck;
	if (deck.presentationId !== presentationId) {
		throw new UpstreamUnavailableError(account, "outage", "malformed response");
	}
	return deck;
}

/**
 * A presentation as the deck view reads it (slides whole, layouts and masters
 * by name and placeholders), or with `layouts` only what the layout list needs.
 */
export async function readPresentation(
	env: Env,
	client: GoogleClient,
	account: string,
	presentationId: string,
	view: "deck" | "layouts",
): Promise<{ presentation: Json } | SlidesRefusal> {
	const accessToken = await hasScopes(env, client, account, SLIDES_READ_SCOPES);
	const fields = view === "deck" ? DECK_FIELDS : LAYOUTS_FIELDS;
	const presentation = await readDeck(accessToken, account, presentationId, fields);
	return isRefusal(presentation) ? presentation : { presentation };
}

export interface PageRead {
	/** The Page resource, whole, as Google returned it. */
	page: Json;
	/** The deck's page size and its layouts' and masters' placeholders; absent when not asked for. */
	context?: Json;
}

/**
 * One page (a slide, layout, master or notes page), and with `withContext`
 * the little of the deck its views need. Two requests, one after the other.
 */
export async function readPage(
	env: Env,
	client: GoogleClient,
	account: string,
	presentationId: string,
	pageId: string,
	withContext: boolean,
): Promise<PageRead | SlidesRefusal> {
	const accessToken = await hasScopes(env, client, account, SLIDES_READ_SCOPES);
	const page = await callRead(accessToken, account, { endpoint: { kind: "page", presentationId, pageId } });
	if (isRefusal(page)) return page;
	// A page answer names the page asked for, or it isn't one.
	if (page.objectId !== pageId) throw new UpstreamUnavailableError(account, "outage", "malformed response");
	if (!withContext) return { page };
	const context = await readDeck(accessToken, account, presentationId, PAGE_CONTEXT_FIELDS);
	return isRefusal(context) ? context : { page, context };
}

export interface PageThumbnail {
	/** The image's address as Google returned it. Untrusted text; it opens the image without signing in while it lasts. */
	contentUrl?: string;
	width?: number;
	height?: number;
	/** The image itself, or why it isn't attached. Absent when it wasn't asked for or Google returned no address. */
	image?: ThumbnailImage | ThumbnailUnavailable;
}

/**
 * Renders one page as a PNG. Google answers with a short-lived address;
 * with `embed` the image is then downloaded through the guard's own fetch,
 * which goes to Google's image hosts only.
 */
export async function pageThumbnail(
	env: Env,
	client: GoogleClient,
	account: string,
	presentationId: string,
	pageId: string,
	size: ThumbnailSize,
	embed: boolean,
): Promise<PageThumbnail | SlidesRefusal> {
	const accessToken = await hasScopes(env, client, account, SLIDES_READ_SCOPES);
	const answer = await callRead(accessToken, account, {
		endpoint: { kind: "thumbnail", presentationId, pageId },
		query: new URLSearchParams({
			"thumbnailProperties.mimeType": "PNG",
			"thumbnailProperties.thumbnailSize": size,
		}),
	});
	if (isRefusal(answer)) return answer;
	const contentUrl = str(answer.contentUrl) || undefined;
	const thumbnail: PageThumbnail = {
		contentUrl,
		width: typeof answer.width === "number" ? answer.width : undefined,
		height: typeof answer.height === "number" ? answer.height : undefined,
	};
	if (embed && contentUrl !== undefined) thumbnail.image = await fetchThumbnailImage(contentUrl);
	return thumbnail;
}

/** Creates an empty presentation with this title, at the top of the account's My Drive. */
export async function createPresentation(
	env: Env,
	client: GoogleClient,
	account: string,
	title: string,
): Promise<{ answer: Json } | SlidesRefusal | SlidesUnconfirmed> {
	const accessToken = await hasScopes(env, client, account, SLIDES_WRITE_SCOPES);
	return callWrite(accessToken, account, { endpoint: { kind: "create" }, body: { title } });
}

/**
 * Why an insertText in `requests` can't work, or undefined. The Slides API
 * takes insertText on a shape or a table only; aimed at a page it fails with
 * an error that doesn't say why, and a notes page is the commonest mistake:
 * its text lives in the speaker notes shape on it. The deck's page ids are
 * read (one request) only when some insertText is present.
 */
async function insertTargetProblem(
	accessToken: string,
	account: string,
	presentationId: string,
	requests: Json[],
): Promise<Declined | SlidesRefusal | undefined> {
	const targets: [index: number, objectId: string][] = [];
	const pageIds = new Set<string>();
	for (const [index, request] of requests.entries()) {
		const target = str(obj(request.insertText)?.objectId);
		if (target) targets.push([index, target]);
		const created = str(obj(request.createSlide)?.objectId);
		if (created) pageIds.add(created);
	}
	if (targets.length === 0) return undefined;

	const deck = await readDeck(accessToken, account, presentationId, PAGE_ID_FIELDS);
	if (isRefusal(deck)) return deck;
	const notesShapes = new Map<string, string>();
	for (const page of [...list(deck.slides), ...list(deck.masters), ...list(deck.layouts), deck.notesMaster]) {
		const id = str(obj(page)?.objectId);
		if (id) pageIds.add(id);
	}
	for (const slide of list(deck.slides)) {
		const notesPage = obj(obj(obj(slide)?.slideProperties)?.notesPage);
		const notesId = str(notesPage?.objectId);
		if (!notesId) continue;
		pageIds.add(notesId);
		const shapeId = str(obj(notesPage?.notesProperties)?.speakerNotesObjectId);
		if (shapeId) notesShapes.set(notesId, shapeId);
	}

	const problems: string[] = [];
	let aimedAtPage = false;
	for (const [index, objectId] of targets) {
		if (!pageIds.has(objectId)) continue;
		const shapeId = notesShapes.get(objectId);
		// Both ids are ones Google reported for this deck, or the caller's own from this batch.
		if (shapeId) {
			problems.push(
				`requests[${index}].insertText.objectId is a notes page. Speaker notes text lives in the notes shape on that page: use objectId ${JSON.stringify(shapeId)} instead.`,
			);
		} else {
			aimedAtPage = true;
			problems.push(`requests[${index}].insertText.objectId is a slide or page, not something that holds text.`);
		}
	}
	if (problems.length === 0) return undefined;
	if (aimedAtPage) {
		problems.push(
			"The Slides API takes insertText on a shape or a table cell only. To add text to a slide, create a text box with createShape (elementProperties.pageObjectId is the slide's id) and insert into that shape's objectId; for text that is already there, slides_get_page lists every element's id.",
		);
	}
	return { declined: problems.join(" ") };
}

/**
 * Applies `requests` to one presentation as a single all-or-nothing batch.
 * With `requiredRevisionId`, Google applies it only if that is still the
 * deck's revision, and its rejection comes back as `stale`.
 */
export async function batchUpdate(
	env: Env,
	client: GoogleClient,
	account: string,
	presentationId: string,
	requests: Json[],
	requiredRevisionId?: string,
): Promise<{ answer: Json } | SlidesRefusal | SlidesUnconfirmed | Declined> {
	const accessToken = await hasScopes(env, client, account, SLIDES_WRITE_SCOPES);
	const problem = await insertTargetProblem(accessToken, account, presentationId, requests);
	if (problem) return problem;
	const body: Json = { requests };
	if (requiredRevisionId !== undefined) body.writeControl = { requiredRevisionId };
	const result = await callWrite(accessToken, account, { endpoint: { kind: "batchUpdate", presentationId }, body });
	const rejected = "refused" in result && result.refused === "rejected";
	// Google rejects a revision id that is no longer current with a 400 whose message names the revision.
	if (rejected && requiredRevisionId !== undefined && /revision/i.test(result.detail ?? "")) {
		return { ...result, stale: true };
	}
	return result;
}
