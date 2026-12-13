// What gmux may do in each connected account: the capability list, which
// tool belongs to which capability, the defaults, and the stored switches.
// The only module that touches `switches:<email>` and `switch:<email>:*` keys
// in GMUX_KV.
//
// A switch only narrows. It never grants what the code or the Google grant
// doesn't already allow: a tool whose scope is missing still says so, and
// every send, share and notify path below the tools still needs the
// capability object its own file makes (src/gmail.ts, src/drive.ts,
// src/calendar-api.ts, src/chat-api.ts, src/script-api.ts), and each of those
// files reads the account's switch here, itself, at the moment of the call.
//
// FAIL CLOSED. A record that can't be read, or isn't exactly the shape
// written here, switches everything off for that account, reads included. A
// name in a record that isn't a capability is ignored. A capability missing
// from a record is off. A sensitive switch lives in a key of its own, and is
// off unless that key holds exactly what this file writes for "on". An account with no record at all runs on DEFAULTS:
// reads on, everything that writes, sends or shares off. That is what a newly
// connected account is given (written at connect), and what an account from
// before the switches existed gets until its owner saves them.
//
// A tool call never writes a record. Workers KV is eventually consistent, so
// a call at an edge that hasn't yet seen the owner's first save would write
// the defaults over it. Only connect and the owner's own actions write.
//
// On the stop-list (AGENTS.md): the store, the defaults, the tool table and
// the check are what keep sending, sharing and notifying off.

import type { CallToolResult } from "@modelcontextprotocol/server";
import { normalizeEmail } from "./accounts.js";

export type CapabilityId =
	| "mail-read"
	| "mail-drafts"
	| "mail-organise"
	| "mail-send"
	| "drive-read"
	| "drive-write"
	| "drive-sharing"
	| "drive-sharing-email"
	| "drive-comments"
	| "drive-upload-url"
	| "docs-write"
	| "sheets-write"
	| "slides-write"
	| "forms-read"
	| "forms-write"
	| "forms-publish"
	| "calendar-read"
	| "calendar-write"
	| "calendar-guests"
	| "calendar-notify"
	| "tasks-read"
	| "tasks-write"
	| "contacts-read"
	| "contacts-write"
	| "chat-read"
	| "chat-send"
	| "script-read"
	| "script-write"
	| "script-edit"
	| "script-run"
	| "script-deploy";

export interface Capability {
	id: CapabilityId;
	/** The Google service it belongs to: the heading it sits under in the dashboard. */
	service: string;
	/** `Service: what`, as every refusal and the dashboard name it. */
	label: string;
	/** One sentence saying what the switch covers, for the dashboard. */
	covers: string;
	/** What a newly connected account gets. True only for reads. */
	defaultOn: boolean;
	/**
	 * Set for a switch that can reach other people, hand out access, or run
	 * code. It ships off and is switched on one at a time, through a page
	 * that says `allows` in full. `reachesPeople` is whether someone other
	 * than the account's owner can receive something as a result.
	 */
	sensitive?: { allows: string; reachesPeople: boolean };
	/** The switch that must also be on for this one to do anything: its tools are that switch's. */
	within?: CapabilityId;
}

const ordinary = (id: CapabilityId, service: string, what: string, covers: string, defaultOn = false): Capability => ({
	id,
	service,
	label: `${service}: ${what}`,
	covers,
	defaultOn,
});

const sensitive = (
	id: CapabilityId,
	service: string,
	what: string,
	covers: string,
	allows: string,
	reachesPeople: boolean,
	within?: CapabilityId,
): Capability => ({
	id,
	service,
	label: `${service}: ${what}`,
	covers,
	defaultOn: false,
	sensitive: { allows, reachesPeople },
	...(within ? { within } : {}),
});

