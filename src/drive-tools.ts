// The Drive tools that write (src/drive-files.ts), with the folder and
// shared-drive listings that go with them. Registered onto the server src/mcp.ts builds.
//
// A write targets exactly one named account and reports what Google returned:
// the file's id, name, type, parents, link and whether it is in the trash. A
// field Google left out is reported as left out, never filled in. What Drive
// refuses (an id the account can't see, a file it can view but not edit, a
// full storage quota) is an error quoting Google, never a success. Nothing
// here shares a file or deletes one for good: the guard in src/drive.ts
// refuses both. The tools that read deeper, take binary content, and stand in
// front of the switched-off sharing and comment writes are in
// src/drive-depth-tools.ts. Names and descriptions come from Drive, so each is made one
// line before it enters a result.
//
// The frame is the shared one (src/tool-frame.ts); refusalResult is Drive's
// own, because a Drive request can name several ids.

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isRefusal, type Refusal } from "./api-shapes.js";
import { switchedOffResult } from "./capabilities.js";
import { driveCapability, isDriveId, isSwitchedOff, shownName } from "./drive.js";
import {
	CONTENT_MAX_BYTES,
	CONVERSION_SOURCES,
	type ContentMode,
	type Corpora,
	copyFile,
	copyFileWithComments,
	createFile,
	createFolder,
	createShortcut,
	type Declined,
	type Followed,
	GOOGLE_DOC,
	GOOGLE_SHEET,
	isDeclined,
	isUnconfirmed,
	type ListedItem,
	listFolder,
	listSharedDrives,
	moveFile,
	parseContentType,
	type ShortcutTarget,
	setTrashed,
	type Unconfirmed,
	updateContent,
	updateMetadata,
	type WrittenFile,
} from "./drive-files.js";
import type { Env } from "./env.js";
import { plural, sanitizeOneLine } from "./mail-text.js";
import { errorResult, textResult, withOneAccount } from "./tool-frame.js";

export const NAME_SHOWN = 300;
export const TYPE_SHOWN = 150;
export const ID_SHOWN = 200;
export const LINK_SHOWN = 500;
const DESCRIPTION_SHOWN = 500;
export const PAGE_TOKEN_MAX = 2000;
const PROPERTIES_SHOWN = 30;
const PROPERTY_SHOWN = 130;
export const NOT_REPORTED = "not reported by Google";

/** An id the request named, and what it was meant to be. */
export interface Named {
	what: "file" | "folder";
	id: string;
}

/**
 * Drive's refusal as a tool error. `named` is every id the request carried: a
 * 404 names the one Google's message mentions, since a move or a copy can
 * fail on the file or on the folder.
 */
export function refusalResult(
	refusal: Refusal,
	named: Named[],
	email: string,
	effect = "nothing was changed",
): CallToolResult {
	const said = sanitizeOneLine(refusal.detail ?? "", 300);
	if (refusal.refused === "not_found") {
		const mentioned = said.split(/[^A-Za-z0-9_-]+/);
		const hit = named.length === 1 ? named[0] : named.find(({ id }) => mentioned.includes(id));
		if (hit) return errorResult(`No ${hit.what} with id ${hit.id} is visible to ${email}.`);
		const ids = named.map(({ what, id }) => `${what} ${id}`).join(", ") || "none given";
		return errorResult(
			`Google found no file for one of the ids in this request, as ${email} sees them (${ids}), and ${effect}. Google said: ${said || "nothing more"}`,
		);
	}
	// Anything else is Drive turning the request down, in its own words.
	return errorResult(`Drive refused this for ${email}, and ${effect}. Google said: ${said || "it gave no reason"}`);
}

export const CHECK_CREATE =
	"Check before retrying: look in the folder with drive_list_folder (`order_by` `createdTime desc` puts the newest first). Don't create it again without looking.";
export const CHECK_CHANGE =
	"Check before retrying: read the file with drive_read_file, or find it with drive_list_folder.";

/** What a write was trying to do, for the results that aren't a file. */
export interface Attempt {
	/** As in "the request to ...": "create the file". */
	doing: string;
	/** What isn't known when no answer came back: "the file may or may not have been created". */
	unknown: string;
	check: string;
	/** Every id the request carried. */
	named: Named[];
}

/**
 * The result for a write that didn't come back as a file: Drive's refusal,
 * gmux declining before any write, or an outcome that isn't known. An accepted
 * write whose answer couldn't be read is not an error, since the change
 * probably happened, and says what to check; a request nothing came back from
 * is an error that says the same.
 */
export function unsettled(result: Refusal | Declined | Unconfirmed, attempt: Attempt, email: string): CallToolResult {
	if (isRefusal(result)) return refusalResult(result, attempt.named, email);
	if (isDeclined(result)) return errorResult(`${result.declined} Nothing was changed in ${email}.`);
	if (result.unconfirmed === "no_answer") {
		return errorResult(
			`The request to ${attempt.doing} in ${email} went out, but no answer came back from Google: ${attempt.unknown}. ${attempt.check}`,
		);
	}
	return textResult([
		`Google accepted the request to ${attempt.doing} in ${email}, but its answer couldn't be read, so what Drive holds now isn't confirmed. The change probably happened. ${attempt.check}`,
	]);
}

