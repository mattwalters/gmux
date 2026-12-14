/// <reference types="vite/client" />
// gmux can't send mail unless its owner has switched sending on for that account, and it ships
// off (AGENTS.md, GMX-4, GMX-20). The OAuth grant can send, so these tests are what hold the line:
// the guard every Gmail request goes through refuses send URLs, no request the server builds
// targets one while the switch is off, whatever else is on, and no source file outside
// src/gmail.ts talks to Gmail or spells a send endpoint.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_SCOPES, OPTIONAL_SCOPES, REQUIRED_SCOPES } from "../src/accounts.js";
import {
	ALL_OFF,
	ALWAYS,
	CAPABILITIES,
	capabilityOf,
	DEFAULTS,
	deleteSwitches,
	switchedOffLine,
	TOOL_CAPABILITY,
	withSwitch,
} from "../src/capabilities.js";
import { looksLikeComments, looksLikePermissions } from "../src/drive.js";
import { assertNotSend, gmailFetch, looksLikeSend } from "../src/gmail.js";
import mcp from "../src/mcp.js";
import { claimOwnerIfUnclaimed } from "../src/owner.js";
import { createSession, SESSION_COOKIE } from "../src/session.js";
import {
	callWorker,
	fakeIdToken,
	get,
	OWNER,
	readMcpJson,
	resetKv,
	saveSwitches,
	seedAccount,
	seedGoogleClient,
	startAdminSignIn,
	testEnv,
	validClaims,
} from "./helpers.js";

const G = "https://gmail.googleapis.com";

const SEND_URLS = [
	`${G}/gmail/v1/users/me/messages/send`,
	`${G}/gmail/v1/users/someone@example.com/messages/send`,
	`${G}/upload/gmail/v1/users/me/messages/send?uploadType=multipart`,
	`${G}/gmail/v1/users/me/drafts/send`,
	`${G}/gmail/v1/users/me/MESSAGES/SEND`,
	`${G}/gmail/v1/users/me/messages%2Fsend`,
	`${G}/gmail/v1/users/me/messages%252Fsend`,
	`${G}/gmail/v1/users/me/drafts%2fsend`,
	`${G}/gmail/v1/users/me/messages/send/`,
	`${G}//gmail/v1/users/me//messages//send`,
	`${G}/gmail/v1/users/me/messages/./send`,
	`${G}/gmail/v1/users/me/messages/x/../send`,
	`${G}/gmail/v1/users/me/messages:send`,
	`${G}/gmail/v1/users/me/drafts:send`,
	`${G}/batch`,
	`${G}/batch/gmail/v1`,
	"https://www.googleapis.com/batch/gmail/v1",
	"https://www.googleapis.com/upload/gmail/v1/users/me/messages/send",
];

const FOREIGN_URLS = ["https://evil.example.com/gmail/v1/users/me/messages", "https://oauth2.googleapis.com/token"];

const ALLOWED_PATHS = [
	"/gmail/v1/users/me/messages",
	"/gmail/v1/users/me/messages/18c3f2a",
	"/gmail/v1/users/me/drafts",
	"/gmail/v1/users/me/drafts/r-123",
	"/gmail/v1/users/me/messages?q=send",
	// "send" as a label name in a query is not the send method. (This entry used to be a user id spelled
	// "send@example.com"; the guard now takes only `users/me`, so the same point is made with a draft search.)
	"/gmail/v1/users/me/drafts?q=label:send",
];

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

