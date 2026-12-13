import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	accountHealth,
	CALENDAR_SCOPES,
	CHAT_MEMBERS_SCOPES,
	CHAT_REACT_SCOPES,
	CHAT_READ_SCOPES,
	CHAT_SCOPES,
	CHAT_SEND_SCOPES,
	CONTACTS_READ_SCOPES,
	CONTACTS_SCOPES,
	CONTACTS_WRITE_SCOPES,
	DRIVE_READ_SCOPES,
	DRIVE_SCOPES,
	FORMS_READ_SCOPES,
	FORMS_RESPONSES_SCOPES,
	FORMS_WRITE_SCOPES,
	getAccount,
	hasScopes,
	listAccounts,
	MAIL_DRAFT_SCOPES,
	MAIL_LABEL_WRITE_SCOPES,
	MAIL_READ_SCOPES,
	MAIL_SCOPES,
	OPTIONAL_SCOPES,
	OTHER_CONTACTS_READ_SCOPES,
	REQUIRED_SCOPES,
	removeAccount,
	renameAccount,
	resolveAccount,
	SCRIPT_DEPLOY_SCOPES,
	SCRIPT_METRICS_SCOPES,
	SCRIPT_PROCESSES_SCOPES,
	SCRIPT_READ_SCOPES,
	SCRIPT_RUN_SCOPES,
	SCRIPT_SCOPES,
	SCRIPT_WRITE_SCOPES,
	SLIDES_READ_SCOPES,
	SLIDES_WRITE_SCOPES,
	saveAccount,
	TASKS_SCOPES,
} from "../src/accounts.js";
import { writeRefreshToken } from "../src/token-store.js";
import { GMX14_SCOPES, GOOGLE_CLIENT, OLD_SCOPES, resetKv, testEnv } from "./helpers.js";

const KV = testEnv.GMUX_KV;
const KEY = testEnv.TOKEN_ENCRYPTION_KEY as string;
const WHEN = "2026-01-01T00:00:00.000Z";

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

function connect(email: string, scopes: string[] = [...REQUIRED_SCOPES]) {
	return writeRefreshToken(KV, KEY, email, { refreshToken: "1//refresh", email, scopes, connectedAt: WHEN });
}

function tokenEndpoint(status: number, body: unknown) {
	return vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body, { status }));
}

describe("registry", () => {
	it("keys accounts by lower-cased email and defaults the label to it", async () => {
		const saved = await saveAccount(KV, { email: "Work@Example.com", sub: "1", connectedAt: WHEN });
		expect(saved).toEqual({ email: "work@example.com", sub: "1", label: "work@example.com", connectedAt: WHEN });
		expect(await getAccount(KV, "WORK@example.com")).toEqual(saved);
		expect(await KV.get("account:work@example.com")).not.toBeNull();
	});

	it("lists accounts sorted by label", async () => {
		await saveAccount(KV, { email: "b@example.com", sub: "2", connectedAt: WHEN });
		await saveAccount(KV, { email: "a@example.com", sub: "1", connectedAt: WHEN });
		await renameAccount(KV, "b@example.com", "1st");
		expect((await listAccounts(KV)).map((account) => account.email)).toEqual(["b@example.com", "a@example.com"]);
	});

	it("renames with a trimmed label, resets an empty one, and refuses a long one", async () => {
		await saveAccount(KV, { email: "a@example.com", sub: "1", connectedAt: WHEN });
		expect(await renameAccount(KV, "a@example.com", "  Work  ")).toBe("ok");
		expect((await getAccount(KV, "a@example.com"))?.label).toBe("Work");
		expect(await renameAccount(KV, "a@example.com", "   ")).toBe("ok");
		expect((await getAccount(KV, "a@example.com"))?.label).toBe("a@example.com");
		expect(await renameAccount(KV, "a@example.com", "x".repeat(65))).toBe("invalid");
		expect(await renameAccount(KV, "nobody@example.com", "x")).toBe("not_found");
	});

	it("keeps the label when the account is saved again", async () => {
		await saveAccount(KV, { email: "a@example.com", sub: "1", connectedAt: WHEN });
		await renameAccount(KV, "a@example.com", "Work");
		const again = await saveAccount(KV, { email: "a@example.com", sub: "1", connectedAt: "2026-02-01T00:00:00.000Z" });
		expect(again.label).toBe("Work");
		expect(again.connectedAt).toBe("2026-02-01T00:00:00.000Z");
	});

	it("never skips an unreadable record", async () => {
		await KV.put("account:broken@example.com", "{not json");
		await expect(listAccounts(KV)).rejects.toMatchObject({ name: "MisconfiguredError" });
		await KV.put("account:broken@example.com", JSON.stringify({ email: 1 }));
		await expect(listAccounts(KV)).rejects.toMatchObject({ name: "MisconfiguredError" });
	});

	it("removes both the registry record and the token", async () => {
		await saveAccount(KV, { email: "a@example.com", sub: "1", connectedAt: WHEN });
		await connect("a@example.com");
		await removeAccount(KV, "A@example.com");
		expect(await KV.get("account:a@example.com")).toBeNull();
		expect(await KV.get("refresh:a@example.com")).toBeNull();
	});
});

