// The Switches pages (GMX-20): where the owner says what gmux may do in each account. Every POST
// answers only to the owner's session and its CSRF token; a sensitive switch is turned on through a
// confirm step the server enforces; turning one off needs none; and nothing but these routes ever
// turns a switch on.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AGENTS from "../AGENTS.md?raw";
import README from "../README.md?raw";
import { REQUIRED_SCOPES, saveAccount } from "../src/accounts.js";
import {
	ALL_OFF,
	CAPABILITIES,
	type CapabilityId,
	DEFAULTS,
	isSwitchedOn,
	readSwitches,
	setSensitiveSwitch,
	withOrdinary,
	withSwitch,
} from "../src/capabilities.js";
import { claimOwnerIfUnclaimed } from "../src/owner.js";
import { createSession, SESSION_COOKIE } from "../src/session.js";
import { writeRefreshToken } from "../src/token-store.js";
import {
	callWorker,
	get,
	OWNER,
	resetKv,
	saveSwitches,
	seedGoogleClient,
	testEnv,
	unconfiguredEnv,
	writeDefaultSwitches,
} from "./helpers.js";

const KV = testEnv.GMUX_KV;
const WORK = "work@example.com";
const HOME = "home@example.com";
const SECRETS = ["1//work-refresh", "1//home-refresh", "ya29.", testEnv.TOKEN_ENCRYPTION_KEY as string];
const SENSITIVE = CAPABILITIES.filter((capability) => capability.sensitive);
const ORDINARY = CAPABILITIES.filter((capability) => !capability.sensitive);

/** The capabilities that are on for an account, as stored now. */
async function onFor(email: string): Promise<CapabilityId[]> {
	const { switches } = await readSwitches(KV, email);
	return CAPABILITIES.filter(({ id }) => switches[id]).map(({ id }) => id);
}

/** An account connected before gmux had switches: no switch record at all. */
async function connect(email: string, refreshToken: string) {
	const connectedAt = "2026-01-01T00:00:00.000Z";
	await writeRefreshToken(KV, testEnv.TOKEN_ENCRYPTION_KEY as string, email, {
		refreshToken,
		email,
		scopes: [...REQUIRED_SCOPES],
		connectedAt,
	});
	await saveAccount(KV, { email, sub: email, connectedAt });
}

async function ownerSession() {
	await claimOwnerIfUnclaimed(KV, OWNER);
	const { id, session } = await createSession(KV, OWNER);
	return { cookie: `${SESSION_COOKIE}=${id}`, csrf: session.csrf };
}

function post(path: string, fields: Record<string, string> | [string, string][], cookie?: string) {
	return get(path, { method: "POST", headers: cookie ? { Cookie: cookie } : {}, body: new URLSearchParams(fields) });
}