export const isSettled = <T extends object>(result: T | Refusal | Declined | Unconfirmed): result is T =>
	!isRefusal(result) && !isDeclined(result) && !isUnconfirmed(result);

/** One line for each id that was a shortcut and was followed. */
export function followedNotes(followed: Followed[]): string[] {
	return followed.map(
		({ given, target }) => `Id ${given} is a shortcut: what it points at, ${target}, was used instead.`,
	);
}

export const shown = (value: string | undefined, max: number) =>
	(value === undefined ? "" : sanitizeOneLine(value, max)) || NOT_REPORTED;

function shortcutTarget(target: ShortcutTarget): string {
	const id = shown(target.id, ID_SHOWN);
	return target.mimeType ? `${id} (${sanitizeOneLine(target.mimeType, TYPE_SHOWN)})` : id;
}

/** What Google returned about a file, one field per line. */
export function fileLines(file: WrittenFile): string[] {
	const lines = [
		`Name: ${(file.name === undefined ? "" : shownName(file.name, NAME_SHOWN)) || NOT_REPORTED}`,
		`Type: ${shown(file.mimeType, TYPE_SHOWN)}`,
		`Id: ${shown(file.id, ID_SHOWN)}`,
		`Parents: ${file.parents === undefined ? NOT_REPORTED : file.parents.map((id) => sanitizeOneLine(id, ID_SHOWN)).join(", ") || "none"}`,
		`Trashed: ${file.trashed === undefined ? NOT_REPORTED : file.trashed ? "yes" : "no"}`,
		`Link: ${shown(file.webViewLink, LINK_SHOWN)}`,
	];
	if (file.shortcut) lines.push(`Shortcut to: ${shortcutTarget(file.shortcut)}`);
	if (file.starred !== undefined) lines.push(`Starred: ${file.starred ? "yes" : "no"}`);
	if (file.description !== undefined) {
		lines.push(`Description: ${sanitizeOneLine(file.description, DESCRIPTION_SHOWN) || "(empty)"}`);
	}
	if (file.properties !== undefined) {
		const pairs = Object.entries(file.properties)
			.slice(0, PROPERTIES_SHOWN)
			.map(([key, value]) => `${sanitizeOneLine(key, PROPERTY_SHOWN)}=${sanitizeOneLine(value, PROPERTY_SHOWN)}`);
		const more = Object.keys(file.properties).length - pairs.length;
		lines.push(`Properties: ${pairs.join("; ") || "none"}${more > 0 ? `; and ${more} more` : ""}`);
	}
	return lines;
}

export function writtenResult(heading: string, file: WrittenFile, notes: string[] = []): CallToolResult {
	return textResult([heading, ...notes, ...fileLines(file)]);
}

/** An error result when `content` is over the limit, measured as the bytes Drive would receive. */
function oversize(content: string): CallToolResult | undefined {
	const bytes = new TextEncoder().encode(content).length;
	if (bytes <= CONTENT_MAX_BYTES) return undefined;
	return errorResult(
		`The content is ${bytes} bytes as UTF-8, over the ${CONTENT_MAX_BYTES} byte limit for one call. Nothing was written.`,
	);
}

const CONTENT_TYPE_RULE =
	"`content_type` must be a text MIME type (text/*, application/json, application/xml, anything ending +json or +xml, or application/rtf) with no parameter except charset=utf-8.";

const CONVERSIONS = {
	google_doc: { mimeType: GOOGLE_DOC, name: "Google Doc" },
	google_sheet: { mimeType: GOOGLE_SHEET, name: "Google Sheet" },
} as const;

interface CreateFileArgs {
	account: string;
	name: string;
	content: string;
	content_type: string;
	convert_to: "none" | keyof typeof CONVERSIONS;
	parent_folder_id?: string;
	description?: string;
}

async function createFileTool(env: Env, args: CreateFileArgs): Promise<CallToolResult> {
	const tooBig = oversize(args.content);
	if (tooBig) return tooBig;
	const contentType = parseContentType(args.content_type);
	if (contentType === undefined) return errorResult(`${CONTENT_TYPE_RULE} Nothing was written.`);
	const conversion = args.convert_to === "none" ? undefined : CONVERSIONS[args.convert_to];
	if (conversion && !CONVERSION_SOURCES[conversion.mimeType].includes(contentType)) {
		return errorResult(
			`A ${conversion.name} is made from ${CONVERSION_SOURCES[conversion.mimeType].join(", ")}, not ${contentType}. Nothing was written.`,
		);
	}
	return withOneAccount(env, args.account, async (client, account) => {
		const created = await createFile(env, client, account.email, {
			name: args.name,
			content: args.content,
			contentType,
			convertTo: conversion?.mimeType,
			parent: args.parent_folder_id,
			description: args.description,
		});
		if (!isSettled(created)) {
			return unsettled(
				created,
				{
					doing: "create the file",
					unknown: "the file may or may not have been created",
					check: CHECK_CREATE,
					named: args.parent_folder_id ? [{ what: "folder", id: args.parent_folder_id }] : [],
				},
				account.email,
			);
		}
		const notes = followedNotes(created.followed);
		if (conversion && created.file.mimeType !== undefined && created.file.mimeType !== conversion.mimeType) {
			notes.push(`Asked for a ${conversion.name}, but Google reports the type below.`);
		}
		return writtenResult(`File created in ${account.email}.`, created.file, notes);
	});
}

