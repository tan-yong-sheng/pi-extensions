// program-status.ts — the OSC 7501 encoder for child subagent records.
//
// The parent Pi session already owns the root OSC 7501 record (Pi's own
// program-status reporter). This module encodes the CHILD records that
// describe the background subagents it dispatched: one record per run,
// addressed as `subagents/<run>`.
//
// OSC 7501 (Program Status Protocol) is terminal-native and client
// agnostic: a terminal that does not understand it ignores the sequence.
// That is why it is used instead of a Herdr-specific socket API — the
// same bytes work in Herdr (via Herdr Core/App), in any OSC-7501 capable
// terminal, and nowhere at all.
//
// Spec: https://www.superlogical.com/rex/docs/build/program-status
//
// Pure by construction: no pi, no pueue, no fs, no clock. Everything here
// is a pure function of its arguments so a test can assert the exact
// bytes without a terminal.

/** The states the protocol defines. `clear` removes an addressed record
 * (and its descendants) instead of setting one. */
export type ProgramStatusState = "idle" | "working" | "blocked" | "done" | "error" | "clear";

/** Why a record is blocked. Only meaningful with `state=blocked`. */
export type ProgramStatusKind = "permission" | "question" | "auth";

/** Stable app identifier for records this extension owns. The protocol
 * allows `[A-Za-z0-9_.+-]{1,32}`. */
export const PROGRAM_STATUS_APP = "pi-bg-tasks";

/** Root segment of every child record. The parent owns the root record;
 * children live under this segment so a `clear` of the parent's own
 * record never touches them. */
export const PROGRAM_STATUS_ROOT = "subagents";

/** Decoded `title` limit (protocol: base64 UTF-8 single-line label). */
export const MAX_TITLE_BYTES = 192;
/** Decoded `msg` limit. The protocol's own encoded limit is larger. */
export const MAX_MSG_BYTES = 2048;
/** One segment of a record id may not exceed 32 characters. */
export const MAX_ID_SEGMENT_CHARS = 32;
/** The whole id may not exceed 128 bytes, and may not be deeper than 8
 * segments. The protocol discards a report that breaks a limit. */
export const MAX_ID_BYTES = 128;
export const MAX_ID_DEPTH = 8;

/** A record id segment: `[A-Za-z0-9_.+-]{1,32}` per the protocol. */
const ID_SEGMENT_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;

export type ProgramStatusFields = {
	state: ProgramStatusState;
	/** Full record id, `/`-separated segments. */
	id: string;
	kind?: ProgramStatusKind;
	/** Single-line label, encoded as base64 UTF-8. */
	title?: string;
	/** Single-line message, encoded as base64 UTF-8. */
	msg?: string;
};

/** Replace control characters: terminals discard a report whose text
 * contains them, and a newline would break the single-line grammar.
 *
 * C0 (`\u0000-\u001f`) and DEL (`\u007f`) are replaced, plus the C1
 * range (`\u0080-\u009f`), U+2028 and U+2029. A C1 byte survives the
 * base64 round trip as a control character in the decoded title, and the
 * protocol says a terminal MUST refuse a report whose decoded text
 * contains one — the whole report would be dropped, not just the text. */
export function sanitizeProgramStatusText(text: string): string {
	return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
}

/** Truncate to a byte budget on a UTF-8 boundary, then base64 it. */
export function encodeProgramStatusText(text: string, maxBytes: number): string {
	const bytes = Buffer.from(sanitizeProgramStatusText(text), "utf8");
	if (bytes.length <= maxBytes) return bytes.toString("base64");
	let end = maxBytes;
	// Never cut a multi-byte character in half: a trailing byte of a
	// sequence has the high bits `10`.
	while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString("base64");
}

/** True when `id` is valid under the protocol grammar: every segment
 * matches the segment pattern, the whole id fits the byte budget, and it
 * is not deeper than the level limit. A report that breaks a limit is
 * discarded whole by the terminal, so the check belongs here. */
export function isValidProgramStatusId(id: string): boolean {
	if (id.length === 0) return false;
	if (Buffer.byteLength(id, "utf8") > MAX_ID_BYTES) return false;
	const segments = id.split("/");
	if (segments.length > MAX_ID_DEPTH) return false;
	return segments.every((segment) => ID_SEGMENT_PATTERN.test(segment));
}

/** Build the record id for one child run. The run key is sanitized into a
 * valid single segment, so a pueue id or a hashed run id can be used
 * directly. */
export function programStatusId(runKey: string): string {
	const segment = runKey.replace(/[^A-Za-z0-9_.+-]/g, "-").slice(0, MAX_ID_SEGMENT_CHARS);
	return `${PROGRAM_STATUS_ROOT}/${segment}`;
}

/** Encode one report. Returns the escape sequence with no trailing
 * newline — the sequence is zero-width, so a newline would corrupt the
 * terminal grid. */
export function formatProgramStatus(fields: ProgramStatusFields): string {
	const pairs = [`state=${fields.state}`];
	if (!isValidProgramStatusId(fields.id)) throw new Error(`invalid program-status id: ${fields.id}`);
	pairs.push(`id=${fields.id}`);
	if (fields.state !== "clear") pairs.push(`app=${PROGRAM_STATUS_APP}`);
	if (fields.state === "blocked" && fields.kind) pairs.push(`kind=${fields.kind}`);
	if (fields.title !== undefined) pairs.push(`title=${encodeProgramStatusText(fields.title, MAX_TITLE_BYTES)}`);
	if (fields.msg !== undefined) pairs.push(`msg=${encodeProgramStatusText(fields.msg, MAX_MSG_BYTES)}`);
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}
