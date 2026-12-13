import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CHAT_SCOPES,
	OPTIONAL_SCOPES,
	REQUIRED_SCOPES,
	renameAccount,
	SCRIPT_SCOPES,
	saveAccount,
} from "../src/accounts.js";
import { GOOGLE_TOKEN_URL } from "../src/google.js";
import { claimOwnerIfUnclaimed } from "../src/owner.js";
import { createSession, SESSION_COOKIE } from "../src/session.js";
import { writeRefreshToken } from "../src/token-store.js";
import { callWorker, GMX14_SCOPES, get, OLD_SCOPES, OWNER, resetKv, seedGoogleClient, testEnv } from "./helpers.js";

const KV = testEnv.GMUX_KV;
const WHEN = "2026-01-01T00:00:00.000Z";

beforeEach(async () => {
	await seedGoogleClient();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

async function ownerSession() {
	await claimOwnerIfUnclaimed(KV, OWNER);
	const { id, session } = await createSession(KV, OWNER);
	return { cookie: `${SESSION_COOKIE}=${id}`, csrf: session.csrf };
}

async function seedAccount(email: string, refreshToken: string, scopes: string[] = [...REQUIRED_SCOPES]) {
	await writeRefreshToken(KV, testEnv.TOKEN_ENCRYPTION_KEY as string, email, {
		refreshToken,
		email,
		scopes,
		connectedAt: WHEN,
	});
	await saveAccount(KV, { email, sub: email, connectedAt: WHEN });
}

/** The token endpoint: a healthy refresh for `ok-refresh`, invalid_grant for anything else. */
function mockGoogle(answer?: (refreshToken: string) => Response) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		expect(String(input)).toBe(GOOGLE_TOKEN_URL);
		const refreshToken = new URLSearchParams(init?.body as URLSearchParams).get("refresh_token") as string;
		if (answer) return answer(refreshToken);
		return refreshToken === "1//ok-refresh"
			? Response.json({ access_token: "ya29.secret-access-token" })
			: Response.json({ error: "invalid_grant" }, { status: 400 });
	});
}