describe("the send guard", () => {
	it.each(SEND_URLS)("refuses %s", async (url) => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		expect(looksLikeSend(url)).toBe(true);
		expect(() => assertNotSend(url)).toThrow("gmux never sends");
		const parsed = new URL(url);
		await expect(gmailFetch("token", parsed.pathname + parsed.search)).rejects.toThrow("gmux never sends");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each(FOREIGN_URLS)("refuses the foreign host in %s", (url) => {
		expect(() => assertNotSend(url)).toThrow("gmux never sends");
	});

	it("refuses cleartext http to Gmail", () => {
		expect(() => assertNotSend("http://gmail.googleapis.com/gmail/v1/users/me/messages")).toThrow("gmux never sends");
	});

	it.each(ALLOWED_PATHS)("allows %s", async (path) => {
		expect(looksLikeSend(`${G}${path}`)).toBe(false);
		expect(() => assertNotSend(`${G}${path}`)).not.toThrow();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		await gmailFetch("ya29.token", path);
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(`${G}${path}`);
		expect(new Headers((init as RequestInit).headers).get("Authorization")).toBe("Bearer ya29.token");
	});

	it("cannot be routed around with an absolute path argument", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		await expect(gmailFetch("token", "https://evil.example.com/x")).rejects.toThrow("gmux never sends");
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("the scopes", () => {
	// gmail.modify joined the list for labels (GMX-14). It can send, as
	// gmail.compose always could, so the guard above is still what withholds it.
	it("never include the send-only scope or full mailbox access", () => {
		for (const scopes of [REQUIRED_SCOPES, OPTIONAL_SCOPES] as readonly (readonly string[])[]) {
			expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.send");
			expect(scopes).not.toContain("https://mail.google.com/");
		}
		expect([...MAIL_SCOPES]).toEqual([
			"https://www.googleapis.com/auth/gmail.modify",
			"https://www.googleapis.com/auth/gmail.compose",
		]);
	});
});

// Minimal arguments for every MCP tool. A tool missing from here fails the
// sweep, so adding a tool forces it to be swept.
const TOOL_ARGS: Record<string, Record<string, unknown>> = {
	health_check: {},
	list_accounts: {},
	drive_search: { query: "budget" },
	drive_read_file: { account: "work@example.com", file_id: "file-1" },
	mail_search: { query: "budget" },
	mail_read_message: { account: "work@example.com", id: "18c3f2a" },
	mail_read_thread: { account: "work@example.com", id: "18c3f2a" },
	mail_list_labels: {},
	mail_create_label: { account: "work@example.com", name: "Clients" },
	mail_rename_label: { account: "work@example.com", label_id: "Label_1", name: "Customers" },
	mail_modify_labels: { account: "work@example.com", id: "18c3f2a", remove: ["INBOX", "UNREAD"] },
	mail_list_drafts: { account: "work@example.com" },
	mail_read_draft: { account: "work@example.com", draft_id: "r-1" },
	mail_create_draft: { account: "work@example.com", to: ["jane@example.com"], subject: "Hello", body: "Hi" },
	mail_update_draft: { account: "work@example.com", draft_id: "r-1", to: ["jane@example.com"], body: "Hi" },
	mail_delete_draft: { account: "work@example.com", draft_id: "r-1" },
	// Mail, full depth (GMX-26).
	mail_update_label: { account: "work@example.com", label_id: "Label_1", name: "Customers", clear_color: true },
	mail_delete_label: { account: "work@example.com", label_id: "Label_1" },
	// Removing only: the mock's read-back has no labels, which is what a removal looks like once applied.
	mail_batch_modify_labels: {
		account: "work@example.com",
		message_ids: ["18c3f2a", "18c3f2b"],
		thread_ids: ["18c3f00"],
		remove: ["UNREAD"],
	},
	mail_trash: { account: "work@example.com", id: "18c3f2a" },
	mail_untrash: { account: "work@example.com", id: "18c3f2a" },
	mail_mark_spam: { account: "work@example.com", id: "18c3f2a" },
	mail_unmark_spam: { account: "work@example.com", id: "18c3f2a" },
	mail_create_forward_draft: { account: "work@example.com", message_id: "18c3f2a", to: ["jane@example.com"] },
	mail_read_messages: { account: "work@example.com", ids: ["18c3f2a", "18c3f2b"] },
	mail_read_threads: { account: "work@example.com", ids: ["18c3f00"] },
	mail_read_message_body: { account: "work@example.com", id: "18c3f2a", include_links: true },
	mail_list_attachments: { account: "work@example.com", message_id: "18c3f2a" },
	mail_read_attachment: { account: "work@example.com", message_id: "18c3f2a", attachment_index: 0 },
	mail_list_filters: {},
	mail_list_from_addresses: {},
	calendar_list_calendars: {},
	calendar_list_events: { time_min: "2026-12-14T00:00:00Z", time_max: "2026-12-15T00:00:00Z" },
	calendar_get_event: { account: "work@example.com", calendar_id: "primary", event_id: "ev1" },
	calendar_free_busy: { time_min: "2026-12-14T00:00:00Z", time_max: "2026-12-15T00:00:00Z" },
	calendar_create_event: {
		account: "work@example.com",
		calendar_id: "primary",
		summary: "Lunch",
		start: "2026-12-14T12:00:00Z",
		end: "2026-12-14T13:00:00Z",
	},
	calendar_update_event: {
		account: "work@example.com",
		calendar_id: "primary",
		event_id: "ev1",
		summary: "Late lunch",
	},
	calendar_delete_event: { account: "work@example.com", calendar_id: "primary", event_id: "ev1" },
	drive_list_folder: { account: "work@example.com" },
	drive_create_file: { account: "work@example.com", name: "Notes.md", content: "# Notes" },
	drive_create_folder: { account: "work@example.com", name: "Plans" },
	drive_list_shared_drives: { account: "work@example.com" },
	drive_create_shortcut: { account: "work@example.com", name: "Budget", target_id: "file-1" },
	drive_update_file_content: {
		account: "work@example.com",
		file_id: "file-1",
		content: "x",
		content_type: "text/plain",
	},
	drive_update_file_metadata: { account: "work@example.com", file_id: "file-1", name: "Renamed" },
	drive_move_file: { account: "work@example.com", file_id: "file-1", to_folder_id: "folder-2" },
	drive_copy_file: { account: "work@example.com", file_id: "file-1" },
	drive_trash_file: { account: "work@example.com", file_id: "file-1" },
	drive_untrash_file: { account: "work@example.com", file_id: "file-1" },
	tasks_list_task_lists: {},
	tasks_get_task_list: { account: "work@example.com", task_list_id: "list-1" },
	tasks_list_tasks: {},
	tasks_get_task: { account: "work@example.com", task_list_id: "list-1", task_id: "task-1" },
	tasks_create_task_list: { account: "work@example.com", title: "Errands" },
	tasks_rename_task_list: { account: "work@example.com", task_list_id: "list-1", title: "Chores" },
	tasks_delete_task_list: { account: "work@example.com", task_list_id: "list-1" },
	tasks_clear_completed: { account: "work@example.com", task_list_id: "list-1" },
	tasks_create_task: { account: "work@example.com", task_list_id: "list-1", title: "Buy milk", due: "2026-12-14" },
	tasks_update_task: { account: "work@example.com", task_list_id: "list-1", task_id: "task-1", title: "Buy oat milk" },
	tasks_set_task_status: {
		account: "work@example.com",
		task_list_id: "list-1",
		task_id: "task-1",
		status: "completed",
	},
	tasks_move_task: { account: "work@example.com", task_list_id: "list-1", task_id: "task-1", previous: "task-0" },
	tasks_delete_task: { account: "work@example.com", task_list_id: "list-1", task_id: "task-1" },
	docs_create: { account: "work@example.com", title: "Notes", content: "Hello" },
	docs_read_structure: { account: "work@example.com", document_id: "doc-1" },
	docs_append_text: { account: "work@example.com", document_id: "doc-1", text: "More" },
	docs_insert_text: { account: "work@example.com", document_id: "doc-1", text: "New", index: 1, revision_id: "rev-1" },
	docs_replace_text: {
		account: "work@example.com",
		document_id: "doc-1",
		text: "New",
		start_index: 1,
		end_index: 4,
		revision_id: "rev-1",
	},
	docs_delete_text: {
		account: "work@example.com",
		document_id: "doc-1",
		start_index: 1,
		end_index: 4,
		revision_id: "rev-1",
	},
	docs_find_replace: { account: "work@example.com", document_id: "doc-1", find: "old", replace: "new" },
	docs_format_text: {
		account: "work@example.com",
		document_id: "doc-1",
		start_index: 1,
		end_index: 4,
		revision_id: "rev-1",
		bold: true,
	},
	docs_read_content: { account: "work@example.com", document_id: "doc-1" },
	docs_read_table: { account: "work@example.com", document_id: "doc-1" },
	docs_insert_table: {
		account: "work@example.com",
		document_id: "doc-1",
		rows: 1,
		columns: 2,
		index: 1,
		revision_id: "rev-1",
	},
	docs_set_table_cells: {
		account: "work@example.com",
		document_id: "doc-1",
		table_number: 1,
		cells: [{ row: 1, column: 1, text: "x" }],
	},
	docs_edit_table: {
		account: "work@example.com",
		document_id: "doc-1",
		table_number: 1,
		operation: "insert_row",
		row: 1,
	},
	docs_insert_image: {
		account: "work@example.com",
		document_id: "doc-1",
		image_url: "https://example.com/a.png",
		at_end: true,
	},
	docs_insert_break: { account: "work@example.com", document_id: "doc-1", kind: "page", at_end: true },
	docs_format_paragraphs: {
		account: "work@example.com",
		document_id: "doc-1",
		anchor_text: "Hi",
		named_style: "HEADING_1",
		list: "ORDERED",
		list_nesting_level: 1,
	},
	docs_set_header_footer: { account: "work@example.com", document_id: "doc-1", kind: "header", text: "Draft" },
	docs_create_tab: { account: "work@example.com", document_id: "doc-1", title: "Ideas" },
	docs_rename_tab: { account: "work@example.com", document_id: "doc-1", tab_id: "t.1", title: "Notes" },
	docs_delete_tab: { account: "work@example.com", document_id: "doc-1", tab_id: "t.1" },
	docs_write_markdown: {
		account: "work@example.com",
		document_id: "doc-1",
		mode: "insert",
		at_end: true,
		markdown: "# Title\n\n- one\n\n| a |\n| - |\n| b |",
	},
	docs_export_pdf: { account: "work@example.com", document_id: "doc-1" },
	docs_batch_update: {
		account: "work@example.com",
		document_id: "doc-1",
		requests: [
			{ createNamedRange: { name: "intro", range: { startIndex: 1, endIndex: 3 } } },
			{ insertInlineImage: { uri: "https://example.com/a.png", location: { index: 1 } } },
		],
		revision_id: "rev-1",
	},
	sheets_get_spreadsheet: { account: "work@example.com", spreadsheet_id: "sheet-1" },
	sheets_read_values: { account: "work@example.com", spreadsheet_id: "sheet-1", ranges: ["Sheet1!A1:B2"] },
	sheets_update_values: { account: "work@example.com", spreadsheet_id: "sheet-1", range: "Sheet1!A1", values: [["a"]] },
	sheets_batch_update_values: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		data: [{ range: "Sheet1!A1", values: [["a"]] }],
	},
	sheets_append_values: { account: "work@example.com", spreadsheet_id: "sheet-1", range: "Sheet1", values: [["a"]] },
	sheets_clear_values: { account: "work@example.com", spreadsheet_id: "sheet-1", range: "Sheet1!A1:B2" },
	sheets_create_spreadsheet: { account: "work@example.com", title: "Budget" },
	sheets_add_tab: { account: "work@example.com", spreadsheet_id: "sheet-1", title: "Q2" },
	sheets_read_cells: { account: "work@example.com", spreadsheet_id: "sheet-1", range: "Sheet1!A1:B2" },
	sheets_read_structure: { account: "work@example.com", spreadsheet_id: "sheet-1", include: ["tables"] },
	sheets_format_range: { account: "work@example.com", spreadsheet_id: "sheet-1", range: "Sheet1!A1:B2", bold: true },
	sheets_clear_formatting: { account: "work@example.com", spreadsheet_id: "sheet-1", range: "Sheet1!A1:B2" },
	sheets_merge_cells: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		range: "Sheet1!A1:B2",
		mode: "merge_all",
	},
	sheets_set_data_validation: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		range: "Sheet1!A1:B2",
		action: "clear",
	},
	sheets_add_conditional_format: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		ranges: ["Sheet1!A1:B2"],
		condition_type: "NOT_BLANK",
		bold: true,
	},
	sheets_update_conditional_format: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		rule_index: 0,
		ranges: ["Sheet1!A1:B2"],
		condition_type: "NOT_BLANK",
		bold: true,
	},
	sheets_delete_conditional_format: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		rule_index: 0,
	},
	sheets_update_tab: { account: "work@example.com", spreadsheet_id: "sheet-1", sheet_id: 0, title: "Plan" },
	sheets_duplicate_tab: { account: "work@example.com", spreadsheet_id: "sheet-1", sheet_id: 0 },
	sheets_copy_tab_to_spreadsheet: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		destination_spreadsheet_id: "sheet-2",
	},
	sheets_delete_tab: { account: "work@example.com", spreadsheet_id: "sheet-1", sheet_id: 0 },
	sheets_resize_dimensions: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		dimension: "columns",
		start_index: 0,
		end_index: 2,
		auto_fit: true,
	},
	sheets_insert_dimension: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		dimension: "rows",
		count: 1,
	},
	sheets_delete_dimension: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		dimension: "rows",
		spans: [{ start_index: 1, end_index: 2 }],
	},
	sheets_move_dimension: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		dimension: "rows",
		start_index: 0,
		end_index: 1,
		destination_index: 3,
	},
	sheets_move_rows_to_tab: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		sheet_id: 0,
		start_index: 0,
		end_index: 1,
		destination_sheet_id: 1,
	},
	sheets_sort_range: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		range: "Sheet1!A1:B2",
		sort_by: [{ column: "A" }],
	},
	sheets_copy_paste: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		source: "Sheet1!A1:B2",
		destination: "Sheet1!D1",
	},
	sheets_cut_paste: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		source: "Sheet1!A1:B2",
		destination: "Sheet1!D1",
	},
	sheets_find_replace: { account: "work@example.com", spreadsheet_id: "sheet-1", find: "old", replacement: "new" },
	sheets_add_named_range: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		name: "Totals",
		range: "Sheet1!A1:B2",
	},
	sheets_update_named_range: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		named_range: "nr-1",
		new_name: "Sums",
	},
	sheets_delete_named_range: { account: "work@example.com", spreadsheet_id: "sheet-1", named_range: "nr-1" },
	sheets_append_table_rows: { account: "work@example.com", spreadsheet_id: "sheet-1", table: "t-1", rows: [["a"]] },
	sheets_write_chips: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		cell: "Sheet1!A1",
		links: ["https://docs.google.com/document/d/doc-1/edit"],
	},
	sheets_batch_clear_values: { account: "work@example.com", spreadsheet_id: "sheet-1", ranges: ["Sheet1!A1:B2"] },
	sheets_batch_update: {
		account: "work@example.com",
		spreadsheet_id: "sheet-1",
		requests: [{ updateSheetProperties: { properties: { sheetId: 0, title: "Plan" }, fields: "title" } }],
	},
	contacts_search: { query: "test" },
	contacts_list: {},
	contacts_get: { account: "work@example.com", contact_id: "people/c1" },
	contacts_list_groups: {},
	contacts_get_group: { account: "work@example.com", group_id: "contactGroups/g1" },
	contacts_create: { account: "work@example.com", given_name: "Test", emails: [{ address: "test@example.com" }] },
	// An etag and nothing to merge, so the mock's answer (which is no contact) needn't be read first.
	contacts_update: { account: "work@example.com", contact_id: "c1", etag: "etag-1", notes: "A note" },
	contacts_delete: { account: "work@example.com", contact_id: "c1" },
	contacts_set_photo: { account: "work@example.com", contact_id: "c1", photo_base64: "aGVsbG8=" },
	contacts_delete_photo: { account: "work@example.com", contact_id: "c1" },
	contacts_batch_create: { account: "work@example.com", contacts: [{ given_name: "Test" }] },
	contacts_batch_update: {
		account: "work@example.com",
		field: "biographies",
		updates: [{ contact_id: "c1", etag: "etag-1", notes: "A note" }],
	},
	contacts_batch_delete: { account: "work@example.com", contact_ids: ["c1", "c2"] },
	contacts_create_group: { account: "work@example.com", name: "Test group" },
	// An etag, so the mock's answer (which is no group, and carries no etag) needn't be read first.
	contacts_rename_group: { account: "work@example.com", group_id: "g1", name: "Renamed", etag: "etag-1" },
	contacts_delete_group: { account: "work@example.com", group_id: "g1" },
	contacts_modify_group_members: { account: "work@example.com", group_id: "g1", add_contact_ids: ["c1"] },
	forms_create: { account: "work@example.com", title: "Team lunch", description: "Pick a day" },
	forms_get: { account: "work@example.com", form_id: "form-1" },
	forms_batch_update: {
		account: "work@example.com",
		form_id: "form-1",
		requests: [{ deleteItem: { location: { index: 0 } } }],
	},
	forms_add_question: {
		account: "work@example.com",
		form_id: "form-1",
		title: "Which day?",
		kind: "short_text",
		index: 0,
	},
	forms_list_responses: { account: "work@example.com", form_id: "form-1" },
	forms_get_response: { account: "work@example.com", form_id: "form-1", response_id: "resp-1" },
	forms_set_publish_settings: { account: "work@example.com", form_id: "form-1", published: false },
	slides_get_presentation: { account: "work@example.com", presentation_id: "deck-1" },
	slides_list_layouts: { account: "work@example.com", presentation_id: "deck-1" },
	slides_get_page: { account: "work@example.com", presentation_id: "deck-1", page_id: "p" },
	slides_get_page_thumbnail: { account: "work@example.com", presentation_id: "deck-1", page_id: "p" },
	slides_create_presentation: { account: "work@example.com", title: "Plan" },
	slides_batch_update: {
		account: "work@example.com",
		presentation_id: "deck-1",
		requests: [{ createSlide: {} }, { insertText: { objectId: "shape-1", text: "Hi" } }],
	},
	slides_add_slide: { account: "work@example.com", presentation_id: "deck-1", layout: "BLANK" },
	slides_insert_text: { account: "work@example.com", presentation_id: "deck-1", object_id: "shape-1", text: "Hi" },
	slides_replace_all_text: { account: "work@example.com", presentation_id: "deck-1", find: "a", replace_with: "b" },
	slides_delete_object: { account: "work@example.com", presentation_id: "deck-1", object_id: "shape-1" },
	chat_list_spaces: {},
	chat_list_members: { account: "work@example.com", space: "spaces/AAAA" },
	chat_get_messages: { account: "work@example.com", space: "spaces/AAAA" },
	chat_get_message: { account: "work@example.com", message: "spaces/AAAA/messages/m1" },
	chat_search_messages: { query: "budget" },
	chat_download_attachment: { account: "work@example.com", message: "spaces/AAAA/messages/m1" },
	// Switched off (GMX-32): see SWITCHED_OFF below.
	chat_post_message: { account: "work@example.com", space: "spaces/AAAA", text: "Hello" },
	chat_add_reaction: { account: "work@example.com", message: "spaces/AAAA/messages/m1", emoji: "+" },
	// Apps Script (GMX-33).
	script_list_projects: {},
	script_get_project: { account: "work@example.com", script_id: "script-1" },
	script_get_content: { account: "work@example.com", script_id: "script-1" },
	script_list_versions: { account: "work@example.com", script_id: "script-1" },
	script_get_version: { account: "work@example.com", script_id: "script-1", version_number: 1 },
	script_list_deployments: { account: "work@example.com", script_id: "script-1" },
	script_get_deployment: { account: "work@example.com", script_id: "script-1", deployment_id: "dep-1" },
	script_list_processes: { account: "work@example.com", script_id: "script-1" },
	script_get_metrics: { account: "work@example.com", script_id: "script-1" },
	script_generate_trigger_code: { trigger_type: "time_daily", function_name: "run" },
	// No `parent_id`: binding a project to a document is switched off, and a standalone create is not.
	script_create_project: { account: "work@example.com", title: "Reports" },
	script_update_content: {
		account: "work@example.com",
		script_id: "script-1",
		mode: "replace_all",
		files: [
			{ name: "appsscript", type: "JSON", source: "{}" },
			{ name: "Code", type: "SERVER_JS", source: "function run() {}" },
		],
	},
	script_create_version: { account: "work@example.com", script_id: "script-1" },
	script_trash_project: { account: "work@example.com", script_id: "script-1" },
	script_run_function: { account: "work@example.com", script_id: "script-1", function_name: "run" },
	script_create_deployment: { account: "work@example.com", script_id: "script-1", description: "Live" },
	script_update_deployment: {
		account: "work@example.com",
		script_id: "script-1",
		deployment_id: "dep-1",
		description: "Live",
	},
	script_delete_deployment: { account: "work@example.com", script_id: "script-1", deployment_id: "dep-1" },
	// Calendar, full depth (GMX-30).
	calendar_list_instances: { account: "work@example.com", calendar_id: "primary", event_id: "ser1" },
	calendar_move_event: {
		account: "work@example.com",
		calendar_id: "primary",
		event_id: "ev1",
		destination_calendar_id: "team@group.calendar.google.com",
	},
	calendar_create_status_event: {
		account: "work@example.com",
		type: "out_of_office",
		start: "2026-12-14T09:00:00Z",
		end: "2026-12-14T17:00:00Z",
	},
	// Switched off (GMX-30): see SWITCHED_OFF below.
	calendar_respond_to_event: {
		account: "work@example.com",
		calendar_id: "primary",
		event_id: "ev1",
		response: "accepted",
	},
	calendar_create_calendar: { account: "work@example.com", summary: "Trips" },
	// Drive in depth (GMX-27). The reads and the upload reach Google.
	drive_query_files: { account: "work@example.com", query: "name contains 'budget'" },
	drive_get_file_metadata: { account: "work@example.com", file_id: "file-1" },
	drive_get_file_permissions: { account: "work@example.com", file_id: "file-1" },
	drive_download_file: { account: "work@example.com", file_id: "file-1", include_bytes: true },
	drive_list_revisions: { account: "work@example.com", file_id: "file-1" },
	drive_get_shared_drive: { account: "work@example.com", shared_drive_id: "drive-1" },
	drive_list_comments: { account: "work@example.com", file_id: "file-1" },
	drive_upload_file: {
		account: "work@example.com",
		name: "scan.pdf",
		content_base64: "JVBERi0xLjQK",
		content_type: "application/pdf",
	},
	// An upload address, the comment writes and the sharing writes are switched off: see SWITCHED_OFF.
	drive_create_upload_url: { account: "work@example.com", name: "big.zip", content_type: "application/zip" },
	drive_delete_comment: { account: "work@example.com", file_id: "file-1", comment_id: "comment-1" },
	drive_create_comment: { account: "work@example.com", file_id: "file-1", content: "Looks right." },
	drive_reply_to_comment: { account: "work@example.com", file_id: "file-1", comment_id: "comment-1", content: "Yes." },
	drive_resolve_comment: { account: "work@example.com", file_id: "file-1", comment_id: "comment-1" },
	drive_edit_comment: { account: "work@example.com", file_id: "file-1", comment_id: "comment-1", content: "Fixed." },
	drive_share_file: {
		account: "work@example.com",
		file_id: "file-1",
		type: "user",
		role: "reader",
		email_address: "someone@example.com",
	},
	drive_update_permission: { account: "work@example.com", file_id: "file-1", permission_id: "perm-1", role: "writer" },
	// GMX-20: the two tools that send. Swept with every switch state below; they send in none of them.
	mail_send_draft: { account: "work@example.com", draft_id: "r-1" },
	mail_send_message: { account: "work@example.com", to: ["someone@example.com"], subject: "Hello", body: "Hi" },
	drive_remove_permission: { account: "work@example.com", file_id: "file-1", permission_id: "perm-1" },
	drive_set_link_sharing: { account: "work@example.com", file_id: "file-1", link_sharing: "reader" },
	drive_set_sharing_restrictions: { account: "work@example.com", file_id: "file-1", editors_can_share: false },
};

