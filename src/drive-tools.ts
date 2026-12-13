// The Drive tools that write (src/drive-files.ts), with the folder and
// shared-drive listings that go with them. Registered onto the server src/mcp.ts builds.
//
// A write targets exactly one named account and reports what Google returned:
// the file's id, name, type, parents, link and whether it is in the trash. A
// field Google left out is reported as left out, never filled in. What Drive
// refuses (an id the account can't see, a file it can view but not edit, a
// full storage quota) is an error quoting Google, never a success. Nothing
// here shares a file or deletes one for good: the guard in src/drive.ts
// refuses both. Names and descriptions come from Drive, so each is made one
// line before it enters a result.
//
// withAccount and refusalResult mirror the mail tools' (src/mail-tools.ts).

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Account, resolveAccount } from "./accounts.js";
import { readEncryptionKey, readGoogleClient } from "./config.js";
import { isDriveId } from "./drive.js";
import {
	CONTENT_MAX_BYTES,
	CONTENT_TYPES,
	CONVERSION_SOURCES,
	type ContentMode,
	type ContentType,
	copyFile,
	createFile,
	createFolder,
	createShortcut,
	GOOGLE_DOC,
	GOOGLE_SHEET,
	isDeclined,
	isRefusal,
	type ListedItem,
	listFolder,
	listSharedDrives,
	moveFile,
	type Refusal,
	type ShortcutTarget,
	setTrashed,
	updateContent,
	updateMetadata,
	type WrittenFile,
} from "./drive-files.js";
import type { Env } from "./env.js";
import { toolError } from "./errors.js";
import type { GoogleClient } from "./google.js";
import { plural, sanitizeOneLine } from "./mail-text.js";

const NAME_SHOWN = 300;
const TYPE_SHOWN = 150;
const ID_SHOWN = 200;
const LINK_SHOWN = 500;
const DESCRIPTION_SHOWN = 500;
const PAGE_TOKEN_MAX = 2000;
const PROPERTIES_SHOWN = 30;
const PROPERTY_SHOWN = 130;
const NOT_REPORTED = "not reported by Google";

function errorResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

function textResult(lines: string[]): CallToolResult {
	return { content: [{ type: "text", text: lines.join("\n") }] };
}

/**
 * The frame every tool here runs in: fail closed on missing config, resolve
 * the account by email or label, then map what went wrong. Anything that isn't
 * one of the three error classes is rethrown.
 */
async function withAccount(
	env: Env,
	name: string,
	work: (client: GoogleClient, account: Account) => Promise<CallToolResult>,
): Promise<CallToolResult> {
	try {
		readEncryptionKey(env);
		const client = await readGoogleClient(env);
		const resolved = await resolveAccount(env.GMUX_KV, name);
		if (!resolved.ok) return errorResult(resolved.message);
		return await work(client, resolved.account);
	} catch (error) {
		return toolError(error);
	}
}

/** An id the request named, and what it was meant to be. */
interface Named {
	what: "file" | "folder";
	id: string;
}

/**
 * Drive's refusal as a tool error. `named` is every id the request carried: a
 * 404 names the one Google's message mentions, since a move or a copy can
 * fail on the file or on the folder.
 */
function refusalResult(refusal: Refusal, named: Named[], email: string): CallToolResult {
	const said = sanitizeOneLine(refusal.detail ?? "", 300);
	if (refusal.refused === "not_found") {
		const mentioned = said.split(/[^A-Za-z0-9_-]+/);
		const hit = named.length === 1 ? named[0] : named.find(({ id }) => mentioned.includes(id));
		if (hit) return errorResult(`No ${hit.what} with id ${hit.id} is visible to ${email}.`);
		const ids = named.map(({ what, id }) => `${what} ${id}`).join(", ") || "none given";
		return errorResult(
			`Google found no file for one of the ids in this request, as ${email} sees them (${ids}), and nothing was changed. Google said: ${said || "nothing more"}`,
		);
	}
	// Anything else is Drive turning the request down, in its own words.
	return errorResult(
		`Drive refused this for ${email}, and nothing was changed. Google said: ${said || "it gave no reason"}`,
	);
}

const shown = (value: string | undefined, max: number) =>
	(value === undefined ? "" : sanitizeOneLine(value, max)) || NOT_REPORTED;

function shortcutTarget(target: ShortcutTarget): string {
	const id = shown(target.id, ID_SHOWN);
	return target.mimeType ? `${id} (${sanitizeOneLine(target.mimeType, TYPE_SHOWN)})` : id;
}