describe("resolveAccount", () => {
	async function seed() {
		await saveAccount(KV, { email: "work@example.com", sub: "1", connectedAt: WHEN });
		await saveAccount(KV, { email: "home@example.com", sub: "2", connectedAt: WHEN });
		await renameAccount(KV, "work@example.com", "Work");
		await renameAccount(KV, "home@example.com", "Home");
	}

	it("finds an account by email, in any case", async () => {
		await seed();
		expect(await resolveAccount(KV, " WORK@Example.com ")).toMatchObject({
			ok: true,
			account: { email: "work@example.com" },
		});
	});

	it("finds an account by label, trimmed and in any case", async () => {
		await seed();
		expect(await resolveAccount(KV, "  hOmE ")).toMatchObject({ ok: true, account: { email: "home@example.com" } });
	});

	it("lets an exact email win over another account's label", async () => {
		await seed();
		await renameAccount(KV, "home@example.com", "work@example.com");
		expect(await resolveAccount(KV, "work@example.com")).toMatchObject({
			ok: true,
			account: { email: "work@example.com" },
		});
	});

	it("refuses a label that two accounts share, naming each email", async () => {
		await seed();
		await renameAccount(KV, "home@example.com", "work");
		const resolved = await resolveAccount(KV, "WORK");
		expect(resolved).toMatchObject({ ok: false });
		const message = (resolved as { message: string }).message;
		expect(message).toContain("home@example.com");
		expect(message).toContain("work@example.com");
	});

	it("says no account is named that", async () => {
		await seed();
		expect(await resolveAccount(KV, "Nobody@Example.com")).toEqual({
			ok: false,
			message: "No connected account named nobody@example.com.",
		});
	});
});

