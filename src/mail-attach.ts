// Where a draft's attachments come from: bytes the caller gave, a Drive file
// in the same account, or an attachment of a message already in the mailbox.
// Each is turned into the bytes, name and type src/mail-mime.ts writes. Any
// one that can't be fetched stops the whole draft with a MailInputError, so a
// draft is never written that quietly lost a file (the reference project's
// _download_message_attachments does the same).
//
// Drive is reached through src/drive.ts's guarded request, with read paths its
// allowlist already has; this file builds no URL of its own.

import { DRIVE_API, DRIVE_PREFIX, request as driveRequest, isDriveId } from "./drive.js";
import { apiError, fileRefusal } from "./google.js";
import { callById, json, text, toMessage, USER } from "./mail.js";
import { type Attachment, assertAttachmentSafe, isContentType, MailInputError } from "./mail-mime.js";
import { type AttachmentInfo, listAttachments } from "./mail-parts.js";
import { fetchAttachment } from "./mail-read.js";
import { sanitizeOneLine } from "./mail-text.js";

/** The most files one draft carries. */
export const DRAFT_ATTACHMENTS_MAX = 10;
/**
 * The most attachment bytes one draft carries, all files together. A Worker
 * holds the files, the message built from them and its base64 form in memory
 * at once, and the draft goes to Gmail as one JSON request.
 */
export const DRAFT_ATTACHMENTS_MAX_BYTES = 5_000_000;

export type AttachmentSource = {
	/** The name to give the file. Required with `bytes`; otherwise it defaults to the source's own name. */
	filename?: string;
	mimeType?: string;
	/** Makes the file an inline part an HTML body shows with `cid:`. */
	contentId?: string;
	/** The charset of `bytes`, for a text file. */
	charset?: string;
} & ({ bytes: Uint8Array } | { driveFileId: string } | { messageId: string; index: number });

const GOOGLE_NATIVE = "application/vnd.google-apps.";
const shown = (value: string) => sanitizeOneLine(value, 120);

function refuse(reason: string): never {
	throw new MailInputError(`${reason} Nothing was written.`);
}

/** A name or type that came from Drive or from a message, made fit for a header instead of refused: the caller never typed it. */
function inherited(filename: string, mimeType: string): { filename: string; mimeType: string } {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
	const name = sanitizeOneLine(filename.replace(/[\x00-\x1f\x7f-\x9f/\\]/g, "_"), 200).trim() || "attachment";
	const type = mimeType.split(";")[0].trim().toLowerCase();
	return { filename: name, mimeType: isContentType(type) ? type : "application/octet-stream" };
}

/** One Drive file's bytes. A Google Doc, Sheet or Slides file has no bytes of its own and is exported as PDF. */
async function fromDrive(accessToken: string, account: string, fileId: string, room: number): Promise<Attachment> {
	if (!isDriveId(fileId)) refuse(`No Drive file with id ${shown(fileId)} is visible to ${account}.`);
	const id = encodeURIComponent(fileId);
	const meta = await driveRequest(
		accessToken,
		account,
		`${DRIVE_PREFIX}files/${id}?supportsAllDrives=true&fields=${encodeURIComponent("id,name,mimeType,size")}`,
	);
	if (meta.status === 404) refuse(`No Drive file with id ${fileId} is visible to ${account}.`);
	if (!meta.ok) throw await apiError(account, meta, DRIVE_API);
	const file = await json(meta, account);
	const name = text(file.name) ?? "attachment";
	const type = text(file.mimeType) ?? "";
	const native = type.startsWith(GOOGLE_NATIVE);
	if (native && !["document", "spreadsheet", "presentation"].includes(type.slice(GOOGLE_NATIVE.length))) {
		refuse(`Drive file ${fileId} is a ${shown(type)}, which has no content to attach.`);
	}
	const size = Number(text(file.size));
	if (!native && Number.isFinite(size) && size > room) {
		refuse(`Drive file ${fileId} is ${size} bytes, which doesn't fit: ${room} bytes of attachment room are left.`);
	}
	const content = await driveRequest(
		accessToken,
		account,
		native
			? `${DRIVE_PREFIX}files/${id}/export?mimeType=${encodeURIComponent("application/pdf")}`
			: `${DRIVE_PREFIX}files/${id}?alt=media&supportsAllDrives=true`,
	);
	if (!content.ok) {
		const refusal = await fileRefusal(content);
		if (refusal) refuse(`Google refused to hand over Drive file ${fileId} (${refusal}).`);
		if (content.status === 404) refuse(`No Drive file with id ${fileId} is visible to ${account}.`);
		throw await apiError(account, content, DRIVE_API);
	}
	const bytes = new Uint8Array(await content.arrayBuffer());
	return native
		? { ...inherited(/\.pdf$/i.test(name) ? name : `${name}.pdf`, "application/pdf"), bytes }
		: { ...inherited(name, type), bytes };
}

