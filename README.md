# gmux

A self-hosted MCP server that lets an AI assistant like Claude read across
several Google accounts at once. It runs as your own Cloudflare Worker, and
your Google tokens never pass through anyone else's servers.

> **Status: early.** The Worker deploys, boots and walks you through setup
> in the browser: your Google OAuth client, then claiming the instance. Its
> `/mcp` route is locked to your connector. You can connect several Google
> accounts, and the MCP tools reach across them: they read every account at
> once, and write to the one you name. The tool list under [Routes](#routes)
> is what exists today. Connecting an account already asks for every
> permission the planned tools need, so an account reconnects once. What
> gmux may do is set per account, on the dashboard's [Switches](#switches)
> page: reading is on, and everything that writes ships switched off.
> Sending mail, sharing a Drive file, inviting guests, posting to Chat and
> running a script are switches too, each turned on by itself after a page
> that says what it allows. gmux can't send mail from an account unless you
> have switched that on for that account. It can't delete a file for good.
>
> **Upgrading from a version without switches?** Every connected account
> starts on the same defaults, so each tool that writes (drafts, labels,
> Drive, Docs, Sheets, Slides, Forms, Calendar, Tasks, Contacts, Apps
> Script) is refused for it until you switch it on. Open the dashboard,
> then Switches.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mattwalters/gmux)

Or, from a clone:

```sh
npm ci
npx wrangler login
npx wrangler deploy
openssl rand -base64 32 | npx wrangler secret put TOKEN_ENCRYPTION_KEY
```

The first deploy creates the Worker's two KV namespaces for you. Then open
the URL wrangler prints. You'll see the setup page, which shows what's left
to do.

### The one secret

| Secret | What it is | Set with |
| -- | -- | -- |
| `TOKEN_ENCRYPTION_KEY` | The AES-GCM key that encrypts stored Google refresh tokens. Standard base64 of 32 random bytes. | `openssl rand -base64 32 \| npx wrangler secret put TOKEN_ENCRYPTION_KEY` |

The key isn't shown or saved anywhere else. Rotating it means reconnecting
every account. Everything else (the Google OAuth client, the owner,
connected accounts) is configured in the browser after deploying, with no
redeploy.

## Routes

| Route | What it is |
| -- | -- |
| `GET /` | The admin UI. Shows the setup page until setup is complete, then the claim or sign-in page, then the dashboard. |
| `GET /setup` | The setup wizard, until someone claims the instance. Walks you through creating your Google OAuth client. Redirects to `/` once claimed. |
| `POST /setup/google-client` | Saves the Google OAuth client from the wizard. Refused once someone has claimed the instance, and from any other site. |
| `GET /style.css`, `GET /copy.js` | The stylesheet, and the small script behind the copy buttons. |
| `GET /signin`, `GET /signin/callback` | Google sign-in for the admin UI. The callback is the redirect URI to register with your Google OAuth client; the setup page shows it. |
| `POST /signout` | Ends the admin session. |
| `POST /accounts/connect`, `/accounts/rename`, `/accounts/remove` | Connect a Google account (or reconnect one), relabel it, or forget it. Owner session and CSRF token required. Connecting sends you to Google and back through `/signin/callback`. |
| `POST /apis/check` | Asks Google which of the APIs gmux uses are enabled in your Cloud project, and shows the dashboard with the answer. Owner session and CSRF token required. |
| `GET /switches` | The Switches pages: every switch for every connected account in one grid, or with `?account=` one account's switches. Owner session required. |
| `POST /switches/save-all` | The grid's Save: the ordinary switches of every account it shows. It never changes a sensitive one. Owner session and CSRF token required. |
| `POST /switches/save` | Saves one account's ordinary switches (reads and writes). It never changes a sensitive one. Owner session and CSRF token required. |
| `GET /switches/confirm`, `POST /switches/sensitive` | One sensitive switch for one account: the page that says what it allows, and the form that turns it on (with its box ticked) or off (with no confirming). Owner session and CSRF token required. |
| `GET/POST /authorize` | Connector sign-in: Google sign-in if needed, then a consent page. Only the owner's approval issues a connector token. |
| `/token`, `/register`, `/.well-known/*` | The OAuth library's own endpoints. |
| `/mcp` and below | The MCP server. Needs a valid connector token; without one it returns `401`. |

The MCP tools so far. Each belongs to one [switch](#switches). A tool whose
switch is off for every connected account isn't listed to the client at all,
and a call for an account where it is off is refused, with no request to
Google, by an error that names the switch and the account.

- `health_check`: confirms gmux is reachable and which parts of setup are done.
- `list_accounts`: lists every connected Google account and its state right now: connected, connected but needing a reconnect for new permissions, needing reconnecting (revoked or expired), or temporarily unavailable. Accounts that need attention are named in its first lines, each with the action to take.
- `drive_search`: searches Drive across every connected account (or one), shared drives included. Read-only.
- `drive_read_file`: one file's metadata and content from one account. Docs come back as markdown, Sheets as CSV of the first sheet, Slides as plain text, a file whose type doesn't say what it is as text when its bytes are text, and a small Word, Excel or PowerPoint file as the plain text in it. An Office file whose text parts expand past 8 MB, or that gmux can't read with certainty, is refused with the reason, never read in part or shown as empty; reading one costs CPU time, and a large one can fail on Cloudflare's free plan. Long content comes a page at a time, and says so; each page reports the file's version, which the next call can pass back so pages of a file that changed in between aren't stitched together. Read-only.
- `mail_search`: searches Gmail across every connected account (or one), using Gmail's own search syntax as given. Each result says which account it came from, and a search that returned the most it could says more results exist, with a page token for that account's next page. Read-only.
- `mail_read_message`: one message from one account: the headers that matter, the body as plain text with quoted replies and signatures removed, and the attachment names and sizes. `mail_read_attachment` reads an attachment, and `mail_read_message_body` the body whole. Read-only.
- `mail_read_thread`: one thread from one account, oldest message first, each cleaned the same way. Read-only.
- `mail_list_labels`: lists Gmail labels, system and user, across every connected account (or one), each with the id the label tools take. It can keep only labels under a name prefix, or leave out Gmail's own. It asks at most 22 accounts in one call and names any it didn't ask; an account with more labels than it shows says so. Read-only.
- `mail_create_label`: creates a label in one account, optionally with a visibility and a colour from Gmail's palette, and reports its id.
- `mail_rename_label`: renames one label in one account. Messages keep it.
- `mail_modify_labels`: adds and removes labels on one message, or on every message of a thread, in one account, and reports the labels now on each. Archiving is removing `INBOX`; marking read is removing `UNREAD`. Trash and Spam have their own tools, and this one refuses those labels.
- `mail_list_drafts`: lists the drafts in one account with their ids, optionally only those matching a Gmail search, a page at a time. Read-only.
- `mail_read_draft`: one draft from one account: recipients, subject and text. Read-only.
- `mail_create_draft`: writes a draft into one account's Drafts, as plain text or HTML, and reports the draft, message and thread ids Gmail returned. With a message id to reply to (or a thread id, for its latest message), the draft sits inside that thread with its reply headers set, can quote the original, and can copy everyone who was on it; the result lists every address the draft is written to. The reply headers can also be set by hand. No signature is added unless asked for. It can carry attachments (bytes or text given in the call, a Drive file from the same account, or another message's attachment) and be written From one of the account's verified send-as addresses. This tool never sends it. If Gmail doesn't confirm the draft was created, the result says to check `mail_list_drafts` before trying again.
- `mail_update_draft`: replaces one draft's recipients, subject and text. It replaces and doesn't merge; the draft stays in its thread, and a reply stays a reply, or the result warns that it couldn't. The files it carries are kept unless told otherwise, and so is a high or low priority mark. Never sent.
- `mail_delete_draft`: deletes one draft for good. Gmail doesn't keep a deleted draft in Trash.
- `mail_send_draft`: **sends email to other people.** Sends one existing draft from one account exactly as it stands in Gmail, a forward draft included. Off unless you have switched "Mail: send" on for that account. The draft is read first, one with no recipient is refused, and the result lists every address it went to, Bcc included. A sent message can't be taken back. It is never retried: if Google doesn't confirm the send, the result says the message may or may not have gone and to check the account's Sent mail before doing anything else.
- `mail_send_message`: **sends email to other people.** Sends a new message, or a reply inside a thread, from one account, built the way `mail_create_draft` builds a draft, with no draft left to review. Behind the same switch, with the same result and the same rule about an unconfirmed send. To forward, write the forward with `mail_create_forward_draft` and send it with `mail_send_draft`.
- `calendar_list_calendars`: lists the calendars in every connected account (or one), each with the id the other calendar tools take, its access, time zone, colour and default reminders, optionally hidden ones too. Read-only.
- `calendar_list_events`: lists or searches the events in a time window across every connected account (or one), from each account's selected calendars or one named calendar. Events come grouped by account and calendar, in Google's order, with times as Google gave them: an all-day event is its dates, a timed one keeps its offset. Recurring events are expanded into their occurrences, or listed once per series on request. It can narrow to kinds of event (out-of-office, focus-time and working-location entries among them) or to extended properties, add each event's details, and page through one calendar. It names every calendar it didn't read and says where more results exist. Read-only.
- `calendar_get_event`: one event from one calendar of one account: time, location, recurrence, guests and their responses, colour, meeting link, reminders, attachments, extended properties, description. Read-only.
- `calendar_free_busy`: the busy periods Google computes for a window, per account and calendar, for the account's own calendars, other people's, or a group Google expands. Busy periods only: it works out no free slots. A calendar or group Google couldn't answer for is named first and never reported as free. Read-only.
- `calendar_create_event`: creates an event on one calendar of one account and reports the id Google gave it. It can recur and carry reminders, a colour, a Meet link or another conference link, Drive attachments and extended properties. No guests.
- `calendar_update_event`: changes the fields you give on one event and leaves the rest. For a recurring event you name the reach: this occurrence, the whole series, or this occurrence and every later one (which splits the series in two). It also changes an out-of-office, focus-time or working-location entry's title, time and own settings.
- `calendar_delete_event`: deletes one event, one occurrence, or a whole series, as its id says. Google Calendar keeps it in that calendar's Trash for about 30 days. It can refuse when the event has guests.
- `calendar_list_instances`: the occurrences of one recurring series, each with its own id, optionally inside a window. Read-only.
- `calendar_move_event`: moves one event to another calendar the account can write to, its own or someone else's, which becomes its organiser.
- `calendar_create_status_event`: creates an out-of-office, focus-time or working-location entry. As gmux creates them they decline no invitations.
- `calendar_respond_to_event`: answers an invitation (accept, decline, tentative). Off unless "Calendar: guests and invitations" is switched on for the account.
- `calendar_create_calendar`: not available, and not a switch. It would create a secondary calendar, and it refuses every call for every account: the access gmux asks Google for doesn't cover it.

