// Comments on a Drive file (GMX-27), through Drive's comments and replies
// API. One set serves every kind of file: a Google Doc, Sheet or Slides, and
// anything else Drive lets people comment on. Docs, Sheets and Slides have no
// comment API of their own.
//
// Reading is always on. Every write (a new comment, a reply, a resolve or
// reopen, an edit, a delete) goes through commentWrite in src/drive.ts, behind
// a capability that ships off, because Drive may notify people of a comment
// and has no parameter to stop it. For a delete Google documents no
// notification, which is not a promise of none, and deleting a comment takes
// with it the replies other people wrote; so it is behind the same capability.
// Without the capability a write returns SwitchedOff before it asks Google
// for anything, the access token included.
//
// A comment made through the API has no anchor an editor understands, so it
// shows as a comment on the whole file, not on a passage (Google's
// manage-comments guide).
//
// Which fields are read, how a thread is resolved (a reply carrying an
// action), and the check that a comment is the account's own before it is
// edited or deleted follow core/comments.py in
// taylorwilsdon/google_workspace_mcp (MIT licence).

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, text } from "./api-shapes.js";
import {
	type CommentWrite,
	commentWrite,
	DRIVE_API,
	DRIVE_PREFIX,
	type DriveCommentWriteCapability,
	isDriveCapability,
	type SwitchedOff,
} from "./drive.js";
import { callRead, type Declined, driveRefusal, type Unconfirmed } from "./drive-files.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, type GoogleClient } from "./google.js";

interface Author {
	name?: string;
	/** True when the account itself wrote it. Drive doesn't give an author's address. */
	me: boolean;
}

export interface Reply {
	id?: string;
	content?: string;
	/** `resolve` or `reopen`, when the reply did either. */
	action?: string;
	author?: Author;
	createdTime?: string;
	modifiedTime?: string;
	deleted: boolean;
}

export interface Comment extends Reply {
	resolved?: boolean;
	/** The passage the comment is on, as Drive quotes it. */
	quoted?: string;
	/** Whether the comment points at a place in the file. API-made comments don't. */
	anchored: boolean;
	/** The anchor as Google stored it: an opaque value that says where in the file the comment sits. */
	anchor?: string;
	replies: Reply[];
}

function toAuthor(raw: unknown): Author | undefined {
	const author = record(raw);
	return author ? { name: text(author.displayName), me: author.me === true } : undefined;
}

function toReply(raw: unknown): Reply {
	const reply = record(raw) ?? {};
	return {
		id: text(reply.id),
		content: text(reply.content),
		action: text(reply.action),
		author: toAuthor(reply.author),
		createdTime: text(reply.createdTime),
		modifiedTime: text(reply.modifiedTime),
		deleted: reply.deleted === true,
	};
}

export function toComment(raw: unknown): Comment {
	const comment = record(raw) ?? {};
	return {
		...toReply(comment),
		resolved: typeof comment.resolved === "boolean" ? comment.resolved : undefined,
		quoted: text(record(comment.quotedFileContent)?.value),
		anchored: typeof comment.anchor === "string" && comment.anchor !== "",
		anchor: typeof comment.anchor === "string" && comment.anchor !== "" ? comment.anchor : undefined,
		replies: Array.isArray(comment.replies) ? comment.replies.map(toReply) : [],
	};
}

const REPLY_FIELDS = "id,content,action,deleted,createdTime,modifiedTime,author(displayName,me)";
const COMMENT_FIELDS = `id,content,resolved,deleted,createdTime,modifiedTime,anchor,author(displayName,me),quotedFileContent(value),replies(${REPLY_FIELDS})`;

const commentsPath = (fileId: string) => `${DRIVE_PREFIX}files/${encodeURIComponent(fileId)}/comments`;

export interface CommentListing {
	/** The comments, or undefined when Google's answer carried no list at all: unknown, not none. */
	comments?: Comment[];
	nextPageToken?: string;
}