export function listedLine(item: ListedItem): string {
	const parts = [
		shownName(item.name, NAME_SHOWN) || "(no name)",
		sanitizeOneLine(item.mimeType, TYPE_SHOWN) || "type unknown",
		`created ${item.createdTime ? sanitizeOneLine(item.createdTime, 40) : "unknown"}`,
		`modified ${item.modifiedTime ? sanitizeOneLine(item.modifiedTime, 40) : "unknown"}`,
	];
	const by = [item.lastModifiedBy?.name, item.lastModifiedBy?.email]
		.map((value) => (value === undefined ? "" : sanitizeOneLine(value, 150)))
		.filter((value) => value !== "");
	if (by.length > 0) parts.push(`last modified by ${by.join(", ")}`);
	if (item.size) parts.push(`${sanitizeOneLine(item.size, 20)} bytes`);
	if (item.shortcut) parts.push(`shortcut to ${shortcutTarget(item.shortcut)}`);
	if (item.driveId) parts.push(`shared drive ${sanitizeOneLine(item.driveId, ID_SHOWN)}`);
	parts.push(`id ${sanitizeOneLine(item.id, ID_SHOWN) || "unknown"}`);
	if (item.webViewLink) parts.push(sanitizeOneLine(item.webViewLink, LINK_SHOWN));
	return `- ${parts.join(" | ")}`;
}

interface ListFolderArgs {
	account: string;
	folder_id: string;
	limit: number;
	page_token?: string;
	mime_type?: string;
	order_by: string;
	drive_id?: string;
	corpora?: Corpora;
}

async function listFolderTool(env: Env, args: ListFolderArgs): Promise<CallToolResult> {
	if (args.corpora === "drive" && !args.drive_id) {
		return errorResult("`corpora` `drive` needs `drive_id`, the shared drive to list within.");
	}
	if (args.drive_id && args.corpora !== undefined && args.corpora !== "drive") {
		return errorResult("With `drive_id`, `corpora` can only be `drive`. Leave one of them out.");
	}
	return withOneAccount(env, args.account, async (client, account) => {
		const listing = await listFolder(env, client, account.email, {
			folderId: args.folder_id,
			pageSize: args.limit,
			pageToken: args.page_token,
			mimeType: args.mime_type,
			orderBy: args.order_by,
			driveId: args.drive_id,
			corpora: args.corpora,
		});
		if (isRefusal(listing)) {
			return refusalResult(listing, [{ what: "folder", id: args.folder_id }], account.email, "nothing was listed");
		}
		const name =
			listing.folder.name === undefined ? `(name ${NOT_REPORTED})` : `"${shownName(listing.folder.name, NAME_SHOWN)}"`;
		if (listing.notAFolder !== undefined) {
			const target = listing.folder.shortcut?.id;
			return errorResult(
				`${args.folder_id} in ${account.email} is not a folder: it is ${name}, a ${sanitizeOneLine(listing.notAFolder, TYPE_SHOWN)}. Nothing was listed.${target ? ` It is a shortcut to ${sanitizeOneLine(target, ID_SHOWN)}; list that id instead.` : ""}`,
			);
		}
		// What makes the listing less than the whole folder goes first, on the line that gives the count.
		const caveats: string[] = [];
		if (listing.incompleteSearch) {
			caveats.push(
				"Incomplete: Google didn't search every drive for this listing, so items may be missing. Call again with `drive_id` set to the shared drive this folder is in (drive_list_shared_drives lists them), or with `corpora` `user` for a folder in My Drive.",
			);
		}
		if (listing.nextPageToken) {
			caveats.push(
				"Partial: more items exist than this page shows; the page_token for the next page is on the last line.",
			);
		}
		const lead = caveats.length > 0 ? `${caveats.join(" ")} ` : "";
		if (listing.items === undefined) {
			return textResult([
				`${lead}Not reported by Google: its answer for folder ${name} in ${account.email} carried no list of items, so what the folder holds isn't known. Don't read this as an empty folder. [folder id ${args.folder_id}]`,
			]);
		}
		const lines = [
			`${lead}Folder ${name} in ${account.email}: ${plural(listing.items.length, "item")}${args.page_token ? " on this page" : ""}${args.mime_type ? ` of type ${args.mime_type}` : ""}, ordered by ${args.order_by}. Trashed items are left out. [folder id ${args.folder_id}]`,
			...listing.items.map(listedLine),
		];
		if (listing.nextPageToken) {
			lines.push(
				`More items exist. For the next page, call again with page_token: ${sanitizeOneLine(listing.nextPageToken, PAGE_TOKEN_MAX)}`,
			);
		}
		return textResult(lines);
	});
}