describe("the dashboard", () => {
	it("lists every account with its state, and a revoked one reads Reconnect with the sentence", async () => {
		await seedAccount("good@example.com", "1//ok-refresh");
		await seedAccount("revoked@example.com", "1//revoked-refresh");
		await renameAccount(KV, "good@example.com", "Personal");
		mockGoogle();

		const response = await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }));
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain("Personal");
		expect(html).toContain("good@example.com");
		expect(html).toContain("revoked@example.com");
		expect(html).toContain("Connected");
		expect(html).toContain("Needs reconnecting");
		expect(html).toContain(
			"The revoked@example.com account needs reconnecting. Reconnect it from the gmux admin page, or remove it there.",
		);
		expect(html.match(/>\s*Reconnect\s*</g)).toHaveLength(1);
		expect(html.match(/>\s*Remove\s*</g)).toHaveLength(2);
		// GMX-20: sending is a switch now, so the page no longer says "gmux never sends"; it says what decides.
		expect(html).not.toContain("gmux never sends");
		expect(html).toContain(
			"gmux can&#39;t send mail from an account unless you have switched &quot;Mail: send&quot; on for that account, and it ships off",
		);
		expect(html).toContain("gmux can create, change, move and trash files");
		// GMX-20: it used to say gmux has "no tool that changes" sharing. It has, behind a switch that ships off.
		expect(html).toContain("While &quot;Drive: sharing&quot; is off it changes nobody&#39;s access directly");
		expect(html).toContain("visible to that folder&#39;s people");
		expect(html).not.toContain("can&#39;t share a file");
		expect(html).toContain(OWNER.email);
		for (const secret of ["ok-refresh", "revoked-refresh", "ya29.secret-access-token"]) {
			expect(html).not.toContain(secret);
		}
	});

	it("shows a grant from before GMX-14 as Reconnect for new permissions, not as healthy or revoked", async () => {
		await seedAccount("old@example.com", "1//old-refresh");
		await seedAccount("revoked@example.com", "1//revoked-refresh");
		mockGoogle((refreshToken) =>
			refreshToken === "1//old-refresh"
				? Response.json({ access_token: "ya29.secret-access-token", scope: OLD_SCOPES.join(" ") })
				: Response.json({ error: "invalid_grant" }, { status: 400 }),
		);
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		const [, oldRow, revokedRow] = html.split('<li class="account"');
		expect(oldRow).toContain("old@example.com");
		expect(oldRow).toContain('data-state="new_permissions"');
		expect(oldRow).toContain('<span class="pill">Reconnect for new permissions</span>');
		expect(oldRow).not.toContain("Needs reconnecting");
		expect(oldRow).not.toContain(">Connected<");
		expect(oldRow).toContain("needs a reconnect for new permissions");
		expect(oldRow).toContain("It hasn&#39;t been revoked");
		expect(oldRow).toMatch(/>\s*Reconnect\s*</);
		expect(revokedRow).toContain('data-state="reauth_required"');
		expect(revokedRow).toContain('<span class="pill">Needs reconnecting</span>');
		expect(html).not.toContain("old-refresh");
	});

	it("shows a grant on GMX-14's list, from before Tasks and Contacts, as Reconnect for new permissions", async () => {
		await seedAccount("mid@example.com", "1//mid-refresh");
		mockGoogle(() => Response.json({ access_token: "ya29.secret-access-token", scope: GMX14_SCOPES.join(" ") }));
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		const [, row] = html.split('<li class="account"');
		expect(row).toContain('data-state="new_permissions"');
		expect(row).toContain('<span class="pill">Reconnect for new permissions</span>');
		expect(row).not.toContain("Needs reconnecting");
		expect(row).not.toContain(">Connected<");
		expect(html).toContain("task lists and contacts, and optionally Apps Script projects");
	});

	it("shows a grant from before Apps Script and Chat as Connected: neither is required", async () => {
		const granted = [...REQUIRED_SCOPES];
		await seedAccount("plain@example.com", "1//plain-refresh", granted);
		mockGoogle(() => Response.json({ access_token: "ya29.secret-access-token", scope: granted.join(" ") }));
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		const [, row] = html.split('<li class="account"');
		expect(row).toContain('data-state="ok"');
		expect(row).toContain('<span class="pill">Connected</span>');
		expect(row).toContain('<p class="optional">Chat: not granted; Apps Script: not granted</p>');
		expect(row).not.toMatch(/>\s*Reconnect\s*</);
	});

	it("says on each row whether Chat and Apps Script were granted, from the stored grant", async () => {
		await seedAccount("a-full@example.com", "1//ok-refresh", [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES]);
		await seedAccount("b-chat@example.com", "1//ok-refresh", [...REQUIRED_SCOPES, ...CHAT_SCOPES]);
		await seedAccount("c-script@example.com", "1//ok-refresh", [...REQUIRED_SCOPES, ...SCRIPT_SCOPES.slice(0, 2)]);
		mockGoogle();
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		const [, full, chat, script] = html.split('<li class="account"');
		expect(full).toContain('<p class="optional">Chat: granted; Apps Script: granted</p>');
		expect(chat).toContain('<p class="optional">Chat: granted; Apps Script: not granted</p>');
		expect(script).toContain('<p class="optional">Chat: not granted; Apps Script: partly granted</p>');
	});

	it("renders nothing a stored scope says, only the fixed words", async () => {
		const hostile = '<img src=x onerror=alert(1)> https://www.googleapis.com/auth/chat.spaces.readonly"><script>';
		await seedAccount("odd@example.com", "1//ok-refresh", [...REQUIRED_SCOPES, ...hostile.split(" ")]);
		mockGoogle();
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		expect(html).toContain('<p class="optional">Chat: not granted; Apps Script: not granted</p>');
		expect(html).not.toContain("onerror");
		expect(html).not.toContain("googleapis.com/auth");
		expect(html).not.toContain("ok-refresh");
	});

	it("shows no optional line for a revoked account, or one whose stored grant can't be read", async () => {
		await seedAccount("revoked@example.com", "1//revoked-refresh", [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES]);
		await saveAccount(KV, { email: "tokenless@example.com", sub: "t", connectedAt: WHEN });
		mockGoogle();
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		expect(html).toContain("revoked@example.com");
		expect(html).toContain("tokenless@example.com");
		expect(html.match(/<span class="pill">Needs reconnecting<\/span>/g)).toHaveLength(2);
		expect(html).not.toContain('class="optional"');
	});

	it("offers a second connect that leaves out Chat and Apps Script, and says when to use it", async () => {
		mockGoogle();
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		const form = html.slice(html.indexOf('<form method="post" action="/accounts/connect" class="actions">'));
		const connectForm = form.slice(0, form.indexOf("</form>"));
		expect(connectForm).toContain('name="csrf"');
		expect(connectForm).toMatch(/<button type="submit" class="button">\s*Connect account\s*<\/button>/);
		expect(connectForm).toMatch(
			/<button type="submit" name="scopes" value="plain" class="link">\s*Connect without Chat and Apps Script\s*<\/button>/,
		);
		expect(html).toContain(
			"If Google shows an error instead of the consent screen, use &quot;Connect without Chat and Apps Script&quot;",
		);
		// The personal-account case is stated as unconfirmed, and the downgrade is stated before the click.
		expect(html).toContain("that isn&#39;t confirmed yet");
		expect(html).toContain("replaces that grant with a narrower one");
		expect(html).toContain("The earlier grant isn&#39;t revoked at Google");
	});

	describe("a row's own connect form", () => {
		const FULL = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES];
		const revoked = () => Response.json({ error: "invalid_grant" }, { status: 400 });

		/** The one row's forms that post to /accounts/connect, each as its hidden fields and its submit buttons. */
		async function connectForms() {
			const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
			const [, row] = html.split('<li class="account"');
			const item = row.slice(0, row.indexOf("</li>"));
			return [...item.matchAll(/<form method="post" action="\/accounts\/connect">(.*?)<\/form>/gs)].map(([, form]) => ({
				hidden: Object.fromEntries(
					[...form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [
						name,
						name === "csrf" ? "set" : value,
					]),
				),
				buttons: [
					...form.matchAll(
						/<button type="submit"(?: name="([^"]+)" value="([^"]+)")? class="[^"]+">\s*([^<]*?)\s*<\/button>/g,
					),
				].map(([, name, value, label]) => (name ? { label, [name]: value } : { label })),
			}));
		}

		it("reconnects a plain-connected account with the plain list, from its row", async () => {
			await seedAccount("work@example.com", "1//revoked-refresh");
			mockGoogle(revoked);
			expect(await connectForms()).toEqual([
				{ hidden: { csrf: "set", email: "work@example.com", scopes: "plain" }, buttons: [{ label: "Reconnect" }] },
			]);
		});

		it("reconnects an account that had Chat or Apps Script with the full list", async () => {
			await seedAccount("work@example.com", "1//revoked-refresh", [...REQUIRED_SCOPES, ...CHAT_SCOPES]);
			mockGoogle(revoked);
			expect(await connectForms()).toEqual([
				{ hidden: { csrf: "set", email: "work@example.com" }, buttons: [{ label: "Reconnect" }] },
			]);
		});

		it("offers both reconnects where the stored grant can't be read", async () => {
			await saveAccount(KV, { email: "work@example.com", sub: "w", connectedAt: WHEN });
			mockGoogle();
			expect(await connectForms()).toEqual([
				{
					hidden: { csrf: "set", email: "work@example.com" },
					buttons: [{ label: "Reconnect" }, { label: "Reconnect without Chat and Apps Script", scopes: "plain" }],
				},
			]);
		});

		it("offers both reconnects for a grant from before the optional scopes existed", async () => {
			await seedAccount("work@example.com", "1//old-refresh", OLD_SCOPES);
			mockGoogle(() => Response.json({ access_token: "ya29.secret-access-token", scope: OLD_SCOPES.join(" ") }));
			expect(await connectForms()).toEqual([
				{
					hidden: { csrf: "set", email: "work@example.com" },
					buttons: [{ label: "Reconnect" }, { label: "Reconnect without Chat and Apps Script", scopes: "plain" }],
				},
			]);
		});

		it("gives a healthy plain-connected row a way to add Chat and Apps Script, with the full list", async () => {
			await seedAccount("work@example.com", "1//ok-refresh");
			mockGoogle();
			expect(await connectForms()).toEqual([
				{ hidden: { csrf: "set", email: "work@example.com" }, buttons: [{ label: "Add Chat and Apps Script" }] },
			]);
		});

		it.each([
			["everything optional", FULL],
			["some of it", [...REQUIRED_SCOPES, SCRIPT_SCOPES[0]]],
		])("gives a healthy row with %s no connect form", async (_name, scopes) => {
			await seedAccount("work@example.com", "1//ok-refresh", scopes);
			mockGoogle();
			expect(await connectForms()).toEqual([]);
		});
	});

	it("says what the consent screen will claim about mail, Chat and Apps Script, and that gmux's switches decide", async () => {
		mockGoogle();
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		// GMX-20: was "gmux never sends" and "ships with ... switched off". Each is a per-account switch now.
		expect(html).not.toContain("gmux never sends");
		expect(html).toContain(
			"Google&#39;s consent screen will say gmux can send email, send Google Chat messages, and create and update Apps Script projects and deployments, whether or not any of that is switched on here",
		);
		expect(html).toContain("The permission Google grants covers them; gmux&#39;s own switches are what decide");
		expect(html).toContain("and it ships off");
		expect(html).toContain("is switched off until you switch it on there");
		// And the upgrade: an account from before the switches is on the same defaults.
		expect(html).toContain("That holds after an upgrade too");
		expect(html).toContain('href="/switches"');
		expect(html).not.toMatch(/Google (prevents|blocks|won&#39;t let)/);
	});

	it("shows a misconfigured client once, as a banner", async () => {
		await seedAccount("a@example.com", "1//a");
		await seedAccount("b@example.com", "1//b");
		mockGoogle(() => Response.json({ error: "invalid_client" }, { status: 401 }));
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		expect(html.match(/fully set up/g)).toHaveLength(1);
	});

	it("says so when no accounts are connected, without calling Google", async () => {
		const fetchSpy = mockGoogle();
		const html = await (await callWorker(get("/", { headers: { Cookie: (await ownerSession()).cookie } }))).text();
		expect(html).toContain("No Google accounts are connected yet");
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("account POSTs", () => {
	const paths = ["/accounts/connect", "/accounts/rename", "/accounts/remove"];

	function post(path: string, fields: Record<string, string>, cookie?: string) {
		return get(path, { method: "POST", headers: cookie ? { Cookie: cookie } : {}, body: new URLSearchParams(fields) });
	}

	it.each(paths)("%s refuses without a session", async (path) => {
		await seedAccount("a@example.com", "1//a");
		await ownerSession();
		expect((await callWorker(post(path, { csrf: "x", email: "a@example.com" }))).status).toBe(403);
		expect(await KV.get("account:a@example.com")).not.toBeNull();
	});

	it.each(paths)("%s refuses a bad CSRF token", async (path) => {
		await seedAccount("a@example.com", "1//a");
		const { cookie } = await ownerSession();
		expect((await callWorker(post(path, { csrf: "wrong", email: "a@example.com" }, cookie))).status).toBe(403);
		expect((await callWorker(post(path, { email: "a@example.com" }, cookie))).status).toBe(403);
		expect(await KV.get("account:a@example.com")).not.toBeNull();
	});

	it("renames and removes with a valid session", async () => {
		await seedAccount("a@example.com", "1//a");
		const { cookie, csrf } = await ownerSession();
		const renamed = await callWorker(post("/accounts/rename", { csrf, email: "a@example.com", label: "Work" }, cookie));
		expect(renamed.status).toBe(303);
		expect(JSON.parse((await KV.get("account:a@example.com")) as string).label).toBe("Work");
		expect(
			(await callWorker(post("/accounts/rename", { csrf, email: "a@example.com", label: "x".repeat(65) }, cookie)))
				.status,
		).toBe(400);

		const removed = await callWorker(post("/accounts/remove", { csrf, email: "a@example.com" }, cookie));
		expect(removed.status).toBe(303);
		expect(await KV.get("account:a@example.com")).toBeNull();
		expect(await KV.get("refresh:a@example.com")).toBeNull();
	});
});