const page = (path: string, cookie?: string) => callWorker(get(path, cookie ? { headers: { Cookie: cookie } } : {}));
/** A page's HTML with the quotes Hono escaped put back, so a sentence can be matched as written. */
const readable = async (response: Response) => (await response.text()).replace(/&#39;/g, "'").replace(/&quot;/g, '"');
const account = (email: string) => `/switches?${new URLSearchParams({ account: email })}`;
const confirm = (email: string, capability: string) =>
	`/switches/confirm?${new URLSearchParams({ account: email, capability })}`;

beforeEach(async () => {
	await seedGoogleClient();
	await connect(WORK, "1//work-refresh");
	await connect(HOME, "1//home-refresh");
	// No page here asks Google anything.
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		throw new Error(`a Switches page fetched ${String(input)}`);
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetKv();
});

describe("the Switches pages", () => {
	it("show every capability against every connected account, as it stands", async () => {
		await saveSwitches(
			KV,
			WORK,
			withSwitch(
				withOrdinary(DEFAULTS, () => true),
				"mail-send",
				true,
			),
		);
		const { cookie } = await ownerSession();
		const response = await page("/switches", cookie);
		expect(response.status).toBe(200);
		const html = await readable(response);
		expect(html).toContain(`<a href="/switches?account=work%40example.com">${WORK}</a>`);
		expect(html).toContain(`<a href="/switches?account=home%40example.com">${HOME}</a>`);
		for (const { id, covers, label } of CAPABILITIES) {
			expect(html, id).toContain(covers);
			expect(html, id).toContain(`${label} for ${WORK}`);
			expect(html, id).toContain(`${label} for ${HOME}`);
		}
		// Ordinary: a box in the one form, named for its account, ticked exactly where it is on.
		for (const email of [WORK, HOME]) {
			const { switches } = await readSwitches(KV, email);
			for (const { id } of ORDINARY) {
				const box = new RegExp(
					`<input type="checkbox" form="matrix-save" name="on:${email}" value="${id}"( checked="")?`,
				).exec(html);
				expect(box, `${id} ${email}`).not.toBeNull();
				expect(box?.[1] !== undefined, `${id} ${email}`).toBe(switches[id]);
			}
			// Sensitive: never a box. Off is a link to the confirm page, on is a form that turns it off.
			for (const { id } of SENSITIVE) {
				expect(html).not.toContain(`name="on:${email}" value="${id}"`);
				const link = `href="/switches/confirm?account=${encodeURIComponent(email)}&amp;capability=${id}&amp;from=matrix"`;
				expect(html.includes(link), `${id} ${email}`).toBe(!switches[id]);
			}
		}
		expect(html.match(/<button type="submit" name="turn" value="off"/g)).toHaveLength(1);
		expect(html).not.toContain('name="turn" value="on"');
		expect(html).toContain("ships switched off");
		for (const secret of SECRETS) expect(html).not.toContain(secret);
	});

	it("name in the matrix each account on the defaults, and each whose switches can't be read", async () => {
		await KV.put(`switches:${WORK}`, "{broken");
		const { cookie } = await ownerSession();
		const html = await readable(await page("/switches", cookie));
		expect(html).toContain(`The switches stored for ${WORK} can't be read, so everything is off there`);
		expect(html).toContain("Saving this page writes them again");
		expect(html).toContain("Unreadable: everything is off");
		expect(html).toContain(`because you haven't saved switches there: ${HOME}.`);
		expect(html).not.toMatch(new RegExp(`name="on:${WORK}" value="[a-z-]+" checked`));
	});

	it("say so plainly when no account is connected", async () => {
		await resetKv();
		await seedGoogleClient();
		const { cookie } = await ownerSession();
		const response = await page("/switches", cookie);
		expect(response.status).toBe(200);
		const html = await readable(response);
		expect(html).toContain("No Google accounts are connected yet, so there is nothing to switch.");
		expect(html).not.toContain("<table");
		expect(html).not.toContain("<fieldset");
	});

	it("show one account's switches: every capability, the ordinary ones as one form, the sensitive ones each alone", async () => {
		const { cookie, csrf } = await ownerSession();
		const response = await page(account(WORK), cookie);
		expect(response.status).toBe(200);
		const html = await readable(response);
		for (const capability of CAPABILITIES) expect(html, capability.id).toContain(capability.label);
		// Ordinary: a checkbox each, ticked exactly where the switch is on. With no record, that is the reads.
		for (const capability of ORDINARY) {
			const box = new RegExp(`<input type="checkbox" name="on" value="${capability.id}"( checked="")?/>`).exec(html);
			expect(box, capability.id).not.toBeNull();
			expect(box?.[1] !== undefined, capability.id).toBe(DEFAULTS[capability.id]);
		}
		// Sensitive: never a checkbox in that form. Off shows a link to its confirm page.
		for (const capability of SENSITIVE) {
			expect(html, capability.id).not.toContain(`name="on" value="${capability.id}"`);
			expect(html, capability.id).toContain(
				`href="/switches/confirm?account=work%40example.com&amp;capability=${capability.id}"`,
			);
		}
		expect(html).toContain(`name="csrf" value="${csrf}"`);
		expect(html).toContain("Creating a calendar isn't here because gmux can't do it for any account");
		expect(html).toContain("Google's consent screen mentions sending email whether or not sending is on here");
		for (const secret of SECRETS) expect(html).not.toContain(secret);
	});

	it("tell an owner whose account never had switches saved that every write is off until switched on", async () => {
		const { cookie } = await ownerSession();
		const NOTICE = "You haven't saved switches for this account, so it is on the defaults gmux ships with";
		// Connected before gmux had switches, and connected since: both are the defaults, unsaved by the owner.
		expect(await readable(await page(account(WORK), cookie))).toContain(NOTICE);
		await writeDefaultSwitches(KV, HOME);
		const html = await readable(await page(account(HOME), cookie));
		expect(html).toContain(NOTICE);
		expect(html).toContain("That includes tools that worked before gmux had switches, such as writing drafts");
		// And on the dashboard, on that account's row. (The dashboard checks each grant, so Google answers there.)
		vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({ access_token: "ya29.x" }));
		const dashboard = await readable(await page("/", cookie));
		expect(dashboard).toContain("These are the defaults gmux ships with, and you haven't changed them");
		expect(dashboard).toContain(`href="/switches?account=home%40example.com"`);
		// Once the owner saves, the notice is gone.
		await saveSwitches(KV, HOME, DEFAULTS);
		expect(await readable(await page(account(HOME), cookie))).not.toContain(NOTICE);
		// And it is never shown beside a sensitive switch that is on: "nothing that sends works" would be false.
		await setSensitiveSwitch(KV, WORK, "mail-send", true);
		expect(await readable(await page(account(WORK), cookie))).not.toContain(NOTICE);
	});

	// GMX-20 review: a switch is a KV value, and Cloudflare says KV can serve the old one for 60 seconds or
	// more. No page calls a change immediate; each says how long it takes and what can happen meanwhile.
	it.each(["/switches", account(WORK), confirm(WORK, "mail-send"), confirm(WORK, "drive-sharing")])(
		"%s says a change can take a minute or more, and never that it is immediate",
		async (path) => {
			const { cookie } = await ownerSession();
			const html = await readable(await page(path, cookie));
			expect(html.replace(/\s+/g, " ")).toMatch(
				/can take a minute or more to take effect; until then a call can still go through/,
			);
			expect(html).not.toMatch(/immediate|instant|straight away|right away|at once/i);
		},
	);

	it("the README says the same, and states what a missing record means", () => {
		const readme = README.replace(/\s+/g, " ");
		const section = readme.slice(readme.indexOf("## Switches"), readme.indexOf("**After an upgrade"));
		expect(section).toContain("can take a minute or more to take effect; until then a call can still go through");
		// The pages, the README and AGENTS.md use the same words for how long: "a minute or more".
		expect(section).not.toMatch(/about a minute|up to a minute/);
		expect(AGENTS.replace(/\s+/g, " ")).toContain("Workers KV can serve the old value for a minute or more");
		expect(section).not.toMatch(/immediate|straight away|right away/i);
		expect(section).toContain("**No record = the defaults: reads on, everything else off.**");
		expect(section).toContain("The defaults are never written by a tool call");
		expect(section).toContain("`switches:<email>`");
		expect(section).toContain("`switch:<email>:<switch>`");
	});

	it("say when an account's stored switches can't be read, and that everything is off", async () => {
		await KV.put(`switches:${WORK}`, JSON.stringify({ "mail-send": true }));
		const { cookie } = await ownerSession();
		const html = await readable(await page(account(WORK), cookie));
		expect(html).toContain("can't be read, so everything is off for it, reading included");
		expect(html).not.toContain('checked=""');
	});

	it("answer 404 for an account that isn't connected, and for a capability that isn't a sensitive one", async () => {
		const { cookie } = await ownerSession();
		expect((await page(account("nobody@example.com"), cookie)).status).toBe(404);
		expect((await page(confirm("nobody@example.com", "mail-send"), cookie)).status).toBe(404);
		for (const capability of ["mail-read", "drive-write", "mail-everything", "", "constructor"]) {
			expect((await page(confirm(WORK, capability), cookie)).status, capability).toBe(404);
		}
	});

	it.each(["/switches", account(WORK), confirm(WORK, "mail-send")])(
		"%s shows nothing without the owner's session",
		async (path) => {
			await ownerSession();
			const response = await page(path);
			expect(response.status).toBe(401);
			const html = await readable(response);
			expect(html).not.toContain(WORK);
			expect(html).not.toContain("Mail: send");
		},
	);

	it.each(["/switches", account(WORK), confirm(WORK, "mail-send")])(
		"%s sends an unclaimed or unconfigured instance to setup, and throws for neither",
		async (path) => {
			// Configured, but nobody has claimed it.
			const unclaimed = await page(path);
			expect(unclaimed.status).toBe(302);
			expect(unclaimed.headers.get("Location")).toBe("/");
			// No Google client and no secrets at all.
			const bare = await callWorker(get(path), unconfiguredEnv());
			expect(bare.status).toBe(302);
			expect(bare.headers.get("Location")).toBe("/");
		},
	);
});