/** Every capability, in the order the dashboard shows them. */
export const CAPABILITIES: readonly Capability[] = [
	ordinary("mail-read", "Mail", "read", "Search and read messages, threads, drafts, labels and attachments.", true),
	ordinary("mail-drafts", "Mail", "drafts", "Write, change and delete drafts. A draft is never sent by this switch."),
	ordinary(
		"mail-organise",
		"Mail",
		"organise",
		"Create, change and delete labels, label messages (one or many), and move mail to Trash or Spam and back. Deleting a label is permanent.",
	),
	sensitive(
		"mail-send",
		"Mail",
		"send",
		"Send an existing draft (a forward draft included), or send a new message or reply directly.",
		'gmux can send email from this account: an existing draft, or a new message or reply it writes itself, to any address the MCP client gives, with attachments. A sent message can\'t be taken back. Sending a draft reads it first and tells the MCP client who it went to and its subject, whether or not "Mail: read" is on.',
		true,
	),
	ordinary(
		"drive-read",
		"Drive",
		"read",
		"Search, list, read and download files, and read Docs, Sheets and Slides, revisions, comments and who a file is shared with.",
		true,
	),
	ordinary(
		"drive-write",
		"Drive",
		"write",
		"Create, upload, change, copy, move, trash and restore files and folders. Never deletes a file for good.",
	),
	sensitive(
		"drive-sharing",
		"Drive",
		"sharing",
		"Change who a file is shared with: add, change or remove a person, group or domain, link sharing, and sharing restrictions.",
		"gmux can change who this account's Drive files are shared with: give a person, a group, a whole domain or anyone with the link access to a file or folder, change or remove that access, and change a file's sharing restrictions. Google is asked to email nobody unless the next switch is on too.",
		true,
	),
	sensitive(
		"drive-sharing-email",
		"Drive",
		"sharing emails",
		"Let a share have Google email the person it is shared with.",
		"when gmux shares a file from this account, it can have Google email the person or group it was shared with, with a message the MCP client writes.",
		true,
		"drive-sharing",
	),
	sensitive(
		"drive-comments",
		"Drive",
		"comment writes",
		"Write, reply to, resolve, edit and delete comments, and copy a file with its comments.",
		"gmux can write comments on files this account can comment on: create one, reply, resolve or reopen, edit, and delete the account's own (with the replies other people wrote under it). Drive may notify the file's owner and the people in a thread, and an address after @ or + in the text mentions and emails that person. Google documents no way to comment silently.",
		true,
	),
	sensitive(
		"drive-upload-url",
		"Drive",
		"upload addresses",
		"Hand the MCP client an address it can upload a large file to directly.",
		"gmux can open an upload session in this account's Drive and hand its address to the MCP client. The address is a credential: for about a week, whoever holds it can write a file of any size to this account's Drive with no other check, and it stays in the transcript it was returned to.",
		false,
	),
	ordinary("docs-write", "Docs", "write", "Create documents and edit their text, tables, images, tabs and formatting."),
	ordinary(
		"sheets-write",
		"Sheets",
		"write",
		"Create spreadsheets and change their values, tabs, formatting, rules and named ranges.",
	),
	ordinary("slides-write", "Slides", "write", "Create presentations and change their slides, text and objects."),
	ordinary("forms-read", "Forms", "read", "Read a form's questions and settings, and its responses.", true),
	ordinary("forms-write", "Forms", "write", "Create forms and change their questions and settings."),
	sensitive(
		"forms-publish",
		"Forms",
		"publish",
		"Publish or unpublish a form, and open or close it to responses.",
		"gmux can publish this account's forms and open them to responses. A published form can be opened by whoever its responder sharing allows, which can be anyone with the link.",
		true,
	),
	ordinary(
		"calendar-read",
		"Calendar",
		"read",
		"List calendars and events, read an event, and ask when the account is busy.",
		true,
	),
	ordinary(
		"calendar-write",
		"Calendar",
		"write",
		"Create, change, move and delete events, and out-of-office, focus-time and working-location entries. No guests, and Google is asked to notify nobody. Deleting, moving or re-timing an event that has other guests, or one this account doesn't organise, needs the guests switch too. Changing the title, place or description of an event that has guests doesn't: nobody is notified, but the guests see the change on their own calendars.",
	),
	sensitive(
		"calendar-guests",
		"Calendar",
		"guests and invitations",
		"Add, change and remove an event's guests, answer an invitation (accept, decline, tentative), and delete, move or re-time an event that has other guests.",
		"gmux can put guests on this account's events and change or remove them, can answer invitations sent to this account, and can delete, move or change the time of an event that has other guests or that this account doesn't organise, which changes their calendars or tells the organiser this account declined. An event with guests appears on their calendars, and an answer changes what the organiser and the other guests see. Google is asked to email nobody unless the next switch is on too, but it can't be promised that nobody hears of it.",
		true,
	),
	sensitive(
		"calendar-notify",
		"Calendar",
		"notify",
		"Let Google email people about an event change, and let an out-of-office or focus-time entry decline invitations.",
		"gmux can ask Google to email an event's guests about a change (all of them, or only those outside the organisation), and can create out-of-office and focus-time entries that decline invitations, which answers the people who sent them.",
		true,
	),
	ordinary("tasks-read", "Tasks", "read", "List task lists and tasks, and read one.", true),
	ordinary(
		"tasks-write",
		"Tasks",
		"write",
		"Create, change, complete, move and delete tasks and task lists. Deleting a task list is permanent, and takes its tasks with it.",
	),
	ordinary("contacts-read", "Contacts", "read", "Search, list and read contacts and contact groups.", true),
	ordinary(
		"contacts-write",
		"Contacts",
		"write",
		"Create, change and delete contacts, their photos, and contact groups and their members.",
	),
	ordinary(
		"chat-read",
		"Chat",
		"read",
		"List spaces and members, read and search messages, and download attachments.",
		true,
	),
	sensitive(
		"chat-send",
		"Chat",
		"send",
		"Post a message to a space and add a reaction.",
		"gmux can post Google Chat messages from this account, to any space or direct message it is in, and add reactions. The people in the conversation see them at once and may be notified. gmux can't edit or delete a message afterwards.",
		true,
	),
	ordinary(
		"script-read",
		"Apps Script",
		"read",
		"List script projects and read their code, versions, deployments, executions and metrics.",
		true,
	),
	ordinary(
		"script-write",
		"Apps Script",
		"write",
		"Create an empty standalone script project, save a version of a project, and move a project to Trash.",
	),
	sensitive(
		"script-edit",
		"Apps Script",
		"edit code",
		"Replace a project's code, and create a project bound to a document.",
		"gmux can replace the code of this account's Apps Script projects, and create a script bound to one of its documents. Code that a trigger, a web app or another person already runs changes with it, and runs with whatever access that script has.",
		false,
	),
	sensitive(
		"script-run",
		"Apps Script",
		"run",
		"Run a function in a script project.",
		"gmux can run functions in this account's Apps Script projects. A script does whatever its code says with the account's access, which can include sending mail, sharing files and calling other services.",
		true,
	),
	sensitive(
		"script-deploy",
		"Apps Script",
		"deploy",
		"Create, change and delete a project's deployments.",
		"gmux can create, change and delete deployments of this account's Apps Script projects. A deployment can publish a web app or an API that other people reach, and deleting one takes it away from whoever uses it.",
		true,
	),
];

