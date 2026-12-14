// The Switches pages (GMX-20): what gmux may do in each connected account.
// Server-rendered, and every control is a plain form or link, so the pages
// work with JavaScript off. They show labels and addresses, never a token.

import type { Account } from "../accounts.js";
import { type AccountSwitches, CAPABILITIES, type Capability, capabilityOf } from "../capabilities.js";
import { Layout, type OwnerView } from "./layout.js";

/**
 * How long a change takes to apply. A switch is a Workers KV value, and
 * Cloudflare says KV can go on serving the old one for 60 seconds or more.
 * No page here calls a change immediate, in either direction.
 */
const PROPAGATION =
	"A change can take a minute or more to take effect; until then a call can still go through, and this page can still show the old setting.";

const SERVICES = [...new Set(CAPABILITIES.map((capability) => capability.service))];
const ordinaryOf = (service: string) => CAPABILITIES.filter((one) => one.service === service && !one.sensitive);
const sensitiveOf = (service: string) => CAPABILITIES.filter((one) => one.service === service && one.sensitive);

/** The path of one account's switches page. */
export function switchesPath(email: string): string {
	return `/switches?${new URLSearchParams({ account: email })}`;
}

/** One line for an account's dashboard row: what is on, in a few words. */
export function switchSummary(state: AccountSwitches): string {
	if (state.source === "unreadable") return "Switches unreadable: everything is off";
	const on = CAPABILITIES.filter((capability) => state.switches[capability.id]);
	if (on.length === 0) return "Everything is switched off";
	const writes = on.filter((capability) => !capability.defaultOn && !capability.sensitive).length;
	const sensitive = on.filter((capability) => capability.sensitive).map((capability) => capability.label);
	const parts = [writes === 0 ? "Reads only" : `Reads and ${writes} of the write switches`];
	if (sensitive.length > 0) parts.push(`on: ${sensitive.join(", ")}`);
	return parts.join("; ");
}

/**
 * Whether the account is still on the shipped defaults: the owner has never
 * saved its ordinary switches, and no sensitive switch (each stored on its
 * own) is on for it.
 */
export function neverSaved(state: AccountSwitches): boolean {
	if (state.source !== "none" && state.source !== "connect") return false;
	return !CAPABILITIES.some((one) => one.sensitive && state.switches[one.id]);
}

function AccountName(props: { account: Account }) {
	const { account } = props;
	return account.label === account.email ? (
		<strong>{account.email}</strong>
	) : (
		<>
			<strong>{account.label}</strong> ({account.email})
		</>
	);
}

/** `/switches` with no account named: pick one. Also the empty state. */
export function SwitchesIndexPage(props: {
	owner: OwnerView;
	csrf: string;
	rows: { account: Account; state: AccountSwitches }[];
}) {
	return (
		<Layout title="Switches" owner={props.owner} signOutCsrf={props.csrf}>
			<p class="crumbs">
				<a href="/">Dashboard</a>
			</p>
			<h1>Switches</h1>
			<p class="lede">
				What gmux may do, one connected account at a time. Reading is on for a new account. Everything that writes,
				sends or shares ships switched off, and only you can switch it on, here.
			</p>
			{props.rows.length === 0 ? (
				<p class="empty">
					No Google accounts are connected yet, so there is nothing to switch. <a href="/">Connect one</a> on the
					dashboard, and its switches appear here.
				</p>
			) : (
				<ul class="accounts">
					{props.rows.map(({ account, state }) => (
						<li class="account">
							<div class="identity">
								<strong>{account.label}</strong>
								{account.label !== account.email && <span class="email">{account.email}</span>}
							</div>
							<a class="button small" href={switchesPath(account.email)}>
								Switches
							</a>
							<p class="optional">{switchSummary(state)}</p>
						</li>
					))}
				</ul>
			)}
		</Layout>
	);
}

function OrdinarySwitch(props: { capability: Capability; on: boolean }) {
	const { capability } = props;
	return (
		<label class="switch">
			<input type="checkbox" name="on" value={capability.id} checked={props.on} />
			<span>
				<strong>{capability.label}</strong>
				<small>{capability.covers}</small>
			</span>
		</label>
	);
}

function SensitiveSwitch(props: { capability: Capability; on: boolean; email: string; csrf: string }) {
	const { capability, email } = props;
	const confirm = `/switches/confirm?${new URLSearchParams({ account: email, capability: capability.id })}`;
	return (
		<li class="sensitive" data-on={props.on ? "yes" : "no"}>
			<div>
				<strong>{capability.label}</strong>
				<small>
					{capability.covers}
					{capability.within && ` Does nothing unless "${capabilityOf(capability.within).label}" is on too.`}
				</small>
			</div>
			<span class="pill">{props.on ? "On" : "Off"}</span>
			{props.on ? (
				<form method="post" action="/switches/sensitive">
					<input type="hidden" name="csrf" value={props.csrf} />
					<input type="hidden" name="email" value={email} />
					<input type="hidden" name="capability" value={capability.id} />
					<button type="submit" name="turn" value="off" class="link">
						Switch off
					</button>
				</form>
			) : (
				<a class="link" href={confirm}>
					Switch on…
				</a>
			)}
		</li>
	);
}

/** What a save or a switch just did, shown once at the top of the page. */
export type SwitchNotice =
	| { kind: "saved" }
	| { kind: "all_ordinary" }
	| { kind: "on" | "off"; capability: Capability };

function Notice(props: { notice: SwitchNotice; account: Account }) {
	const { notice } = props;
	const said =
		notice.kind === "saved"
			? "Saved."
			: notice.kind === "all_ordinary"
				? "Every ordinary switch is now on. The sensitive ones below are as they were."
				: `"${notice.capability.label}" is now ${notice.kind}.`;
	return (
		<p class="notice" role="status">
			{said} {PROPAGATION}
		</p>
	);
}