interface SharedDrivesArgs {
	account: string;
	limit: number;
	page_token?: string;
	query?: string;
}

async function listSharedDrivesTool(env: Env, args: SharedDrivesArgs): Promise<CallToolResult> {
	return withOneAccount(env, args.account, async (client, account) => {
		const listing = await listSharedDrives(env, client, account.email, {
			pageSize: args.limit,
			pageToken: args.page_token,
			query: args.query,
		});
		if (isRefusal(listing)) {
			const said = sanitizeOneLine(listing.detail ?? "", 300);
			return errorResult(
				listing.refused === "not_found"
					? `Google answered "not found" to the shared-drive listing for ${account.email}, and nothing was listed. Google said: ${said || "nothing more"}`
					: `Drive refused this shared-drive listing for ${account.email}, and nothing was listed. Google said: ${said || "it gave no reason"}`,
			);
		}
		const lead = listing.nextPageToken
			? "Partial: more shared drives exist than this page shows; the page_token for the next page is on the last line. "
			: "";
		if (listing.drives === undefined) {
			return textResult([
				`${lead}Not reported by Google: its answer for ${account.email} carried no list of shared drives, so which ones the account belongs to isn't known. Don't read this as none.`,
			]);
		}
		const lines = [
			`${lead}${plural(listing.drives.length, "shared drive")}${args.page_token ? " on this page" : ""} in ${account.email}, in Google's own order.`,
		];
		for (const drive of listing.drives) {
			const parts = [
				shownName(drive.name, NAME_SHOWN) || "(no name)",
				`created ${drive.createdTime ? sanitizeOneLine(drive.createdTime, 40) : "unknown"}`,
			];
			if (drive.hidden) parts.push("hidden");
			parts.push(
				`can: ${drive.capabilities.map((name) => sanitizeOneLine(name, 60)).join(", ") || "nothing reported"}`,
				`restrictions: ${drive.restrictions.map((name) => sanitizeOneLine(name, 60)).join(", ") || "none"}`,
				`id ${sanitizeOneLine(drive.id, ID_SHOWN) || "unknown"}`,
			);
			lines.push(`- ${parts.join(" | ")}`);
		}
		if (listing.nextPageToken) {
			lines.push(
				`More shared drives exist. For the next page, call again with page_token: ${sanitizeOneLine(listing.nextPageToken, PAGE_TOKEN_MAX)}`,
			);
		}
		return textResult(lines);
	});
}

interface UpdateContentArgs {
	account: string;
	file_id: string;
	content: string;
	content_type?: string;
	mode: ContentMode;
}

async function updateContentTool(env: Env, args: UpdateContentArgs): Promise<CallToolResult> {
	const tooBig = oversize(args.content);
	if (tooBig) return tooBig;
	const contentType = args.content_type === undefined ? undefined : parseContentType(args.content_type);
	if (args.content_type !== undefined && contentType === undefined) {
		return errorResult(`${CONTENT_TYPE_RULE} Nothing was changed.`);
	}
	return withOneAccount(env, args.account, async (client, account) => {
		const updated = await updateContent(env, client, account.email, args.file_id, {
			content: args.content,
			contentType,
			mode: args.mode,
		});
		if (!isSettled(updated)) {
			return unsettled(
				updated,
				{
					doing: "change the file's content",
					unknown: "the content may or may not have been changed",
					check: CHECK_CHANGE,
					named: [{ what: "file", id: args.file_id }],
				},
				account.email,
			);
		}
		const did = { replace: "replaced", append: "added to at the end", prepend: "added to at the start" }[args.mode];
		const how = updated.converted
			? `Converted by Drive from ${updated.uploadedAs}.`
			: `Stored as ${sanitizeOneLine(updated.uploadedAs, TYPE_SHOWN)}.`;
		return writtenResult(`File content ${did} in ${account.email}.`, updated.file, [how]);
	});
}

interface MoveArgs {
	account: string;
	file_id: string;
	to_folder_id: string;
	from_folder_id?: string;
}