const BY_ID = new Map<string, Capability>(CAPABILITIES.map((capability) => [capability.id, capability]));

export function isCapabilityId(value: unknown): value is CapabilityId {
	return typeof value === "string" && BY_ID.has(value);
}

export function capabilityOf(id: CapabilityId): Capability {
	const capability = BY_ID.get(id);
	// A name that isn't a capability is a bug in the caller, never a switch that happens to be off.
	if (!capability) throw new Error(`gmux has no capability named ${JSON.stringify(id)}`);
	return capability;
}

/** For a tool that reaches no account at all: it is always listed and never switched. */
export const ALWAYS = "always";

const tools = (capability: CapabilityId | typeof ALWAYS, names: string): [string, CapabilityId | typeof ALWAYS][] =>
	names
		.split(/\s+/)
		.filter((name) => name !== "")
		.map((name) => [name, capability]);

/**
 * The capability every tool belongs to: exactly one each. A tool that is
 * registered without an entry here stops the server from being built
 * (src/tool-frame.ts), and test/capabilities.test.ts holds the table and the
 * registered tools to the same list. A tool with a second, sensitive
 * behaviour (guests on an event write, `notify` on a share, `copy_comments`
 * on a copy, `parent_id` on a script create) is listed under its ordinary
 * capability, and that behaviour asks for its own switch inside the tool.
 */