describe("saving the ordinary switches", () => {
	it("sets them to exactly what the form ticked, for that account alone", async () => {
		const { cookie, csrf } = await ownerSession();
		const response = await callWorker(
			post(
				"/switches/save",
				[
					["csrf", csrf],
					["email", WORK],
					["on", "mail-read"],
					["on", "mail-drafts"],
					["on", "drive-write"],
				],
				cookie,
			),
		);
		expect(response.status).toBe(303);
		expect(response.headers.get("Location")).toBe("/switches?account=work%40example.com&done=saved");
		expect((await onFor(WORK)).sort()).toEqual(["drive-write", "mail-drafts", "mail-read"]);
		expect((await readSwitches(KV, WORK)).source).toBe("saved");
		// The other account is untouched: still no record.
		expect((await readSwitches(KV, HOME)).source).toBe("none");
		const html = await (await page(response.headers.get("Location") as string, cookie)).text();
		// GMX-20 review: the page no longer says a change "can take up to a minute to reach every tool call", which
		// read as though switching off were otherwise immediate. It says what Cloudflare's KV allows.
		expect(html).toContain(
			"Saved. A change can take a minute or more to take effect; until then a call can still go through, and this page can still show the old setting.",
		);
	});

	it("never turns a sensitive switch on, whatever the form says, and never turns one off", async () => {
		const { cookie, csrf } = await ownerSession();
		const everything: [string, string][] = [
			["csrf", csrf],
			["email", WORK],
			...CAPABILITIES.map(({ id }): [string, string] => ["on", id]),
			["mail-send", "on"],
			["understood", "yes"],
			["turn", "on"],
			["capability", "mail-send"],
		];
		expect((await callWorker(post("/switches/save", everything, cookie))).status).toBe(303);
		expect((await onFor(WORK)).sort()).toEqual(ORDINARY.map(({ id }) => id).sort());
		// One that is already on stays on through a save that doesn't mention it.
		await saveSwitches(KV, WORK, withSwitch(DEFAULTS, "chat-send", true));
		await callWorker(post("/switches/save", { csrf, email: WORK }, cookie));
		expect(await onFor(WORK)).toEqual(["chat-send"]);
	});

	// GMX-20 review (major): Workers KV can serve an old value for a minute or more. A save that read the
	// account's switches and wrote them all back could bring "Mail: send" back on after its owner had switched
	// it off. The save now reads nothing and writes no sensitive key, so whatever a read would have served, old
	// or new, no sensitive switch changes.
	it("changes no sensitive switch, whatever a stale read of the account's switches would have said", async () => {
		const { cookie, csrf } = await ownerSession();
		// The owner switched sending on, then off, and Chat on. That is what is stored now.
		await setSensitiveSwitch(KV, WORK, "mail-send", true);
		await setSensitiveSwitch(KV, WORK, "mail-send", false);
		await setSensitiveSwitch(KV, WORK, "chat-send", true);
		const stored = async () =>
			Object.fromEntries(
				await Promise.all(SENSITIVE.map(async ({ id }) => [id, await KV.get(`switch:${WORK}:${id}`)] as const)),
			);
		const before = await stored();

		// The save is served the old state on every read: sending still on, Chat still off, in each key and in an
		// ordinary record from before the fix that named them.
		const stale = (key: string) =>
			key === `switch:${WORK}:mail-send`
				? JSON.stringify({ version: 1, on: true, savedAt: "2026-01-01T00:00:00.000Z" })
				: key === `switches:${WORK}`
					? JSON.stringify({
							version: 1,
							savedBy: "owner",
							savedAt: "2026-01-01T00:00:00.000Z",
							switches: Object.fromEntries(CAPABILITIES.map(({ id }) => [id, true])),
						})
					: key.startsWith(`switch:${WORK}:`)
						? null
						: undefined;
		const realGet = KV.get.bind(KV) as (...args: unknown[]) => Promise<unknown>;
		const reads: string[] = [];
		vi.spyOn(KV, "get").mockImplementation((async (key: string | string[], ...rest: unknown[]) => {
			if (Array.isArray(key)) {
				reads.push(...key);
				const real = (await realGet(key, ...rest)) as Map<string, string | null>;
				return new Map(key.map((each) => [each, stale(each) === undefined ? real.get(each) : stale(each)]));
			}
			reads.push(key);
			const served = stale(key);
			return served === undefined ? realGet(key, ...rest) : served;
		}) as never);
		const response = await callWorker(
			post(
				"/switches/save",
				[
					["csrf", csrf],
					["email", WORK],
					["on", "mail-read"],
					["on", "mail-drafts"],
					["on", "mail-send"],
				],
				cookie,
			),
		);
		expect(response.status).toBe(303);
		// It never read the switches at all, so there was nothing stale to write back.
		expect(reads.filter((key) => key.startsWith("switch"))).toEqual([]);
		vi.mocked(KV.get).mockRestore();

		expect(await stored()).toEqual(before);
		expect(await isSwitchedOn(KV, WORK, "mail-send")).toBe(false);
		expect(await isSwitchedOn(KV, WORK, "chat-send")).toBe(true);
		expect((await onFor(WORK)).sort()).toEqual(["chat-send", "mail-drafts", "mail-read"]);
		// And "every ordinary switch on" is the same.
		await callWorker(post("/switches/save", { csrf, email: WORK, all: "ordinary" }, cookie));
		expect(await stored()).toEqual(before);
	});

	it("has one action that turns every ordinary switch on, and no sensitive one", async () => {
		const { cookie, csrf } = await ownerSession();
		const response = await callWorker(post("/switches/save", { csrf, email: WORK, all: "ordinary" }, cookie));
		expect(response.status).toBe(303);
		expect(response.headers.get("Location")).toContain("done=all_ordinary");
		const { switches } = await readSwitches(KV, WORK);
		for (const capability of CAPABILITIES) expect(switches[capability.id], capability.id).toBe(!capability.sensitive);
		const html = await (await page(response.headers.get("Location") as string, cookie)).text();
		expect(html).toContain("Every ordinary switch is now on. The sensitive ones below are as they were.");
	});

	it("writes a readable record over one that couldn't be read", async () => {
		await KV.put(`switches:${WORK}`, "{broken");
		const { cookie, csrf } = await ownerSession();
		await callWorker(
			post(
				"/switches/save",
				[
					["csrf", csrf],
					["email", WORK],
					["on", "mail-read"],
				],
				cookie,
			),
		);
		expect(await readSwitches(KV, WORK)).toEqual({ switches: withSwitch(ALL_OFF, "mail-read", true), source: "saved" });
	});
});

