// How bytes that aren't text reach a caller, and how they come in (GMX-27).
// The house rule, which every tool that hands back a file follows:
//
// - Text-like content comes back as text.
// - A PNG, JPEG, GIF or WebP no larger than INLINE_MAX_BYTES comes back as MCP
//   image content, identified by its first bytes, never by what its metadata
//   claims.
// - Anything else, and anything over the cap, comes back as metadata plus a
//   plain statement that the bytes were not returned, why, and how large they
//   are. When the caller asks for the bytes and they fit the same cap, they
//   come back as an MCP embedded resource (base64), never as text in a result.
// - The cap is enforced while the body streams (readCapped), so a size Google
//   didn't declare, or declared wrongly, can't exhaust the Worker.
// - Nothing is truncated silently, and there are no file paths: a Worker has
//   no disk.
//
// Bytes come in as standard base64, decoded strictly (decodeBase64).

/**
 * The most bytes a tool hands back as image content or as an embedded
 * resource. As base64 that stays under 5 MB, which is what model APIs accept
 * for one image. A Worker holds it several times over while it answers (the
 * chunks as they arrive, the joined bytes, the base64 string, the JSON answer
 * and its encoding), which comes to tens of megabytes of an isolate's 128 MB:
 * room enough for one call, and the reason this is not larger.
 */
export const INLINE_MAX_BYTES = 3_500_000;

export type InlineImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** The image type `bytes` is by its magic number, for the four types a model takes as an image. */
export function sniffImage(bytes: Uint8Array): InlineImageType | undefined {
	const starts = (offset: number, ...magic: number[]) => magic.every((byte, index) => bytes[offset + index] === byte);
	if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	// "GIF87a" or "GIF89a".
	if (starts(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
		return "image/gif";
	}
	// "RIFF" .... "WEBP".
	if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
	return undefined;
}

/** A body that ran past the cap. `seen` is how many bytes had arrived when reading stopped: at least cap + 1. */
export interface OverCap {
	overCap: number;
	seen: number;
}

export function isOverCap(value: object): value is OverCap {
	return "overCap" in value;
}

/**
 * Reads a response body up to `cap` bytes. A body that runs past it is
 * abandoned (the stream is cancelled) and comes back as OverCap, never as its
 * first `cap` bytes. A read that fails part-way throws, as fetch would.
 */
export async function readCapped(response: Response, cap: number): Promise<Uint8Array | OverCap> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > cap) {
			await reader.cancel();
			return { overCap: cap, seen: size };
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The largest base64 string that can decode to `maxBytes` bytes. */
export function base64LengthFor(maxBytes: number): number {
	return Math.ceil(maxBytes / 3) * 4;
}

/**
 * Standard base64 as bytes, or undefined when it isn't valid: the standard
 * alphabet only, padded, with no line breaks or spaces. Lenient decoding would
 * turn a damaged payload into a different file.
 */
export function decodeBase64(value: string): Uint8Array | undefined {
	if (!BASE64.test(value)) return undefined;
	let binary: string;
	try {
		binary = atob(value);
	} catch {
		return undefined;
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** The SHA-256 of `bytes`, as lower-case hex. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
