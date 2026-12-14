// Who a Drive file is shared with (GMX-27): reading it, which is always on,
// and changing it, which is behind a switch that ships off.
//
// The reads are ordinary guarded GETs. Every write here goes through
// sharingWrite in src/drive.ts, the one function that can build a permissions
// write; this file never names a permissions path. Each write takes the
// sharing capability as a required argument and checks it first: without it a
// write returns SwitchedOff before it asks Google for anything, the access
// token included.
//
// Ownership transfer is out: no role here is `owner`, and nothing sets
// `transferOwnership`.
//
// What is shared, with whom and at what role follows manage_drive_access,
// set_drive_file_permissions, get_drive_file_permissions and
// get_drive_shareable_link in taylorwilsdon/google_workspace_mcp (MIT licence,
// gdrive/drive_tools.py).

import { DRIVE_READ_SCOPES, DRIVE_SCOPES, hasScopes } from "./accounts.js";
import { isRefusal, json, type Refusal, record, text } from "./api-shapes.js";
import {
	DRIVE_API,
	DRIVE_PREFIX,
	type DriveSharingCapability,
	type DriveSharingEmailCapability,
	isDriveCapability,
	isSwitchedOff,
	PERMISSION_FIELDS,
	permissionsReadPath,
	type ShareRole,
	type SharingWrite,
	type SwitchedOff,
	sharingWrite,
} from "./drive.js";
import { callRead, driveRefusal, type Unconfirmed } from "./drive-files.js";
import type { Env } from "./env.js";
import { UpstreamUnavailableError } from "./errors.js";
import { apiError, type GoogleClient } from "./google.js";

/** One grant of access, as Google reported it. Nothing is filled in. */
export interface Permission {
	id?: string;
	/** user, group, domain or anyone. */
	type?: string;
	/** owner, organizer, fileOrganizer, writer, commenter or reader. */
	role?: string;
	emailAddress?: string;
	domain?: string;
	displayName?: string;
	expirationTime?: string;
	/** For domain and anyone: true when the file can be found by search, false when only by link. */
	allowFileDiscovery?: boolean;
	/** The account behind it was deleted. */
	deleted: boolean;
	/** An ownership transfer waiting for this person to accept. */
	pendingOwner: boolean;
	/** In a shared drive: where each part of the access comes from. */
	details: { role?: string; type?: string; inherited?: boolean; inheritedFrom?: string }[];
}

export function toPermission(raw: unknown): Permission {
	const permission = record(raw) ?? {};
	return {
		id: text(permission.id),
		type: text(permission.type),
		role: text(permission.role),
		emailAddress: text(permission.emailAddress),
		domain: text(permission.domain),
		displayName: text(permission.displayName),
		expirationTime: text(permission.expirationTime),
		allowFileDiscovery: typeof permission.allowFileDiscovery === "boolean" ? permission.allowFileDiscovery : undefined,
		deleted: permission.deleted === true,
		pendingOwner: permission.pendingOwner === true,
		details: (Array.isArray(permission.permissionDetails) ? permission.permissionDetails : []).map((raw) => {
			const detail = record(raw) ?? {};
			return {
				role: text(detail.role),
				type: text(detail.permissionType),
				inherited: typeof detail.inherited === "boolean" ? detail.inherited : undefined,
				inheritedFrom: text(detail.inheritedFrom),
			};
		}),
	};
}

/** The most pages of permissions one read walks: 500 grants, in five requests. */
const PERMISSION_PAGES = 5;

/** A walk through a file's permissions. */
export interface PermissionListing {
	/** The permissions, or undefined when an answer carried no list at all: unknown, not none. */
	permissions?: Permission[];
	/** True when more exist than PERMISSION_PAGES pages held. */
	more: boolean;
}

async function walkPermissions(
	accessToken: string,
	account: string,
	fileId: string,
): Promise<PermissionListing | Refusal> {
	const permissions: Permission[] = [];
	let pageToken: string | undefined;
	for (let page = 0; page < PERMISSION_PAGES; page++) {
		const query = new URLSearchParams({
			supportsAllDrives: "true",
			pageSize: "100",
			fields: `nextPageToken,permissions(${PERMISSION_FIELDS})`,
		});
		if (pageToken) query.set("pageToken", pageToken);
		const listed = await callRead(accessToken, account, permissionsReadPath(fileId, query));
		if (isRefusal(listed)) return listed;
		const body = await json(listed, account);
		if (!Array.isArray(body.permissions)) return { permissions: undefined, more: false };
		permissions.push(...body.permissions.map(toPermission));
		pageToken = text(body.nextPageToken) || undefined;
		if (!pageToken) return { permissions, more: false };
	}
	return { permissions, more: true };
}