/** The attachments of one message, read once per call however many of them are wanted. */
type MessageCache = Map<string, AttachmentInfo[] | null>;

async function attachmentsOf(
	accessToken: string,
	account: string,
	messageId: string,
	cache: MessageCache,
): Promise<AttachmentInfo[] | null> {
	if (!cache.has(messageId)) {
		const response = await callById(
			accessToken,
			account,
			`${USER}/messages/${encodeURIComponent(messageId)}?format=full`,
		);
		cache.set(
			messageId,
			response ? listAttachments(toMessage(await json(response, account), messageId).payload) : null,
		);
	}
	return cache.get(messageId) ?? null;
}

/** One listed attachment's bytes as a file a draft can carry, or a refusal naming it. */
export async function carried(
	accessToken: string,
	account: string,
	messageId: string,
	info: AttachmentInfo,
): Promise<Attachment> {
	const name = shown(info.filename);
	const content = await fetchAttachment(accessToken, account, messageId, info);
	if ("tooLarge" in content)
		refuse(`Attachment ${name} of message ${messageId} is ${content.tooLarge} bytes, too large to attach.`);
	if ("gone" in content) refuse(`Gmail didn't return attachment ${name} of message ${messageId}.`);
	return {
		...inherited(info.filename, info.mimeType),
		bytes: content.bytes,
		contentId: info.contentId,
		charset: info.charset,
	};
}

/**
 * Every listed attachment of one message as files, for a forward or for a
 * draft being rewritten. The count and the sizes the message declares are
 * checked before anything is downloaded, so a message with a great many files
 * costs no requests and is refused by name.
 */
export async function carryAll(
	accessToken: string,
	account: string,
	messageId: string,
	infos: readonly AttachmentInfo[],
	instead: string,
): Promise<Attachment[]> {
	if (infos.length > DRAFT_ATTACHMENTS_MAX) {
		refuse(
			`Message ${messageId} has ${infos.length} attachments and a draft carries at most ${DRAFT_ATTACHMENTS_MAX}. ${instead}`,
		);
	}
	const declared = infos.reduce((sum, info) => sum + info.size, 0);
	if (declared > DRAFT_ATTACHMENTS_MAX_BYTES) {
		refuse(
			`Message ${messageId}'s attachments come to ${declared} bytes, over the ${DRAFT_ATTACHMENTS_MAX_BYTES} byte limit for one draft. ${instead}`,
		);
	}
	const files: Attachment[] = [];
	for (const info of infos) files.push(await carried(accessToken, account, messageId, info));
	return files;
}

/**
 * Every source as a file, in order, after `already` (files a draft carries
 * over). Checks the count and the running total before each download and
 * after it.
 */
export async function resolveAttachments(
	accessToken: string,
	account: string,
	sources: readonly AttachmentSource[],
	already: readonly Attachment[] = [],
): Promise<Attachment[]> {
	if (already.length + sources.length > DRAFT_ATTACHMENTS_MAX) {
		refuse(
			`A draft carries at most ${DRAFT_ATTACHMENTS_MAX} attachments; this one would have ${already.length + sources.length}.`,
		);
	}
	const files = [...already];
	const total = () => files.reduce((sum, file) => sum + file.bytes.length, 0);
	const overflow = () => {
		if (total() > DRAFT_ATTACHMENTS_MAX_BYTES) {
			refuse(
				`The attachments come to ${total()} bytes, over the ${DRAFT_ATTACHMENTS_MAX_BYTES} byte limit for one draft.`,
			);
		}
	};
	overflow();
	const cache: MessageCache = new Map();
	for (const source of sources) {
		let file: Attachment;
		if ("bytes" in source) {
			file = {
				filename: source.filename ?? "",
				mimeType: source.mimeType ?? "application/octet-stream",
				bytes: source.bytes,
				charset: source.charset,
			};
		} else if ("driveFileId" in source) {
			file = await fromDrive(accessToken, account, source.driveFileId, DRAFT_ATTACHMENTS_MAX_BYTES - total());
		} else {
			const listed = await attachmentsOf(accessToken, account, source.messageId, cache);
			if (listed === null) refuse(`No message with id ${source.messageId} is visible to ${account}.`);
			const info = listed[source.index];
			if (!info) {
				refuse(
					`Message ${source.messageId} has ${listed.length} attachments, so there is none at index ${source.index}.`,
				);
			}
			file = await carried(accessToken, account, source.messageId, info);
			// An inline image of another message is an ordinary file here unless the caller gives it a content id.
			file.contentId = undefined;
		}
		if (source.filename !== undefined) file.filename = source.filename;
		if (source.mimeType !== undefined && !("bytes" in source)) file.mimeType = source.mimeType;
		if (source.contentId !== undefined) file.contentId = source.contentId;
		assertAttachmentSafe(file);
		files.push(file);
		overflow();
	}
	return files;
}