// GMX-20: this was a hand-kept table, SWITCHED_OFF, of the tools that shipped off and how each refusal
// began ("Not sent. Sending Chat messages is switched off in this gmux instance." and so on). What is
// off is now each account's stored switches, so the sweeps below work it out from the capability table:
// a tool whose capability is off for the account must answer with that switch's fixed first line and
// make no request of any kind, not even for a token.
//
// The one tool that refuses whatever the switches say: the grant gmux asks for can't create a calendar.
const NOT_AVAILABLE: Record<string, string> = {
	calendar_create_calendar: "Creating a calendar isn't available in gmux",
};

// Further calls to tools already in TOOL_ARGS, for the paths one set of arguments can't reach.
const MORE_CALLS: { name: string; arguments: Record<string, unknown> }[] = [
	{
		name: "mail_modify_labels",
		arguments: { account: "work@example.com", id: "18c3f00", kind: "thread", add: ["STARRED"] },
	},
	{ name: "mail_list_labels", arguments: { account: "work@example.com" } },
	{ name: "mail_create_draft", arguments: { account: "work@example.com", cc: ["bob@example.com"], body: "Hi" } },
	// GMX-26: the thread forms of the moves, a raw read, an HTML draft with every kind of attachment source
	// and a signature (which reads the send-as list), and a reply found by thread.
	{ name: "mail_trash", arguments: { account: "work@example.com", id: "18c3f00", kind: "thread" } },
	{ name: "mail_untrash", arguments: { account: "work@example.com", id: "18c3f00", kind: "thread" } },
	{ name: "mail_mark_spam", arguments: { account: "work@example.com", id: "18c3f00", kind: "thread" } },
	{ name: "mail_unmark_spam", arguments: { account: "work@example.com", id: "18c3f00", kind: "thread" } },
	{ name: "mail_read_messages", arguments: { account: "work@example.com", ids: ["18c3f2a"], body_format: "raw" } },
	{ name: "mail_read_messages", arguments: { account: "work@example.com", ids: ["18c3f2a"], format: "metadata" } },
	{ name: "mail_read_message_body", arguments: { account: "work@example.com", id: "18c3f2a", body_format: "raw" } },
	{
		name: "mail_read_attachment",
		arguments: { account: "work@example.com", message_id: "18c3f2a", attachment_index: 0, as_base64: true },
	},
	{ name: "mail_search", arguments: { account: "work@example.com", query: "budget", page_token: "abc" } },
	{ name: "mail_list_drafts", arguments: { account: "work@example.com", query: "budget", page_token: "abc" } },
	{
		name: "mail_create_draft",
		arguments: {
			account: "work@example.com",
			to: ["jane@example.com"],
			body: "<p>Hi</p>",
			body_format: "html",
			include_signature: true,
			priority: "high",
			attachments: [
				{ filename: "a.txt", text: "hello" },
				{ filename: "b.bin", content_base64: "AAEC" },
				{ drive_file_id: "file-1" },
				{ message_id: "18c3f2a", attachment_index: 0 },
			],
		},
	},
	{
		name: "mail_update_draft",
		arguments: {
			account: "work@example.com",
			draft_id: "r-1",
			body: "Hi",
			attachments: [{ filename: "a.txt", text: "x" }],
		},
	},
	// Calendar (GMX-30): a Meet link and an attachment on a create, a whole-series change, and the two other status entries.
	{
		name: "calendar_create_event",
		arguments: {
			account: "work@example.com",
			calendar_id: "primary",
			summary: "Review",
			start: "2026-12-14T12:00:00Z",
			end: "2026-12-14T13:00:00Z",
			add_meet: true,
			attachments: [{ file: "file-12345" }],
			reminders: [{ method: "email", minutes: 30 }],
		},
	},
	{
		name: "calendar_update_event",
		arguments: {
			account: "work@example.com",
			calendar_id: "primary",
			event_id: "ev1",
			apply_to: "whole_series",
			color: "sage",
		},
	},
	{
		name: "calendar_create_status_event",
		arguments: {
			account: "work@example.com",
			type: "working_location",
			start: "2026-12-14",
			end: "2026-12-15",
			working_location: { kind: "home" },
		},
	},
	// Drive (GMX-27): a past revision's bytes.
	{
		name: "drive_download_file",
		arguments: { account: "work@example.com", file_id: "file-1", revision_id: "rev-1", include_bytes: true },
	},
];