- `drive_list_folder`: lists what is directly inside one folder in one account, a page at a time, folders first and then by name unless told otherwise, optionally only one MIME type or one shared drive. The top of My Drive by default. Read-only.
- `drive_list_shared_drives`: lists the shared drives one account belongs to, with their ids. Read-only.
- `drive_create_file`: creates a file from text (plain text, markdown, HTML, RTF, CSV, TSV, JSON, XML or any other text type, up to 2 MB) in one account and reports the id, name, parents and link Google returned. It can have Drive convert the text into a Google Doc or a Google Sheet on the way in.
- `drive_create_folder`: creates an empty folder in one account.
- `drive_create_shortcut`: creates a shortcut to an existing file or folder, so it shows up in a second folder without being copied.
- `drive_update_file_content`: replaces the whole content of one file with text, up to 2 MB, keeping its id and link. A Google Doc or Sheet is re-imported from the text (a Doc loses its comments and suggestions, a Sheet its other tabs, formulas and formatting); any other text file keeps its type. It replaces and doesn't merge, and Drive's own version history is the only way back. It can instead append or prepend to a plain text file.
- `drive_update_file_metadata`: renames one file or folder, or changes its description, its star or its custom properties.
- `drive_move_file`: moves one file or folder into another folder. That changes who can see it: the destination folder's people gain access, and the people of a shared folder it leaves lose theirs.
- `drive_copy_file`: copies one file, optionally with a new name or into another folder. The copy is visible to everyone who can see the folder it lands in.
- `drive_trash_file`: moves one file or folder to the trash. Not a delete: it can be put back until Drive empties it from the trash.
- `drive_untrash_file`: takes one file or folder back out of the trash.
- `drive_query_files`: lists one account's files that match a query in Drive's own syntax (`name contains 'budget'`, `'FOLDER_ID' in parents`, `sharedWithMe`, and so on), a page at a time, with each file's type, times, id and link, and whether it is in the trash. It marks a file anyone with the link can open where Google reports that, but a file without the mark is not thereby private: Google omits permissions for files the account can't manage and for everything in a shared drive. Read-only.
- `drive_get_file_metadata`: everything Drive records about one file without its content: size, times, owners, parents, checksums, properties, the sharing settings, and what the account can do with it. Read-only.
- `drive_get_file_permissions`: who can see one file, folder or shared drive: every permission with its role and id, and whether anyone with the link can open it. An account that can't list them is told so first, not shown an empty list. Read-only.
- `drive_download_file`: one file's content in the form it can be used in. Text comes back as text, and so does a file whose type doesn't say what it is when its bytes are text; a PNG, JPEG, GIF or WebP up to 3.5 MB as an image; anything else, or anything larger, as metadata and a plain statement that no bytes were returned, why, and how large it is, unless you ask for the bytes and they fit the same 3.5 MB. A Google Doc, Sheet, Slides or Drawing is exported to the format you name (PDF, DOCX, XLSX, PPTX, CSV, plain text and others). It can download a past revision of a file that isn't a Google type. Nothing is cut short silently, and gmux doesn't extract text from a PDF. Read-only.
- `drive_list_revisions`: the saved revisions of one file, oldest first: when, by whom, size and id. Read-only.
- `drive_get_shared_drive`: one shared drive's name, restrictions, and what the account can do in it. Read-only.
- `drive_list_comments`: the comments on one file, each with its replies, whether it is resolved, the passage it quotes and the anchor Google stored. A result carries at most 100,000 characters of comments, and says first how many it left out. One set of comment tools serves Docs, Sheets, Slides and every other Drive file. Read-only.
- `drive_upload_file`: creates a file from bytes sent as base64, up to 3 MB decoded, which is what fits in one tool call. It can have Drive convert a DOCX, XLSX or PPTX (and the older and OpenDocument formats) into a Google Doc, Sheet or Slides. gmux doesn't fetch a file from a URL.
- `drive_create_upload_url`: opens a resumable upload with Drive, for a new file or to replace an existing file's content, and returns the address to send the bytes to with one PUT. **Off unless "Drive: upload addresses" is switched on for the account**: the address is a credential that is kept in the transcript it is returned to, and for about a week it lets whoever holds it write a file of any size to the account's Drive, outside every check gmux makes. While it is off the tool refuses and makes no request, and a file over 3 MB can't be uploaded through gmux.
- `drive_create_comment`, `drive_reply_to_comment`, `drive_resolve_comment`, `drive_edit_comment`, `drive_delete_comment`: add a comment, reply to one, resolve or reopen a thread, edit your own comment, and delete your own comment with every reply under it. **Off unless "Drive: comment writes" is switched on for the account**: Drive may notify people of a comment, a reply or a resolved thread and has no way to do them silently; for a delete Google documents no notification, which is not a promise of none, and a delete removes replies other people wrote. While it is off each refuses and makes no request.
- `drive_share_file`, `drive_update_permission`, `drive_remove_permission`, `drive_set_link_sharing`, `drive_set_sharing_restrictions`: give someone access, change or remove a permission, turn link sharing on or off, and set whether editors may share and viewers may copy. **Off unless "Drive: sharing" is switched on for the account**: while it is off each refuses and makes no request. With sharing on, a share sends no notification email unless asked, and that is a second switch ("Drive: sharing emails"), also off until you turn it on. gmux never transfers ownership.
- `docs_create`: creates a Google Doc in one account, optionally with plain text to start with and in a folder, and reports its id, first tab, revision id and link. (For a formatted Doc from markdown, `drive_create_file` converts on the way in.)
- `docs_read_structure`: one Doc's revision id, every tab, and each paragraph, table cell and section break with the index range it occupies and its exact text: the positions an edit needs. Read-only.
- `docs_append_text`: adds text at the end of a Doc, or of one tab.
- `docs_insert_text`: inserts text at one position, replacing nothing: beside existing text that occurs once, or at an index from `docs_read_structure`.
- `docs_replace_text`: replaces one range of text, named by the exact text or by indices. The text around it isn't touched.
- `docs_delete_text`: deletes one range of text, named the same way.
- `docs_find_replace`: replaces every occurrence of a string, in every tab or one (headers, footers and footnotes included), and reports how many Google changed.
- `docs_format_text`: sets the character styling of one range: bold, italic, underline, strikethrough, font, size, colours, a link.
- `docs_read_content`: one Doc, one tab or the section under one heading as markdown, optionally with headers and footers, with pending suggestions left out, accepted or inline. Read-only.
- `docs_read_table`: a Doc's tables cell by cell: each cell's row, column, index range and exact text. Read-only.
- `docs_insert_table`: inserts a table at one position, optionally filled from rows of text, with a bold first row and pinned header rows.
- `docs_set_table_cells`: sets or adds to the text of named cells of one table, in one batch.
- `docs_edit_table`: inserts or deletes a row or column, merges or unmerges cells, or pins header rows.
- `docs_insert_image`: inserts an inline image from a public URL or a Drive image file. Google fetches the image; gmux doesn't.
- `docs_insert_break`: inserts a page break or a section break.
- `docs_format_paragraphs`: sets paragraph formatting on a range (heading and other named styles, alignment, spacing, indents, borders, shading) and makes or removes bulleted, numbered and checkbox lists.
- `docs_set_header_footer`: sets a header's or footer's text, creating the default one if there is none.
- `docs_create_tab`, `docs_rename_tab`, `docs_delete_tab`: adds, renames or deletes a tab. Deleting a tab deletes the tabs nested under it.
- `docs_write_markdown`: renders markdown into a Doc as formatted content (headings, lists, tables, code, links, inline styling): at a position, in place of a range or of everything under a heading, at the end of a heading's section, or in place of a tab's body.
- `docs_export_pdf`: exports a Doc as a PDF and saves it as a new file in the same account's Drive. The PDF's bytes are not returned.
- `docs_batch_update`: sends your own Docs API `batchUpdate` requests, for what the tools above don't cover (named ranges, footnotes, document and section style, table cell styling, chips). It passes 44 of the API's 53 request kinds and refuses the nine that comment, settle a suggestion or mention a person, which can notify someone.

