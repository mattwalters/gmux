import type { Account, AccountHealth } from "../accounts.js";
import { LABEL_MAX_LENGTH } from "../accounts.js";
import type { ApiCheck } from "../api-status.js";
import type { AccountSwitches } from "../capabilities.js";
import { describeOptionalGrants, type OptionalGrant } from "../connect.js";
import { MCP_PATH } from "../gate.js";
import { ApiSection } from "./apis.js";
import { Layout, type OwnerView } from "./layout.js";
import { Copyable } from "./setup.js";
import { neverSaved, switchesPath, switchSummary } from "./switches.js";

export interface AccountRow {
	account: Account;
	health: AccountHealth;
	/**
	 * Where Chat and Apps Script stand in the stored grant: what Google
	 * returned when the account was last connected. Absent when the grant
	 * couldn't be read. It isn't the live grant; each tool checks that itself
	 * on every call (hasScopes, src/accounts.ts), and where the two disagree
	 * the tool's answer is the right one.
	 */
	optional?: OptionalGrant[];
	/** What gmux may do in the account: its switches as they stand (GMX-20). */
	switches: AccountSwitches;
}

/** What the connect redirect reports: the account that was connected, and the one the user meant to repair, if different. */
export interface ConnectedNotice {
	email: string;
	expectedEmail?: string;
}

const PILLS: Record<AccountHealth["state"], string> = {
	ok: "Connected",
	reauth_required: "Needs reconnecting",
	upstream_unavailable: "Google didn't answer",
	misconfigured: "Can't check",
};

/** A grant that works but predates a permission gmux now asks for: its own pill, so it reads as neither healthy nor revoked. */
const NEW_PERMISSIONS_PILL = "Reconnect for new permissions";

function AccountItem(props: { row: AccountRow; csrf: string }) {
	const { account, health } = props.row;
	const newPermissions = health.state !== "ok" && health.newPermissions === true;
	const stored = props.row.optional;
	// A revoked grant covers nothing, so what it used to carry isn't shown.
	const optional = health.state === "reauth_required" && !newPermissions ? undefined : stored;
	// Connected with "Connect without Chat and Apps Script": the stored grant has none of the optional scopes.
	const plain = stored?.every(({ state }) => state === "not granted") === true;
	// Which request Reconnect makes. A plain-connected account asks for the
	// plain list again, since the full one may be what Google refuses for it.
	// Where that can't be told (no readable grant, or one from before the
	// optional scopes existed), the row offers both.
	const reconnect =
		health.state !== "reauth_required" ? undefined : !stored || newPermissions ? "both" : plain ? "plain" : "all";
	return (
		<li class="account" data-state={newPermissions ? "new_permissions" : health.state}>
			<div class="identity">
				<strong>{account.label}</strong>
				{account.label !== account.email && <span class="email">{account.email}</span>}
			</div>
			<span class="pill">{newPermissions ? NEW_PERMISSIONS_PILL : PILLS[health.state]}</span>
			<div class="row-actions">
				{health.state === "reauth_required" && (
					<form method="post" action="/accounts/connect">
						<input type="hidden" name="csrf" value={props.csrf} />
						<input type="hidden" name="email" value={account.email} />
						{reconnect === "plain" && <input type="hidden" name="scopes" value="plain" />}
						<button type="submit" class="button small">
							Reconnect
						</button>
						{reconnect === "both" && (
							<button type="submit" name="scopes" value="plain" class="link">
								Reconnect without Chat and Apps Script
							</button>
						)}
					</form>
				)}
				{health.state === "ok" && plain && (
					<form method="post" action="/accounts/connect">
						<input type="hidden" name="csrf" value={props.csrf} />
						<input type="hidden" name="email" value={account.email} />
						<button type="submit" class="link">
							Add Chat and Apps Script
						</button>
					</form>
				)}
				<a class="link" href={switchesPath(account.email)}>
					Switches
				</a>
				<form method="post" action="/accounts/remove">
					<input type="hidden" name="csrf" value={props.csrf} />
					<input type="hidden" name="email" value={account.email} />
					<button type="submit" class="link">
						Remove
					</button>
				</form>
			</div>
			{health.state !== "ok" && health.state !== "misconfigured" && <p class="sentence">{health.sentence}</p>}
			{optional && <p class="optional">{describeOptionalGrants(optional)}</p>}
			<p class="optional switch-line">
				{switchSummary(props.row.switches)}.{" "}
				{neverSaved(props.row.switches) && (
					<>
						These are the defaults gmux ships with, and you haven't changed them: nothing that writes, sends or shares
						works for this account until you <a href={switchesPath(account.email)}>switch it on</a>.
					</>
				)}
				{props.row.switches.source === "unreadable" && (
					<>
						<a href={switchesPath(account.email)}>Save them again</a> to bring it back.
					</>
				)}
			</p>
			<details class="rename">
				<summary>Rename</summary>
				<form method="post" action="/accounts/rename" class="inline">
					<input type="hidden" name="csrf" value={props.csrf} />
					<input type="hidden" name="email" value={account.email} />
					<input
						type="text"
						name="label"
						value={account.label}
						maxlength={LABEL_MAX_LENGTH}
						placeholder={account.email}
						aria-label={`Label for ${account.email}`}
					/>
					<button type="submit" class="link">
						Save
					</button>
				</form>
			</details>
		</li>
	);
}

