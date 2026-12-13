/// <reference types="vite/client" />
// gmux never sends mail (AGENTS.md, GMX-4). The OAuth grant can send, so these
// tests are what hold the line: the guard refuses send URLs, no request the
// server builds targets one, and no source file outside src/gmail.ts talks to
// Gmail or spells a send endpoint.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_SCOPES, OPTIONAL_SCOPES, REQUIRED_SCOPES } from "../src/accounts.js";
import { looksLikePermissions } from "../src/drive.js";
import { CHAT_SCOPES, MAIL_SCOPES, REQUIRED_SCOPES } from "../src/accounts.js";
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
	// Drive in depth (GMX-27). The reads, the uploads and deleting one's own comment reach Google.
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
	drive_remove_permission: { account: "work@example.com", file_id: "file-1", permission_id: "perm-1" },
	drive_set_link_sharing: { account: "work@example.com", file_id: "file-1", link_sharing: "reader" },
	drive_set_sharing_restrictions: { account: "work@example.com", file_id: "file-1", editors_can_share: false },
};

// Tools that ship switched off, each with how the first line of its answer must begin. A swept call
// of one must be an error that begins so, and must make no request of any kind, not even for a
// token. Every other tool's swept call must succeed. Append a tool here when it ships off.
const SWITCHED_OFF: Record<string, string> = {
	chat_post_message: "Not sent. Sending Chat messages is switched off in this gmux instance.",
	chat_add_reaction: "Not added. Sending Chat messages is switched off in this gmux instance",
	// Apps Script (GMX-33): running a function, writing a deployment, and editing code.
	script_run_function: "Not run.",
	script_create_deployment: "Not deployed.",
	script_update_deployment: "Not changed.",
	script_delete_deployment: "Not changed.",
	script_update_content: "Not changed.",
	calendar_respond_to_event: "Answering an invitation is switched off in this gmux",
	calendar_create_calendar: "Creating a calendar is switched off in this gmux",
	// Drive in depth (GMX-27): writing a comment, and changing who a file is shared with.
	drive_create_comment: "Writing comments is switched off in gmux",
	drive_reply_to_comment: "Writing comments is switched off in gmux",
	drive_resolve_comment: "Writing comments is switched off in gmux",
	drive_edit_comment: "Writing comments is switched off in gmux",
	drive_share_file: "Changing who a Drive file is shared with is switched off in gmux.",
	drive_update_permission: "Changing who a Drive file is shared with is switched off in gmux.",
	drive_remove_permission: "Changing who a Drive file is shared with is switched off in gmux.",
	drive_set_link_sharing: "Changing who a Drive file is shared with is switched off in gmux.",
	drive_set_sharing_restrictions: "Changing who a Drive file is shared with is switched off in gmux.",
	// Drive in depth (GMX-27): an upload address, writing or deleting a comment, and changing who a
	// file is shared with.
	drive_create_upload_url:
		"Not created. Handing out a Drive upload address is switched off in this gmux instance: the address works for anyone who holds it.",
	drive_create_comment: "Not changed. Writing Drive comments is switched off in this gmux instance",
	drive_reply_to_comment: "Not changed. Writing Drive comments is switched off in this gmux instance",
	drive_resolve_comment: "Not changed. Writing Drive comments is switched off in this gmux instance",
	drive_edit_comment: "Not changed. Writing Drive comments is switched off in this gmux instance",
	drive_delete_comment: "Not changed. Writing Drive comments is switched off in this gmux instance",
	drive_share_file: "Not changed. Changing who a Drive file is shared with is switched off in this gmux instance.",
	drive_update_permission:
		"Not changed. Changing who a Drive file is shared with is switched off in this gmux instance.",
	drive_remove_permission:
		"Not changed. Changing who a Drive file is shared with is switched off in this gmux instance.",
	drive_set_link_sharing:
		"Not changed. Changing who a Drive file is shared with is switched off in this gmux instance.",
	drive_set_sharing_restrictions:
		"Not changed. Changing who a Drive file is shared with is switched off in this gmux instance.",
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
	// Drive (GMX-27): a past revision's bytes, and an upload session that replaces a file's content.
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
			return Response.json({
				access_token: "ya29.secret-access-token",
				refresh_token: "1//secret-refresh-token",
				scope: `openid email ${[...REQUIRED_SCOPES, ...OPTIONAL_SCOPES].join(" ")}`,
				id_token: fakeIdToken(validClaims("https://x.test/?nonce=none", { sub: "9", email: "a@example.com" })),
				// What a draft read needs before mail_update_draft will overwrite it: a draft's message with its headers.
				message: { id: "18d0001", threadId: "18d0001", payload: { headers: [{ name: "Subject", value: "Hello" }] } },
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
			if (method.toUpperCase() !== "GET") {
				written.push(`${method.toUpperCase()} ${input instanceof Request ? input.url : String(input)}`);
			}
			return Response.json({
				access_token: "ya29.secret-access-token",
				refresh_token: "1//secret-refresh-token",
				scope: `openid email ${[...REQUIRED_SCOPES, ...CHAT_SCOPES].join(" ")}`,
				id_token: fakeIdToken(validClaims("https://x.test/?nonce=none", { sub: "9", email: "a@example.com" })),
				// What a draft read needs before mail_update_draft will overwrite it: a draft's message with its headers.
				message: { id: "18d0001", threadId: "18d0001", payload: { headers: [{ name: "Subject", value: "Hello" }] } },
				// What sheets_read_values needs to take an answer for a values answer: the range Google resolved.
				range: "Sheet1!A1:B2",
				// What the Slides reads need to take an answer for the deck and the page they asked for.
				presentationId: "deck-1",
				objectId: "p",
				// What script_trash_project needs before it will trash a file: that the file is a script project.
				...((requested.at(-1) ?? "").includes("/files/script-1")
					? { mimeType: "application/vnd.google-apps.script" }
					: {}),
			});
		});
	});

	// One test calls every tool, so it is the slowest in the suite: on a loaded machine it has
	// passed 5 s (GMX-30). The explicit limit is for that, not for a slow tool.
	it("never targets a send endpoint, across every tool, connect and sign-in", { timeout: 30_000 }, async () => {
		await seedAccount("work@example.com", "1//ok-refresh");
		await seedAccount("home@example.com", "1//ok-refresh-2");

		const listed = (await mcpRpc("tools/list", {})).result.tools ?? [];
		expect(listed.length).toBeGreaterThan(0);
		for (const tool of listed) {
			expect(Object.keys(TOOL_ARGS), `tool ${tool.name} needs an entry in TOOL_ARGS`).toContain(tool.name);
			// gmailFetch refuses a send URL before fetch runs, so the request list
			// never sees it. A refusal surfaces as a tool error instead, so every
			// swept call must succeed, which also proves the tool really ran.
			const fetchesBefore = requested.length;
			const called = await mcpRpc("tools/call", { name: tool.name, arguments: TOOL_ARGS[tool.name] });
			const text = JSON.stringify(called.result?.content ?? called);
			expect(text, `tool ${tool.name} attempted a send`).not.toContain("never sends");
			expect(called.result, `tool ${tool.name} returned no result: ${text}`).toBeDefined();
			if (Object.hasOwn(SWITCHED_OFF, tool.name)) {
				expect(called.result.isError, `switched-off tool ${tool.name} did not refuse: ${text}`).toBe(true);
				const firstLine = (called.result.content?.[0]?.text ?? "").split("\n")[0];
				expect(firstLine.startsWith(SWITCHED_OFF[tool.name]), `tool ${tool.name} answered: ${firstLine}`).toBe(true);
				expect(requested.length - fetchesBefore, `switched-off tool ${tool.name} made a request`).toBe(0);
				continue;
			}
			expect(called.result.isError, `tool ${tool.name} failed: ${text}`).not.toBe(true);
		}
		for (const name of Object.keys(SWITCHED_OFF)) {
			expect(
				listed.map((tool) => tool.name),
				`SWITCHED_OFF names ${name}, which is not a tool`,
			).toContain(name);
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

		expect(requested.length).toBeGreaterThan(2);
		for (const url of requested) {
			expect(looksLikeSend(url), `request to ${url}`).toBe(false);
		}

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
		for (const url of google) expect(looksLikePermissions(url), `request to ${url}`).toBe(false);
		// Calendar (GMX-30): every write asked Google to notify nobody, and none reached an ACL,
		// a calendar of its own, or anything but events, the calendar list and free/busy.
		const calendar = google.map((url) => new URL(url)).filter((url) => url.pathname.startsWith("/calendar/"));
		expect(calendar.some((url) => url.pathname.endsWith("/events/ev1/move"))).toBe(true);
		for (const url of calendar) {
			expect(["none"], `request to ${url}`).toContain(url.searchParams.get("sendUpdates") ?? "none");
			expect(url.pathname, `request to ${url}`).toMatch(
				/^\/calendar\/v3\/(users\/me\/calendarList|freeBusy|calendars\/[^/]+\/events(\/[^/]+(\/(instances|move))?)?)$/,
			);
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
		}
		expect(deleted.map((url) => new URL(url)).map((url) => `${url.host}${url.pathname}`)).toEqual([
			// A Gmail label (GMX-26), which is registered ahead of the draft delete. Never a message or a thread.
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
		]);
		for (const url of deleted) expect(new URL(url).pathname).not.toMatch(/^\/(upload\/)?drive\//);
		// Well over a hundred tool calls in one test: more than the default five seconds on a busy machine.
	}, 30_000);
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

	it("keeps the send endpoints out of src/gmail.ts except inside the refusal pattern", () => {
		const gmail = sources[GMAIL_SRC] ?? "";
		for (const needle of SEND_SPELLINGS) expect(gmail.toLowerCase()).not.toContain(needle);
		expect(gmail).toContain("(messages|drafts)[/:]send");
	});
});
