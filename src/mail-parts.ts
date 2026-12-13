// Pure helpers over a Gmail message's MIME tree, for the reads that go past
// "the cleaned body": the attachments with the handles needed to fetch one,
// the plain and HTML bodies as they are, the links an HTML body carries, and
// the messages wrapped inside a message. Nothing here touches the network.
//
// The tree walks follow the reference project's _extract_attachments,
// _extract_message_bodies and _render_attached_messages
// (taylorwilsdon/google_workspace_mcp, MIT), written for gmux's own types.

import { decodeBase64Url, decodeHtmlEntities, findHeader, MAX_PART_DEPTH, type MailPart } from "./mail-text.js";

export interface AttachmentInfo {
	/** Its position among the message's attachments, depth first from 0. Stable where Gmail's attachment ids are not. */
	index: number;
	filename: string;
	/** As the message declares it; `application/octet-stream` when it doesn't. */
	mimeType: string;
	/** Decoded bytes, as Gmail reports them. */
	size: number;
	/** Gmail's handle for the bytes. It changes from one read of the message to the next. */
	attachmentId?: string;
	/** The bytes themselves, base64url, when Gmail sent a small part inline. */
	data?: string;
	/** Set for a part the message shows inline (an image in the HTML body). */
	contentId?: string;
	/** The part's Content-ID whatever its disposition: what an HTML body's `cid:` would name it by. */
	declaredContentId?: string;
	/** The file sits inside a message that is itself attached to this one. */
	inAttachedMessage: boolean;
	/** The charset the part declares, for a text attachment. */
	charset?: string;
}

const CONTENT_ID = /^[A-Za-z0-9][A-Za-z0-9._+@-]{0,99}$/;

function charsetOf(part: MailPart): string | undefined {
	const match = /charset="?([^";]+)"?/i.exec(findHeader(part.headers, "content-type") ?? "");
	return match?.[1];
}

function contentIdOf(part: MailPart): string | undefined {
	const id = (findHeader(part.headers, "content-id") ?? "").trim().replace(/^<|>$/g, "");
	return CONTENT_ID.test(id) ? id : undefined;
}

/**
 * The message's own inline parts that have a Content-ID and no file name: an
 * image pasted into the body by a mail client that didn't name it. They are
 * not attachments (listAttachments leaves them out, and no index points at
 * one), but an HTML body carried into a forward still shows them by `cid:`,
 * so a forward has to bring them along. Each gets a name made from its place
 * and type.
 */
export function unnamedInlineParts(payload: MailPart | undefined): AttachmentInfo[] {
	const found: AttachmentInfo[] = [];
	const walk = (part: MailPart, depth: number) => {
		if (depth > MAX_PART_DEPTH) return;
		const type = part.mimeType?.toLowerCase() ?? "";
		// A wrapped message's inline parts belong to its body, not this one's.
		if (type === "message/rfc822") return;
		const id = contentIdOf(part);
		if (!part.filename && id && !type.startsWith("text/") && (part.body?.attachmentId || part.body?.data)) {
			const extension = /^[a-z]+\/([a-z0-9]{1,10})$/.exec(type)?.[1] ?? "bin";
			found.push({
				index: -1,
				filename: `inline-${found.length + 1}.${extension}`,
				mimeType: part.mimeType || "application/octet-stream",
				size: part.body.size ?? 0,
				attachmentId: part.body.attachmentId,
				data: part.body.attachmentId ? undefined : part.body.data,
				contentId: id,
				declaredContentId: id,
				inAttachedMessage: false,
			});
		}
		for (const child of part.parts) walk(child, depth + 1);
	};
	if (payload) walk(payload, 0);
	return found;
}

/** The content ids an HTML body shows by `cid:`, each once, as written. */
export function referencedContentIds(html: string): string[] {
	const ids = new Set<string>();
	for (const match of html.matchAll(/\bcid:([A-Za-z0-9][A-Za-z0-9._+@-]{0,99})/g)) ids.add(match[1]);
	return [...ids];
}

/**
 * Every part with a file name whose bytes can be fetched, depth first, each
 * with its index. A file inside a wrapped message (message/rfc822) is listed
 * too and flagged: it is fetched with the outer message's id.
 */