export const TOOL_CAPABILITY: Readonly<Record<string, CapabilityId | typeof ALWAYS>> = Object.freeze(
	Object.fromEntries([
		...tools(ALWAYS, "health_check list_accounts script_generate_trigger_code"),
		...tools(
			"mail-read",
			`mail_search mail_read_message mail_read_thread mail_read_messages mail_read_threads mail_read_message_body
			mail_list_attachments mail_read_attachment mail_list_labels mail_list_drafts mail_read_draft
			mail_list_filters mail_list_from_addresses`,
		),
		...tools("mail-drafts", "mail_create_draft mail_create_forward_draft mail_update_draft mail_delete_draft"),
		...tools("mail-send", "mail_send_draft mail_send_message"),
		...tools(
			"mail-organise",
			`mail_create_label mail_rename_label mail_update_label mail_delete_label mail_modify_labels
			mail_batch_modify_labels mail_trash mail_untrash mail_mark_spam mail_unmark_spam`,
		),
		...tools(
			"drive-read",
			`drive_search drive_read_file drive_list_folder drive_list_shared_drives drive_query_files
			drive_get_file_metadata drive_get_file_permissions drive_download_file drive_list_revisions
			drive_get_shared_drive drive_list_comments
			docs_read_structure docs_read_content docs_read_table
			sheets_get_spreadsheet sheets_read_values sheets_read_cells sheets_read_structure
			slides_get_presentation slides_list_layouts slides_get_page slides_get_page_thumbnail`,
		),
		...tools(
			"drive-write",
			`drive_create_file drive_create_folder drive_create_shortcut drive_update_file_content
			drive_update_file_metadata drive_move_file drive_copy_file drive_trash_file drive_untrash_file
			drive_upload_file`,
		),
		...tools(
			"drive-sharing",
			`drive_share_file drive_update_permission drive_remove_permission drive_set_link_sharing
			drive_set_sharing_restrictions`,
		),
		...tools(
			"drive-comments",
			"drive_create_comment drive_reply_to_comment drive_resolve_comment drive_edit_comment drive_delete_comment",
		),
		...tools("drive-upload-url", "drive_create_upload_url"),
		...tools(
			"docs-write",
			`docs_create docs_append_text docs_insert_text docs_replace_text docs_delete_text docs_find_replace
			docs_format_text docs_insert_table docs_set_table_cells docs_edit_table docs_insert_image
			docs_insert_break docs_format_paragraphs docs_set_header_footer docs_create_tab docs_rename_tab
			docs_delete_tab docs_write_markdown docs_export_pdf docs_batch_update`,
		),
		...tools(
			"sheets-write",
			`sheets_update_values sheets_batch_update_values sheets_append_values sheets_clear_values
			sheets_create_spreadsheet sheets_add_tab sheets_format_range sheets_clear_formatting sheets_merge_cells
			sheets_set_data_validation sheets_add_conditional_format sheets_update_conditional_format
			sheets_delete_conditional_format sheets_update_tab sheets_duplicate_tab sheets_copy_tab_to_spreadsheet
			sheets_delete_tab sheets_resize_dimensions sheets_insert_dimension sheets_delete_dimension
			sheets_move_dimension sheets_move_rows_to_tab sheets_sort_range sheets_copy_paste sheets_cut_paste
			sheets_find_replace sheets_add_named_range sheets_update_named_range sheets_delete_named_range
			sheets_append_table_rows sheets_write_chips sheets_batch_clear_values sheets_batch_update`,
		),
		...tools(
			"slides-write",
			`slides_create_presentation slides_batch_update slides_add_slide slides_insert_text
			slides_replace_all_text slides_delete_object`,
		),
		...tools("forms-read", "forms_get forms_list_responses forms_get_response"),
		...tools("forms-write", "forms_create forms_batch_update forms_add_question"),
		...tools("forms-publish", "forms_set_publish_settings"),
		...tools(
			"calendar-read",
			"calendar_list_calendars calendar_list_events calendar_get_event calendar_list_instances calendar_free_busy",
		),
		...tools(
			"calendar-write",
			`calendar_create_event calendar_update_event calendar_delete_event calendar_move_event
			calendar_create_status_event calendar_create_calendar`,
		),
		...tools("calendar-guests", "calendar_respond_to_event"),
		...tools("tasks-read", "tasks_list_task_lists tasks_get_task_list tasks_list_tasks tasks_get_task"),
		...tools(
			"tasks-write",
			`tasks_create_task_list tasks_rename_task_list tasks_delete_task_list tasks_clear_completed
			tasks_create_task tasks_update_task tasks_set_task_status tasks_move_task tasks_delete_task`,
		),
		...tools("contacts-read", "contacts_search contacts_list contacts_get contacts_list_groups contacts_get_group"),
		...tools(
			"contacts-write",
			`contacts_create contacts_update contacts_delete contacts_set_photo contacts_delete_photo
			contacts_batch_create contacts_batch_update contacts_batch_delete contacts_create_group
			contacts_rename_group contacts_delete_group contacts_modify_group_members`,
		),
		...tools(
			"chat-read",
			`chat_list_spaces chat_list_members chat_get_messages chat_get_message chat_search_messages
			chat_download_attachment`,
		),
		...tools("chat-send", "chat_post_message chat_add_reaction"),
		...tools(
			"script-read",
			`script_list_projects script_get_project script_get_content script_list_versions script_get_version
			script_list_deployments script_get_deployment script_list_processes script_get_metrics`,
		),
		...tools("script-write", "script_create_project script_create_version script_trash_project"),
		...tools("script-edit", "script_update_content"),
		...tools("script-run", "script_run_function"),
		...tools("script-deploy", "script_create_deployment script_update_deployment script_delete_deployment"),
	]),
);