async function moveFileTool(env: Env, args: MoveArgs): Promise<CallToolResult> {
	return withOneAccount(env, args.account, async (client, account) => {
		const moved = await moveFile(env, client, account.email, args.file_id, {
			to: args.to_folder_id,
			from: args.from_folder_id,
		});
		if (!isSettled(moved)) {
			const named: Named[] = [
				{ what: "file", id: args.file_id },
				{ what: "folder", id: args.to_folder_id },
			];
			if (args.from_folder_id) named.push({ what: "folder", id: args.from_folder_id });
			return unsettled(
				moved,
				{ doing: "move the file", unknown: "the file may or may not have been moved", check: CHECK_CHANGE, named },
				account.email,
			);
		}
		const notes = followedNotes(moved.followed);
		if (moved.unchanged) {
			return writtenResult(
				`File ${args.file_id} is already in folder ${moved.to} in ${account.email}, with no other folder to leave. Nothing was changed.`,
				moved.file,
				notes,
			);
		}
		// What was asked and what Google answered are kept apart: the parents below are Google's, not the request's.
		const ids = (list: string[]) => list.map((id) => sanitizeOneLine(id, ID_SHOWN)).join(", ") || "none";
		notes.push(
			`Parents before the move, as Google reported them: ${moved.before === undefined ? NOT_REPORTED : ids(moved.before)}`,
			`Asked Drive to put it in ${moved.to} and take it out of: ${ids(moved.removed)}`,
		);
		const after = moved.file.parents;
		const stillIn = after === undefined ? [] : moved.removed.filter((id) => after.includes(id));
		if (stillIn.length > 0) notes.push(`Google's answer still lists ${ids(stillIn)} among the parents below.`);
		if (after === undefined) {
			return writtenResult(
				`Drive accepted the move in ${account.email}, but its answer didn't report where the file is now.`,
				moved.file,
				notes,
			);
		}
		if (!after.includes(moved.to)) {
			return writtenResult(
				`Drive accepted the move in ${account.email}, but its answer doesn't list folder ${moved.to} among the parents below.`,
				moved.file,
				notes,
			);
		}
		return writtenResult(`File moved in ${account.email}.`, moved.file, notes);
	});
}

async function trashTool(
	env: Env,
	args: { account: string; file_id: string },
	trashed: boolean,
): Promise<CallToolResult> {
	return withOneAccount(env, args.account, async (client, account) => {
		const changed = await setTrashed(env, client, account.email, args.file_id, trashed);
		const where = trashed ? "in the trash" : "out of the trash";
		if (!isSettled(changed)) {
			return unsettled(
				changed,
				{
					doing: trashed ? "move the file to the trash" : "take the file out of the trash",
					unknown: `the file may or may not be ${where}`,
					check: CHECK_CHANGE,
					named: [{ what: "file", id: args.file_id }],
				},
				account.email,
			);
		}
		const { file } = changed;
		if (file.trashed === undefined) {
			return writtenResult(
				`Google accepted the change for ${account.email} but didn't report whether the file is now ${where}.`,
				file,
			);
		}
		if (file.trashed !== trashed) {
			return errorResult(
				[`Google answered for ${account.email}, but reports the file as not ${where}.`, ...fileLines(file)].join("\n"),
			);
		}
		return writtenResult(
			trashed
				? `File moved to the trash in ${account.email}. Not deleted: drive_untrash_file puts it back until Drive empties it from the trash.`
				: `File taken out of the trash in ${account.email}.`,
			file,
		);
	});
}