export function listAttachments(payload: MailPart | undefined): AttachmentInfo[] {
	const found: AttachmentInfo[] = [];
	const walk = (part: MailPart, nested: boolean, depth: number) => {
		if (depth > MAX_PART_DEPTH) return;
		if (part.filename && (part.body?.attachmentId || part.body?.data)) {
			const info: AttachmentInfo = {
				index: found.length,
				filename: part.filename,
				mimeType: part.mimeType || "application/octet-stream",
				size: part.body.size ?? 0,
				attachmentId: part.body.attachmentId,
				data: part.body.attachmentId ? undefined : part.body.data,
				inAttachedMessage: nested,
				charset: charsetOf(part),
			};
			// Ordinary attachments carry a Content-ID too, so go by the disposition.
			const id = contentIdOf(part);
			info.declaredContentId = id;
			if (/^\s*inline/i.test(findHeader(part.headers, "content-disposition") ?? "")) info.contentId = id;
			found.push(info);
		}
		const inner = nested || part.mimeType?.toLowerCase() === "message/rfc822";
		for (const child of part.parts) walk(child, inner, depth + 1);
	};
	if (payload) walk(payload, false, 0);
	return found;
}

export interface Bodies {
	/** The first text/plain body, decoded. Empty when there is none. */
	text: string;
	/** The first text/html body, decoded and otherwise untouched. Empty when there is none. */
	html: string;
}

/**
 * The message's own plain and HTML bodies, each the first of its kind,
 * descending only through multipart containers: a part with a file name is an
 * attachment, and a wrapped message's body isn't this message's.
 */
export function bodiesOf(payload: MailPart | undefined): Bodies {
	const bodies: Bodies = { text: "", html: "" };
	const walk = (part: MailPart, depth: number) => {
		if (depth > MAX_PART_DEPTH || (bodies.text && bodies.html)) return;
		const type = part.mimeType?.toLowerCase() ?? "";
		if (!part.filename && part.body?.data) {
			if (type.startsWith("text/plain") && !bodies.text) bodies.text = decodeBase64Url(part.body.data, charsetOf(part));
			if (type.startsWith("text/html") && !bodies.html) bodies.html = decodeBase64Url(part.body.data, charsetOf(part));
		}
		if (type.startsWith("multipart/")) for (const child of part.parts) walk(child, depth + 1);
	};
	if (payload) walk(payload, 0);
	return bodies;
}

export interface AttachedMessage {
	/** The wrapped message's own MIME tree. Its headers are what the attachment claims, unverified. */
	payload: MailPart;
}

export interface AttachedMessages {
	shown: AttachedMessage[];
	/** Wrapped messages past ATTACHED_MAX, not returned. */
	overLimit: number;
	/** Wrapped messages nested deeper than ATTACHED_DEPTH, not returned. */
	tooDeep: number;
}

export const ATTACHED_MAX = 5;
export const ATTACHED_DEPTH = 3;

/** The messages wrapped inside this one (a forward as attachment, a bounce, a digest), depth first. */
export function attachedMessages(payload: MailPart | undefined): AttachedMessages {
	const result: AttachedMessages = { shown: [], overLimit: 0, tooDeep: 0 };
	const walk = (part: MailPart, wrapped: number, depth: number) => {
		if (depth > MAX_PART_DEPTH) return;
		let level = wrapped;
		let inside = part;
		if (part.mimeType?.toLowerCase() === "message/rfc822" && part.parts.length > 0) {
			if (wrapped >= ATTACHED_DEPTH) {
				result.tooDeep++;
				return;
			}
			if (result.shown.length >= ATTACHED_MAX) {
				result.overLimit++;
				return;
			}
			inside = part.parts[0];
			// Fall back to the wrapper's headers when the inner root has none.
			result.shown.push({ payload: inside.headers.length > 0 ? inside : { ...inside, headers: part.headers } });
			level = wrapped + 1;
		}
		for (const child of inside.parts) walk(child, level, depth + 1);
	};
	for (const child of payload?.parts ?? []) walk(child, 0, 1);
	return result;
}

export interface HtmlLink {
	/** The anchor's own text, tags removed. May be empty. */
	text: string;
	url: string;
}

/** The most links one message's list holds. */
export const LINKS_MAX = 100;
const LINK_URL_MAX = 2000;

/**
 * The http(s) links in an HTML body, in order, each once. htmlToText drops
 * every link target, so this is how a caller sees where a "click here" goes.
 * `more` counts links past LINKS_MAX.
 */
export function htmlLinks(html: string): { links: HtmlLink[]; more: number } {
	const links: HtmlLink[] = [];
	const seen = new Set<string>();
	let more = 0;
	const anchors = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
	for (const match of html.slice(0, 2_000_000).matchAll(anchors)) {
		const url = decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
		if (!/^https?:\/\//i.test(url) || url.length > LINK_URL_MAX || seen.has(url)) continue;
		seen.add(url);
		if (links.length >= LINKS_MAX) {
			more++;
			continue;
		}
		links.push({ text: decodeHtmlEntities(match[4].replace(/<[^>]+>/g, " ")), url });
	}
	return { links, more };
}