describe("saving the matrix", () => {
	/** The form the matrix sends: a column for each account, and the boxes ticked in each. */
	const columns = (csrf: string, ticked: Record<string, readonly string[]>): [string, string][] => [
		["csrf", csrf],
		...Object.entries(ticked).flatMap(([email, ids]): [string, string][] => [
			["column", email],
			...ids.map((id): [string, string] => [`on:${email}`, id]),
		]),
	];

	it("sets each account to its own column, and comes back to the matrix", async () => {
		const { cookie, csrf } = await ownerSession();
		const form = columns(csrf, { [WORK]: ["mail-read", "drive-write"], [HOME]: ["mail-drafts"] });
		const response = await callWorker(post("/switches/save-all", form, cookie));
		expect(response.status).toBe(303);
		expect(response.headers.get("Location")).toBe("/switches?done=saved");
		expect((await onFor(WORK)).sort()).toEqual(["drive-write", "mail-read"]);
		expect(await onFor(HOME)).toEqual(["mail-drafts"]);
		const html = await readable(await page("/switches?done=saved", cookie));
		expect(html).toContain("Saved. A change can take a minute or more to take effect");
	});

	it("changing one account's column leaves another's switches as they were", async () => {
		await saveSwitches(KV, HOME, withSwitch(withSwitch(DEFAULTS, "docs-write", true), "chat-send", true));
		const before = await onFor(HOME);
		const { cookie, csrf } = await ownerSession();
		const shown = before.filter((id) => !SENSITIVE.some((each) => each.id === id));
		const form = columns(csrf, { [WORK]: ["mail-drafts"], [HOME]: shown });
		expect((await callWorker(post("/switches/save-all", form, cookie))).status).toBe(303);
		expect(await onFor(HOME)).toEqual(before);
		expect(await onFor(WORK)).toEqual(["mail-drafts"]);
	});

	it("doesn't write to an account the form has no column for, even when a box names it", async () => {
		const { cookie, csrf } = await ownerSession();
		const form = [...columns(csrf, { [WORK]: ["mail-drafts"] }), [`on:${HOME}`, "drive-write"] as [string, string]];
		expect((await callWorker(post("/switches/save-all", form, cookie))).status).toBe(303);
		expect(await KV.get(`switches:${HOME}`)).toBeNull();
	});

	it("writes no sensitive key, whatever the form names", async () => {
		await setSensitiveSwitch(KV, WORK, "chat-send", true);
		const held = async () =>
			Object.fromEntries(
				await Promise.all(
					[WORK, HOME].flatMap((email) =>
						SENSITIVE.map(async ({ id }) => [`${email}:${id}`, await KV.get(`switch:${email}:${id}`)] as const),
					),
				),
			);
		const before = await held();
		const { cookie, csrf } = await ownerSession();
		const everything = CAPABILITIES.map(({ id }) => id);
		const form: [string, string][] = [
			...columns(csrf, { [WORK]: everything, [HOME]: everything }),
			["on", "mail-send"],
			["email", WORK],
			["capability", "mail-send"],
			["turn", "on"],
			["understood", "yes"],
			["all", "ordinary"],
		];
		const puts = vi.spyOn(KV, "put");
		expect((await callWorker(post("/switches/save-all", form, cookie))).status).toBe(303);
		const written = puts.mock.calls.map(([key]) => String(key)).filter((key) => key.startsWith("switch"));
		expect(written.sort()).toEqual([`switches:${HOME}`, `switches:${WORK}`]);
		expect(await held()).toEqual(before);
		expect((await onFor(WORK)).sort()).toEqual([...ORDINARY.map(({ id }) => id), "chat-send"].sort());
		expect((await onFor(HOME)).sort()).toEqual(ORDINARY.map(({ id }) => id).sort());
	});

	it("saves nothing at all when a column's account is no longer connected, or there is no column", async () => {
		const { cookie, csrf } = await ownerSession();
		for (const form of [
			columns(csrf, { [WORK]: ["mail-drafts"], "gone@example.com": ["mail-read"] }),
			columns(csrf, {}),
		]) {
			const refused = await callWorker(post("/switches/save-all", form, cookie));
			expect(refused.status).toBe(409);
			expect(await refused.text()).toContain("Nothing was saved");
		}
		expect(await KV.get(`switches:${WORK}`)).toBeNull();
		expect(await KV.get("switches:gone@example.com")).toBeNull();
	});
});