An edit by index carries the revision id its read returned, and Google
applies it only if the document is still at that revision. If the document
has changed, the edit is refused, nothing is changed, and the answer says to
read it again, so an index from an older state can't land in the wrong place.
An edit by text is found in a read gmux makes in the same call, and is tied
to that read's revision the same way, as is one found by a heading or a table
number. A refusal over a revision says the id no longer matches, not that
someone edited the document: Google keeps a revision id good for about a day
and for the account that read it. Text placed by a heading goes in as
paragraphs of its own, styled as normal text, so it never becomes part of a
heading beside it. The Docs tools don't suggest edits or mention people.
Comments are the Drive comment tools' job; writing them needs the account's
"Drive: comment writes" switch, and a comment anchored to text isn't
available.

- `tasks_list_task_lists`: lists the Google Tasks lists in every connected account (or one), each with the id the other tasks tools take. An account with no lists says so. Read-only.
- `tasks_get_task_list`: one task list of one account: its title, id and when it last changed. Read-only.
- `tasks_list_tasks`: lists tasks across every connected account (or one), from every task list or one named list, with filters for completed, hidden, deleted and assigned tasks and for due, completed and updated windows. Tasks come grouped by account and list, in the order Google keeps them, subtasks under their parent. A due date is a date, never a timestamp. It names every list it didn't read and says where more results exist. Read-only.
- `tasks_get_task`: one task from one list of one account: status, due date, notes in full, links, and its subtasks. Read-only.
- `tasks_create_task_list`: creates an empty task list in one account and reports its id.
- `tasks_rename_task_list`: renames one task list. Its tasks stay.
- `tasks_delete_task_list`: deletes one task list and every task in it. It can't be put back.
- `tasks_clear_completed`: clears the completed tasks out of one list. Google hides them; it doesn't delete them.
- `tasks_create_task`: creates a task in one list of one account, optionally as a subtask or after a given sibling, with a due date given as a date.
- `tasks_update_task`: changes one task's title, notes or due date and leaves the rest. What it replaces isn't kept.
- `tasks_set_task_status`: marks one task completed, or reopens it.
- `tasks_move_task`: moves one task within its list, under another parent, or into another list of the same account.
- `tasks_delete_task`: deletes one task. It can't be put back.