/** One page of a file's comments, each with its replies, whether it is resolved, and the passage it quotes. */
export async function listComments(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
	options: { pageSize: number; pageToken?: string; includeDeleted: boolean },
): Promise<CommentListing | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({
		pageSize: String(options.pageSize),
		fields: `nextPageToken,comments(${COMMENT_FIELDS})`,
	});
	if (options.includeDeleted) params.set("includeDeleted", "true");
	if (options.pageToken) params.set("pageToken", options.pageToken);
	const listed = await callRead(accessToken, account, `${commentsPath(fileId)}?${params}`);
	if (isRefusal(listed)) return listed;
	const body = await json(listed, account);
	return {
		comments: Array.isArray(body.comments) ? body.comments.map(toComment) : undefined,
		nextPageToken: text(body.nextPageToken) || undefined,
	};
}

/** Reads who wrote a comment. Declined unless the account did: Drive lets only the author edit or delete one. */
async function ownComment(
	accessToken: string,
	account: string,
	fileId: string,
	commentId: string,
	doing: string,
): Promise<undefined | Refusal | Declined> {
	const params = new URLSearchParams({ fields: "id,deleted,author(displayName,me)" });
	const found = await callRead(
		accessToken,
		account,
		`${commentsPath(fileId)}/${encodeURIComponent(commentId)}?${params}`,
	);
	if (isRefusal(found)) return found;
	const comment = toComment(await json(found, account));
	if (comment.author?.me !== true) {
		return {
			declined: `Comment ${commentId} was not written by this account, as far as Google reports, and only a comment's author can ${doing} it.`,
		};
	}
	return undefined;
}

/** A comment write Google accepted. */
export interface CommentWritten {
	/** What Google returned: the comment, or for a reply, resolve or reopen, the reply. Undefined after a delete. */
	written?: Reply & { resolved?: boolean };
}

export type CommentOutcome = CommentWritten | SwitchedOff | Refusal | Declined | Unconfirmed;

/**
 * One comment write: a new comment, a reply, a resolve or reopen, an edit of a
 * comment the account wrote, or a delete of one (which takes every reply under
 * it, other people's included). It takes the comment-write capability and
 * checks it before anything else: without it this is SwitchedOff with no
 * request of any kind, not even for a token. Before an edit or a delete the
 * comment is read, and one somebody else wrote is declined before any write.
 * Not repeatable: an outcome that isn't known comes back as Unconfirmed.
 */
export async function writeComment(
	env: Env,
	client: GoogleClient,
	account: string,
	capability: DriveCommentWriteCapability | null,
	write: Exclude<CommentWrite, { kind: "copy" }>,
): Promise<CommentOutcome> {
	// Checked here as well as in commentWrite, so a switched-off write doesn't even fetch a token.
	if (!isDriveCapability(capability, "comment-write")) return { switchedOff: "comment_write" };
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	if (write.kind === "edit" || write.kind === "delete") {
		const notOwn = await ownComment(accessToken, account, write.fileId, write.commentId, write.kind);
		if (notOwn) return notOwn;
	}
	let response: Response | SwitchedOff;
	try {
		response = await commentWrite(accessToken, account, capability, write);
	} catch (error) {
		if (error instanceof UpstreamUnavailableError) return { unconfirmed: "no_answer" };
		throw error;
	}
	if (!(response instanceof Response)) return response;
	if (!response.ok) {
		const refusal = await driveRefusal(response, "write");
		if (refusal) return refusal;
		throw await apiError(account, response, DRIVE_API);
	}
	// A delete's answer has no body.
	if (write.kind === "delete") return {};
	try {
		const body = await json(response, account);
		return { written: { ...toReply(body), resolved: typeof body.resolved === "boolean" ? body.resolved : undefined } };
	} catch {
		return { unconfirmed: "unreadable_answer" };
	}
}
