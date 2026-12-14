// The Switches pages' routes (GMX-20): where the owner says what gmux may do
// in each connected account. Registered on the admin app (src/app.tsx), which
// hands in its own session and CSRF checks, so every POST here answers only
// to the owner's session with its CSRF token, like every other admin form.
//
// This is the only code that turns a switch on (saveOrdinarySwitches for the
// ordinary ones, setSensitiveSwitch for one sensitive switch at a time). An ordinary
// switch is saved with the form it sits in. A sensitive one (sending,
// sharing, inviting, publishing, running code) is turned on by itself,
// through a confirm page that says what it allows and a box that has to be
// ticked; the server checks the box too, so the step holds with JavaScript
// off and against a hand-built request. Turning one off needs no confirming.
//
// /switches is the matrix: every account's switches at once. Its Save writes
// the ordinary switches of every account it showed. A sensitive switch there
// is the same link to the confirm page, or the same one-click off, as on an
// account's own page, and comes back to the matrix afterwards.
//
// Nothing here throws for a missing config value: an instance that isn't set
// up is sent to the setup page, and a visitor without a session to sign-in.

import type { Context, Hono } from "hono";
import { type Account, getAccount, listAccounts, normalizeEmail } from "./accounts.js";
import {
	type Capability,
	capabilityOf,
	isCapabilityId,
	readSwitches,
	saveOrdinarySwitches,
	setSensitiveSwitch,
} from "./capabilities.js";
import { isConfigured, readSetupState } from "./config.js";
import type { Env } from "./env.js";
import type { Owner } from "./owner.js";
import type { Session } from "./session.js";
import { NotFoundPage, SetupRefusedPage } from "./views/setup.js";
import { SignInFailedPage, SignInPage } from "./views/signin.js";
import {
	ConfirmSwitchPage,
	FROM_MATRIX,
	type MatrixNotice,
	matrixCellName,
	SwitchesMatrixPage,
	SwitchesPage,
	type SwitchNotice,
} from "./views/switches.js";

type AdminEnv = { Bindings: Env; Variables: { owner: Owner | null } };
type AdminContext = Context<AdminEnv>;

/** The admin app's own checks, handed in so there is one implementation of each. */
export interface AdminAuth {
	/** The owner's session, or null. */
	session(c: AdminContext): Promise<Session | null>;
	/** The owner's session and the form it posted, or null unless the CSRF token matches. */
	form(c: AdminContext): Promise<{ session: Session; form: FormData } | null>;
}