/** The owner's everyday page: connected accounts and their health, then how to connect Claude. */
export function DashboardPage(props: {
	owner: OwnerView;
	signOutCsrf: string;
	origin: string;
	rows: AccountRow[];
	connected?: ConnectedNotice;
	/** The sentence for a misconfigured deployment, shown once instead of on every row. */
	banner?: string;
	/** What "Check APIs" just found. Absent on an ordinary load, which asks Google nothing about them. */
	apis?: ApiCheck;
}) {
	const mcpUrl = `${props.origin}${MCP_PATH}`;
	const csrf = props.signOutCsrf;
	return (
		<Layout title="Dashboard" owner={props.owner} signOutCsrf={csrf}>
			<h1>gmux</h1>
			{props.banner && (
				<p class="error" role="alert">
					{props.banner}
				</p>
			)}
			{props.connected && (
				<p class="notice" role="status">
					{props.connected.expectedEmail ? (
						<>
							Connected <strong>{props.connected.email}</strong>. You were reconnecting{" "}
							<strong>{props.connected.expectedEmail}</strong>, which wasn't touched and may still need reconnecting.
						</>
					) : (
						<>
							Connected <strong>{props.connected.email}</strong>.
						</>
					)}
				</p>
			)}
			<section>
				<h2>Accounts</h2>
				{props.rows.length === 0 ? (
					<p class="lede">No Google accounts are connected yet.</p>
				) : (
					<ul class="accounts">
						{props.rows.map((row) => (
							<AccountItem row={row} csrf={csrf} />
						))}
					</ul>
				)}
				<form method="post" action="/accounts/connect" class="actions">
					<input type="hidden" name="csrf" value={csrf} />
					<button type="submit" class="button">
						Connect account
					</button>
					<button type="submit" name="scopes" value="plain" class="link">
						Connect without Chat and Apps Script
					</button>
				</form>
				<p class="note">
					If Google shows an error instead of the consent screen, use "Connect without Chat and Apps Script". The same
					may apply to a personal account if Google refuses it when Chat is asked for; that isn't confirmed yet. It asks
					for everything except those two, and the account's row then offers "Add Chat and Apps Script". Using it for an
					account that already granted Chat or Apps Script replaces that grant with a narrower one: gmux then holds a
					token without them. The earlier grant isn't revoked at Google; to remove it, use{" "}
					<a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>.
				</p>
				<p class="note">
					What gmux may do in an account is set on its <a href="/switches">Switches</a> page. A newly connected account
					can read, and everything that writes, sends or shares is switched off until you switch it on there, one
					account at a time. That holds after an upgrade too: an account connected before gmux had switches is on the
					same defaults, so tools that used to work for it, such as writing drafts or creating files, are refused until
					you switch them on.
				</p>
				<p class="note">
					Google's consent screen will say gmux can send email, send Google Chat messages, and create and update Apps
					Script projects and deployments, whether or not any of that is switched on here. The permission Google grants
					covers them; gmux's own switches are what decide. gmux can't send mail from an account unless you have
					switched "Mail: send" on for that account, and it ships off. The same goes for sharing a Drive file, inviting
					guests to an event, posting to Chat, and running or deploying a script.
				</p>
				<p class="note">
					Connecting asks for mail (reading, drafts, labels, sending, and moving mail to Trash or Spam), every Drive
					file the account can see (Docs, Sheets, Slides and Forms included), Calendar events, task lists and contacts,
					and optionally Apps Script projects and, for Google Workspace accounts, Google Chat. On Google's consent
					screen the Chat and Apps Script boxes can be left unticked; each account's row says which of the two it was
					granted. An account connected before a required permission was added shows {NEW_PERMISSIONS_PILL} until you
					reconnect it once; what it already allowed keeps working in the meantime.
				</p>
				<p class="note">
					In mail, gmux can't delete a message for good: it moves mail to Trash or Spam, which Gmail empties after 30
					days. In Drive, with "Drive: write" on, gmux can create, change, move and trash files in that account, and it
					can't delete a file for good. While "Drive: sharing" is off it changes nobody's access directly, but a file
					created in, copied into or moved into a shared folder or shared drive is visible to that folder's people, and
					moving one out removes that access.
				</p>
				<p class="note">
					Removing an account makes gmux forget its token. It doesn't revoke the grant at Google; do that at{" "}
					<a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>.
				</p>
			</section>
			<ApiSection check={props.apis} csrf={csrf} connected={props.rows.length > 0} />
			<section>
				<h2>Connect Claude</h2>
				<p>This is the connection string for this gmux:</p>
				<Copyable id="mcp-url" text={mcpUrl} />
				<ol>
					<li>In Claude, open Settings, then Connectors, then Add custom connector.</li>
					<li>Name it "gmux", paste the connection string, and add it.</li>
					<li>Sign in with the Google account that owns this gmux, then approve on gmux's consent page.</li>
				</ol>
				<p>In Claude Code, run this instead:</p>
				<pre>
					<code>{`claude mcp add --transport http gmux ${mcpUrl}`}</code>
				</pre>
			</section>
		</Layout>
	);
}
