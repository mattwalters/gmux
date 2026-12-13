// The small shapes every Google API layer here shares (Gmail in src/mail.ts,
// Calendar in src/calendar.ts): reading a JSON answer leniently, and the
// answer "Google won't do this as asked", which is not a reach failure and so
// not one of the three error classes.

import { UpstreamUnavailableError } from "./errors.js";

export const text = (value: unknown) => (typeof value === "string" ? value : undefined);
export const record = (value: unknown) =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

/** A 2xx answer's body as a JSON object. An unreadable one is Google not answering properly. */
export async function json(response: Response, account: string): Promise<Record<string, unknown>> {
	try {
		const parsed: unknown = await response.json();
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// fall through: an unreadable body is Google not answering properly
	}
	throw new UpstreamUnavailableError(account, "outage", "unreadable response");
}

/**
 * Google's own answer that a write can't be done as asked. Like a read's "not
 * found", it isn't a reach failure, so it isn't one of the error classes: the
 * tool reports it as an error naming what Google said, never as success.
 */
export interface Refusal {
	refused: "not_found" | "rejected";
	/** Google's own message for a rejection. Untrusted: sanitise before showing. */
	detail?: string;
}

export function isRefusal(value: object): value is Refusal {
	return "refused" in value;
}

/** A rejection carrying the `error.message` of Google's error body, when it can be read. Consumes the body. */
export async function rejection(response: Response): Promise<Refusal> {
	let detail: string | undefined;
	try {
		detail = text(record(record(await response.json())?.error)?.message);
	} catch {
		detail = undefined;
	}
	return { refused: "rejected", detail };
}