/** One account's switches. */
export function SwitchesPage(props: {
	owner: OwnerView;
	csrf: string;
	account: Account;
	state: AccountSwitches;
	notice?: SwitchNotice;
}) {
	const { account, state, csrf } = props;
	const { switches } = state;
	return (
		<Layout title={`Switches for ${account.label}`} owner={props.owner} signOutCsrf={csrf}>
			<p class="crumbs">
				<a href="/">Dashboard</a> / <a href="/switches">Switches</a>
			</p>
			<h1>Switches</h1>
			<p class="lede">
				What gmux may do in <AccountName account={account} />. A tool call for something that is off here is refused,
				and no request is made to Google. Other accounts have their own switches.
			</p>
			{props.notice && <Notice notice={props.notice} account={account} />}
			{state.source === "unreadable" && (
				<p class="error" role="alert">
					The switches stored for this account can't be read, so everything is off for it, reading included. Choose what
					should be on and save, and gmux writes them again.
				</p>
			)}
			{neverSaved(state) && (
				<p class="defaults" role="note">
					You haven't saved switches for this account, so it is on the defaults gmux ships with: it can read, and
					nothing that writes, sends or shares works for it. That includes tools that worked before gmux had switches,
					such as writing drafts and creating files. Switch on what you want below.
				</p>
			)}

			<form method="post" action="/switches/save" class="switches">
				<input type="hidden" name="csrf" value={csrf} />
				<input type="hidden" name="email" value={account.email} />
				<h2>Reading and writing</h2>
				<p class="note">
					Reads ship on. Writes ship off: each one changes something in this account, and none of them sends, shares or
					invites anyone.
				</p>
				{SERVICES.map((service) => (
					<fieldset>
						<legend>{service}</legend>
						{ordinaryOf(service).map((capability) => (
							<OrdinarySwitch capability={capability} on={switches[capability.id]} />
						))}
					</fieldset>
				))}
				<div class="actions">
					<button type="submit" class="button">
						Save
					</button>
					<button type="submit" name="all" value="ordinary" class="link">
						Switch every one of these on
					</button>
				</div>
				<p class="note">
					"Switch every one of these on" turns on the switches above only. It never touches the ones below.
				</p>
			</form>

			<section class="switches">
				<h2>Sending, sharing and running code</h2>
				<p class="note">
					Each of these can reach other people, hand out access, or run code. They ship off, and each is switched on by
					itself, on a page that says exactly what it allows. Switching one off needs no confirming, and can take a
					minute or more to take effect; until then a call can still go through. Google's consent screen mentions
					sending email whether or not sending is on here: the grant covers it, and this switch is what decides.
				</p>
				{SERVICES.filter((service) => sensitiveOf(service).length > 0).map((service) => (
					<fieldset>
						<legend>{service}</legend>
						<ul>
							{sensitiveOf(service).map((capability) => (
								<SensitiveSwitch
									capability={capability}
									on={switches[capability.id]}
									email={account.email}
									csrf={csrf}
								/>
							))}
						</ul>
					</fieldset>
				))}
				<p class="note">
					Creating a calendar isn't here because gmux can't do it for any account: the permissions it asks Google for
					don't cover it.
				</p>
			</section>
		</Layout>
	);
}

/** The confirm step for one sensitive switch: what it allows, in which account, and who else it can reach. */
export function ConfirmSwitchPage(props: {
	owner: OwnerView;
	csrf: string;
	account: Account;
	capability: Capability;
	/** Set when the form came back without its box ticked. */
	unticked?: boolean;
}) {
	const { account, capability, csrf } = props;
	const within = capability.within ? capabilityOf(capability.within) : undefined;
	return (
		<Layout title={`Switch on ${capability.label}`} owner={props.owner} signOutCsrf={csrf}>
			<p class="crumbs">
				<a href="/">Dashboard</a> / <a href="/switches">Switches</a> /{" "}
				<a href={switchesPath(account.email)}>{account.label}</a>
			</p>
			<h1>Switch on "{capability.label}"?</h1>
			<p class="lede">
				For <AccountName account={account} />, and for no other account.
			</p>
			{props.unticked && (
				<p class="error" role="alert">
					Nothing was switched on. Tick the box to confirm, or go back.
				</p>
			)}
			<div class="confirm">
				<h2>What this allows</h2>
				<p>{capability.sensitive?.allows}</p>
				{capability.sensitive?.reachesPeople && (
					<p class="reaches">
						<strong>Other people can receive something because of this.</strong> Whatever MCP client is connected to
						this gmux decides what, and to whom, when it calls the tool. gmux doesn't ask you again each time.
					</p>
				)}
				{within && (
					<p>
						It does nothing unless "{within.label}" is on for this account too, which is a separate switch with its own
						page like this one.
					</p>
				)}
				<p>
					It stays on until you switch it off here. Switching it off needs no confirmation, and can take a minute or
					more to take effect; until then a call can still go through.
				</p>
			</div>
			<form method="post" action="/switches/sensitive" class="confirm-form">
				<input type="hidden" name="csrf" value={csrf} />
				<input type="hidden" name="email" value={account.email} />
				<input type="hidden" name="capability" value={capability.id} />
				<label class="tick">
					<input type="checkbox" name="understood" value="yes" class="tick-box" required />
					<span>I understand what this allows in {account.email}, and I want it on.</span>
				</label>
				<div class="actions">
					<button type="submit" name="turn" value="on" class="button">
						Switch on "{capability.label}"
					</button>
					<a href={switchesPath(account.email)}>Cancel</a>
				</div>
			</form>
			<p class="note">{PROPAGATION}</p>
		</Layout>
	);
}