/** Registers the Drive write tools and the folder listing. */
export function registerDriveWriteTools(server: McpServer, env: Env): void {
	const ACCOUNT = z.string().describe("The connected account (its email or its label) to act in. Exactly one.");
	const DRIVE_ID = z
		.string()
		.regex(/^[A-Za-z0-9_-]{1,200}$/)
		// Never a real id, and as a path segment it would spell another endpoint the guard refuses.
		.refine(isDriveId, "not a Drive id");
	const FILE_ID = DRIVE_ID.describe("The Drive file id, as drive_search or drive_list_folder reports it.");
	const PARENT = DRIVE_ID.optional().describe(
		"The folder to put it in, by id. Omit for the top of My Drive. A shared drive's id puts it at that drive's top. A shortcut to a folder is followed. Everyone who can see that folder can see what is put in it.",
	);
	const NAME = z
		.string()
		.min(1)
		.max(255)
		.regex(
			// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
			/^[^\x00-\x1f\x7f\u0085\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]*$/,
			"no line breaks, control characters or text-direction controls",
		);
	const DESCRIPTION = z.string().max(5000);
	const CONTENT = z
		.string()
		.max(CONTENT_MAX_BYTES)
		.describe(`The text, at most ${CONTENT_MAX_BYTES} bytes as UTF-8 (2 MB).`);
	const CONTENT_TYPE = z
		.string()
		.max(220)
		.refine((value) => parseContentType(value) !== undefined, CONTENT_TYPE_RULE);
	const SORT_KEY =
		"(createdTime|folder|modifiedByMeTime|modifiedTime|name|name_natural|quotaBytesUsed|recency|sharedWithMeTime|starred|viewedByMeTime)( desc)?";
	const ORDER_BY = new RegExp(`^${SORT_KEY}(,${SORT_KEY}){0,5}$`);
	const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
	const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

	server.registerTool(
		"drive_list_folder",
		{
			title: "List a Drive folder",
			description:
				"List what is directly inside one Drive folder in one connected account: each item's name, type, created and modified times, who last changed it, id and link, folders first and then by name unless `order_by` says otherwise. A shortcut names the id it points at. Trashed items are left out. `folder_id` defaults to `root`, the top of My Drive; a shared drive's id (see drive_list_shared_drives) lists that drive's top. When more items exist, or Google says it didn't search every drive, the first line says so, and the last line gives a `page_token` for the next page. `drive_id` keeps the listing to one shared drive, which is what to do when a listing comes back incomplete. An id that is a file, not a folder, is an error.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				folder_id: DRIVE_ID.default("root").describe("The folder's id. Defaults to `root`, the top of My Drive."),
				limit: z.number().int().min(1).max(100).default(50).describe("Items per page, 1 to 100."),
				page_token: z
					.string()
					.min(1)
					.max(PAGE_TOKEN_MAX)
					.optional()
					.describe("The token a previous call gave for the next page of the same folder."),
				mime_type: z
					.string()
					// The shape of a MIME type, so it is safe inside the Drive query.
					.regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/)
					.max(200)
					.optional()
					.describe(
						"Only items of this MIME type, for example `application/vnd.google-apps.folder` or `application/pdf`.",
					),
				order_by: z
					.string()
					.regex(ORDER_BY)
					.default("folder,name")
					.describe(
						"Drive's sort order: comma-separated keys from createdTime, folder, modifiedByMeTime, modifiedTime, name, name_natural, quotaBytesUsed, recency, sharedWithMeTime, starred, viewedByMeTime, each optionally followed by ` desc`. For example `modifiedTime desc`.",
					),
				drive_id: DRIVE_ID.optional().describe(
					"A shared drive's id (see drive_list_shared_drives), to list only what is in that drive. Use it when a listing is reported incomplete.",
				),
				corpora: z
					.enum(["user", "drive", "allDrives", "domain"])
					.optional()
					.describe(
						"Drive's `corpora`, which bodies of files to look in. Defaults to `drive` with `drive_id` and to `allDrives` without. `user` is My Drive and what is shared with the account, without shared drives.",
					),
			}),
			annotations: READ,
		},
		async (args) => listFolderTool(env, args),
	);

	server.registerTool(
		"drive_list_shared_drives",
		{
			title: "List shared drives",
			description:
				"List the shared drives one connected account belongs to: each drive's name, id, and what Google says the account can do in it. A drive's id works as a folder id in drive_list_folder and as a parent in the tools that create or move files. Who organises or belongs to a drive is drive_get_file_permissions on the drive's id; drive_get_shared_drive reads one drive.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				limit: z.number().int().min(1).max(100).default(50).describe("Drives per page, 1 to 100."),
				page_token: z
					.string()
					.min(1)
					.max(PAGE_TOKEN_MAX)
					.optional()
					.describe("The token a previous call gave for the next page."),
				query: z
					.string()
					.min(1)
					.max(500)
					.optional()
					.describe(
						"Drive's own shared-drive query syntax, passed through as given, such as `name contains 'Engineering'`.",
					),
			}),
			annotations: READ,
		},
		async (args) => listSharedDrivesTool(env, args),
	);

	server.registerTool(
		"drive_create_file",
		{
			title: "Create a Drive file",
			description: `Create a file from text in one connected account's Drive, and report the id, name, type, parents and link Google returned. \`content\` is text (plain text, markdown, HTML, RTF, CSV, TSV, JSON, XML or any other \`text/*\` type), at most ${CONTENT_MAX_BYTES} bytes as UTF-8 (2 MB). It is stored as it is, or with \`convert_to\` Drive converts it on import: plain text, markdown, HTML or RTF into a Google Doc (headings, lists, tables and emphasis carried over), CSV or TSV into a Google Sheet. The name is used as given, so leave the extension off the name of a Doc or Sheet. Text only. The file gets the visibility of the folder it is created in: everyone who can see that folder, or the shared drive it is in, can see the file. With no folder it goes to the top of My Drive, with whatever the account's or its domain's default visibility is. Binary content (a DOCX, XLSX, PPTX, PDF or image) is drive_upload_file. Changing who a file is shared with is drive_share_file, behind a switch that ships off.`,
			inputSchema: z.strictObject({
				account: ACCOUNT,
				name: NAME.describe("The file's name, used as given."),
				content: CONTENT,
				content_type: CONTENT_TYPE.default("text/plain").describe(
					"What `content` is: a text MIME type such as text/plain, text/markdown, text/html, text/csv, text/tab-separated-values, application/rtf, application/json or application/xml.",
				),
				convert_to: z
					.enum(["none", "google_doc", "google_sheet"])
					.default("none")
					.describe(
						"`google_doc` (from text/plain, text/markdown, text/html or application/rtf) or `google_sheet` (from text/csv or text/tab-separated-values) has Drive convert the content. `none` stores it as it is.",
					),
				parent_folder_id: PARENT,
				description: DESCRIPTION.optional().describe("The file's description in Drive."),
			}),
			annotations: { ...WRITE, idempotentHint: false },
		},
		async (args) => createFileTool(env, args),
	);

	server.registerTool(
		"drive_create_folder",
		{
			title: "Create a Drive folder",
			description:
				"Create an empty folder in one connected account's Drive, and report the id Google gave it. Drive allows two folders with the same name, so this never replaces one. A folder created inside a shared folder or a shared drive is visible to the people who can see that.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				name: NAME.describe("The folder's name, used as given."),
				parent_folder_id: PARENT,
				description: DESCRIPTION.optional().describe("The folder's description in Drive."),
			}),
			annotations: { ...WRITE, idempotentHint: false },
		},
		async (args) =>
			withOneAccount(env, args.account, async (client, account) => {
				const created = await createFolder(env, client, account.email, {
					name: args.name,
					parent: args.parent_folder_id,
					description: args.description,
				});
				if (!isSettled(created)) {
					return unsettled(
						created,
						{
							doing: "create the folder",
							unknown: "the folder may or may not have been created",
							check: CHECK_CREATE,
							named: args.parent_folder_id ? [{ what: "folder", id: args.parent_folder_id }] : [],
						},
						account.email,
					);
				}
				return writtenResult(`Folder created in ${account.email}.`, created.file, followedNotes(created.followed));
			}),
	);

	server.registerTool(
		"drive_create_shortcut",
		{
			title: "Create a Drive shortcut",
			description:
				"Create a shortcut to an existing Drive file or folder in one connected account, so it shows up in a second folder without being copied, and report the shortcut's id and what it points at. A shortcut changes nobody's access to the target.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				name: NAME.describe("The shortcut's name, used as given."),
				target_id: DRIVE_ID.describe("The id of the file or folder the shortcut points at."),
				parent_folder_id: PARENT,
			}),
			annotations: { ...WRITE, idempotentHint: false },
		},
		async (args) =>
			withOneAccount(env, args.account, async (client, account) => {
				const created = await createShortcut(env, client, account.email, {
					name: args.name,
					target: args.target_id,
					parent: args.parent_folder_id,
				});
				if (!isSettled(created)) {
					const named: Named[] = [{ what: "file", id: args.target_id }];
					if (args.parent_folder_id) named.push({ what: "folder", id: args.parent_folder_id });
					return unsettled(
						created,
						{
							doing: "create the shortcut",
							unknown: "the shortcut may or may not have been created",
							check: CHECK_CREATE,
							named,
						},
						account.email,
					);
				}
				return writtenResult(`Shortcut created in ${account.email}.`, created.file, followedNotes(created.followed));
			}),
	);

	server.registerTool(
		"drive_update_file_content",
		{
			title: "Replace or extend a Drive file's content",
			description: `Replace the whole content of one Drive file in one connected account with \`content\`, at most ${CONTENT_MAX_BYTES} bytes as UTF-8 (2 MB), keeping its id, link and sharing. \`replace\` doesn't merge: what the file held is gone from the current version, and Drive's own version history is the only way back, so read the file first with drive_read_file. A Google Doc or Sheet is re-imported from the text (give \`content_type\`): a Doc loses the formatting the text doesn't carry, and its comments and suggestions; a Sheet is replaced wholesale, so its other tabs, formulas and formatting are gone. Any other text file keeps its own type. With \`mode\` \`append\` or \`prepend\`, \`content\` is added to the end or the start of a plain text file instead, and the whole file must still fit the limit; that is a read and then a write, so a change someone else makes in between is overwritten, and a file that isn't UTF-8 text is refused. Binary files, shortcuts and other Google types are refused. The account must be able to edit the file.`,
			inputSchema: z.strictObject({
				account: ACCOUNT,
				file_id: FILE_ID,
				content: CONTENT,
				content_type: CONTENT_TYPE.optional().describe(
					"What `content` is, as a text MIME type. Needed for a Google Doc (text/plain, text/markdown, text/html or application/rtf) or a Google Sheet (text/csv or text/tab-separated-values), which Drive converts from it. Ignored for any other file, which keeps its own type.",
				),
				mode: z
					.enum(["replace", "append", "prepend"])
					.default("replace")
					.describe("`replace` the whole content, or `append` or `prepend` to a plain text file."),
			}),
			annotations: { ...WRITE, destructiveHint: true, idempotentHint: false },
		},
		async (args) => updateContentTool(env, args),
	);

	server.registerTool(
		"drive_update_file_metadata",
		{
			title: "Rename, describe, star or tag a Drive file",
			description:
				"Change the name, the description, the star or the custom properties of one Drive file, folder or shortcut in one connected account, and report the file as Google returned it. What is left out stays as it is; an empty `description` clears it. A shortcut's own name changes, not its target's. The content, location and sharing don't change.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				file_id: FILE_ID,
				name: NAME.optional().describe("The new name, used as given."),
				description: DESCRIPTION.optional().describe("The new description. Empty clears it."),
				starred: z.boolean().optional().describe("Star or unstar it for this account."),
				properties: z
					.record(z.string().min(1).max(124), z.string().max(124).nullable())
					.optional()
					.describe(
						"Custom key-value properties to set, visible to everyone who can see the file. A null value removes that key; keys left out are kept. Drive limits a key and its value to 124 bytes together.",
					),
			}),
			annotations: { ...WRITE, idempotentHint: true },
		},
		async (args) => {
			const { account: name, file_id, ...change } = args;
			if (Object.values(change).every((value) => value === undefined)) {
				return errorResult("Nothing to change: give `name`, `description`, `starred` or `properties`.");
			}
			return withOneAccount(env, name, async (client, account) => {
				const updated = await updateMetadata(env, client, account.email, file_id, change);
				if (!isSettled(updated)) {
					return unsettled(
						updated,
						{
							doing: "change the file's details",
							unknown: "the details may or may not have been changed",
							check: CHECK_CHANGE,
							named: [{ what: "file", id: file_id }],
						},
						account.email,
					);
				}
				return writtenResult(`File updated in ${account.email}.`, updated.file);
			});
		},
	);

	server.registerTool(
		"drive_move_file",
		{
			title: "Move a Drive file",
			description:
				"Move one Drive file or folder into another folder in one connected account, and report the parents Google listed before the move and the parents it returned after. Without `from_folder_id` the file leaves every folder it is in now; with it, the file must be in that folder. A move changes who can see the file. People who can see the destination folder can see what is put in it. Leaving a shared folder removes the access people had through it. Moving a file into a shared drive hands ownership to that drive, and may not be reversible by this account. A folder id that is a shortcut to a folder is followed.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				file_id: FILE_ID,
				to_folder_id: DRIVE_ID.describe("The folder to move it into, by id. `root` is the top of My Drive."),
				from_folder_id: DRIVE_ID.optional().describe(
					"The folder to take it out of. Omit to take it out of every folder it is in now.",
				),
			}),
			// Destructive: leaving a shared folder takes access away, and a move into a shared drive may not be undone.
			annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
		},
		async (args) => moveFileTool(env, args),
	);

	server.registerTool(
		"drive_copy_file",
		{
			title: "Copy a Drive file",
			description:
				"Copy one Drive file in one connected account, and report the copy's id, name, parents and link. Without `name` Drive names it itself; without `parent_folder_id` Drive puts it beside the original. Sharing set on the original file itself isn't copied, but the copy is visible to everyone who can see the folder it lands in (the original's folder unless `parent_folder_id` says otherwise). In a shared drive the copy belongs to the drive. A shortcut is followed: the copy is of the file it points at. Folders can't be copied. `copy_comments` carries the file's open comments over to the copy; that writes comments, which needs the account's Drive: comment writes switch (it ships off), so without it a call that asks for it is refused and makes no copy.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				file_id: FILE_ID,
				name: NAME.optional().describe("The copy's name, used as given."),
				parent_folder_id: DRIVE_ID.optional().describe("The folder to put the copy in, by id."),
				copy_comments: z
					.boolean()
					.default(false)
					.describe(
						"Carry the file's open comments over to the copy. Needs the account's Drive: comment writes switch, which ships off: without it `true` is refused and nothing is copied.",
					),
			}),
			annotations: { ...WRITE, idempotentHint: false },
		},
		async (args) =>
			withOneAccount(env, args.account, async (client, account) => {
				const copy = { name: args.name, parent: args.parent_folder_id };
				const copied = args.copy_comments
					? // The account's own comment-write switch decides what driveCapability returns here.
						await copyFileWithComments(
							env,
							client,
							account.email,
							args.file_id,
							copy,
							await driveCapability(env, account.email, "comment-write"),
						)
					: await copyFile(env, client, account.email, args.file_id, copy);
				if (isSwitchedOff(copied)) {
					return switchedOffResult(
						"drive-comments",
						account.email,
						"Not copied. Copying a file with its comments writes comments on the copy. Call again without `copy_comments` for a copy without them.",
					);
				}
				if (!isSettled(copied)) {
					const named: Named[] = [{ what: "file", id: args.file_id }];
					if (args.parent_folder_id) named.push({ what: "folder", id: args.parent_folder_id });
					return unsettled(
						copied,
						{
							doing: "copy the file",
							unknown: "the copy may or may not have been made",
							check: CHECK_CREATE,
							named,
						},
						account.email,
					);
				}
				return writtenResult(`File copied in ${account.email}. The copy:`, copied.file, followedNotes(copied.followed));
			}),
	);

	server.registerTool(
		"drive_trash_file",
		{
			title: "Trash a Drive file",
			description:
				"Move one Drive file or folder to the trash in one connected account. Trashing a folder trashes everything in it. It is not deleted: drive_untrash_file puts it back, until Drive itself empties it from the trash (after 30 days in My Drive). Trashing doesn't unshare it: people it is shared with may still be able to open it. gmux can't delete a file for good or empty the trash.",
			inputSchema: z.strictObject({ account: ACCOUNT, file_id: FILE_ID }),
			annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
		},
		async (args) => trashTool(env, args, true),
	);

	server.registerTool(
		"drive_untrash_file",
		{
			title: "Restore a Drive file from the trash",
			description:
				"Take one Drive file or folder back out of the trash in one connected account, to where it was. drive_search and drive_list_folder don't show trashed files, so use the id from when it was trashed.",
			inputSchema: z.strictObject({ account: ACCOUNT, file_id: FILE_ID }),
			annotations: { ...WRITE, idempotentHint: true },
		},
		async (args) => trashTool(env, args, false),
	);
}