/** One account's switches: every capability, on or off. */
export type Switches = Readonly<Record<CapabilityId, boolean>>;

function switchesFrom(on: (capability: Capability) => boolean): Switches {
	return Object.freeze(
		Object.fromEntries(CAPABILITIES.map((capability) => [capability.id, on(capability)])) as Record<
			CapabilityId,
			boolean
		>,
	);
}

/** Everything off: what an unreadable or malformed record means. */
export const ALL_OFF: Switches = switchesFrom(() => false);

/** What a newly connected account gets: reads on, everything that writes, sends or shares off. */
export const DEFAULTS: Switches = switchesFrom((capability) => capability.defaultOn);

/**
 * Where an account's ordinary switches came from. `saved` is the owner's own
 * save; `connect` is the defaults as written when the account was connected;
 * `none` is an account with no record, running on the defaults unwritten (no
 * tool call ever writes one); `unreadable` is a record that couldn't be read
 * or isn't the exact shape, so everything is off, reads included.
 */
export type SwitchSource = "saved" | "connect" | "none" | "unreadable";

export interface AccountSwitches {
	switches: Switches;
	source: SwitchSource;
}

// --- The store ---------------------------------------------------------------
//
// Two kinds of key, and this file is the only one that touches either:
//
//   switches:<email>               one record of the account's ORDINARY switches
//   switch:<email>:<capability>    one key for each SENSITIVE switch
//
// A sensitive switch has a key of its own so that saving anything else can't
// change it: Workers KV is eventually consistent, and a save that read the
// whole record, changed one value and wrote the whole record back could put
// back a "Mail: send" its owner had just switched off. The ordinary record
// carries no sensitive value, and one found in it is ignored. Each sensitive
// key is written only by its own on/off action (setSensitiveSwitch).
//
// Workers KV can serve an old value for a minute or more after a write.
// `cacheTtl` is how long one location may keep serving a value it has read;
// 30 seconds is the least the platform allows (the default is 60), so that
// is what every switch read asks for.