describe("accountHealth", () => {
	const health = () => accountHealth(testEnv, GOOGLE_CLIENT, "a@example.com");

	it("is ok when the refresh works and every mail scope is there", async () => {
		await connect("a@example.com");
		tokenEndpoint(200, { access_token: "ya29.x" });
		expect(await health()).toEqual({ state: "ok" });
	});

	it("maps invalid_grant to reauth", async () => {
		await connect("a@example.com");
		tokenEndpoint(400, { error: "invalid_grant" });
		expect(await health()).toMatchObject({
			state: "reauth_required",
			sentence: expect.stringContaining("reconnecting"),
		});
	});

	it.each([429, 500])("maps %i to upstream unavailable", async (status) => {
		await connect("a@example.com");
		tokenEndpoint(status, {});
		expect(await health()).toMatchObject({ state: "upstream_unavailable" });
	});

	it("maps invalid_client to misconfigured", async () => {
		await connect("a@example.com");
		tokenEndpoint(401, { error: "invalid_client" });
		expect(await health()).toMatchObject({ state: "misconfigured" });
	});

	it("maps a missing token to reauth", async () => {
		const fetchSpy = tokenEndpoint(200, {});
		expect(await health()).toMatchObject({
			state: "reauth_required",
			sentence: expect.stringContaining("hasn't been connected"),
		});
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("maps a grant missing a mail scope to reauth", async () => {
		await connect("a@example.com");
		tokenEndpoint(200, { access_token: "ya29.x", scope: MAIL_SCOPES[0] });
		expect(await health()).toMatchObject({ state: "reauth_required" });
	});

	it("maps a mail-only grant, from before Drive, to reauth", async () => {
		await connect("a@example.com", [...MAIL_SCOPES]);
		tokenEndpoint(200, { access_token: "ya29.x", scope: MAIL_SCOPES.join(" ") });
		expect(await health()).toMatchObject({ state: "reauth_required" });
	});

	it("marks a grant from before GMX-14 as needing a reconnect for new permissions, not as revoked", async () => {
		await connect("a@example.com", OLD_SCOPES);
		tokenEndpoint(200, { access_token: "ya29.x", scope: OLD_SCOPES.join(" ") });
		expect(await health()).toEqual({
			state: "reauth_required",
			newPermissions: true,
			sentence: expect.stringContaining("needs a reconnect for new permissions"),
		});
	});

	it("marks a grant on GMX-14's list, from before Tasks and Contacts, the same way", async () => {
		await connect("a@example.com", GMX14_SCOPES);
		tokenEndpoint(200, { access_token: "ya29.x", scope: GMX14_SCOPES.join(" ") });
		expect(await health()).toEqual({
			state: "reauth_required",
			newPermissions: true,
			sentence: expect.stringContaining("It hasn't been revoked"),
		});
	});

	it("falls back to the scopes recorded at connect when the refresh names none", async () => {
		await connect("a@example.com", OLD_SCOPES);
		tokenEndpoint(200, { access_token: "ya29.x" });
		expect(await health()).toMatchObject({ state: "reauth_required", newPermissions: true });
	});

	it("doesn't mark a revoked grant as new permissions", async () => {
		await connect("a@example.com", OLD_SCOPES);
		tokenEndpoint(400, { error: "invalid_grant" });
		const revoked = await health();
		expect(revoked).toMatchObject({ state: "reauth_required" });
		expect(revoked).not.toHaveProperty("newPermissions");
	});

	it("rethrows an error that isn't one of the three classes", async () => {
		const brokenEnv = { ...testEnv, GMUX_KV: undefined as never };
		await expect(accountHealth(brokenEnv, GOOGLE_CLIENT, "a@example.com")).rejects.toThrow(TypeError);
	});
});

describe("hasScopes", () => {
	const check = (scopes: Parameters<typeof hasScopes>[3]) => hasScopes(testEnv, GOOGLE_CLIENT, "a@example.com", scopes);

	it("lets a grant from before GMX-14 keep reading mail and Drive", async () => {
		await connect("a@example.com", OLD_SCOPES);
		tokenEndpoint(200, { access_token: "ya29.x", scope: OLD_SCOPES.join(" ") });
		expect(await check(MAIL_READ_SCOPES)).toBe("ya29.x");
		tokenEndpoint(200, { access_token: "ya29.x", scope: OLD_SCOPES.join(" ") });
		expect(await check(DRIVE_READ_SCOPES)).toBe("ya29.x");
	});

	it.each([
		["labels (gmail.modify)", MAIL_SCOPES],
		["Drive writes", DRIVE_SCOPES],
		["Calendar", CALENDAR_SCOPES],
	])("refuses that grant for %s as missing_scopes", async (_name, scopes) => {
		await connect("a@example.com", OLD_SCOPES);
		tokenEndpoint(200, { access_token: "ya29.x", scope: OLD_SCOPES.join(" ") });
		await expect(check(scopes)).rejects.toMatchObject({ name: "ReauthRequiredError", reason: "missing_scopes" });
	});

	it("passes a full grant for every service, reads included", async () => {
		await connect("a@example.com");
		for (const scopes of [REQUIRED_SCOPES, MAIL_READ_SCOPES, DRIVE_READ_SCOPES]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: REQUIRED_SCOPES.join(" ") });
			expect(await check(scopes)).toBe("ya29.x");
		}
	});

	// The two pinned lists. Each is spelled out in full, so moving a scope
	// between them, or adding or dropping one, fails here and has to be meant.
	it("requires exactly mail, Drive, Calendar, Tasks and Contacts, and nothing for Slides or Forms", () => {
		expect([...REQUIRED_SCOPES]).toEqual([
			"https://www.googleapis.com/auth/gmail.modify",
			"https://www.googleapis.com/auth/gmail.compose",
			"https://www.googleapis.com/auth/drive",
			"https://www.googleapis.com/auth/calendar.calendarlist.readonly",
			"https://www.googleapis.com/auth/calendar.events",
			"https://www.googleapis.com/auth/calendar.freebusy",
			"https://www.googleapis.com/auth/tasks",
			"https://www.googleapis.com/auth/contacts",
			"https://www.googleapis.com/auth/contacts.other.readonly",
		]);
		expect([...REQUIRED_SCOPES]).toEqual([
			...GMX14_SCOPES,
			"https://www.googleapis.com/auth/tasks",
			"https://www.googleapis.com/auth/contacts",
			"https://www.googleapis.com/auth/contacts.other.readonly",
		]);
	});

	it("keeps Apps Script and Chat optional: asked for, never required, and never a scope that edits or deletes messages", () => {
		expect([...OPTIONAL_SCOPES]).toEqual([
			"https://www.googleapis.com/auth/script.projects",
			"https://www.googleapis.com/auth/script.deployments",
			"https://www.googleapis.com/auth/script.processes",
			"https://www.googleapis.com/auth/script.metrics",
			"https://www.googleapis.com/auth/chat.spaces.readonly",
			"https://www.googleapis.com/auth/chat.messages.readonly",
			"https://www.googleapis.com/auth/chat.memberships.readonly",
			"https://www.googleapis.com/auth/chat.messages.create",
			"https://www.googleapis.com/auth/chat.messages.reactions.create",
		]);
		expect([...OPTIONAL_SCOPES]).toEqual([...SCRIPT_SCOPES, ...CHAT_SCOPES]);
		expect(REQUIRED_SCOPES.some((scope) => scope.includes("/auth/chat."))).toBe(false);
		expect(REQUIRED_SCOPES.some((scope) => scope.includes("/auth/script."))).toBe(false);
		expect(REQUIRED_SCOPES.some((scope) => (OPTIONAL_SCOPES as readonly string[]).includes(scope))).toBe(false);
	});

	it("counts a grant without Apps Script as healthy, and refuses it only for Apps Script", async () => {
		const granted = [...REQUIRED_SCOPES, ...CHAT_SCOPES];
		await connect("a@example.com", granted);
		tokenEndpoint(200, { access_token: "ya29.x", scope: granted.join(" ") });
		expect(await accountHealth(testEnv, GOOGLE_CLIENT, "a@example.com")).toEqual({ state: "ok" });
		for (const scopes of [
			SCRIPT_READ_SCOPES,
			SCRIPT_WRITE_SCOPES,
			SCRIPT_DEPLOY_SCOPES,
			SCRIPT_RUN_SCOPES,
			SCRIPT_PROCESSES_SCOPES,
			SCRIPT_METRICS_SCOPES,
		]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: granted.join(" ") });
			await expect(check(scopes)).rejects.toMatchObject({ reason: "missing_scopes" });
		}
		for (const scopes of [
			MAIL_READ_SCOPES,
			DRIVE_SCOPES,
			CALENDAR_SCOPES,
			TASKS_SCOPES,
			CONTACTS_SCOPES,
			CHAT_READ_SCOPES,
		]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: granted.join(" ") });
			expect(await check(scopes)).toBe("ya29.x");
		}
	});

	it("gates each Apps Script tool on its own scope, so a grant with some of the four keeps those", async () => {
		const granted = [...REQUIRED_SCOPES, "https://www.googleapis.com/auth/script.projects"];
		await connect("a@example.com", granted);
		tokenEndpoint(200, { access_token: "ya29.x", scope: granted.join(" ") });
		expect(await check(SCRIPT_READ_SCOPES)).toBe("ya29.x");
		tokenEndpoint(200, { access_token: "ya29.x", scope: granted.join(" ") });
		await expect(check(SCRIPT_DEPLOY_SCOPES)).rejects.toMatchObject({ reason: "missing_scopes" });
		// Exact strings only: a scope that merely starts like one gmux needs doesn't count.
		const lookalike = [...REQUIRED_SCOPES, "https://www.googleapis.com/auth/script.projects.readonly"];
		tokenEndpoint(200, { access_token: "ya29.x", scope: lookalike.join(" ") });
		await expect(check(SCRIPT_READ_SCOPES)).rejects.toMatchObject({ reason: "missing_scopes" });
	});

	it("counts a full grant without Chat as healthy, and refuses it only for Chat", async () => {
		await connect("a@example.com");
		tokenEndpoint(200, { access_token: "ya29.x", scope: REQUIRED_SCOPES.join(" ") });
		expect(await accountHealth(testEnv, GOOGLE_CLIENT, "a@example.com")).toEqual({ state: "ok" });
		for (const scopes of [CHAT_READ_SCOPES, CHAT_MEMBERS_SCOPES, CHAT_SEND_SCOPES, CHAT_REACT_SCOPES]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: REQUIRED_SCOPES.join(" ") });
			await expect(check(scopes)).rejects.toMatchObject({ reason: "missing_scopes" });
		}
	});

	it("passes a grant that carries Chat for every Chat need-list", async () => {
		const granted = [...REQUIRED_SCOPES, ...CHAT_SCOPES];
		await connect("a@example.com", granted);
		for (const scopes of [CHAT_READ_SCOPES, CHAT_MEMBERS_SCOPES, CHAT_SEND_SCOPES, CHAT_REACT_SCOPES]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: granted.join(" ") });
			expect(await check(scopes)).toBe("ya29.x");
		}
	});

	it.each([
		["mail reads", MAIL_READ_SCOPES],
		["drafts", MAIL_DRAFT_SCOPES],
		["labels", MAIL_LABEL_WRITE_SCOPES],
		["Drive reads", DRIVE_READ_SCOPES],
		["Drive writes", DRIVE_SCOPES],
		["Calendar", CALENDAR_SCOPES],
		["Slides reads", SLIDES_READ_SCOPES],
		["Slides writes", SLIDES_WRITE_SCOPES],
		["Forms reads", FORMS_READ_SCOPES],
		["Forms writes", FORMS_WRITE_SCOPES],
		["Forms responses", FORMS_RESPONSES_SCOPES],
	])("lets a grant on GMX-14's list keep doing %s", async (_name, scopes) => {
		await connect("a@example.com", GMX14_SCOPES);
		tokenEndpoint(200, { access_token: "ya29.x", scope: GMX14_SCOPES.join(" ") });
		expect(await check(scopes)).toBe("ya29.x");
	});

	it.each([
		["Tasks", TASKS_SCOPES],
		["Contacts reads", CONTACTS_READ_SCOPES],
		["Contacts writes", CONTACTS_WRITE_SCOPES],
		["Other contacts", OTHER_CONTACTS_READ_SCOPES],
		["the whole Contacts grant", CONTACTS_SCOPES],
		["Apps Script reads", SCRIPT_READ_SCOPES],
		["Apps Script writes", SCRIPT_WRITE_SCOPES],
		["Apps Script deployments", SCRIPT_DEPLOY_SCOPES],
		["Apps Script runs", SCRIPT_RUN_SCOPES],
		["Apps Script processes", SCRIPT_PROCESSES_SCOPES],
		["Apps Script metrics", SCRIPT_METRICS_SCOPES],
		["the whole Apps Script grant", SCRIPT_SCOPES],
		["Chat", CHAT_READ_SCOPES],
	])("refuses that grant for %s as missing_scopes", async (_name, scopes) => {
		await connect("a@example.com", GMX14_SCOPES);
		tokenEndpoint(200, { access_token: "ya29.x", scope: GMX14_SCOPES.join(" ") });
		await expect(check(scopes)).rejects.toMatchObject({ name: "ReauthRequiredError", reason: "missing_scopes" });
	});

	it("lets a grant from before GMX-14 read Slides and a form, but not a form's responses or any write", async () => {
		await connect("a@example.com", OLD_SCOPES);
		for (const scopes of [SLIDES_READ_SCOPES, FORMS_READ_SCOPES]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: OLD_SCOPES.join(" ") });
			expect(await check(scopes)).toBe("ya29.x");
		}
		for (const scopes of [SLIDES_WRITE_SCOPES, FORMS_WRITE_SCOPES, FORMS_RESPONSES_SCOPES, TASKS_SCOPES]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: OLD_SCOPES.join(" ") });
			await expect(check(scopes)).rejects.toMatchObject({ reason: "missing_scopes" });
		}
	});

	it("passes a full grant for every new need-list", async () => {
		await connect("a@example.com");
		for (const scopes of [
			TASKS_SCOPES,
			CONTACTS_READ_SCOPES,
			CONTACTS_WRITE_SCOPES,
			OTHER_CONTACTS_READ_SCOPES,
			SLIDES_READ_SCOPES,
			SLIDES_WRITE_SCOPES,
			FORMS_READ_SCOPES,
			FORMS_WRITE_SCOPES,
			FORMS_RESPONSES_SCOPES,
			SCRIPT_READ_SCOPES,
			SCRIPT_WRITE_SCOPES,
			SCRIPT_DEPLOY_SCOPES,
			SCRIPT_RUN_SCOPES,
			SCRIPT_PROCESSES_SCOPES,
			SCRIPT_METRICS_SCOPES,
		]) {
			tokenEndpoint(200, { access_token: "ya29.x", scope: [...REQUIRED_SCOPES, ...SCRIPT_SCOPES].join(" ") });
			expect(await check(scopes)).toBe("ya29.x");
		}
	});

	it("needs one scope of an any-of list, not none", async () => {
		await connect("a@example.com");
		tokenEndpoint(200, { access_token: "ya29.x", scope: CALENDAR_SCOPES.join(" ") });
		await expect(check(DRIVE_READ_SCOPES)).rejects.toMatchObject({ reason: "missing_scopes" });
	});
});