/** What Google returned about a file, one field per line. */
function fileLines(file: WrittenFile): string[] {
	const lines = [
		`Name: ${shown(file.name, NAME_SHOWN)}`,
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

function writtenResult(heading: string, file: WrittenFile, notes: string[] = []): CallToolResult {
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

const CONVERSIONS = {
	google_doc: { mimeType: GOOGLE_DOC, name: "Google Doc" },
	google_sheet: { mimeType: GOOGLE_SHEET, name: "Google Sheet" },
} as const;

interface CreateFileArgs {
	account: string;
	name: string;
	content: string;
	content_type: ContentType;
	convert_to: "none" | keyof typeof CONVERSIONS;
	parent_folder_id?: string;
	description?: string;
}

async function createFileTool(env: Env, args: CreateFileArgs): Promise<CallToolResult> {
	const tooBig = oversize(args.content);
	if (tooBig) return tooBig;
	const conversion = args.convert_to === "none" ? undefined : CONVERSIONS[args.convert_to];
	if (conversion && !CONVERSION_SOURCES[conversion.mimeType].includes(args.content_type)) {
		return errorResult(
			`A ${conversion.name} is made from ${CONVERSION_SOURCES[conversion.mimeType].join(", ")}, not ${args.content_type}. Nothing was written.`,
		);
	}
	return withAccount(env, args.account, async (client, account) => {
		const file = await createFile(env, client, account.email, {
			name: args.name,
			content: args.content,
			contentType: args.content_type,
			convertTo: conversion?.mimeType,
			parent: args.parent_folder_id,
			description: args.description,
		});
		if (isRefusal(file)) {
			const named: Named[] = args.parent_folder_id ? [{ what: "folder", id: args.parent_folder_id }] : [];
			return refusalResult(file, named, account.email);
		}
		const notes =
			conversion && file.mimeType !== undefined && file.mimeType !== conversion.mimeType
				? [`Asked for a ${conversion.name}, but Google reports the type below.`]
				: [];
		return writtenResult(`File created in ${account.email}.`, file, notes);
	});
}

function listedLine(item: ListedItem): string {
	const parts = [
		sanitizeOneLine(item.name, NAME_SHOWN) || "(no name)",
		sanitizeOneLine(item.mimeType, TYPE_SHOWN) || "type unknown",
		`modified ${item.modifiedTime ? sanitizeOneLine(item.modifiedTime, 40) : "unknown"}`,
	];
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
}

async function listFolderTool(env: Env, args: ListFolderArgs): Promise<CallToolResult> {
	return withAccount(env, args.account, async (client, account) => {
		const listing = await listFolder(env, client, account.email, {
			folderId: args.folder_id,
			pageSize: args.limit,
			pageToken: args.page_token,
			mimeType: args.mime_type,
			orderBy: args.order_by,
		});
		if (isRefusal(listing)) {
			return refusalResult(listing, [{ what: "folder", id: args.folder_id }], account.email);
		}
		const name =
			listing.folder.name === undefined
				? `(name ${NOT_REPORTED})`
				: `"${sanitizeOneLine(listing.folder.name, NAME_SHOWN)}"`;
		if (listing.notAFolder !== undefined) {
			const target = listing.folder.shortcut?.id;
			return errorResult(
				`${args.folder_id} in ${account.email} is not a folder: it is ${name}, a ${sanitizeOneLine(listing.notAFolder, TYPE_SHOWN)}. Nothing was listed.${target ? ` It is a shortcut to ${sanitizeOneLine(target, ID_SHOWN)}; list that id instead.` : ""}`,
			);
		}
		const lines = [
			`Folder ${name} in ${account.email}: ${plural(listing.items.length, "item")}${args.page_token ? " on this page" : ""}${args.mime_type ? ` of type ${args.mime_type}` : ""}, ordered by ${args.order_by}. Trashed items are left out. [folder id ${args.folder_id}]`,
			...listing.items.map(listedLine),
		];
		if (listing.nextPageToken) {
			lines.push(
				`More items exist. For the next page, call again with page_token: ${sanitizeOneLine(listing.nextPageToken, PAGE_TOKEN_MAX)}`,
			);
		}
		if (listing.incompleteSearch) lines.push("Google reports this listing as incomplete");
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
	return withAccount(env, args.account, async (client, account) => {
		const listing = await listSharedDrives(env, client, account.email, {
			pageSize: args.limit,
			pageToken: args.page_token,
			query: args.query,
		});
		if (isRefusal(listing)) return refusalResult(listing, [], account.email);
		const lines = [
			`${plural(listing.drives.length, "shared drive")}${args.page_token ? " on this page" : ""} in ${account.email}, in Google's own order.`,
		];
		for (const drive of listing.drives) {
			const parts = [
				sanitizeOneLine(drive.name, NAME_SHOWN) || "(no name)",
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
	content_type?: ContentType;
	mode: ContentMode;
}

async function updateContentTool(env: Env, args: UpdateContentArgs): Promise<CallToolResult> {
	const tooBig = oversize(args.content);
	if (tooBig) return tooBig;
	return withAccount(env, args.account, async (client, account) => {
		const updated = await updateContent(env, client, account.email, args.file_id, {
			content: args.content,
			contentType: args.content_type,
			mode: args.mode,
		});
		if (isRefusal(updated)) return refusalResult(updated, [{ what: "file", id: args.file_id }], account.email);
		if (isDeclined(updated)) return errorResult(`${updated.declined} Nothing was changed in ${account.email}.`);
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
	return withAccount(env, args.account, async (client, account) => {
		const moved = await moveFile(env, client, account.email, args.file_id, {
			to: args.to_folder_id,
			from: args.from_folder_id,
		});
		if (isRefusal(moved)) {
			const named: Named[] = [
				{ what: "file", id: args.file_id },
				{ what: "folder", id: args.to_folder_id },
			];
			if (args.from_folder_id) named.push({ what: "folder", id: args.from_folder_id });
			return refusalResult(moved, named, account.email);
		}
		if (moved.unchanged) {
			return writtenResult(
				`File ${args.file_id} is already in folder ${args.to_folder_id} in ${account.email}. Nothing was changed.`,
				moved.file,
			);
		}
		const notes = [`Taken out of: ${moved.removed.join(", ") || "no folder"}`];
		if (moved.file.parents !== undefined && !moved.file.parents.includes(args.to_folder_id)) {
			notes.push(`Google's answer doesn't list folder ${args.to_folder_id} among the parents below.`);
		}
		return writtenResult(`File moved in ${account.email}.`, moved.file, notes);
	});
}

async function trashTool(
	env: Env,
	args: { account: string; file_id: string },
	trashed: boolean,
): Promise<CallToolResult> {
	return withAccount(env, args.account, async (client, account) => {
		const file = await setTrashed(env, client, account.email, args.file_id, trashed);
		if (isRefusal(file)) return refusalResult(file, [{ what: "file", id: args.file_id }], account.email);
		const where = trashed ? "in the trash" : "out of the trash";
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
		"The folder to put it in, by id. Omit for the top of My Drive. A shared drive's id puts it at that drive's top.",
	);
	const NAME = z
		.string()
		.min(1)
		.max(255)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
		.regex(/^[^\x00-\x1f\x7f]*$/, "no line breaks or control characters");
	const DESCRIPTION = z.string().max(5000);
	const CONTENT = z
		.string()
		.max(CONTENT_MAX_BYTES)
		.describe(`The text, at most ${CONTENT_MAX_BYTES} bytes as UTF-8 (2 MB).`);
	const CONTENT_TYPE = z.enum(CONTENT_TYPES);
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
				"List what is directly inside one Drive folder in one connected account: each item's name, type, modified time, id and link, folders first and then by name unless `order_by` says otherwise. A shortcut names the id it points at. Trashed items are left out. `folder_id` defaults to `root`, the top of My Drive; a shared drive's id (see drive_list_shared_drives) lists that drive's top. When more items exist the result gives a `page_token` for the next page. An id that is a file, not a folder, is an error.",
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
				"List the shared drives one connected account belongs to: each drive's name, id, and what Google says the account can do in it. A drive's id works as a folder id in drive_list_folder and as a parent in the tools that create or move files. Who organises or belongs to a drive isn't listed: gmux doesn't read or change permissions.",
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
			description: `Create a file from text in one connected account's Drive, and report the id, name, type, parents and link Google returned. \`content\` is text (plain text, markdown, HTML, RTF, CSV or TSV), at most ${CONTENT_MAX_BYTES} bytes as UTF-8 (2 MB). It is stored as it is, or with \`convert_to\` Drive converts it on import: plain text, markdown, HTML or RTF into a Google Doc (headings, lists, tables and emphasis carried over), CSV or TSV into a Google Sheet. The name is used as given, so leave the extension off the name of a Doc or Sheet. Text only: no binary files such as DOCX, XLSX or PPTX. The file is private to the account unless the folder it goes into is shared; gmux can't share it.`,
			inputSchema: z.strictObject({
				account: ACCOUNT,
				name: NAME.describe("The file's name, used as given."),
				content: CONTENT,
				content_type: CONTENT_TYPE.default("text/plain").describe("What `content` is."),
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
				"Create an empty folder in one connected account's Drive, and report the id Google gave it. Drive allows two folders with the same name, so this never replaces one.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				name: NAME.describe("The folder's name, used as given."),
				parent_folder_id: PARENT,
				description: DESCRIPTION.optional().describe("The folder's description in Drive."),
			}),
			annotations: { ...WRITE, idempotentHint: false },
		},
		async (args) =>
			withAccount(env, args.account, async (client, account) => {
				const folder = await createFolder(env, client, account.email, {
					name: args.name,
					parent: args.parent_folder_id,
					description: args.description,
				});
				if (isRefusal(folder)) {
					const named: Named[] = args.parent_folder_id ? [{ what: "folder", id: args.parent_folder_id }] : [];
					return refusalResult(folder, named, account.email);
				}
				return writtenResult(`Folder created in ${account.email}.`, folder);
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
			withAccount(env, args.account, async (client, account) => {
				const shortcut = await createShortcut(env, client, account.email, {
					name: args.name,
					target: args.target_id,
					parent: args.parent_folder_id,
				});
				if (isRefusal(shortcut)) {
					const named: Named[] = [{ what: "file", id: args.target_id }];
					if (args.parent_folder_id) named.push({ what: "folder", id: args.parent_folder_id });
					return refusalResult(shortcut, named, account.email);
				}
				return writtenResult(`Shortcut created in ${account.email}.`, shortcut);
			}),
	);

	server.registerTool(
		"drive_update_file_content",
		{
			title: "Replace or extend a Drive file's content",
			description: `Replace the whole content of one Drive file in one connected account with \`content\`, at most ${CONTENT_MAX_BYTES} bytes as UTF-8 (2 MB), keeping its id, link and sharing. \`replace\` doesn't merge: what the file held is gone from the current version, and Drive's own version history is the only way back, so read the file first with drive_read_file. A Google Doc or Sheet is re-imported from the text (give \`content_type\`), losing formatting the text doesn't carry. Any other text file keeps its own type. With \`mode\` \`append\` or \`prepend\`, \`content\` is added to the end or the start of a plain text file instead, and the whole file must still fit the limit; that is a read and then a write, so a change someone else makes in between is overwritten. Binary files, shortcuts and other Google types are refused. The account must be able to edit the file.`,
			inputSchema: z.strictObject({
				account: ACCOUNT,
				file_id: FILE_ID,
				content: CONTENT,
				content_type: CONTENT_TYPE.optional().describe(
					"What `content` is. Needed for a Google Doc (text/plain, text/markdown, text/html or application/rtf) or a Google Sheet (text/csv or text/tab-separated-values), which Drive converts from it. Ignored for any other file, which keeps its own type.",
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
			return withAccount(env, name, async (client, account) => {
				const file = await updateMetadata(env, client, account.email, file_id, change);
				if (isRefusal(file)) return refusalResult(file, [{ what: "file", id: file_id }], account.email);
				return writtenResult(`File updated in ${account.email}.`, file);
			});
		},
	);

	server.registerTool(
		"drive_move_file",
		{
			title: "Move a Drive file",
			description:
				"Move one Drive file or folder into another folder in one connected account, and report the parents Google returned. Without `from_folder_id` the file leaves every folder it is in now. People who can see the destination folder can see what is put in it: that is Drive's own folder sharing, which gmux can't change.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				file_id: FILE_ID,
				to_folder_id: DRIVE_ID.describe("The folder to move it into, by id. `root` is the top of My Drive."),
				from_folder_id: DRIVE_ID.optional().describe(
					"The folder to take it out of. Omit to take it out of every folder it is in now.",
				),
			}),
			annotations: { ...WRITE, idempotentHint: true },
		},
		async (args) => moveFileTool(env, args),
	);

	server.registerTool(
		"drive_copy_file",
		{
			title: "Copy a Drive file",
			description:
				"Copy one Drive file in one connected account, and report the copy's id, name, parents and link. Without `name` Drive names it itself; without `parent_folder_id` Drive puts it beside the original. The copy belongs to the account; the original's own sharing isn't copied. Folders can't be copied.",
			inputSchema: z.strictObject({
				account: ACCOUNT,
				file_id: FILE_ID,
				name: NAME.optional().describe("The copy's name, used as given."),
				parent_folder_id: DRIVE_ID.optional().describe("The folder to put the copy in, by id."),
			}),
			annotations: { ...WRITE, idempotentHint: false },
		},
		async (args) =>
			withAccount(env, args.account, async (client, account) => {
				const copy = await copyFile(env, client, account.email, args.file_id, {
					name: args.name,
					parent: args.parent_folder_id,
				});
				if (isRefusal(copy)) {
					const named: Named[] = [{ what: "file", id: args.file_id }];
					if (args.parent_folder_id) named.push({ what: "folder", id: args.parent_folder_id });
					return refusalResult(copy, named, account.email);
				}
				return writtenResult(`File copied in ${account.email}. The copy:`, copy);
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