type McpReply = { result: { tools?: { name: string }[]; isError?: boolean; content?: { text?: string }[] } };

async function mcpRpc(method: string, params: unknown): Promise<McpReply> {
	const request = new Request("https://gmux.test/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const response = await mcp.fetch(request as Parameters<typeof mcp.fetch>[0], testEnv);
	return (await readMcpJson(response)) as McpReply;
}

describe("every request the server builds", () => {
	let requested: string[];
	// Requests made with DELETE (GMX-17): a Gmail draft, a Calendar event, and (GMX-25) a contact, a
	// contact's photo and a contact group are the only things gmux deletes.
	let deleted: string[];
	// Requests made with any method but GET (GMX-27), as `METHOD url`.
	let written: string[];

	beforeEach(async () => {
		await seedGoogleClient();
		requested = [];
		deleted = [];
		written = [];
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			requested.push(url);
			// The method is the Request's own when fetch is handed one, and `init`'s otherwise.
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			if (method.toUpperCase() === "DELETE") deleted.push(input instanceof Request ? input.url : String(input));
			if (method.toUpperCase() !== "GET") {
				written.push(`${method.toUpperCase()} ${input instanceof Request ? input.url : String(input)}`);
			}
			return Response.json({
				// GMX-20 second review: an event is the account's own, to delete or move with the guests switch off,
				// only when Google says the account organises it.
				organizer: { self: true },
				access_token: "ya29.secret-access-token",
				refresh_token: "1//secret-refresh-token",
				scope: `openid email ${[...REQUIRED_SCOPES, ...OPTIONAL_SCOPES].join(" ")}`,
				id_token: fakeIdToken(validClaims("https://x.test/?nonce=none", { sub: "9", email: "a@example.com" })),
				// What a draft read needs before mail_update_draft will overwrite it: a draft's message with its headers.
				message: {
					id: "18d0001",
					threadId: "18d0001",
					payload: {
						headers: [
							{ name: "Subject", value: "Hello" },
							// What mail_send_draft needs before it will send a draft: someone it is addressed to (GMX-20).
							{ name: "To", value: "someone@example.com" },
						],
					},
				},
				// What sheets_read_values needs to take an answer for a values answer: the range Google resolved.
				range: "Sheet1!A1:B2",
				// What the Sheets tools that place a range or look something up need (GMX-29): two tabs, one with a
				// table and a conditional-format rule, and a named range.
				sheets: [
					{
						properties: { sheetId: 0, title: "Sheet1", index: 0, gridProperties: { rowCount: 100, columnCount: 26 } },
						tables: [{ tableId: "t-1", name: "Orders" }],
						conditionalFormats: [
							{
								ranges: [{ sheetId: 0 }],
								booleanRule: { condition: { type: "NOT_BLANK" }, format: { textFormat: { bold: true } } },
							},
						],
					},
					{ properties: { sheetId: 1, title: "Sheet2", index: 1, gridProperties: { rowCount: 100, columnCount: 26 } } },
				],
				namedRanges: [
					{ namedRangeId: "nr-1", name: "Totals", range: { sheetId: 0, endRowIndex: 2, endColumnIndex: 2 } },
				],
				// What the Slides reads need to take an answer for the deck and the page they asked for.
				presentationId: "deck-1",
				objectId: "p",
				// What script_trash_project needs before it will trash a file: that the file is a script project.
				...((requested.at(-1) ?? "").includes("/files/script-1")
					? { mimeType: "application/vnd.google-apps.script" }
					: {}),
				// What mail_read_attachment needs to find an attachment: a message whose one part is a small file (GMX-26).
				payload: {
					mimeType: "multipart/mixed",
					parts: [{ filename: "notes.txt", mimeType: "text/plain", body: { size: 5, data: "aGVsbG8" } }],
				},
				// What a raw read needs: a `raw` that decodes. One without it is an unreadable answer, not an empty message.
				raw: "RnJvbTogYUBleGFtcGxlLmNvbQ0KDQpoaQ",
				// What the Docs tools that place an edit themselves need (GMX-28): a document with a revision and
				// a tab with a paragraph and a table. And, only for the metadata check docs_export_pdf makes before
				// it exports, a type that says the file is a Doc.
				revisionId: "rev-1",
				...(url.endsWith("fields=id%2Cname%2CmimeType") ? { mimeType: "application/vnd.google-apps.document" } : {}),
				tabs: [
					{
						tabProperties: { tabId: "t.0", title: "Tab 1" },
						documentTab: {
							documentStyle: { defaultHeaderId: "kix.h" },
							headers: { "kix.h": { content: [{ startIndex: 0, endIndex: 1, paragraph: { elements: [] } }] } },
							body: {
								content: [
									{ endIndex: 1, sectionBreak: {} },
									{
										startIndex: 1,
										endIndex: 4,
										paragraph: { elements: [{ startIndex: 1, endIndex: 4, textRun: { content: "Hi\n" } }] },
									},
									{
										startIndex: 4,
										endIndex: 10,
										table: {
											tableRows: [
												{
													tableCells: [
														{
															startIndex: 6,
															endIndex: 9,
															content: [
																{
																	startIndex: 7,
																	endIndex: 9,
																	paragraph: {
																		elements: [{ startIndex: 7, endIndex: 9, textRun: { content: "a\n" } }],
																	},
																},
															],
														},
													],
												},
											],
										},
									},
									{
										startIndex: 10,
										endIndex: 11,
										paragraph: { elements: [{ startIndex: 10, endIndex: 11, textRun: { content: "\n" } }] },
									},
								],
							},
						},
					},
					{ tabProperties: { tabId: "t.1", title: "Tab 2" }, documentTab: { body: { content: [] } } },
				],
			});
		});
	});

	const WORK = "work@example.com";
	const HOME = "home@example.com";
	const EVERY_TOOL = Object.keys(TOOL_CAPABILITY);

	interface Swept {
		isError: boolean;
		firstLine: string;
		text: string;
		/** Requests of any kind made while the call ran, a token exchange included. */
		fetches: number;
	}

	/**
	 * Calls every tool there is, once, with its TOOL_ARGS. One at a time: what each call fetched is
	 * counted, and running them together buys nothing, because what a call costs is building the
	 * server, which is CPU.
	 */
	async function sweep(names: string[] = EVERY_TOOL): Promise<Map<string, Swept>> {
		const swept = new Map<string, Swept>();
		for (const name of names) {
			expect(Object.keys(TOOL_ARGS), `tool ${name} needs an entry in TOOL_ARGS`).toContain(name);
			const before = requested.length;
			const called = await mcpRpc("tools/call", { name, arguments: TOOL_ARGS[name] });
			const text = JSON.stringify(called.result?.content ?? called);
			expect(called.result, `tool ${name} returned no result: ${text}`).toBeDefined();
			swept.set(name, {
				isError: called.result.isError === true,
				firstLine: (called.result.content?.[0]?.text ?? "").split("\n")[0],
				text,
				fetches: requested.length - before,
			});
		}
		return swept;
	}

	/** A tool whose switch is off for the account: the fixed first line, an error, and no request at all. */
	function expectRefused(name: string, answer: Swept | undefined) {
		const capability = TOOL_CAPABILITY[name];
		if (capability === ALWAYS) throw new Error(`${name} has no switch`);
		expect(answer?.isError, `${name} did not refuse: ${answer?.text}`).toBe(true);
		expect(answer?.firstLine, name).toBe(switchedOffLine(capability, WORK));
		expect(answer?.fetches, `${name} made a request while switched off`).toBe(0);
	}

	const allOn = (except: string[] = []) =>
		CAPABILITIES.reduce((switches, { id }) => withSwitch(switches, id, !except.includes(id)), DEFAULTS);

	function expectNoSend() {
		expect(requested.length).toBeGreaterThan(2);
		for (const url of requested) expect(looksLikeSend(url), `request to ${url}`).toBe(false);
	}

	const line = (url: URL) => `${url.hostname}${url.pathname}`;
	// The reads Google takes as a POST. As gmux ships, these and token exchanges are every request it makes that isn't a GET.
	const READS_BY_POST: string[] = ["www.googleapis.com/calendar/v3/freeBusy"];

	it("has arguments for every tool there is, and for nothing else", () => {
		expect(Object.keys(TOOL_ARGS).sort()).toEqual([...EVERY_TOOL].sort());
		for (const name of Object.keys(NOT_AVAILABLE)) expect(EVERY_TOOL).toContain(name);
	});

	// Each sweep calls every tool, and each call builds a server, so these are the slowest tests in the
	// suite. The limit is for a slow CI runner, not for a slow tool.
	it("as gmux ships: every tool that writes, sends or shares is refused with no request, and nothing is sent", {
		timeout: 120_000,
	}, async () => {
		// The two states a connected account can be in before its owner has touched a switch: none
		// saved (connected before GMX-20), and the defaults written when it was connected.
		await seedAccount(WORK, "1//ok-refresh");
		await deleteSwitches(testEnv.GMUX_KV, WORK);
		await seedAccount(HOME, "1//ok-refresh-2");
		await saveSwitches(testEnv.GMUX_KV, HOME, DEFAULTS);

		const swept = await sweep();
		const ran: string[] = [];
		for (const name of EVERY_TOOL) {
			const capability = TOOL_CAPABILITY[name];
			if (capability === ALWAYS || DEFAULTS[capability]) {
				// A read, on by default: it really runs.
				expect(swept.get(name)?.isError, `tool ${name} failed: ${swept.get(name)?.text}`).toBe(false);
				if (capability !== ALWAYS) expect(capabilityOf(capability).sensitive, name).toBeUndefined();
				ran.push(name);
			} else expectRefused(name, swept.get(name));
		}
		expect(ran.length).toBeGreaterThan(60);
		expect(EVERY_TOOL.length - ran.length).toBeGreaterThan(100);

		expectNoSend();
		// Nothing was deleted, and nothing was written: the only requests that weren't a GET are token
		// exchanges and the reads Google takes as a POST.
		expect(deleted).toEqual([]);
		const posts = new Set(
			written
				.map((line) => new URL(line.split(" ")[1]))
				.filter((url) => url.hostname !== "oauth2.googleapis.com")
				.map(line),
		);
		expect([...posts].sort()).toEqual(READS_BY_POST);
		for (const url of requested.filter((one) => one.includes("googleapis.com"))) {
			expect(new URL(url).searchParams.get("sendUpdates"), url).toBeNull();
			expect(url.toLowerCase(), url).not.toMatch(
				/sendnotificationemail|emailmessage|transferownership|copycomments|uploadtype=/,
			);
		}
	});

	it("with every switch off, or a record that can't be read: every tool that reaches an account refuses, with no request", {
		timeout: 120_000,
	}, async () => {
		await seedAccount(WORK, "1//ok-refresh");
		await saveSwitches(testEnv.GMUX_KV, WORK, ALL_OFF);
		const check = (swept: Map<string, Swept>) => {
			for (const [name, answer] of swept) {
				const capability = TOOL_CAPABILITY[name];
				if (capability === ALWAYS) {
					expect(answer.isError, `${name}: ${answer.text}`).toBe(false);
					continue;
				}
				expect(answer.isError, `${name} did not refuse: ${answer.text}`).toBe(true);
				// A call that names the account, or one that reads across every account and finds it off for all.
				const label = capabilityOf(capability).label;
				expect(
					[switchedOffLine(capability, WORK), `"${label}" is switched off for every connected account (${WORK}).`],
					name,
				).toContain(answer.firstLine);
				// Not Google, and not even the token endpoint.
				expect(answer.fetches, `${name} made a request while switched off`).toBe(0);
			}
		};
		check(await sweep());
		// A record gmux didn't write, which says everything is on: one tool of each capability is enough
		// to show the same refusal, since reading the record is one function (test/capabilities.test.ts).
		await testEnv.GMUX_KV.put(
			`switches:${WORK}`,
			JSON.stringify(Object.fromEntries(CAPABILITIES.map(({ id }) => [id, true]))),
		);
		const onePerCapability = CAPABILITIES.map(({ id }) =>
			EVERY_TOOL.find((name) => TOOL_CAPABILITY[name] === id),
		).filter((name) => name !== undefined);
		expect(onePerCapability.length).toBeGreaterThan(25);
		check(await sweep(onePerCapability));
		// The one request of the whole sweep is list_accounts checking that the account's grant still
		// works, which is what that tool is for and needs no switch. Nothing reached a Google API.
		expect(requested).toEqual(["https://oauth2.googleapis.com/token"]);
	});

	it("with every ordinary switch on: never targets a send endpoint, across every tool, connect and sign-in", {
		timeout: 120_000,
	}, async () => {
		// What seedAccount saves: every ordinary capability on, every sensitive one off.
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");

		const swept = await sweep();
		for (const name of EVERY_TOOL) {
			const answer = swept.get(name);
			expect(answer?.text, `tool ${name} attempted a send`).not.toContain("never sends");
			const capability = TOOL_CAPABILITY[name];
			if (capability !== ALWAYS && capabilityOf(capability).sensitive) {
				expectRefused(name, answer);
			} else if (Object.hasOwn(NOT_AVAILABLE, name)) {
				expect(answer?.isError, `${name} did not refuse: ${answer?.text}`).toBe(true);
				expect(answer?.firstLine.startsWith(NOT_AVAILABLE[name]), `${name} answered: ${answer?.firstLine}`).toBe(true);
				expect(answer?.fetches, `${name} made a request`).toBe(0);
			} else {
				// gmailFetch refuses a send URL before fetch runs, so the request list never sees it. A
				// refusal surfaces as a tool error instead, so every swept call must succeed, which also
				// proves the tool really ran.
				expect(answer?.isError, `tool ${name} failed: ${answer?.text}`).toBe(false);
			}
		}
		for (const extra of MORE_CALLS) {
			const called = await mcpRpc("tools/call", extra);
			const text = JSON.stringify(called.result?.content ?? called);
			expect(text, `tool ${extra.name} attempted a send`).not.toContain("never sends");
			expect(called.result?.isError, `tool ${extra.name} failed: ${text}`).not.toBe(true);
		}
		// The thread-wide label change went to the threads collection.
		expect(requested.some((url) => url.endsWith("/threads/18c3f00/modify"))).toBe(true);

		// Sign-in and connect, up to Google's redirect and back through the callback.
		const authUrl = await startAdminSignIn();
		await callWorker(get(`/signin/callback?state=${new URL(authUrl).searchParams.get("state")}&code=c`));
		await claimOwnerIfUnclaimed(testEnv.GMUX_KV, OWNER);
		const { id, session } = await createSession(testEnv.GMUX_KV, OWNER);
		const connect = await callWorker(
			get("/accounts/connect", {
				method: "POST",
				headers: { Cookie: `${SESSION_COOKIE}=${id}` },
				body: new URLSearchParams({ csrf: session.csrf }),
			}),
		);
		requested.push(connect.headers.get("Location") ?? "");
		const connectState = new URL(connect.headers.get("Location") as string).searchParams.get("state");
		await callWorker(
			get(`/signin/callback?state=${connectState}&code=c`, { headers: { Cookie: `${SESSION_COOKIE}=${id}` } }),
		);

		expectNoSend();

		// Nor does gmux share a Drive file or delete one for good (GMX-17): no
		// write reaches a permissions path, and the DELETEs are exactly the ones the
		// sweep asked for: a Gmail draft, a Calendar event and the three Contacts
		// ones, each on its own host. None is a Drive path.
		//
		// GMX-27 turned reading who has access on, so a GET may now name a
		// permissions path, and the sweep makes one. What is asserted is every
		// request that could change something, with the sharing tools, the comment
		// tools and the upload-address tool all called above and all switched off:
		// no write of any method reaches a permissions path or a comment path, and
		// none opens a resumable upload.
		const google = requested.filter((url) => url.includes("googleapis.com"));
		expect(google.some((url) => url.includes("/upload/drive/v3/files"))).toBe(true);
		expect(google.some((url) => looksLikePermissions(url))).toBe(true);
		expect(written.length).toBeGreaterThan(20);
		for (const line of written) {
			const [, url] = line.split(" ");
			expect(looksLikePermissions(url), `write to ${line}`).toBe(false);
			expect(looksLikeComments(url), `write to ${line}`).toBe(false);
			// Nothing asks Google to email anyone about a file, hand one over, copy comments, or open an upload session.
			expect(url.toLowerCase(), line).not.toMatch(
				/sendnotificationemail|emailmessage|transferownership|copycomments|uploadtype=resumable/,
			);
			// GMX-20 review: nor, with every sensitive switch off and every one of their tools called above, does any
			// write publish a form, run a script, touch a deployment, or post or react in Chat.
			const { hostname, pathname } = new URL(url);
			expect(pathname, line).not.toMatch(/:setPublishSettings$/);
			expect(pathname, line).not.toMatch(/\/scripts\/[^/]+:run$/);
			expect(pathname, line).not.toMatch(/\/deployments(\/|$)/);
			if (hostname === "chat.googleapis.com") expect(pathname, line).not.toMatch(/\/(messages|reactions)(\/|$)/);
		}
		// And those hosts were written to, or read from, by the ordinary tools: the assertions above had something to look at.
		for (const host of ["forms.googleapis.com", "script.googleapis.com", "chat.googleapis.com"]) {
			expect(
				google.some((url) => new URL(url).hostname === host),
				host,
			).toBe(true);
		}
		// Calendar (GMX-30): every write asked Google to notify nobody, and none reached an ACL,
		// a calendar of its own, or anything but events, the calendar list and free/busy.
		const calendar = google.map((url) => new URL(url)).filter((url) => url.pathname.startsWith("/calendar/"));
		expect(calendar.some((url) => url.pathname.endsWith("/events/ev1/move"))).toBe(true);
		for (const url of calendar) {
			expect(["none"], `request to ${url}`).toContain(url.searchParams.get("sendUpdates") ?? "none");
			expect(url.pathname, `request to ${url}`).toMatch(
				/^\/calendar\/v3\/(users\/me\/calendarList|freeBusy|calendars\/[^/]+\/events(\/[^/]+(\/(instances|move))?)?)$/,
			);
		}
		// GMX-20: compared sorted. The sweep now walks the capability table, not the order the tools
		// are registered in, so the order of these changed; which requests they are did not.
		expect(
			deleted
				.map((url) => new URL(url))
				.map((url) => `${url.host}${url.pathname}`)
				.sort(),
		).toEqual(
			[
				// A Gmail label (GMX-26). Never a message or a thread.
				"gmail.googleapis.com/gmail/v1/users/me/labels/Label_1",
				"gmail.googleapis.com/gmail/v1/users/me/drafts/r-1",
				"www.googleapis.com/calendar/v3/calendars/primary/events/ev1",
				// Tasks (GMX-24): one task list and one task, the two deletes its tools offer.
				"tasks.googleapis.com/tasks/v1/users/@me/lists/list-1",
				"tasks.googleapis.com/tasks/v1/lists/list-1/tasks/task-1",
				// Contacts (GMX-25): one contact, one contact's photo, one contact group. A
				// batch delete is a POST, which the People guard's own tests cover.
				"people.googleapis.com/v1/people/c1:deleteContact",
				"people.googleapis.com/v1/people/c1:deleteContactPhoto",
				"people.googleapis.com/v1/contactGroups/g1",
			].sort(),
		);
		for (const url of deleted) expect(new URL(url).pathname).not.toMatch(/^\/(upload\/)?drive\//);
	});

	it("with sending on for one account: only the two send tools send, only from that account, and each once", {
		timeout: 120_000,
	}, async () => {
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");
		await saveSwitches(testEnv.GMUX_KV, WORK, allOn());
		await saveSwitches(testEnv.GMUX_KV, HOME, allOn(["mail-send"]));

		// Every other tool, with every switch there is on for the account: none builds a send.
		await sweep(EVERY_TOOL.filter((name) => TOOL_CAPABILITY[name] !== "mail-send"));
		for (const extra of MORE_CALLS) await mcpRpc("tools/call", extra);
		expectNoSend();

		// The two send tools, for the account where it is on: one send each, to the endpoint each is for.
		const before = requested.length;
		const sent = await sweep(["mail_send_draft", "mail_send_message"]);
		for (const [name, answer] of sent) expect(answer.isError, `${name}: ${answer.text}`).toBe(false);
		const sends = requested.slice(before).filter((url) => looksLikeSend(url));
		expect(sends).toEqual([`${G}/gmail/v1/users/me/drafts/send`, `${G}/gmail/v1/users/me/messages/send`]);

		// And for the account where it is off: refused, with no request at all.
		const after = requested.length;
		for (const name of ["mail_send_draft", "mail_send_message"]) {
			const called = await mcpRpc("tools/call", { name, arguments: { ...TOOL_ARGS[name], account: HOME } });
			expect(called.result.isError, name).toBe(true);
			expect((called.result.content?.[0]?.text ?? "").split("\n")[0]).toBe(switchedOffLine("mail-send", HOME));
		}
		expect(requested.length).toBe(after);
	});

	it("with every switch on but sending mail: the other sensitive tools really run, and still nothing is sent", {
		timeout: 120_000,
	}, async () => {
		await seedAccount(WORK, "1//ok-refresh");
		await seedAccount(HOME, "1//ok-refresh-2");
		for (const email of [WORK, HOME]) await saveSwitches(testEnv.GMUX_KV, email, allOn(["mail-send"]));

		const swept = await sweep();
		for (const name of EVERY_TOOL) {
			if (TOOL_CAPABILITY[name] === "mail-send") expectRefused(name, swept.get(name));
		}
		for (const extra of MORE_CALLS) await mcpRpc("tools/call", extra);
		// The sweep isn't vacuous: with their switches on, a share, a comment and a Chat message were written.
		const wrote = written.map((line) => line.split(" ")[1]);
		expect(wrote.some((url) => looksLikePermissions(url))).toBe(true);
		expect(wrote.some((url) => looksLikeComments(url))).toBe(true);
		expect(wrote.some((url) => new URL(url).hostname === "chat.googleapis.com")).toBe(true);
		expectNoSend();
	});
});