describe("a sensitive switch started from the matrix", () => {
	it("still needs the confirm page's tick, and then goes back to the matrix", async () => {
		const { cookie, csrf } = await ownerSession();
		const confirming = await readable(await page(`${confirm(WORK, "mail-send")}&from=matrix`, cookie));
		expect(confirming).toContain('<input type="hidden" name="from" value="matrix"/>');
		expect(confirming).toContain('<a href="/switches">Cancel</a>');
		const fields = { csrf, email: WORK, capability: "mail-send", turn: "on", from: "matrix" };
		const refused = await callWorker(post("/switches/sensitive", fields, cookie));
		expect(refused.status).toBe(400);
		const again = await readable(refused);
		expect(again).toContain("Nothing was switched on. Tick the box to confirm, or go back.");
		expect(again).toContain('<input type="hidden" name="from" value="matrix"/>');
		expect(await onFor(WORK)).not.toContain("mail-send");

		const on = await callWorker(post("/switches/sensitive", { ...fields, understood: "yes" }, cookie));
		expect(on.status).toBe(303);
		const back = on.headers.get("Location") as string;
		expect(back).toBe("/switches?for=work%40example.com&done=on&capability=mail-send");
		expect(await readable(await page(back, cookie))).toContain(`"Mail: send" is now on for ${WORK}.`);
		expect(await onFor(HOME)).not.toContain("mail-send");

		const off = await callWorker(post("/switches/sensitive", { ...fields, turn: "off" }, cookie));
		expect(off.headers.get("Location")).toBe("/switches?for=work%40example.com&done=off&capability=mail-send");
		expect(await onFor(WORK)).not.toContain("mail-send");
	});

	it("goes nowhere but the matrix or the account's page, and its notice names only a connected account", async () => {
		const { cookie, csrf } = await ownerSession();
		const fields = { csrf, email: WORK, capability: "mail-send", turn: "off", from: "https://evil.example" };
		const response = await callWorker(post("/switches/sensitive", fields, cookie));
		expect(response.headers.get("Location")).toBe("/switches?account=work%40example.com&done=off&capability=mail-send");
		const html = await readable(await page("/switches?done=on&capability=mail-send&for=evil%40example.com", cookie));
		expect(html).not.toContain("evil@example.com");
		expect(html).not.toContain("is now on");
	});
});

