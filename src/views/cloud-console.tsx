// Placeholder: GMX-7 owns this copy. It replaces this component's body
// wholesale, so keep the props as they are.

export function CloudConsoleSteps(props: { redirectUri: string }) {
	return (
		<ol>
			<li>
				Open{" "}
				<a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">
					the Google Cloud Console credentials page
				</a>{" "}
				in a new tab. Create a project, or pick one you already have.
			</li>
			<li>
				Enable the APIs gmux uses, in that project. Open{" "}
				<a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noopener noreferrer">
					the API library
				</a>
				, then search for and enable each of: Gmail API, Google Drive API, Google Docs API, Google Sheets API, Google
				Slides API, Google Forms API, Google Calendar API, Google Tasks API, People API (the one for contacts) and Apps
				Script API. If you skip one, the tool that needs it names it in its error.
			</li>
			<li>
				For Apps Script, each Google account you connect must also switch on "Google Apps Script API" in{" "}
				<a href="https://script.google.com/home/usersettings" target="_blank" rel="noopener noreferrer">
					its own Apps Script settings
				</a>
				. That switch is per account, and it applies to every app the account authorises, not only gmux.
			</li>
			<li>
				Optional, and for Google Workspace accounts only: Google Chat. Enable Google Chat API, then open its
				Configuration tab and give the Chat app a name, an avatar URL and a description; Google refuses every Chat call
				until that is saved. Personal Google accounts can't use Chat, and everything else works without it.
			</li>
			<li>Set up the OAuth consent screen: choose External, leave it in Testing, and add yourself as a test user.</li>
			<li>
				Choose Create credentials, then OAuth client ID, then Web application. Under "Authorised redirect URIs", paste{" "}
				<code>{props.redirectUri}</code>.
			</li>
			<li>Google then shows a client ID and a client secret. Keep that tab open and copy them into the form below.</li>
		</ol>
	);
}