/** A sensitive capability named by a form or a link, or undefined for anything else, an ordinary one included. */
function sensitiveCapability(value: unknown): Capability | undefined {
	if (!isCapabilityId(value)) return undefined;
	const capability = capabilityOf(value);
	return capability.sensitive ? capability : undefined;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

async function connectedAccount(c: AdminContext, email: string): Promise<Account | null> {
	return email ? await getAccount(c.env.GMUX_KV, normalizeEmail(email)) : null;
}

/** What `?done=` on the account's page says just happened. Anything unrecognised says nothing. */
function noticeOf(query: URLSearchParams): SwitchNotice | undefined {
	const done = query.get("done");
	if (done === "saved" || done === "all_ordinary") return { kind: done };
	const capability = sensitiveCapability(query.get("capability"));
	if ((done === "on" || done === "off") && capability) return { kind: done, capability };
	return undefined;
}

/** The same for the matrix, where one sensitive switch's notice also names its account: `for`, if it is connected. */
function matrixNoticeOf(query: URLSearchParams, accounts: readonly Account[]): MatrixNotice | undefined {
	const notice = noticeOf(query);
	if (notice?.kind === "saved") return { kind: "saved" };
	const named = normalizeEmail(text(query.get("for")));
	const account = accounts.find(({ email }) => email === named);
	if ((notice?.kind === "on" || notice?.kind === "off") && account) return { ...notice, account };
	return undefined;
}

/** Where a save or a switch goes back to: the account's own page, or the matrix when it was started there. */
function backTo(email: string, done: string, capability?: Capability, matrix = false): string {
	// `account` is what picks an account's own page, so on the matrix the account is named by `for`.
	const query = new URLSearchParams({ [matrix ? "for" : "account"]: email, done });
	if (capability) query.set("capability", capability.id);
	return `/switches?${query}`;
}

const fromMatrix = (value: unknown) => value === FROM_MATRIX;
const strings = (values: unknown[]) => values.filter((value): value is string => typeof value === "string");

export function registerSwitchRoutes(app: Hono<AdminEnv>, auth: AdminAuth): void {
	/** The session for a page, or the response to give without one. Never throws for missing config. */
	async function viewer(c: AdminContext): Promise<Session | Response> {
		if (!isConfigured(await readSetupState(c.env)) || !c.get("owner")) return c.redirect("/");
		return (await auth.session(c)) ?? c.html(<SignInPage owner={c.get("owner")} />, 401);
	}

	app.get("/switches", async (c) => {
		const session = await viewer(c);
		if (session instanceof Response) return session;
		const owner = c.get("owner");
		const query = new URL(c.req.url).searchParams;
		const named = query.get("account");
		if (named === null) {
			const accounts = await listAccounts(c.env.GMUX_KV);
			const rows = await Promise.all(
				accounts.map(async (account) => ({ account, state: await readSwitches(c.env.GMUX_KV, account.email) })),
			);
			const notice = matrixNoticeOf(query, accounts);
			return c.html(<SwitchesMatrixPage owner={owner} csrf={session.csrf} rows={rows} notice={notice} />);
		}
		const account = await connectedAccount(c, named);
		if (!account) return c.html(<NotFoundPage owner={owner} />, 404);
		return c.html(
			<SwitchesPage
				owner={owner}
				csrf={session.csrf}
				account={account}
				state={await readSwitches(c.env.GMUX_KV, account.email)}
				notice={noticeOf(query)}
			/>,
		);
	});

	// The ordinary switches, saved as the form shows them. Nothing is read first, and no sensitive switch is
	// written, whatever the form says: each of those has a key of its own that only its own action writes, so a
	// save here can't bring one back from a stale read.
	const saveTicked = (c: AdminContext, email: string, ticked: ReadonlySet<string>, everything = false) =>
		saveOrdinarySwitches(c.env.GMUX_KV, email, (id) => everything || ticked.has(id));

	app.post("/switches/save", async (c) => {
		const posted = await auth.form(c);
		if (!posted) return c.html(<SignInFailedPage owner={c.get("owner")} />, 403);
		const account = await connectedAccount(c, text(posted.form.get("email")));
		if (!account) return c.html(<NotFoundPage owner={c.get("owner")} />, 404);
		const everything = posted.form.get("all") === "ordinary";
		await saveTicked(c, account.email, new Set(strings(posted.form.getAll("on"))), everything);
		return c.redirect(backTo(account.email, everything ? "all_ordinary" : "saved"), 303);
	});

	// The matrix's Save: the same save, once for each account the form had a column for. An account connected
	// since the page was opened has no column, so it is left alone. One removed since is never written to, and
	// nothing else is either: a save that quietly left a column out would look complete.
	app.post("/switches/save-all", async (c) => {
		const posted = await auth.form(c);
		if (!posted) return c.html(<SignInFailedPage owner={c.get("owner")} />, 403);
		const owner = c.get("owner");
		const columns = [...new Set(strings(posted.form.getAll("column")).map(normalizeEmail))];
		const accounts = await Promise.all(columns.map((email) => connectedAccount(c, email)));
		if (columns.length === 0 || accounts.includes(null)) {
			return c.html(
				<SetupRefusedPage owner={owner}>
					Nothing was saved: the form didn't match the accounts connected now. Open the Switches page again and make the
					change there.
				</SetupRefusedPage>,
				409,
			);
		}
		await Promise.all(
			columns.map((email) => saveTicked(c, email, new Set(strings(posted.form.getAll(matrixCellName(email)))))),
		);
		return c.redirect("/switches?done=saved", 303);
	});

	// The confirm step for one sensitive switch. A GET changes nothing.
	app.get("/switches/confirm", async (c) => {
		const session = await viewer(c);
		if (session instanceof Response) return session;
		const query = new URL(c.req.url).searchParams;
		const account = await connectedAccount(c, text(query.get("account")));
		const capability = sensitiveCapability(query.get("capability"));
		if (!account || !capability) return c.html(<NotFoundPage owner={c.get("owner")} />, 404);
		return c.html(
			<ConfirmSwitchPage
				owner={c.get("owner")}
				csrf={session.csrf}
				account={account}
				capability={capability}
				matrix={fromMatrix(query.get("from"))}
			/>,
		);
	});

	// One sensitive switch, on or off. On needs the confirm page's box; off needs nothing more.
	app.post("/switches/sensitive", async (c) => {
		const posted = await auth.form(c);
		if (!posted) return c.html(<SignInFailedPage owner={c.get("owner")} />, 403);
		const owner = c.get("owner");
		const account = await connectedAccount(c, text(posted.form.get("email")));
		const capability = sensitiveCapability(posted.form.get("capability"));
		if (!account || !capability) return c.html(<NotFoundPage owner={owner} />, 404);
		const matrix = fromMatrix(posted.form.get("from"));
		const turn = posted.form.get("turn");
		if (turn !== "on" && turn !== "off") {
			return c.html(
				<SetupRefusedPage owner={owner}>Nothing was changed: the form didn't say on or off.</SetupRefusedPage>,
				400,
			);
		}
		if (turn === "on" && posted.form.get("understood") !== "yes") {
			return c.html(
				<ConfirmSwitchPage
					owner={owner}
					csrf={posted.session.csrf}
					account={account}
					capability={capability}
					matrix={matrix}
					unticked
				/>,
				400,
			);
		}
		// This switch's own key, and no other: every other switch is exactly as it was.
		await setSensitiveSwitch(c.env.GMUX_KV, account.email, capability.id, turn === "on");
		return c.redirect(backTo(account.email, turn, capability, matrix), 303);
	});
}