const RECORD_PREFIX = "switches:";
const ONE_PREFIX = "switch:";
const VERSION = 1;
const READ = { type: "text", cacheTtl: 30 } as const;

/** Something stored that isn't JSON at all: never a record, never on. */
const NOT_JSON = Symbol("not json");

/** A stored value, parsed here so that one unreadable key says nothing about the others read with it. */
function parsed(text: string | null | undefined): unknown {
	if (text === null || text === undefined) return null;
	try {
		return JSON.parse(text);
	} catch {
		return NOT_JSON;
	}
}

const SENSITIVE_IDS: readonly CapabilityId[] = CAPABILITIES.filter((capability) => capability.sensitive).map(
	(capability) => capability.id,
);

function isSensitive(capability: CapabilityId): boolean {
	return capabilityOf(capability).sensitive !== undefined;
}

function recordKey(email: string): string {
	return `${RECORD_PREFIX}${normalizeEmail(email)}`;
}

function sensitiveKey(email: string, capability: CapabilityId): string {
	return `${ONE_PREFIX}${normalizeEmail(email)}:${capability}`;
}

/**
 * The ordinary switches a stored record stands for, or null when it isn't a
 * record this file wrote. Strict about shape and never generous about
 * content: only an ordinary capability's own name with the value `true`
 * switches it on. A sensitive capability named in the record is ignored,
 * whatever it says: every sensitive switch comes back off from here.
 */
export function parseSwitches(value: unknown): AccountSwitches | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (record.version !== VERSION) return null;
	if (record.savedBy !== "owner" && record.savedBy !== "connect") return null;
	const stored = record.switches;
	if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return null;
	const held = stored as Record<string, unknown>;
	for (const name of Object.keys(held)) {
		if (typeof held[name] !== "boolean") return null;
	}
	return {
		switches: switchesFrom(
			(capability) => !capability.sensitive && Object.hasOwn(held, capability.id) && held[capability.id] === true,
		),
		source: record.savedBy === "owner" ? "saved" : "connect",
	};
}

/** Whether a sensitive switch's stored value says on. Only the exact shape this file writes, with `on: true`, does. */
export function parseSensitive(value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return record.version === VERSION && record.on === true && typeof record.savedAt === "string";
}

/**
 * One account's switches as they stand, all of them, in one bulk read (one
 * KV operation). Never throws: whatever goes wrong reading them, the answer
 * is everything off. With no ordinary record the account is on the defaults;
 * with one that can't be read, everything is off for it, sensitive switches
 * included. A sensitive switch is on only when its own key says so.
 */