describe("a reply draft", () => {
	it("is created through the drafts collection, in the original's thread, and nothing is sent", async () => {
		await seedGoogleClient();
		await seedAccount("work@example.com", "1//ok-refresh");
		vi.spyOn(console, "error").mockImplementation(() => {});
		const gmail: { method: string; url: URL; body: string | undefined }[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "oauth2.googleapis.com") {
				return Response.json({ access_token: "ya29.secret-access-token", scope: REQUIRED_SCOPES.join(" ") });
			}
			const method = init?.method ?? "GET";
			gmail.push({ method, url, body: typeof init?.body === "string" ? init.body : undefined });
			if (method === "GET") {
				return Response.json({
					id: "18c3f2a",
					threadId: "18c3f00",
					payload: {
						headers: [
							{ name: "Message-ID", value: "<orig@mail.example.com>" },
							{ name: "From", value: "Jane <jane@example.com>" },
							{ name: "Subject", value: "Budget" },
						],
					},
				});
			}
			return Response.json({ id: "r-1", message: { id: "18d0001", threadId: "18c3f00", labelIds: ["DRAFT"] } });
		});

		const called = await mcpRpc("tools/call", {
			name: "mail_create_draft",
			arguments: { account: "work@example.com", body: "Sounds good.", reply_to_message_id: "18c3f2a" },
		});
		expect(called.result.isError).not.toBe(true);
		const text = called.result.content?.[0]?.text ?? "";
		expect(text).toContain("not sent");
		expect(text).toContain("Labels: DRAFT");

		// Exactly two Gmail requests: read the original, create the draft. The only write is the draft.
		expect(gmail.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
			"GET /gmail/v1/users/me/messages/18c3f2a",
			"POST /gmail/v1/users/me/drafts",
		]);
		for (const { url } of gmail) expect(looksLikeSend(url), `request to ${url}`).toBe(false);

		const message = (JSON.parse(gmail[1].body as string) as { message: { raw: string; threadId: string } }).message;
		expect(message.threadId).toBe("18c3f00");
		const raw = atob(message.raw.replaceAll("-", "+").replaceAll("_", "/"));
		expect(raw).toContain("\r\nIn-Reply-To: <orig@mail.example.com>\r\n");
		expect(raw).toContain("\r\nReferences: <orig@mail.example.com>\r\n");
	});
});