const ACCESS_FIELDS =
	"id,name,mimeType,driveId,shared,ownedByMe,trashed,webViewLink,webContentLink,writersCanShare,copyRequiresWriterPermission,owners(displayName,emailAddress)";

export interface FileAccess {
	/** The file's own metadata, as the object Google returned. */
	file: Record<string, unknown>;
	/**
	 * Who has access, or Google's refusal to say: someone who can only view a
	 * file often can't list who else can.
	 */
	listing: PermissionListing | Refusal;
}

/**
 * Who can see a file, a folder or a shared drive (by the drive's id), and the
 * file settings that govern sharing. The permissions come from
 * permissions.list, which is the only way to read them for anything in a
 * shared drive.
 */
export async function getAccess(
	env: Env,
	client: GoogleClient,
	account: string,
	fileId: string,
): Promise<FileAccess | Refusal> {
	const accessToken = await hasScopes(env, client, account, DRIVE_READ_SCOPES);
	const params = new URLSearchParams({ supportsAllDrives: "true", fields: ACCESS_FIELDS });
	const found = await callRead(accessToken, account, `${DRIVE_PREFIX}files/${encodeURIComponent(fileId)}?${params}`);
	if (isRefusal(found)) {
		if (found.refused !== "not_found") return found;
		// Not a file the account can read as one. It may still be a shared drive's id, which
		// permissions.list takes: if that answers, the members are what was asked for.
		const listing = await walkPermissions(accessToken, account, fileId);
		return isRefusal(listing) ? found : { file: { id: fileId }, listing };
	}
	const file = await json(found, account);
	return { file, listing: await walkPermissions(accessToken, account, fileId) };
}

/** The role anyone with the link has: the widest `anyone` permission, or undefined when there is none. */
export function linkRole(permissions: Permission[]): string | undefined {
	const roles = permissions.filter((permission) => permission.type === "anyone").map((permission) => permission.role);
	return ["writer", "commenter", "reader"].find((role) => roles.includes(role)) ?? roles.find((role) => role);
}

/** A sharing write Google accepted. */
export interface Shared {
	/** The permission as Google returned it. Undefined after a removal, which has no body. */
	permission?: Permission;
	/** The file's sharing settings as Google returned them, after a settings write. */
	settings?: { editorsCanShare?: boolean; viewersMustBeEditorsToCopy?: boolean };
}

export type SharingOutcome = Shared | SwitchedOff | Refusal | Unconfirmed;

async function sendSharing(
	accessToken: string,
	account: string,
	capability: DriveSharingCapability | null,
	emailCapability: DriveSharingEmailCapability | null,
	write: SharingWrite,
): Promise<SharingOutcome> {
	let response: Response | SwitchedOff;
	try {
		response = await sharingWrite(accessToken, account, capability, emailCapability, write);
	} catch (error) {
		// Sent, and nothing came back: whether it happened isn't known.
		if (error instanceof UpstreamUnavailableError) return { unconfirmed: "no_answer" };
		throw error;
	}
	if (!(response instanceof Response)) return response;
	if (!response.ok) {
		const refusal = await driveRefusal(response, "write");
		if (refusal) return refusal;
		throw await apiError(account, response, DRIVE_API);
	}
	if (write.kind === "revoke") return {};
	let body: Record<string, unknown>;
	try {
		body = await json(response, account);
	} catch {
		return { unconfirmed: "unreadable_answer" };
	}
	if (write.kind === "settings") {
		const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
		return {
			settings: {
				editorsCanShare: flag(body.writersCanShare),
				viewersMustBeEditorsToCopy: flag(body.copyRequiresWriterPermission),
			},
		};
	}
	return { permission: toPermission(body) };
}