describe("a sensitive switch", () => {
	it.each(SENSITIVE)(
		"$id has a confirm page that says what it allows, in which account, and who it can reach",
		async (capability) => {
			const { cookie, csrf } = await ownerSession();
			const response = await page(confirm(WORK, capability.id), cookie);
			expect(response.status).toBe(200);
			const html = (await response.text()).replace(/&#39;/g, "'").replace(/&quot;/g, '"');
			expect(html).toContain(`Switch on "${capability.label}"?`);
			expect(html).toContain(capability.sensitive?.allows ?? "missing");
			expect(html).toContain(WORK);
			expect(html).toContain("and for no other account");
			expect(html.includes("Other people can receive something because of this.")).toBe(
				capability.sensitive?.reachesPeople === true,
			);
			// The form that turns it on: this account, this capability, the CSRF token, and a box that must be ticked.
			expect(html).toContain('<form method="post" action="/switches/sensitive"');
			expect(html).toContain(`name="capability" value="${capability.id}"`);
			expect(html).toContain(`name="csrf" value="${csrf}"`);
			expect(html).toMatch(/<input type="checkbox" name="understood" value="yes"[^>]* required=""\/>/);
			// Looking at the page changed nothing.
			expect(await onFor(WORK)).toEqual(await onFor(HOME));
			expect((await readSwitches(KV, WORK)).source).toBe("none");
		},
	);

	it("says of sending, guests, sharing, Chat and running a script that other people can receive something", () => {
		const reaches = SENSITIVE.filter((capability) => capability.sensitive?.reachesPeople).map(({ id }) => id);
		for (const id of [
			"mail-send",
			"calendar-guests",
			"calendar-notify",
			"drive-sharing",
			"drive-sharing-email",
			"chat-send",
			"script-run",
		]) {
			expect(reaches, id).toContain(id);
		}
	});

	it("is turned on only with the box ticked, and then for that account alone", async () => {
		const { cookie, csrf } = await ownerSession();
		const fields = { csrf, email: WORK, capability: "mail-send", turn: "on" };
		// Without the box: nothing changes, and the confirm page comes back saying so.
		for (const understood of [undefined, "", "no", "on", "true"]) {
			const refused = await callWorker(
				post("/switches/sensitive", understood === undefined ? fields : { ...fields, understood }, cookie),
			);
			expect(refused.status, String(understood)).toBe(400);
			expect(await refused.text()).toContain("Nothing was switched on. Tick the box to confirm, or go back.");
			expect(await onFor(WORK)).not.toContain("mail-send");
		}
		const response = await callWorker(post("/switches/sensitive", { ...fields, understood: "yes" }, cookie));
		expect(response.status).toBe(303);
		expect(response.headers.get("Location")).toBe("/switches?account=work%40example.com&done=on&capability=mail-send");
		// Sending is on for this account, its reads are as they were, and nothing else came on with it.
		expect((await onFor(WORK)).sort()).toEqual([...(await onFor(HOME)), "mail-send"].sort());
		expect(await onFor(HOME)).not.toContain("mail-send");
		const html = (await (await page(response.headers.get("Location") as string, cookie)).text()).replace(
			/&quot;/g,
			'"',
		);
		expect(html).toContain('"Mail: send" is now on.');
		// On shows a button that turns it off, in a form of its own, and no link to confirm.
		expect(html).not.toContain("capability=mail-send");
		expect(html).toMatch(/name="capability" value="mail-send"\/><button type="submit" name="turn" value="off"/);
	});

	// GMX-20 review: turning one on writes that switch's own key and nothing else.
	it.each(SENSITIVE)("$id turned on leaves every other key exactly as it was", async (capability) => {
		const { cookie, csrf } = await ownerSession();
		await callWorker(post("/switches/save", { csrf, email: WORK, on: "mail-drafts" }, cookie));
		const other = capability.id === "chat-send" ? "script-run" : "chat-send";
		await setSensitiveSwitch(KV, WORK, other, true);
		const held = async () => {
			const all: Record<string, string | null> = {};
			for (const { name } of (await KV.list()).keys) {
				if (name.startsWith("switch")) all[name] = await KV.get(name);
			}
			return all;
		};
		const before = await held();
		const response = await callWorker(
			post(
				"/switches/sensitive",
				{ csrf, email: WORK, capability: capability.id, turn: "on", understood: "yes" },
				cookie,
			),
		);
		expect(response.status).toBe(303);
		const after = await held();
		expect(Object.keys(after).filter((key) => after[key] !== before[key])).toEqual([`switch:${WORK}:${capability.id}`]);
		expect((await onFor(WORK)).sort()).toEqual([capability.id, other, "mail-drafts"].sort());
	});

	it("is turned off with no confirming", async () => {
		await saveSwitches(KV, WORK, withSwitch(withSwitch(DEFAULTS, "mail-send", true), "drive-sharing", true));
		const { cookie, csrf } = await ownerSession();
		const response = await callWorker(
			post("/switches/sensitive", { csrf, email: WORK, capability: "mail-send", turn: "off" }, cookie),
		);
		expect(response.status).toBe(303);
		expect(await onFor(WORK)).not.toContain("mail-send");
		// Only that one: the other sensitive switch stays as it was.
		expect(await onFor(WORK)).toContain("drive-sharing");
	});

	it("can't be reached through the wrong capability, an account that isn't connected, or a turn that is neither", async () => {
		const { cookie, csrf } = await ownerSession();
		const base = { csrf, email: WORK, capability: "mail-send", turn: "on", understood: "yes" };
		const BAD: [Record<string, string>, number][] = [
			// An ordinary capability isn't switched here, so this is no way to skip its form either.
			[{ ...base, capability: "mail-drafts" }, 404],
			[{ ...base, capability: "mail-everything" }, 404],
			[{ ...base, capability: "" }, 404],
			[{ ...base, email: "nobody@example.com" }, 404],
			[{ ...base, email: "" }, 404],
			[{ ...base, turn: "yes" }, 400],
			[{ ...base, turn: "" }, 400],
		];
		for (const [fields, status] of BAD) {
			expect((await callWorker(post("/switches/sensitive", fields, cookie))).status, JSON.stringify(fields)).toBe(
				status,
			);
		}
		expect((await readSwitches(KV, WORK)).source).toBe("none");
		expect(await KV.get("switches:nobody@example.com")).toBeNull();
	});
});

describe("every Switches POST", () => {
	const POSTS: [string, Record<string, string>][] = [
		["/switches/save-all", { column: WORK, [`on:${WORK}`]: "mail-drafts" }],
		["/switches/save", { email: WORK, all: "ordinary" }],
		["/switches/save", { email: WORK, on: "mail-drafts" }],
		["/switches/sensitive", { email: WORK, capability: "mail-send", turn: "on", understood: "yes" }],
		["/switches/sensitive", { email: WORK, capability: "drive-sharing", turn: "on", understood: "yes" }],
	];

	it.each(POSTS)("%s %j refuses without a session, and changes nothing", async (path, fields) => {
		const { csrf } = await ownerSession();
		expect((await callWorker(post(path, { ...fields, csrf }))).status).toBe(403);
		expect((await callWorker(post(path, { ...fields, csrf }, `${SESSION_COOKIE}=not-a-session`))).status).toBe(403);
		expect(await KV.get(`switches:${WORK}`)).toBeNull();
	});

	it.each(POSTS)("%s %j refuses a missing or wrong CSRF token, and changes nothing", async (path, fields) => {
		const { cookie, csrf } = await ownerSession();
		expect((await callWorker(post(path, fields, cookie))).status).toBe(403);
		expect((await callWorker(post(path, { ...fields, csrf: "wrong" }, cookie))).status).toBe(403);
		expect((await callWorker(post(path, { ...fields, csrf: `${csrf}x` }, cookie))).status).toBe(403);
		expect(await KV.get(`switches:${WORK}`)).toBeNull();
	});

	it.each(POSTS)("%s %j refuses a session that isn't the owner's", async (path, fields) => {
		await ownerSession();
		const stranger = await createSession(KV, { sub: "2002", email: "stranger@example.com" });
		const refused = await callWorker(
			post(path, { ...fields, csrf: stranger.session.csrf }, `${SESSION_COOKIE}=${stranger.id}`),
		);
		expect(refused.status).toBe(403);
		expect(await KV.get(`switches:${WORK}`)).toBeNull();
	});

	it("is not answered as a GET: a link can't switch anything", async () => {
		const { cookie, csrf } = await ownerSession();
		const query = new URLSearchParams({ csrf, email: WORK, capability: "mail-send", turn: "on", understood: "yes" });
		for (const path of ["/switches/sensitive", "/switches/save", "/switches/save-all"]) {
			expect((await page(`${path}?${query}`, cookie)).status).toBe(404);
		}
		expect(await KV.get(`switches:${WORK}`)).toBeNull();
	});
});

describe("connecting and removing an account", () => {
	it("removing an account forgets its switches, so connecting it again starts from the defaults", async () => {
		await saveSwitches(KV, WORK, withSwitch(DEFAULTS, "mail-send", true));
		const { cookie, csrf } = await ownerSession();
		expect((await callWorker(post("/accounts/remove", { csrf, email: WORK }, cookie))).status).toBe(303);
		expect(await KV.get(`switches:${WORK}`)).toBeNull();
		expect(await readSwitches(KV, WORK)).toEqual({ switches: DEFAULTS, source: "none" });
	});
});