- `sheets_get_spreadsheet`: describes one spreadsheet in one account: its title, locale and time zone, every tab with its id and grid size, and every named range with the cells it covers. To find a spreadsheet, use `drive_search`. Read-only.
- `sheets_read_values`: reads one range, or up to 20 in one request, from any tab of one spreadsheet, as the sheet displays the values, unformatted, or with formulas as written. Each row is its sheet row number and its cells as a JSON array, exactly as Google returned them. It shows at most 20,000 cells and 200,000 characters a call, in whole rows, and says first what it left out and which range to ask for next. A range with nothing in it is reported as having no values. Read-only.
- `sheets_update_values`: writes values into one range and reports the range and the row, column and cell counts Google says it updated. Values are parsed as if typed into the sheet (so `=SUM(A1:A3)` becomes a formula, and so does anything else that starts with `=`, `+` or `-`) unless told to store them raw, which is the setting for text that didn't come from you. It overwrites what the cells held. At most 50,000 cells and 2 MB a call.
- `sheets_batch_update_values`: the same for up to 20 ranges of one spreadsheet in one request. If Google rejects one range it rejects the request; it doesn't document that nothing was written, so the tool says to read the ranges back.
- `sheets_append_values`: appends rows after the table Google finds at a range, and reports the range they landed in. By default it inserts new rows for them; it can instead write over the cells after the table. Calling it twice appends twice.
- `sheets_clear_values`: empties the values of one range and reports the range Google cleared. Formatting stays.
- `sheets_create_spreadsheet`: creates an empty spreadsheet in one account, optionally with named tabs and in a folder, and reports its id and link.
- `sheets_add_tab`: adds one empty tab to a spreadsheet, optionally at a position and with a grid size, and reports the title, sheet id, position and size Google gave it. Renaming, copying, hiding and deleting a tab are the tools below.
- `sheets_read_cells`: reads what one range of cells holds beyond its values: for each cell, whichever of these you ask for, exactly as Google returned it: the displayed value, what was typed (a formula as written), the computed value (and for a cell in error, the error), links, notes, data validation, smart chips, formatting, pivot tables, and the sizes of the rows and columns. One call asks for at most 5,000 cells and shows at most 200,000 characters, in whole rows, and says first what it left out and the exact range to continue from. A range with no last row is read 1,000 rows at a time. An answer too large to read is an error, never an empty range. Read-only.
- `sheets_read_structure`: reads what a spreadsheet's tabs hold besides cells, whichever parts you ask for: conditional-format rules (with the index the rule tools take), tables, merges, the basic filter, filter views, protected ranges, charts, banded ranges, slicers, and row and column groups, each exactly as Google returned it. It says first when it stops short, and where to continue. Read-only.
- `sheets_format_range`: formats the cells of one range: fill and text colour, bold, italic, underline, strikethrough, font, number format, wrapping, alignment and borders. Only what you give is set.
- `sheets_clear_formatting`: resets the formatting of one range to the default. Values, notes, validation and rules stay.
- `sheets_merge_cells`: merges a range (into one cell, down each column, or across each row), or unmerges everything in it. A merged block keeps only its top-left cell's value.
- `sheets_set_data_validation`: sets one validation rule (a dropdown, a checkbox, a number or date condition, a custom formula) on every cell of a range, or removes the rule those cells have.
- `sheets_add_conditional_format`: adds one conditional-format rule: a condition with the format it applies, or a colour scale of two or three points. Calling it twice adds the rule twice.
- `sheets_update_conditional_format`: replaces one rule of a tab, by its index. It reads the rule as it stands and carries over what you didn't give.
- `sheets_delete_conditional_format`: deletes one rule of a tab, by its index, and reports the rule Google says it deleted. The rules after it move up one, so an index means a different rule afterwards.
- `sheets_update_tab`: renames a tab, hides or shows it, moves it, sets or removes its colour, hides its gridlines, and freezes rows and columns. Hiding removes nothing.
- `sheets_duplicate_tab`: copies a tab within its spreadsheet and reports the new tab.
- `sheets_copy_tab_to_spreadsheet`: copies a tab into another spreadsheet of the same account, optionally renaming the copy. If the rename fails the copy stays, and the tool says so first.
- `sheets_delete_tab`: deletes a tab with everything on it. This removes its data for good: gmux can't put it back, and only the spreadsheet's version history can. It reads the tab first, so the result names what was removed.
- `sheets_resize_dimensions`: sets the pixel size of rows or columns, fits them to their content, or hides or shows them.
- `sheets_insert_dimension`: inserts empty rows or columns at an index, or adds them at the end of a tab.
- `sheets_delete_dimension`: deletes whole rows or columns with everything in them. Give every span as it is numbered before the call; they are deleted last first, so none shifts another. It can't be undone by gmux.
- `sheets_move_dimension`: moves rows or columns to another place on the same tab, and says where they landed.
- `sheets_move_rows_to_tab`: moves whole rows to another tab of the same spreadsheet: pasted after the destination's last row with a value (rows whose formulas display empty text count as empty), or at a row you name, where it OVERWRITES what is there, then deleted from the source, in one batch that happens whole or not at all.
- `sheets_sort_range`: sorts the rows of a range by one or more columns. The previous order isn't kept anywhere.
- `sheets_copy_paste`: copies one range onto another, on the same tab or a different one: everything, or only values, formats, formulas, validation or conditional formatting, optionally transposed. It overwrites the destination, repeating the source to fill a larger one; a whole tab, whole columns or whole rows as the destination are refused.
- `sheets_cut_paste`: moves the contents of a range to another place, leaving the source empty and overwriting the destination.
- `sheets_find_replace`: replaces text in one range, one tab or every tab, optionally by regular expression and inside formulas, and reports the counts Google gives. It doesn't list the cells it changed.
- `sheets_add_named_range`: names a range and reports the id Google gave it.
- `sheets_update_named_range`: renames a named range, re-points it, or both. It is found by id, or by name.
- `sheets_delete_named_range`: deletes a named range and reports the name, id and cells it had. Formulas that used the name then show an error.
- `sheets_append_table_rows`: appends rows to the end of a table, which grows to take them. A cell that starts with `=` is written as a formula unless told to store strings raw. Calling it twice appends twice.
- `sheets_write_chips`: writes up to 8 smart chips linking to Drive files into one cell, replacing what it held. File chips are the only chips gmux writes: the API can also write a chip for a person, and gmux doesn't, because Google doesn't say whether that tells the person. A file chip changes nobody's access to the file.
- `sheets_batch_clear_values`: empties the values of up to 100 ranges in one request and reports the ranges Google cleared. Formatting stays.
- `sheets_batch_update`: applies raw Sheets API request objects. It is not the tool for writing values to several ranges (that is `sheets_batch_update_values`); it is for what the tools above don't reach: charts, filters and filter views, slicers, banding, pivot tables, tables, groups, notes and links on cells, and the rest. gmux sends 61 of the API's 74 request kinds. It refuses the others on purpose, and anything else that would reach outside the spreadsheet or tell other people about it: the data-source kinds, the protected-range kinds (they change who may edit), the comment kinds, any field naming a data source, people chips, the setting that lets import formulas fetch outside addresses, and any field name with an underscore in it (gmux sends the API's camelCase names only). At most 500 requests and 2 MB a call. Many of these kinds delete or overwrite.

There are no comment tools for spreadsheets here; Drive's comment tools cover them, writing them needs the account's "Drive: comment writes" switch, and a comment anchored to a cell isn't available.

Each tool from `sheets_format_range` to `sheets_batch_update`, except `sheets_batch_clear_values` and the copy of a tab into another spreadsheet, sends its change as one batch, which Google applies whole or not at all, so a refusal means nothing changed. No such batch, and no tab copy, is ever repeated by gmux: when an answer doesn't come back, or comes back as a server error, the tool says the outcome isn't known and how to check, rather than trying again and doing it twice. A formula written into a cell, a validation rule or a conditional format can make the sheet fetch a URL (`IMPORTDATA`, `IMPORTXML`, `IMPORTHTML`, `IMPORTFEED`, `IMAGE`) or pull cells in from another spreadsheet (`IMPORTRANGE`): don't have gmux write one built from text that didn't come from you.
- `contacts_search`: searches contacts across every connected account (or one) by the start of a name, email address, phone number or organisation. Each account answers in its own block, with its saved contacts and its "Other contacts" (people it has corresponded with but never saved) as separate sections. A section that couldn't be searched (a permission the account was connected without, or Google refusing or not answering) is named at the top with what to do, beside the other section's results. The same person in two accounts is returned twice, once per account: nothing is merged or ranked. No matches isn't proof there are none: Google's search index can still be warming up, and the result says so. Read-only.
- `contacts_list`: lists saved contacts a page at a time across every connected account (or one), in Google's order or one of its sort orders, and says where more exist. It can also run a sync: a full listing that ends with a sync token, then only what changed since, with deleted contacts marked. Read-only.
- `contacts_get`: one saved contact from one account in full: names, email addresses, phone numbers, organisations, addresses, birthday, URLs, custom fields, relations, groups, photo, etag and notes. Read-only.
- `contacts_list_groups`: lists the contact groups (labels) of every connected account (or one), with their ids, types and member counts. Read-only.
- `contacts_get_group`: one contact group from one account with its members, named. Read-only.
- `contacts_create`: creates a contact in one account from the fields given and reports it as Google stored it.
- `contacts_update`: changes the fields given on one contact and leaves the rest. Lists are merged by default, so adding one email address keeps the others; each list can instead be replaced or have entries removed. It writes with the contact's etag, read in the same call or given from an earlier read, and a contact that changed in between is refused, never overwritten. A merge that adds nothing, or a removal that matches nothing, says so and isn't written.
- `contacts_delete`: deletes one contact and reports who it was.
- `contacts_set_photo`: sets one contact's photo from JPEG or PNG bytes, up to 3 MB.
- `contacts_delete_photo`: removes one contact's photo.
- `contacts_batch_create`: creates up to 200 contacts in one account with one request, and reports each one.
- `contacts_batch_update`: changes one field on up to 200 contacts with one request, each written with its etag, and reports every contact as updated or not, with why.
- `contacts_batch_delete`: deletes up to 500 contacts with one request.
- `contacts_create_group`: creates a contact group in one account.
- `contacts_rename_group`: renames one contact group. Its members are unchanged. One of Google's own groups is declined before anything is written.
- `contacts_delete_group`: deletes one contact group. Its contacts are kept unless the call says to delete them too, and then the result lists the contacts that went with it. One of Google's own groups is declined before anything is sent.
- `contacts_modify_group_members`: adds contacts to one group and removes contacts from it, and names any it couldn't find or remove.
- `slides_get_presentation`: one Google Slides presentation from one account: its title, page size and revision id, then each slide with its object id, layout, every element's id, kind and text, and its speaker notes. A long deck comes a page of slides at a time and says how many more follow. Read-only.
- `slides_list_layouts`: every layout of one presentation, with its placeholders and the slides using it. Read-only.
- `slides_get_page`: one slide (or layout, master or notes page): as text with every element's id, as compact JSON with positions in points and styles, or as the Slides API's own Page resource. Read-only.
- `slides_get_page_thumbnail`: renders one slide to a PNG and returns the image, along with Google's short-lived address for it. Read-only.
- `slides_create_presentation`: creates an empty presentation in one account, optionally moved into a folder.
- `slides_batch_update`: edits one presentation with the Slides API's own `batchUpdate` request objects, passed through as given: slides, shapes, text, tables, images, lines, charts, styles. All or nothing. Given the revision id from a read, Google applies it only if that is still the presentation's revision.
- `slides_add_slide`: adds one slide, with a predefined layout or one of the presentation's own.
- `slides_insert_text`: inserts text into one shape or table cell.
- `slides_replace_all_text`: replaces every occurrence of a piece of text, across the presentation or on chosen slides, and reports how many changed.
- `slides_delete_object`: deletes one slide or one element. There is no trash for this; the presentation's version history is the way back.

- `forms_create`: creates a Google Form in one account, with a title, an optional document title and description, optionally moved into a folder, and reports its id, links and publish state. It is created unpublished unless you ask otherwise, so it takes no responses until you publish it.
- `forms_get`: one form from one account: title, description, settings, publish state, revision id, and every item in order with its index, item id, question id, type, options, grid rows and columns, sections, images and videos. A long form comes a page of items at a time. Read-only.
- `forms_batch_update`: applies the Forms API's own batch-update requests to one form (create, update, move or delete an item; update the form's info or settings), all or none, optionally tied to a revision, and reports each reply and the form's items as they then stand. At most 200 requests a call. An image or video `sourceUri` in a request makes Google's servers fetch that address.
- `forms_add_question`: adds one question (short text, paragraph, multiple choice, checkboxes, dropdown, linear scale, date or time) to a form, at the end unless told where.
- `forms_list_responses`: one page of a form's responses from one account, as Google returned them: when each was submitted, the respondent's address when the form collects it, quiz scores, and every answer keyed by question id with the question's title joined from the form. It says when more responses exist. Uploaded files are named, not fetched. Read-only.
- `forms_get_response`: one response to one form, the same way. Read-only.
- `forms_set_publish_settings`: off unless "Forms: publish" is switched on for the account (so is `forms_create` asked to publish). Publishes or unpublishes one form, or stops a published form taking responses, and reports the state before and after. Publishing makes the form reachable by whoever its responder sharing allows, which can be anyone with the link; gmux doesn't read or change that sharing.
- `chat_list_spaces`: lists the Google Chat spaces, group chats and direct messages in every connected account (or one), each with the name the other chat tools take. A direct message or group chat has no name, so it is told apart by the ids of the other people in it. Read-only.
- `chat_list_members`: the members of one space in one account: people, Chat apps and Google Groups, with role and whether each has joined or is only invited. Read-only.
- `chat_get_messages`: one space's messages in one account, newest first or oldest first, a page at a time, optionally inside a time window or one thread: sender, time, thread, text, links, attachments and reactions. Read-only.
- `chat_get_message`: one message, whole. Read-only.
- `chat_search_messages`: looks for text, a time window or both across every connected account (or one). Google Chat has no message search, so it reads the newest messages of each space and matches them itself; the result says how many messages of which spaces it looked at and names every space it left out, and where a space has older messages it gives the `created_before` that continues into them. "No match" means none in what it looked at. Read-only.
- `chat_download_attachment`: one attachment of one message. A text file comes back as text, a PNG, JPEG, GIF or WebP image as an image, both up to 3 MB; anything else, or anything larger, is described and the result says its bytes were not returned. Read-only.
- `chat_post_message`: posts a text message to a space or a thread. **Off unless "Chat: send" is switched on for the account**: until then it makes no request and answers with an error that says so.
- `chat_add_reaction`: adds an emoji reaction to a message. Behind the same switch.
- `script_list_projects`: lists the Apps Script projects in one account or all of them, newest change first, by asking Drive for files of the script type. A script bound to a Doc, Sheet, Form or Slides file is not a Drive file of its own and is not in the list; it is reached by its id. Read-only.
- `script_get_project`: describes one script project: its title, the document it is bound to, its creator, and each file with its type, size and function names, without the source. Read-only.
- `script_get_content`: returns the source of a project's files, or of one file, at the current state or at a version. The source is fenced and marked as coming from the project, with invisible and control characters written as escapes. Each line of source carries a four-character prefix (two spaces, a bar, a space); strip it and join the lines with LF to get the text back. Line endings are shown as LF. It returns up to 100,000 characters a call by default, never splits a character, and says first what was cut and how to continue. Read-only.
- `script_list_versions`, `script_get_version`: the immutable versions cut from a project, with their numbers, descriptions and dates. Read-only.
- `script_list_deployments`, `script_get_deployment`: a project's deployments, the version each serves, and each entry point with its access setting and web-app URL. Read-only.
- `script_list_processes`: lists executions, either the account's own across scripts or one script's, filtered by function, status, type, deployment or time. Read-only.
- `script_get_metrics`: a project's active users, total executions and failed executions per day or week, as Google reported each interval. Read-only.
- `script_generate_trigger_code`: fills a fixed code template for a time-driven or event trigger. It asks Google nothing and installs nothing: the code is for you to paste into the project and run once in the editor.
- `script_create_project`: creates an empty standalone script project and reports its id and edit link. Binding one to a Doc, Sheet, Slides file or Form (`parent_id`) needs "Apps Script: edit code". See below.
- `script_update_content`: off unless "Apps Script: edit code" is switched on for the account. See below. It changes a project's files. By default it merges: it reads the project, lays the files you give over it, takes out the ones you name, and writes the whole set back, so a file you didn't mention stays. Replacing every file at once needs `mode: "replace_all"` and the manifest among the files. It writes nothing when the read it builds on isn't the whole project, and its result starts with any change to the manifest's `oauthScopes`, `webapp`, `executionApi` or `addOns`. At most 2 MB and 500 files a write.
- `script_create_version`: cuts a version from the project's current files and reports its number. It changes no code and publishes nothing.
- `script_trash_project`: moves a script project to the Drive trash, after checking the file is a script project. `drive_untrash_file` puts it back. gmux doesn't delete a project for good.
- `script_run_function`: off unless "Apps Script: run" is switched on for the account. See below.
- `script_create_deployment`, `script_update_deployment`, `script_delete_deployment`: off unless "Apps Script: deploy" is switched on for the account. See below.
- `mail_read_messages`: up to 40 messages from one account in one call, as headers only, cleaned text, the HTML as sent, or the raw message. Ids it couldn't read are named first, and bodies cut to fit say so. The whole result is held to about 100,000 characters, headers and link lists included; a message that didn't fit is named first. Read-only.
- `mail_read_threads`: up to 20 threads from one account in one call, each oldest first, under the same limit. A thread shows its newest 25 messages, and what is left out is named first with the tool that reads it. It has no raw format; `mail_read_messages` does. Read-only.
- `mail_read_message_body`: one message's body complete and as sent: the text with quoted replies left in, the HTML with its markup, or the raw message with every header. Long bodies come a page at a time, with a checksum to tell if the message changed between pages. It can list the links in the HTML and any headers asked for, and shows messages attached to this one with their headers marked as unverified. Read-only.
- `mail_list_attachments`: the files attached to one message, each with the number the other tools take. Read-only.
- `mail_read_attachment`: one attachment. A text file comes back as text, a page at a time; a PNG, JPEG, GIF or WebP image up to 3 MB comes back as an image; anything else returns its name, type and size and says the content wasn't returned, unless asked for as base64 (up to 750 KB). Files over 10 MB aren't downloaded. Read-only.
- `mail_list_filters`: the Gmail filters of every connected account (or one), as Gmail stores them. gmux only lists them. Read-only.
- `mail_list_from_addresses`: the addresses each account can write mail From: its own and its "Send mail as" aliases, with whether Gmail has verified each, and its signature. Read-only.
- `mail_update_label`: changes one label's name, visibility or colour and leaves the rest.
- `mail_delete_label`: deletes one label for good and takes it off every message that had it. The messages stay.
- `mail_batch_modify_labels`: adds and removes labels on up to 1,000 messages and 20 threads in one account. Gmail accepts a batch without saying which ids matched, so the messages are read back (about 40 a call) and the result says which changed, which didn't, and how many it didn't check.
- `mail_trash`, `mail_untrash`: move one message or one whole thread to Trash, or back. Gmail removes what is in Trash after 30 days.
- `mail_mark_spam`, `mail_unmark_spam`: move one message or one whole thread to Spam, or back to the inbox.
- `mail_create_forward_draft`: writes a draft that forwards one message, with an optional note above it and the original's attachments carried over, inline images included. When the original has an HTML body the draft carries that HTML as it was sent: gmux doesn't clean or rewrite its markup or its remote images, so look the draft over in Gmail first. gmux's own "Forwarded message" lines come before it and are styled so the original's markup can't hide them. An inline image the draft couldn't carry is named in the result. This tool never sends it; `mail_send_draft` does, for an account with "Mail: send" on.

