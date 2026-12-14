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

/** Where a confirm page or a switch-off started from the matrix goes back to. The only value `from` has. */
export const FROM_MATRIX = "matrix";
/** The name of an account's checkboxes in the matrix's one form; each box's value is its capability. */
export const matrixCellName = (email: string) => `on:${email}`;
const MATRIX_FORM = "matrix-save";

/** Everything after `Service: `, which the matrix's group heading already says. */
const shortLabel = (capability: Capability) => capability.label.slice(capability.service.length + 2);

function confirmPath(email: string, capability: Capability, matrix: boolean): string {
	const query = new URLSearchParams({ account: email, capability: capability.id });
	if (matrix) query.set("from", FROM_MATRIX);
	return `/switches/confirm?${query}`;
}

type MatrixRow = { account: Account; state: AccountSwitches };

/** What a save or a switch just did, shown once at the top of the matrix. */
export type MatrixNotice = { kind: "saved" } | { kind: "on" | "off"; capability: Capability; account: Account };

/** One account's cell for one capability: a checkbox in the page's one form, or a sensitive switch on its own. */
function MatrixCell(props: { capability: Capability; row: MatrixRow; csrf: string }) {
	const { capability, csrf } = props;
	const { email } = props.row.account;
	const on = props.row.state.switches[capability.id];
	const named = `${capability.label} for ${email}`;
	if (!capability.sensitive) {
		return (
			<td>
				<label>
					<input
						type="checkbox"
						form={MATRIX_FORM}
						name={matrixCellName(email)}
						value={capability.id}
						checked={on}
						aria-label={named}
					/>
				</label>
			</td>
		);
	}
	return (
		<td class="sensitive" data-on={on ? "yes" : "no"}>
			<span class="pill">{on ? "On" : "Off"}</span>
			{on ? (
				<form method="post" action="/switches/sensitive">
					<input type="hidden" name="csrf" value={csrf} />
					<input type="hidden" name="email" value={email} />
					<input type="hidden" name="capability" value={capability.id} />
					<input type="hidden" name="from" value={FROM_MATRIX} />
					<button type="submit" name="turn" value="off" class="link" aria-label={`Switch off ${named}`}>
						Switch off
					</button>
				</form>
			) : (
				<a class="link" href={confirmPath(email, capability, true)} aria-label={`Switch on… ${named}`}>
					Switch on…
				</a>
			)}
		</td>
	);
}

function MatrixHead(props: { rows: MatrixRow[] }) {
	return (
		<thead>
			<tr>
				<th scope="col">Switch</th>
				{props.rows.map(({ account, state }) => (
					<th scope="col">
						<a href={switchesPath(account.email)}>{account.label}</a>
						{account.label !== account.email && <small>{account.email}</small>}
						{state.source === "unreadable" && <small class="unreadable">Unreadable: everything is off</small>}
					</th>
				))}
			</tr>
		</thead>
	);
}