export async function readSwitches(kv: KVNamespace, email: string): Promise<AccountSwitches> {
	const record = recordKey(email);
	let values: Map<string, string | null>;
	try {
		values = await kv.get([record, ...SENSITIVE_IDS.map((id) => sensitiveKey(email, id))], READ);
	} catch {
		return { switches: ALL_OFF, source: "unreadable" };
	}
	const stored = parsed(values.get(record));
	const ordinary = stored === null ? { switches: DEFAULTS, source: "none" as const } : parseSwitches(stored);
	if (!ordinary) return { switches: ALL_OFF, source: "unreadable" };
	return {
		switches: switchesFrom((capability) =>
			capability.sensitive
				? parseSensitive(parsed(values.get(sensitiveKey(email, capability.id))))
				: ordinary.switches[capability.id] === true,
		),
		source: ordinary.source,
	};
}

/**
 * Whether one capability is switched on for one account, read from the store
 * now, in one KV operation. An ordinary capability is read from the
 * account's record. A sensitive one is read from its own key, together with
 * the record: an account whose record is there but can't be read, or isn't
 * the shape this file writes, has everything off, and that holds here as it
 * does in readSwitches, so no function that asks only about its own switch
 * (gmailSend, the capability minting functions) can act for such an
 * account. A missing record is the defaults, and leaves a sensitive switch
 * to its own key. Never throws: anything that goes wrong is off.
 */
export async function isSwitchedOn(kv: KVNamespace, email: string, capability: CapabilityId): Promise<boolean> {
	if (!isCapabilityId(capability)) return false;
	try {
		const record = recordKey(email);
		if (!isSensitive(capability)) {
			const stored = parsed(await kv.get(record, READ));
			if (stored === null) return DEFAULTS[capability] === true;
			return parseSwitches(stored)?.switches[capability] === true;
		}
		const own = sensitiveKey(email, capability);
		const values = await kv.get([record, own], READ);
		const stored = parsed(values.get(record));
		if (stored !== null && !parseSwitches(stored)) return false;
		return parseSensitive(parsed(values.get(own)));
	} catch {
		return false;
	}
}

function writeOrdinary(
	kv: KVNamespace,
	email: string,
	on: (capability: CapabilityId) => boolean,
	savedBy: "owner" | "connect",
): Promise<void> {
	// Ordinary capabilities only, every one of them, so the record reads whole. No sensitive value is ever written here.
	const stored = Object.fromEntries(
		CAPABILITIES.filter((capability) => !capability.sensitive).map((capability) => [
			capability.id,
			on(capability.id) === true,
		]),
	);
	return kv.put(
		recordKey(email),
		JSON.stringify({ version: VERSION, savedBy, savedAt: new Date().toISOString(), switches: stored }),
	);
}

/**
 * The owner's save of an account's ordinary switches, from the dashboard:
 * each is set to what `on` says. It reads nothing and touches no sensitive
 * switch, so a stale read can't make it put one back.
 */
export function saveOrdinarySwitches(
	kv: KVNamespace,
	email: string,
	on: (capability: CapabilityId) => boolean,
): Promise<void> {
	return writeOrdinary(kv, email, on, "owner");
}

/**
 * The owner turning one sensitive switch on or off, from the dashboard. It
 * writes that switch's own key and nothing else. Throws for a capability
 * that isn't sensitive: a bug in the caller.
 */
export function setSensitiveSwitch(
	kv: KVNamespace,
	email: string,
	capability: CapabilityId,
	on: boolean,
): Promise<void> {
	if (!isSensitive(capability)) throw new Error(`${JSON.stringify(capability)} is not a sensitive capability`);
	return kv.put(
		sensitiveKey(email, capability),
		JSON.stringify({ version: VERSION, on: on === true, savedAt: new Date().toISOString() }),
	);
}

/**
 * Forgets everything stored about an account's switches: its record and
 * every sensitive key. Rejects if any delete fails, so a caller that must
 * not go on without it (removing an account) doesn't.
 */
export async function deleteSwitches(kv: KVNamespace, email: string): Promise<void> {
	await Promise.all(
		[recordKey(email), ...SENSITIVE_IDS.map((id) => sensitiveKey(email, id))].map((key) => kv.delete(key)),
	);
}