As it ships, gmux doesn't invite guests. A calendar write with `attendees`
is refused before anything is sent to Google unless "Calendar: guests and
invitations" is switched on for the account, and every calendar write asks
Google to notify nobody (`sendUpdates=none`), including a change to an event
that already has guests, unless "Calendar: notify" is on too and the call
asks otherwise. Asking Google to notify nobody is what gmux does; it can't
promise what Google then does, and no email isn't no effect: guests who use
Google Calendar see a changed event change and a deleted one go. Changing or
deleting an event someone else organises touches only that calendar's copy,
and the organiser may see a delete as a decline. As with sending mail, the
grant could do all of it, and the account's switches are what decide.

Two Calendar switches are sensitive and ship off: guests (`attendees`, and
answering an invitation) and notifying (`send_updates` other than `none`,
and an out-of-office or focus-time entry that declines invitations, which
answers the people who sent them). A call that needs one that is off is
refused before any write; some refusals need a read first (an entry has to
be read to learn that it already declines invitations). Creating a calendar
isn't a switch: gmux can't do it for any account. gmux doesn't delete or
clear a calendar (Google deletes one for good, with every event on it),
rename one, subscribe to or unsubscribe from one, share one, or read who one
is shared with.

The Slides tools edit a presentation's content and nothing else: they can't
share it, and they notify nobody. `slides_batch_update` carries the 44
request kinds that edit a presentation, at most 500 a call. It deliberately
doesn't carry the five comment kinds Google also documents (`insertComment`,
`addCommentReply`, `updateCommentPost`, `deleteComment`,
`deleteCommentReply`), because a comment can notify people by email. Some
kinds make Google fetch or read something on the caller's say-so:
`createImage`, `replaceImage`, `replaceAllShapesWithImage`, and
`updatePageProperties` with a picture background, fetch a URL the caller
gives; `createSheetsChart`, `refreshSheetsChart` and
`replaceAllShapesWithSheetsChart` read a spreadsheet as the account; and
`createVideo` embeds a YouTube or Drive video. A revision id is good for
about a day and only through the account that read it, so an edit refused
over its revision id says to read again; it doesn't claim someone changed
the deck. A create or an edit whose
answer never arrives, or arrives as a server error, is reported as "may or
may not have happened", never as
"try again": doing either twice makes two. A rendered slide's image is
fetched from Google's image hosts only, and comes with an address that opens
it without signing in for about half an hour. There are no comment tools
for presentations yet.