/** `/switches` with no account named: every capability against every connected account. Also the empty state. */
export function SwitchesMatrixPage(props: {
	owner: OwnerView;
	csrf: string;
	rows: MatrixRow[];
	notice?: MatrixNotice;
}) {
	const { rows, notice, csrf } = props;
	const named = (wanted: (state: AccountSwitches) => boolean) =>
		rows
			.filter(({ state }) => wanted(state))
			.map(({ account }) => account.email)
			.join(", ");
	const unreadable = named((state) => state.source === "unreadable");
	const onDefaults = named(neverSaved);
	return (
		<Layout title="Switches" owner={props.owner} signOutCsrf={csrf}>
			<p class="crumbs">
				<a href="/">Dashboard</a>
			</p>
			<h1>Switches</h1>
			<p class="lede">
				What gmux may do in each connected account. Reading is on for a new account. Everything that writes, sends or
				shares ships switched off, and only you can switch it on, here.
			</p>
			{rows.length === 0 ? (
				<p class="empty">
					No Google accounts are connected yet, so there is nothing to switch. <a href="/">Connect one</a> on the
					dashboard, and its switches appear here.
				</p>
			) : (
				<>
					{notice && (
						<p class="notice" role="status">
							{notice.kind === "saved"
								? "Saved."
								: `"${notice.capability.label}" is now ${notice.kind} for ${notice.account.email}.`}{" "}
							{PROPAGATION}
						</p>
					)}
					{unreadable && (
						<p class="error" role="alert">
							The switches stored for {unreadable} can't be read, so everything is off there, reading included. Saving
							this page writes them again, exactly as the boxes below show: tick what should be on first.
						</p>
					)}
					{onDefaults && (
						<p class="defaults" role="note">
							On the defaults gmux ships with, because you haven't saved switches there: {onDefaults}. Those accounts
							can be read, and nothing that writes, sends or shares works for them, including tools that worked before
							gmux had switches.
						</p>
					)}
					<p class="note">
						A tick is a read or a write, and Save writes every tick shown, for every account. The switches that say On
						or Off can reach other people, hand out access, or run code: each is switched on by itself, on a page that
						says exactly what it allows, and off in one click. Either one leaves this page, so save your ticks first.
						Open a switch's name to see what it covers, or an account's for its own page.
					</p>
					<form method="post" action="/switches/save-all" id={MATRIX_FORM}>
						<input type="hidden" name="csrf" value={csrf} />
						{rows.map(({ account }) => (
							<input type="hidden" name="column" value={account.email} />
						))}
					</form>
					{/* Focusable, so a keyboard can scroll it. */}
					<section class="matrix" aria-label="Switches by account" tabindex={0}>
						<table>
							<MatrixHead rows={rows} />
							{SERVICES.map((service) => (
								<tbody>
									<tr class="service">
										<th scope="rowgroup" colspan={rows.length + 1}>
											<span>{service}</span>
										</th>
									</tr>
									{CAPABILITIES.filter((capability) => capability.service === service).map((capability) => (
										<tr>
											<th scope="row">
												<details>
													<summary>{shortLabel(capability)}</summary>
													<small>
														<Covers capability={capability} />
													</small>
												</details>
											</th>
											{rows.map((row) => (
												<MatrixCell capability={capability} row={row} csrf={csrf} />
											))}
										</tr>
									))}
								</tbody>
							))}
						</table>
					</section>
					<div class="actions">
						<button type="submit" form={MATRIX_FORM} class="button">
							Save
						</button>
					</div>
					<p class="note">
						Save never changes a switch that says On or Off. {PROPAGATION} Give it that long before saving this page
						again, since Save writes whatever the page shows.
					</p>
					<p class="note">
						Google's consent screen mentions sending email whether or not sending is on here: the grant covers it, and
						the switch is what decides.
					</p>
				</>
			)}
		</Layout>
	);
}

/** What a switch covers, and the switch it needs beside it. */
function Covers(props: { capability: Capability }) {
	const { covers, within } = props.capability;
	return (
		<>
			{covers}
			{within && ` Does nothing unless "${capabilityOf(within).label}" is on too.`}
		</>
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
	return (
		<li class="sensitive" data-on={props.on ? "yes" : "no"}>
			<div>
				<strong>{capability.label}</strong>
				<small>
					<Covers capability={capability} />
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
				<a class="link" href={confirmPath(email, capability, false)}>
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
	/** Started from the matrix, so that is where it goes back to. */
	matrix?: boolean;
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
				{props.matrix && <input type="hidden" name="from" value={FROM_MATRIX} />}
				<label class="tick">
					<input type="checkbox" name="understood" value="yes" class="tick-box" required />
					<span>I understand what this allows in {account.email}, and I want it on.</span>
				</label>
				<div class="actions">
					<button type="submit" name="turn" value="on" class="button">
						Switch on "{capability.label}"
					</button>
					<a href={props.matrix ? "/switches" : switchesPath(account.email)}>Cancel</a>
				</div>
			</form>
			<p class="note">{PROPAGATION}</p>
		</Layout>
	);
}