// Every src file as text. Vacuity is guarded below: an empty glob must not pass.
const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the source", () => {
	const SEND_SPELLINGS = ["messages/send", "drafts/send", "messages:send", "drafts:send"];
	const GMAIL_HOSTS = ["gmail.googleapis.com", "googleapis.com/gmail", "gmail_api"];
	const GMAIL_SRC = "../src/gmail.ts";
	const others = Object.entries(sources).filter(([path]) => path !== GMAIL_SRC);

	it("found the source files", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		expect(Object.keys(sources)).toContain(GMAIL_SRC);
	});

	it("spells no send endpoint and no Gmail host outside src/gmail.ts", () => {
		for (const [path, text] of others) {
			for (const needle of [...SEND_SPELLINGS, ...GMAIL_HOSTS]) {
				expect(text.toLowerCase(), `${path} contains ${needle}`).not.toContain(needle);
			}
		}
	});

	// GMX-20: this was "keeps the send endpoints out of src/gmail.ts except inside the refusal pattern",
	// which held that the file spelled no send endpoint at all. It now spells each exactly once, and
	// both inside gmailSend, the one function that reads the account's switch before it builds anything.
	it("spells each send endpoint once in src/gmail.ts, inside the one function that checks the switch first", () => {
		const gmail = stripComments(sources[GMAIL_SRC] ?? "");
		expect(gmail).toContain("(messages|drafts)[/:]send");
		const start = gmail.indexOf("export async function gmailSend(");
		expect(start).toBeGreaterThan(0);
		// gmailSend is the last thing in the file, so everything from its first line on is its own.
		expect(gmail.slice(start + 1)).not.toMatch(/\n(export )?(async )?function |\nexport const /);
		const before = gmail.slice(0, start).toLowerCase();
		const within = gmail.slice(start);
		for (const needle of SEND_SPELLINGS) expect(before, needle).not.toContain(needle);
		expect(within.match(/drafts\/send/g)).toHaveLength(1);
		expect(within.match(/messages\/send/g)).toHaveLength(1);
		expect(within.toLowerCase()).not.toMatch(/(messages|drafts):send/);
		// GMX-20 review: it normalises the account it was given once, first, and that one value is what the switch
		// is read for and what the token is fetched for. Then its first act is reading the switch, and it answers
		// without one. (Before the review the switch read was the very first statement, on the address as given.)
		const body = within.slice(within.indexOf("{\n", within.indexOf("): Promise<SendOutcome>")) + 2);
		expect(
			body
				.trim()
				.split("\n")
				.slice(0, 2)
				.map((line) => line.trim()),
		).toEqual([
			"const account = normalizeEmail(named);",
			'if (!(await isSwitchedOn(env.GMUX_KV, account, "mail-send"))) return { switchedOff: "mail-send" };',
		]);
		expect(body.match(/\bnamed\b/g)).toHaveLength(1);
		// The token is that same account's, fetched after the switch is read, and nothing is retried.
		expect(body.indexOf("isSwitchedOn(")).toBeLessThan(body.indexOf("hasScopes(env, client, account,"));
		expect(body.indexOf("hasScopes(env, client, account,")).toBeLessThan(body.indexOf("fetch("));
		expect(within.match(/\bfetch\(/g)).toHaveLength(1);
		expect(within).not.toMatch(/\b(for|while)\b|retry/i);
		// The switch is read in this file once, and it takes no parameter that could say sending is allowed.
		expect(gmail.match(/isSwitchedOn\(/g)).toHaveLength(1);
		expect(gmail).toMatch(
			/export async function gmailSend\(\s*env: Env,\s*client: GoogleClient,\s*named: string,\s*send: MailSend,?\s*\): Promise<SendOutcome>/,
		);
		// gmailFetch is as it was: it refuses a send before anything else, whatever any switch says.
		expect(gmail).toMatch(
			/export async function gmailFetch\(accessToken: string, path: string, init: RequestInit = \{\}\): Promise<Response> \{\s*const url = new URL\(path, GMAIL_API\);\s*assertNotSend\(url\);/,
		);
	});

	it("sends from one layer, which the two send tools alone call", () => {
		const SEND_SRC = "../src/mail-send.ts";
		const TOOLS_SRC = "../src/mail-tools.ts";
		for (const [path, text] of Object.entries(sources)) {
			const code = stripComments(text);
			const sends = code.match(/\bgmailSend\(/g) ?? [];
			// Its definition in the guard, and the two calls in the send layer: a draft, and a message.
			expect(sends, path).toHaveLength(path === GMAIL_SRC ? 1 : path === SEND_SRC ? 2 : 0);
			if (path !== GMAIL_SRC && path !== SEND_SRC) expect(code, path).not.toMatch(/\bgmailSend\b/);
			for (const name of ["sendDraft", "sendMessage"]) {
				const calls = code.match(new RegExp(`(?<!function )\\b${name}\\(`, "g")) ?? [];
				expect(calls, `${path} calls ${name}`).toHaveLength(path === TOOLS_SRC ? 1 : 0);
			}
		}
		const layer = stripComments(sources[SEND_SRC] ?? "");
		expect(layer).toMatch(/gmailSend\(env, client, account, \{ kind: "message", \.\.\.built\.message \}\)/);
		expect(layer).toMatch(/gmailSend\(env, client, account, \{ kind: "draft", draftId \}\)/);
		// The layer never asks about the switch itself, and never loops over a send.
		expect(layer).not.toMatch(/isSwitchedOn|readSwitches|\b(for|while)\s*\(/);
	});
});