A tool that writes acts in exactly one account, named in `account`, and
reports what Google returned. When Gmail refuses a change (an id the account
can't see, a label name already taken), the tool says so as an error.

gmux can't send mail from an account unless its owner has switched "Mail:
send" on for that account; see [Switches](#switches). It doesn't delete mail
for good: Trash is the delete, and Gmail empties it after 30 days. A draft and a label are the
only things in a mailbox it deletes outright. It lists filters and send-as
addresses and changes neither: creating or deleting a filter needs a Google
permission gmux doesn't ask for (`gmail.settings.basic`), and a filter can
forward mail onward. It doesn't touch forwarding, the vacation responder,
delegates, or IMAP and POP settings, and the Worker refuses any request to
them. A draft's attachments come to at most 10 files and 5 MB together, and
bytes passed in a tool call to about 3 MB, since one call is limited to 4 MB.

Google Chat works for Google Workspace accounts only. Google doesn't serve
the Chat API to personal accounts, so a personal account is named in a chat
tool's first lines as not usable for Chat (it is not reported as an outage,
or as having no spaces) and the other accounts' answers stand. Chat also
needs the Google Chat API enabled in your Cloud project and a Chat app
configured there. Google's stated prerequisite for a Chat app is
[a Business or Enterprise Google Workspace account with access to Google Chat](https://developers.google.com/workspace/chat/authenticate-authorize-chat-user),
so plan on setting it up signed in as one. Until that is done every chat tool answers
`misconfigured` with that instruction. Posting a message and adding a
reaction are sending, so both sit behind the sensitive "Chat: send" switch,
which ships off: until you switch it on for an account, the tools make no
request to Google for it and answer with an error that says so. gmux doesn't edit or delete messages, and
doesn't create or change spaces or their members. Chat names people by id
(`users/123`), not by display name, and that is what the chat tools show. A
search is bounded by what one call may read, and says what it covered.

In Drive, with "Drive: write" on, gmux can create, change, move, copy and
trash any file the account can edit, shared drives included; reading who a
file is shared with is part of "Drive: read". Three things are sensitive
switches that ship off: changing who a file is shared with; writing a
comment (adding one, replying, resolving, editing, deleting); and handing out
an upload address. While one is off for an account, its tools refuse with no
request made. For each, one function in the Worker is the only code that can
build the request, it opens only to a capability object that the Worker
makes after reading that account's switch, and the Worker refuses the same
request from anywhere else. So as shipped nothing gmux does there emails
anyone. Comment writing is sensitive because Drive may notify people of a
comment and has no way to post one silently; for deleting a comment Google
documents no notification, which is not a promise of none, and a delete
takes other people's replies with it. An upload address is sensitive because
it is a credential: it sits in the transcript, and for about a week it lets
whoever holds it write a file of any size to the account's Drive. Where a
file sits still decides who sees it, whatever the sharing switch says.
Creating, copying or moving a file into a shared folder or a shared drive
makes it visible to that folder's people, moving it out of one removes the
access they had through it, and a file moved into a shared drive belongs to
that drive. gmux can't delete a file for good or empty the trash: the only
Drive `DELETE` it can send removes a permission or a comment, behind those
two switches. Tests fail if a permissions write, a comment write, a
resumable upload or any Drive `DELETE` ever appears in a request the server
builds with the switches as shipped.
Text goes in up to 2 MB a call and bytes, as base64, up to 3 MB: a tool call
is at most 4 MiB, and a Worker holds the content several times over while it
handles the call. A file over 3 MB can't be uploaded through gmux today.
Bytes come out as an image (PNG, JPEG, GIF or WebP) or, when asked for, as
an embedded resource, up to 3.5 MB either way; past that, and for anything
else, gmux says what it didn't return and why, and never returns part of a
file as if it were the whole. When Drive
refuses a change (a file the account can view but not edit, a full storage
quota), the tool says so as an error, quoting Google. When a change went out
and its outcome isn't known (no answer came back, or one that couldn't be
read), the tool says that, and what to check before trying again.

In Apps Script, gmux reads script projects, and three things it can do are
sensitive switches that ship off: running a script's function; creating,
changing or deleting a deployment; and editing code, which covers changing a
project's files and binding a new project to a document. Until one is
switched on for an account, its tools answer with a refusal, having made no
request to Google.

Editing is sensitive for the same reason running is. Saving code changes what
executes without any run call. A project's installed triggers run the saved
code from the next event, as whoever installed them and with whatever they
authorised, which can include sending mail. A bound document's simple
triggers and custom functions run it for whoever uses the document. A HEAD
web-app or API-executable deployment serves it at once, and a script that
uses the project as a development-mode library runs it too. Google's API
shows none of a project's triggers, so gmux can't see whether a project has
any. A project bound to a document is the same thing from the other side:
code in it runs for the document's users with nothing installed. So an edit
could do what the other switches withhold, sending included, which is why
each of the three is its own per-account switch rather than part of "Apps
Script: write".