/**
 * One sharing write: a permission granted, changed or removed, or the file's
 * sharing settings set. It takes the sharing capability, and the email one
 * for a share that is to notify, and checks them before anything else:
 * without them this is SwitchedOff with no request of any kind. Not
 * repeatable: an outcome that isn't known comes back as Unconfirmed.
 */
export async function changeSharing(
	env: Env,
	client: GoogleClient,
	account: string,
	capability: DriveSharingCapability | null,
	emailCapability: DriveSharingEmailCapability | null,
	write: SharingWrite,
): Promise<SharingOutcome> {
	// Checked here as well as in sharingWrite, so a switched-off write doesn't even fetch a token.
	if (!isDriveCapability(capability, "sharing")) return { switchedOff: "sharing" };
	if (write.kind === "grant" && write.notify && !isDriveCapability(emailCapability, "sharing-email")) {
		return { switchedOff: "sharing_email" };
	}
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	return sendSharing(accessToken, account, capability, emailCapability, write);
}

/** What was done to one `anyone` permission while setting link sharing. */
export interface LinkStep {
	did: "created" | "updated" | "removed";
	permissionId?: string;
	outcome: SharingOutcome;
}

export interface LinkSharing {
	/** What the file's `anyone` permissions were before. */
	before: Permission[];
	steps: LinkStep[];
}

/**
 * Sets what anyone with the link can do: `off` removes every `anyone`
 * permission; a role changes the one there is, or creates one. Either way the
 * permission ends found only by link (`allowFileDiscovery` false): a link
 * that anyone can find by searching is changed even when its role is already
 * the one asked for. The reference's set_drive_file_permissions
 * `link_sharing`. It stops at the first step that doesn't succeed, and
 * reports every step it took. Takes the sharing capability and checks it
 * first.
 */
export async function setLinkSharing(
	env: Env,
	client: GoogleClient,
	account: string,
	capability: DriveSharingCapability | null,
	fileId: string,
	role: ShareRole | "off",
): Promise<LinkSharing | SwitchedOff | Refusal> {
	if (!isDriveCapability(capability, "sharing")) return { switchedOff: "sharing" };
	const accessToken = await hasScopes(env, client, account, DRIVE_SCOPES);
	const listing = await walkPermissions(accessToken, account, fileId);
	if (isRefusal(listing)) return listing;
	if (listing.permissions === undefined || listing.more) {
		return {
			refused: "rejected",
			detail: "gmux could not read the whole list of this file's permissions, so it changed none of them",
		};
	}
	// Only what is set on the file itself: an inherited permission can't be changed or removed here.
	const before = listing.permissions.filter((permission) => permission.type === "anyone");
	const inherited = (permission: Permission) =>
		permission.details.length > 0 && permission.details.every((detail) => detail.inherited === true);
	const own = before.filter((permission) => permission.id && !inherited(permission));
	const steps: LinkStep[] = [];
	const step = async (did: LinkStep["did"], write: SharingWrite, permissionId?: string) => {
		// No step here emails anyone, so none is handed the email capability.
		const outcome = await sendSharing(accessToken, account, capability, null, write);
		steps.push({ did, permissionId, outcome });
		return !isSwitchedOff(outcome) && !isRefusal(outcome) && !("unconfirmed" in outcome);
	};
	if (role === "off") {
		for (const permission of own) {
			const id = permission.id as string;
			if (!(await step("removed", { kind: "revoke", fileId, permissionId: id }, id))) break;
		}
		return { before, steps };
	}
	const [first, ...rest] = own;
	if (first?.id) {
		// `allowFileDiscovery` is sent on every update, and a link anyone can find by search needs one
		// whatever its role: "anyone with the link" is not "anyone who looks".
		const change: SharingWrite = { kind: "update", fileId, permissionId: first.id, role, allowFileDiscovery: false };
		if ((first.role !== role || first.allowFileDiscovery === true) && !(await step("updated", change, first.id))) {
			return { before, steps };
		}
		// One link permission is the whole of the setting: a second would keep the old role alive.
		for (const permission of rest) {
			const id = permission.id as string;
			if (!(await step("removed", { kind: "revoke", fileId, permissionId: id }, id))) break;
		}
		return { before, steps };
	}
	await step("created", { kind: "grant", fileId, type: "anyone", role, allowFileDiscovery: false });
	return { before, steps };
}
