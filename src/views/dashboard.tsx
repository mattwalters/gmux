import type { Account, AccountHealth } from "../accounts.js";
import { LABEL_MAX_LENGTH } from "../accounts.js";
import { describeOptionalGrants, type OptionalGrant } from "../connect.js";
import { MCP_PATH } from "../gate.js";
import { Layout, type OwnerView } from "./layout.js";
import { Copyable } from "./setup.js";

export interface AccountRow {
	account: Account;
	health: AccountHealth;
	/** Where Chat and Apps Script stand in the stored grant. Absent when the grant couldn't be read. */
	optional?: OptionalGrant[];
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
	// A revoked grant covers nothing, so what it used to carry isn't shown.
	const optional = health.state === "reauth_required" && !newPermissions ? undefined : props.row.optional;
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
						<button type="submit" class="button small">
							Reconnect
						</button>
					</form>
				)}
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
					If Google shows an error instead of the consent screen, or the account is a personal one and Chat is refused,
					use "Connect without Chat and Apps Script". It asks for everything except those two; reconnecting the account
					later with "Connect account" adds them.
				</p>
				<p class="note">
					Google's consent screen will say gmux can send email. gmux never sends. In mail it reads, writes drafts,
					changes and deletes labels, and moves mail to Trash or Spam, which Gmail empties after 30 days; it can't
					delete mail for good. The screen will also say gmux can send Google Chat messages, and create and update Apps
					Script projects and deployments. The grant covers those too, and gmux ships with sending to Chat, running a
					script, changing its code and changing deployments switched off.
				</p>
				<p class="note">
					Connecting asks for mail (reading, drafts, labels, and moving mail to Trash or Spam), every Drive file the
					account can see (Docs, Sheets, Slides and Forms included), Calendar events, task lists and contacts, and
					optionally Apps Script projects and, for Google Workspace accounts, Google Chat. On Google's consent screen
					the Chat and Apps Script boxes can be left unticked; each account's row says which of the two it was granted.
					An account connected before a required permission was added shows {NEW_PERMISSIONS_PILL} until you reconnect
					it once; what it already allowed keeps working in the meantime.
				</p>
				<p class="note">
					In Drive, gmux can create, change, move and trash files in a connected account. It has no tool that changes
					who a file is shared with, but a file created in, copied into or moved into a shared folder or shared drive is
					visible to that folder's people, and moving one out removes that access. It can't delete a file for good.
				</p>
				<p class="note">
					Removing an account makes gmux forget its token. It doesn't revoke the grant at Google; do that at{" "}
					<a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>.
				</p>
			</section>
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