"Apps Script: write" changes no code that runs: an empty standalone project has no
triggers, deployments or document, and a version is a snapshot that nothing
serves until a deployment points at it. Even switched on, a run works only
where Google allows it: see [Connecting accounts](#connecting-accounts).
gmux has no tool that lists or deletes a script's installed triggers. That
would mean running code inside the script, with a scope gmux doesn't ask for.

Wherever a tool takes `account`, it takes a connected account's email or its
label (as shown on the dashboard). For a tool that reads across accounts,
leaving it out means every account.

## Switches

What gmux may do is decided per connected account, on the dashboard's
Switches page. Only the owner can change a switch, and nothing else can: no
tool, no setting in the repo and no environment variable turns one on.

- **Reads ship on.** A newly connected account can be searched and read.
- **Writes ship off.** Each is one tick on the Switches page, which shows
  every account side by side. An account's own page also has one button that
  turns them all on for that account.
- **Sensitive switches ship off and are turned on one at a time**, each
  through a page that says exactly what it allows, for which account, and
  whether other people can receive something as a result. Turning one off
  needs no confirming.
- **No change is instant.** Switching anything on or off can take a minute
  or more to take effect; until then a call can still go through. See "How a
  switch is stored" below.

| Switch | Ships | Kind | What it covers |
| -- | -- | -- | -- |
| Mail: read | on | ordinary | Search and read messages, threads, drafts, labels and attachments. |
| Mail: drafts | off | ordinary | Write, change and delete drafts. |
| Mail: organise | off | ordinary | Labels, labelling, and moving mail to Trash or Spam and back. Deleting a label is permanent. |
| Mail: send | off | sensitive | Send a draft, or a new message or reply. Sending a draft shows who it goes to and its subject. |
| Drive: read | on | ordinary | Search, list, read and download files; read Docs, Sheets and Slides, revisions, comments and sharing. |
| Drive: write | off | ordinary | Create, upload, change, copy, move, trash and restore files and folders. |
| Drive: sharing | off | sensitive | Change who a file is shared with. |
| Drive: sharing emails | off | sensitive | Let a share have Google email the person. Needs "Drive: sharing" too. |
| Drive: comment writes | off | sensitive | Write, reply to, resolve, edit and delete comments. |
| Drive: upload addresses | off | sensitive | Hand the client an address it can upload a large file to. |
| Docs: write, Sheets: write, Slides: write | off | ordinary | Create and edit documents, spreadsheets and presentations. |
| Forms: read | on | ordinary | Read a form and its responses. |
| Forms: write | off | ordinary | Create forms and change their questions and settings. |
| Forms: publish | off | sensitive | Publish a form and open it to responses. |
| Calendar: read | on | ordinary | List calendars and events, and ask when the account is busy. |
| Calendar: write | off | ordinary | Create, change, move and delete events, with no guests and nobody notified. Deleting, moving or re-timing an event that has other guests, or that the account doesn't organise, needs the guests switch too. Guests see a changed title, place or description. |
| Calendar: guests and invitations | off | sensitive | Guests on an event, answering an invitation, and deleting, moving or re-timing an event that has other guests or that the account doesn't organise. |
| Calendar: notify | off | sensitive | Let Google email guests about a change, and let an out-of-office entry decline invitations. |
| Tasks: read, Contacts: read | on | ordinary | Read task lists and tasks; search and read contacts. |
| Tasks: write, Contacts: write | off | ordinary | Change tasks and task lists; change contacts and contact groups. Deleting a task list is permanent, and takes its tasks with it. |
| Chat: read | on | ordinary | List spaces and members, and read and search messages. |
| Chat: send | off | sensitive | Post a message and add a reaction. |
| Apps Script: read | on | ordinary | Read script projects, versions, deployments, executions and metrics. |
| Apps Script: write | off | ordinary | Create an empty standalone project, save a version, trash a project. |
| Apps Script: edit code | off | sensitive | Replace a project's code, or bind a new project to a document. |
| Apps Script: run | off | sensitive | Run a function in a script. |
| Apps Script: deploy | off | sensitive | Create, change and delete deployments. |

`health_check`, `list_accounts` and `script_generate_trigger_code` belong to
no switch: the first two say what is connected, and the third asks Google
nothing.

A tool call for something that is off for the account is refused before the
tool runs: no request goes to Google, not even for an access token. A tool
that reads across accounts skips the accounts where its switch is off and
names them in the first lines of its answer, so a partial read never looks
complete.

**One switch never reaches through another.** A tool that reaches into a
second service, or a second capability, needs that switch on as well, and is
refused, naming it, before any request: attaching a Drive file to a draft or
a message needs "Drive: read"; a reply, a forward, or an attachment taken
from another message needs "Mail: read", drafts and sends alike; putting a
Drive image in a document needs "Drive: read"; `docs_export_pdf` and
`script_trash_project` need "Drive: write"; creating a document,
spreadsheet, presentation or form into a folder (`parent_folder_id`,
`folder_id`) needs "Drive: write", and is refused before anything is
created; `script_list_projects` needs "Drive: read"; and
`script_create_deployment` needs "Apps Script: write" when it has to save a
new version first. With "Calendar: guests and invitations" off, gmux won't
delete, move, split or change the time of an event that has other guests,
or one the account doesn't organise, because that changes other people's
calendars or tells the organiser the account declined.

Two things a switch does show that you might expect another to cover.
`mail_send_draft` reads the draft it sends and reports its recipients and
subject, with "Mail: read" on or off: a send has to say who it went to. And
with "Calendar: guests and invitations" off, `calendar_update_event` can
still change the title, place or description of an event that has guests:
Google is asked to notify nobody, but the guests see the change on their
own calendars.

### How a switch is stored

Switches live in the Worker's KV namespace, per account:

- The ordinary switches are one record, `switches:<email>`. The Save button
  and "Switch on everything ordinary" write it, and they write nothing else.
  Save on the grid of every account writes one for each account shown, as the
  grid shows it.
- Each sensitive switch is a key of its own, `switch:<email>:<switch>`,
  written only by that switch's own on and off buttons. Saving anything else
  can't change it, and a sensitive value found in the ordinary record is
  ignored.

What an account gets when something is missing or wrong:

- **No record = the defaults: reads on, everything else off.** That is an
  account connected before gmux had switches, or one whose record was never
  written. The defaults are never written by a tool call: only connecting an
  account, or the owner saving the page, writes a record.
- **A sensitive switch with no key of its own is off.** So is one whose key
  can't be read or isn't exactly the shape gmux writes.
- **An ordinary record that can't be read, or isn't exactly the shape gmux
  writes, switches everything off for the account, reading included**, until
  you save the page again.

Removing an account deletes its switches first, and connecting an account
gmux has no record of clears any that were left behind before writing the
defaults, so an account that is removed and connected again starts from the
defaults and never inherits what it had.

**A switch change is not instant.** Cloudflare says Workers KV can go on
serving the old value for 60 seconds or more after a write. gmux reads
switches with the shortest cache KV allows (30 seconds), and a change can
still take a minute or more to take effect; until then a call can still go
through, and the Switches page itself can show the old setting.

**After an upgrade, every write tool is off.** An account connected before
gmux had switches gets the same defaults as a new one, so drafts, labels,
Drive, Docs, Sheets, Slides, Forms, Calendar, Tasks, Contacts and Apps
Script writes are refused for it until you switch them on. The dashboard
says so on each such account's row.

**About sending.** `mail_send_draft` and `mail_send_message` send real email
that can't be taken back, to whatever addresses the MCP client gives, and
gmux doesn't ask you again each time: with "Mail: send" on for an account,
the client decides. Leave it off for any account you wouldn't hand to the
client to send from. Google's consent screen mentions sending either way,
because the permission that allows drafts allows sending too; the switch,
not Google, is what stops it.

## Who owns your gmux

The first Google account to sign in becomes the owner. Nobody else can sign
in or connect a client after that. The owner's email is shown at the top of
every page, including to anyone who loads the Worker's public URL, so you can
see at a glance whether someone else got in. A second account that signs in
is told who owns it.

The claim can't be undone from the UI. To change the owner, delete the
`config:owner` key from the `GMUX_KV` namespace in the Cloudflare dashboard;
every session and connector token stops working at once.

Signing in to gmux asks Google for your email address only (`openid email`).
That is a separate grant from the ones that connect your mailboxes.

## Connecting accounts

The dashboard lists every connected Google account with its health:
Connected, Needs reconnecting (the grant was revoked or expired), Reconnect
for new permissions (the grant works, but predates a permission gmux now asks
for) or Google didn't answer (try again). Use **Connect account** to add one, **Reconnect**
to repair one, **Rename** to change its label (the email by default) and
**Remove** to forget it. Removing deletes gmux's copy of the token; it
doesn't revoke the grant at Google, which you do at
[myaccount.google.com/permissions](https://myaccount.google.com/permissions).

Each account's row also says whether the two optional permissions were
granted when it was connected, for example "Chat: not granted; Apps Script:
granted" ("partly granted" when only some of that service's boxes were
ticked). `list_accounts` reports the same line under each connected account.
That line is what Google granted when the account was last connected, as
gmux stored it then. Each tool checks the live grant on every call, so if
the two ever disagree (a permission withdrawn at Google since, say), the
tool's answer is the right one.

Connecting asks Google for these scopes, all at once, so that each account
is connected only once:

| Scope | What gmux uses it for |
| -- | -- |
| `gmail.modify` | Reading mail, and applying, creating and renaming labels. |
| `gmail.compose` | Writing drafts. |
| `drive` | Reading and writing every Drive file the account can see, Docs, Sheets, Slides and Forms (and a form's responses) included. |
| `calendar.calendarlist.readonly` | Listing the account's calendars. |
| `calendar.events` | Reading and writing events. |
| `calendar.freebusy` | Asking when the account is busy. |
| `tasks` | Reading and writing task lists and tasks. |
| `contacts` | Reading, searching, creating, changing and deleting contacts and contact groups. |
| `contacts.other.readonly` | Searching "Other contacts" (people the account has only corresponded with). Read-only. |
| `script.projects` | Optional. Reading, creating and updating Apps Script projects, their content and their versions. |
| `script.deployments` | Optional. Listing, creating, updating and deleting Apps Script deployments. |
| `script.processes` | Optional. Listing a script's executions. |
| `script.metrics` | Optional. Reading a script's metrics. |
| `chat.spaces.readonly` | Optional. Listing Google Chat spaces and conversations. |
| `chat.messages.readonly` | Optional. Reading Chat messages, their reactions and their attachments. |
| `chat.memberships.readonly` | Optional. Naming the people in a Chat conversation. |
| `chat.messages.create` | Optional. Sending a Chat message. |
| `chat.messages.reactions.create` | Optional. Adding a reaction to a Chat message. |

The four Apps Script scopes and the five Chat scopes are asked for but not
required. An account without them still connects and shows as Connected;
only the Apps Script tools, or the Chat tools, will refuse it, and each says
to reconnect with those boxes ticked. That covers a personal account (Google's
Chat API serves Google Workspace accounts only), an account where those
boxes were unticked on the consent screen, and an account connected before
gmux asked for them. Every other scope is required: if one is missing when
Google sends you back, gmux connects nothing and names the permissions that
weren't granted (Gmail, Drive, Calendar, Tasks, Contacts).

### If Google shows an error instead of the consent screen

Unticking a box is something gmux hears about. A refusal on Google's own
page is not: Google can fail the whole request before it sends you back, so
gmux never gets the chance to connect the account without the optional
parts. The case Google documents is `admin_policy_enforced` ("Error 400:
admin_policy_enforced"): a Google Workspace administrator has restricted one
of the requested services, or third-party apps as a whole, for that
account. See
[Using OAuth 2.0 to Access Google APIs](https://developers.google.com/identity/protocols/oauth2)
and the authorization errors in
[Using OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server).

For that, the dashboard has a second button, **Connect without Chat and
Apps Script**. It asks for the required scopes only. If Google shows an
error instead of the consent screen, use it. A personal account may be
refused in the same way when the Chat scopes are asked for; that has not
been confirmed against Google yet, and if it happens this button is the way
through. The account connects for everything else, and its row reads "Chat:
not granted; Apps Script: not granted".

Rows follow the same choice. A row connected this way has **Add Chat and
Apps Script**, which asks for the full list and adds whatever Google then
grants, and if it later needs reconnecting its **Reconnect** asks for the
required scopes only, as before. A row whose stored grant can't be read, or
predates the optional scopes, offers both **Reconnect** and **Reconnect
without Chat and Apps Script**. If the administrator has blocked a required
service (Gmail or Drive, say), no button can connect the account: the
administrator has to allow your OAuth client.

Using **Connect without Chat and Apps Script** for an account that already
granted Chat or Apps Script replaces that grant with a narrower one: gmux
stores the new token, which doesn't carry them, and the Chat and Apps Script
tools stop working for that account until you add them again. The earlier
grant isn't revoked at Google by this. To remove it there, use
[myaccount.google.com/permissions](https://myaccount.google.com/permissions),
then connect again.

Slides and Forms need no scope of their own: Google's Slides API and Forms
API both accept `drive`, so gmux doesn't ask for `presentations` or
`forms.*`.

The tool list under [Routes](#routes) is what exists today; tools for the
remaining services are still to come.

Apps Script needs one more switch, per Google account: each connected
account turns on "Google Apps Script API" at
[script.google.com/home/usersettings](https://script.google.com/home/usersettings).
It applies to every app that account authorises, not only gmux. Running a
script's function has further limits set by Google: the script must be
deployed as an API executable in the same Cloud project as your OAuth
client, and the grant must carry every scope the script itself uses. gmux
asks for none on a script's behalf, so a script that uses, say,
`spreadsheets`, `script.external_request` or `script.scriptapp` can't be run
through gmux.

Google Chat is optional and works for Google Workspace accounts only. To use
it, also enable the Google Chat API and fill in its Configuration tab (app
name, avatar URL, description); Google refuses every Chat call until a Chat
app is configured. Google doesn't offer the Chat API to personal accounts,
and its prerequisite for a Chat app is a Business or Enterprise Google
Workspace account with access to Google Chat; the Google Chat paragraph
under [Routes](#routes) links Google's page.

Google's consent screen describes these in its own, broader words: reading,
composing and sending email; seeing, editing, creating and deleting all of
the account's Drive files; seeing its list of calendars; viewing and editing
events on all of them; viewing its availability; creating, editing,
organising and deleting all of its tasks; seeing, editing, downloading and
permanently deleting its contacts; seeing and downloading contact info
automatically saved in its "Other contacts"; creating and updating Apps
Script projects and deployments, and viewing their processes and metrics;
and, for Google Chat, viewing chats and spaces, seeing messages and their
reactions, viewing members, composing and sending messages, and adding
reactions. **Google's consent
screen will say gmux can send email, whether or not sending is switched on.
gmux can't send mail from an account unless you have switched "Mail: send"
on for that account, and it ships off.** The screen will also say gmux can
send Chat messages, and create and update Apps Script projects and
deployments. The grant covers all of that: nothing at Google stops gmux
doing it, and gmux's own [switches](#switches) are what decide. As shipped,
the tools that would send mail or post to Chat, and the Apps Script tools
that would run a script, change its code or change a deployment, make no
request to Google and answer with a refusal.
Leave the Gmail, Drive, Calendar, Tasks and Contacts boxes on that screen
ticked, or gmux refuses the account. The Chat and Apps Script boxes are
optional: without them only those tools are unavailable for the account.

Ten APIs must be enabled in your Google Cloud project: Gmail, Google Drive,
Google Docs, Google Sheets, Google Slides, Google Forms, Google Calendar,
Google Tasks, People (the API for contacts) and Apps Script. The setup page
says where.
When Google refuses a call because its API isn't enabled, the tool's error
names that API. To see all of them at once, press **Check APIs** on the
dashboard: it says which are enabled, which aren't (with a link to enable
each), and which it couldn't check and why. Enabling an API covers every
account and needs no reconnect. Apps Script also has a setting of each
account's own, which the check reports account by account.

An account connected before gmux asked for all of these shows Reconnect for
new permissions until you reconnect it once. It isn't revoked: what its old
grant covers (reading mail, Drive and Docs, and writing drafts) keeps working
in the meantime. Changing labels, and creating or changing Drive files, need
the reconnect. An account connected with mail, Drive and Calendar but before
Tasks and Contacts were added is in the same position: everything but Tasks,
Contacts, Apps Script and Chat keeps working.
`list_accounts` lists it as connected, and names it in its first lines as
needing a reconnect; any tool that needs a permission the old grant lacks
names it there too, as an account it couldn't cover. An account that has
every required permission but was connected before Apps Script or Chat was
asked for is simply Connected, with those two shown as not granted;
reconnect it once to add them.

Google's `gmail.compose` and `gmail.modify` scopes cover sending as well as
drafts and labels, so the grant could send; the Worker is what withholds it. No code path calls
`messages.send` or `drafts.send`, and a test fails if one appears.

### Testing or In production

Your Google Cloud project's OAuth consent screen (Google Auth Platform, then
Audience) has a publishing status, and you choose it. gmux asks for scopes
Google classes as sensitive or restricted (Gmail and Drive among them), so
the choice has a cost either way. What Google says, in
[Using OAuth 2.0 to Access Google APIs](https://developers.google.com/identity/protocols/oauth2),
[Manage App Audience](https://support.google.com/cloud/answer/15549945),
[Unverified apps](https://support.google.com/cloud/answer/7454865),
[When is verification not needed](https://support.google.com/cloud/answer/13464323)
and the
[OAuth App Verification Help Center](https://support.google.com/cloud/answer/13463073):

| | Testing | In production, not verified |
| -- | -- | -- |
| Who can connect | Only accounts you have added as test users, up to 100. Every Google account you connect to gmux must be on that list first, or Google refuses it. | Any Google account, up to 100 users in total over the life of the project. Google doesn't reset that number. |
| What Google shows first | A warning that the app isn't verified and that you have test access to it. | An unverified-app warning. For an app meant for fewer than 100 users, Google says users are allowed to click through it ([When is verification not needed](https://support.google.com/cloud/answer/13464323)). |
| How long a grant lasts | Seven days. Google expires a Testing project's refresh tokens a week after consent, so every connected account turns to Needs reconnecting weekly. | No fixed term. Google still ends a grant when it is revoked, goes unused for six months, the account's password changes (the grant carries Gmail scopes), a Workspace administrator restricts a service it covers, or the user gave access for a limited time and that time ran out. |
| Verification | Not needed. | Not mandatory for an app meant for fewer than 100 users ([When is verification not needed](https://support.google.com/cloud/answer/13464323)). Lifting the cap or removing the warning means Google's verification, which for restricted scopes includes a security assessment. |

For a personal deployment that you mean to keep using, choose **In
production** and don't submit it for verification. You click through the
warning once per account you connect, and nothing expires weekly. Testing
is fine for trying gmux out, as long as you add each account as a test user
and expect to reconnect it every week. A Workspace administrator can still
block an unverified app for their organisation's accounts; that is the
`admin_policy_enforced` error above. Signing in to gmux itself asks only for
your email address and is not affected by any of this.

Under either status, Google keeps at most 100 live refresh tokens per Google
account per OAuth client. Every connect or reconnect of an account mints one,
and past the limit Google invalidates the oldest without warning. gmux
stores only the newest token for an account, so this doesn't break a
connected account by itself; it matters if the same OAuth client is also
used elsewhere for that account.

Google's Audience page has a third choice besides External and Internal:
**Personal**, for a project used only by the Google account that created
it. Per [Manage App Audience](https://support.google.com/cloud/answer/15549945),
a Personal project needs no verification, shows no unverified-app screen,
and has no user cap and no seven-day expiry; but it authorises that one
account only (any other account gets an authorisation error), it can be
chosen only when a new project is first configured, and it can never be
changed to External or Internal afterwards. gmux exists to reach several
Google accounts, so Personal rarely fits: it works only if the single
account you will ever connect is the one that owns the Cloud project.

## Develop

```sh
npm ci
cp .dev.vars.example .dev.vars   # then fill in TOKEN_ENCRYPTION_KEY
npm run dev                      # http://localhost:8787
npm run check                    # typecheck, lint, tests - what CI runs
```

`npm run format` applies Biome's formatting and safe lint fixes.

See [`AGENTS.md`](AGENTS.md) for the stack, the review invariants and how
tickets flow through the factory pipeline.
