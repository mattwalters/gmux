// The dashboard's "Google APIs" section: whether each API gmux calls is
// enabled in the owner's Google Cloud project, as Google answered just now.

import type { ApiCheck, ApiResult, ApiStatus, ScriptAccount } from "../api-status.js";

const PILLS: Record<ApiResult["state"], string> = {
	enabled: "Enabled",
	disabled: "Not enabled",
	unknown: "Couldn't check",
};

const SCRIPT_PILLS: Record<ScriptAccount["state"], string> = {
	on: "on",
	off: "off",
	unknown: "couldn't check",
};

function ApiItem(props: { api: ApiStatus }) {
	const { name, about, enableUrl, result } = props.api;
	return (
		<li data-state={result.state}>
			<span class="name">
				{name}
				{about && <small>{about}</small>}
			</span>
			<span class="pill">{PILLS[result.state]}</span>
			{result.state === "disabled" && (
				<a href={enableUrl} target="_blank" rel="noopener noreferrer" aria-label={`Enable ${name}`}>
					Enable
				</a>
			)}
			{result.state === "enabled" && result.note && <p>{result.note}</p>}
			{result.state === "unknown" && result.reasons.map((reason) => <p>{reason}</p>)}
		</li>
	);
}

/** Each account's own Apps Script setting, which the project's switch doesn't cover. */
function ScriptAccounts(props: { accounts: ScriptAccount[] }) {
	return (
		<div class="script-accounts">
			<h3>Apps Script, account by account</h3>
			<p class="note">
				Each account also has its own "Google Apps Script API" setting. Switch it on while signed in as that account, in{" "}
				<a href="https://script.google.com/home/usersettings" target="_blank" rel="noopener noreferrer">
					its Apps Script settings
				</a>
				.
			</p>
			<ul>
				{props.accounts.map(({ email, state, reason }) => (
					<li data-state={state}>
						{email}: <strong>{SCRIPT_PILLS[state]}</strong>
						{reason && ` (${reason})`}
					</li>
				))}
			</ul>
		</div>
	);
}

export function ApiSection(props: { check?: ApiCheck; csrf: string; connected: boolean }) {
	const { check } = props;
	return (
		<section id="google-apis" class="apis">
			<h2>Google APIs</h2>
			<p class="note">
				Each Google service gmux uses has an API that must be enabled once, in your Google Cloud project. That covers
				every account, and no account needs reconnecting afterwards. Google can take a few minutes to notice a change.
			</p>
			{check && check.unreachable.length > 0 && (
				<div class="error" role="alert">
					{check.unreachable.map(({ sentence }) => (
						<p>{sentence}</p>
					))}
				</div>
			)}
			{check && check.notAsked.length > 0 && (
				<p class="error" role="alert">
					Not asked, because one check covers only so many accounts: {check.notAsked.join(", ")}.
				</p>
			)}
			{check && (
				<ul class="api-list">
					{check.apis.map((api) => (
						<ApiItem api={api} />
					))}
				</ul>
			)}
			{check && check.script.length > 0 && <ScriptAccounts accounts={check.script} />}
			{props.connected ? (
				<form method="post" action="/apis/check#google-apis">
					<input type="hidden" name="csrf" value={props.csrf} />
					<button type="submit" class="button">
						{check ? "Check again" : "Check APIs"}
					</button>
				</form>
			) : (
				<p>Connect an account first: the check asks Google as one of your accounts.</p>
			)}
		</section>
	);
}