/**
 * Starts an account from the shipped defaults, written down: every sensitive
 * key is deleted first, then the defaults are written as its record. What
 * connect does for an account that had no account record before, so a
 * reconnect after a removal can never inherit old switches.
 */
export async function resetSwitches(kv: KVNamespace, email: string): Promise<void> {
	await deleteSwitches(kv, email);
	await writeOrdinary(kv, email, (capability) => DEFAULTS[capability] === true, "connect");
}

/** `switches` with one capability set. Nothing is stored. */
export function withSwitch(switches: Switches, capability: CapabilityId, on: boolean): Switches {
	return switchesFrom((each) => (each.id === capability ? on : switches[each.id] === true));
}

/** `switches` with every ordinary capability set as `on` says, and every sensitive one left as it is. Nothing is stored. */
export function withOrdinary(switches: Switches, on: (capability: CapabilityId) => boolean): Switches {
	return switchesFrom((each) => (each.sensitive ? switches[each.id] === true : on(each.id)));
}

// --- What a caller is told ---------------------------------------------------

const WHERE = "gmux's owner can switch it on for this account on the Switches page of the gmux dashboard.";
const SHIPS_OFF =
	"Everything that writes, sends or shares ships switched off for every account, and stays off after an upgrade until the owner switches it on.";

/** What a tool's description says about the switch it needs, when that switch ships off. */
export function needsSwitch(capability: CapabilityId): string {
	return `Needs the "${capabilityOf(capability).label}" switch, which ships off: gmux's owner switches it on for one account at a time in the dashboard, and a call for an account where it is off is refused with no request made to Google.`;
}

/** The fixed first line of every switched-off refusal: the capability and the account. */
export function switchedOffLine(capability: CapabilityId, email: string): string {
	return `"${capabilityOf(capability).label}" is switched off for ${email}.`;
}

/**
 * What a caller is told when a capability is off for the account it named.
 * `detail` is what the tool itself has to add (what to do instead); the
 * first line is always the same.
 */
export function switchedOffText(
	capability: CapabilityId,
	email: string,
	detail?: string,
	source?: SwitchSource,
	afterReading = false,
): string {
	const lines = [switchedOffLine(capability, email)];
	// `afterReading`: the tool had to read something to learn the switch was needed, so it can't say no request was made.
	const said = [afterReading ? "Nothing was changed." : "Nothing was done and no request was made to Google."];
	if (source === "unreadable") {
		said.push(
			"The switches stored for this account can't be read, so everything is off for it: the owner can save them again on the Switches page of the gmux dashboard.",
		);
	} else {
		said.push(WHERE, capabilityOf(capability).defaultOn ? "" : SHIPS_OFF);
	}
	lines.push(said.filter((sentence) => sentence !== "").join(" "));
	if (detail) lines.push(detail);
	return lines.join("\n");
}

/** A switched-off capability as a tool result. Not one of the error classes: nothing failed, the owner said no. */
export function switchedOffResult(
	capability: CapabilityId,
	email: string,
	detail?: string,
	source?: SwitchSource,
	afterReading = false,
): CallToolResult {
	return {
		content: [{ type: "text", text: switchedOffText(capability, email, detail, source, afterReading) }],
		isError: true,
	};
}

/** The line a fan-out read begins with when it left accounts out because the capability is off for them. */
export function notSearchedLine(capability: CapabilityId, emails: readonly string[]): string {
	return `Not searched: "${capabilityOf(capability).label}" is switched off for ${emails.join(", ")}. ${WHERE}`;
}

/** What a fan-out read answers when the capability is off for every connected account. */
export function offEverywhereResult(capability: CapabilityId, emails: readonly string[]): CallToolResult {
	const text = [
		`"${capabilityOf(capability).label}" is switched off for every connected account (${emails.join(", ")}).`,
		`Nothing was read and no request was made to Google. ${WHERE}`,
	].join("\n");
	return { content: [{ type: "text", text }], isError: true };
}
