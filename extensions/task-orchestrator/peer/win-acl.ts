// win-acl.ts
//
// The Windows isolation the POSIX mode bits give on Linux (ADR-0016).
//
// Seam: platform. The module owns what "private" means on Windows; the
// registry asks it whether a directory is private and asks it to make one
// private.
//
// Windows has no POSIX mode bits: Node synthesizes 0o666 for every regular
// file, so the mode guard cannot say anything there. The isolation comes
// from the ACL instead - the directory must not grant access to anybody
// but this user (and the accounts the system needs).
//
// The ACL is read as SDDL, the security descriptor string, because SDDL
// names every account by its SID. `icacls` prints account names in the
// display language of the machine, so an English list of names would not
// match on a localized install, and the guard would refuse every
// registration. The SIDs are the same everywhere.
//
// The readers are pure, so the rule is testable on any host: the command
// runner is the only part that touches the machine.

import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

/** The account the session runs as. */
export type WindowsIdentity = {
	/** The SID of the account, e.g. `S-1-5-21-1-2-3-1001`. */
	sid: string;
	/** The machine-qualified name, e.g. `HOST\alice`. */
	qualified: string;
	/** The bare account name, e.g. `alice`. */
	user: string;
};

let cachedIdentity: WindowsIdentity | null = null;

/** The account the session runs as.
 *
 * The SID comes from the current Windows identity, the qualified name
 * from `whoami`, and the bare name from the OS. The SID is the authority:
 * it is the same on every machine and in every language. */
export function currentIdentity(): WindowsIdentity {
	if (cachedIdentity) return cachedIdentity;
	let sid = "";
	try {
		const out = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
			],
			{ encoding: "utf8", windowsHide: true, timeout: 10_000 },
		);
		const value = out.trim();
		if (/^S-\d/.test(value)) sid = value;
	} catch {
	}
	let qualified = "";
	try {
		qualified = execFileSync("whoami", { encoding: "utf8", windowsHide: true }).trim();
	} catch {
	}
	let user = "";
	try {
		user = userInfo().username ?? "";
	} catch {
	}
	if (!qualified) qualified = user;
	if (!user && qualified.includes("\\")) user = qualified.slice(qualified.indexOf("\\") + 1);
	// Only a resolved identity is kept. A failed lookup would otherwise
	// be cached for the life of the process, and every registration would
	// be refused until the session restarted.
	if (sid) cachedIdentity = { sid, qualified, user };
	return { sid, qualified, user };
}

/** An access control entry, with the account it names. */
export type AclEntry = {
	/** The SID of the account the entry applies to. */
	sid: string;
	/** The rights: FA for full access, GR for generic read, ... */
	rights: string;
};

/** The accounts Windows needs beside the user, by SID.
 *
 * `S-1-5-18` is SYSTEM and `S-1-5-32-544` is the Administrators group.
 * CREATOR OWNER (`S-1-3-0`) is not on this list: it is not an account but
 * whoever owns the object, so it is handled by its own rule
 * (`CREATOR_OWNER_SID`). CREATOR GROUP is deliberately not on the list
 * either: it resolves to the creator's primary group, so it grants access
 * to whoever shares that group. */
const SYSTEM_SIDS = new Set(["S-1-5-18", "S-1-5-32-544"]);

/** CREATOR OWNER, which is not an account: it stands for whoever owns
 * the object. */
const CREATOR_OWNER_SID = "S-1-3-0";

/** The SDDL abbreviations for the accounts above. */
const ABBREVIATED_SIDS: Record<string, string> = {
	SY: "S-1-5-18",
	BA: "S-1-5-32-544",
	CO: "S-1-3-0",
};

/** The SID an entry names, with the abbreviations resolved. */
function entrySid(raw: string): string {
	const value = raw.trim().toUpperCase();
	const abbreviated = ABBREVIATED_SIDS[value];
	if (abbreviated) return abbreviated;
	return raw.trim().toUpperCase();
}

/** Parse the DACL of an SDDL string.
 *
 * The string is a header (the owner and the group) followed by the DACL
 * and maybe the SACL:
 *
 *     O:BAG:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)
 *
 * Each ACE is a group of semicolon-separated fields; the last one is the
 * SID. Only allow entries are read: a deny entry removes access, so it
 * cannot make a directory less private. */
export function parseSddl(sddl: string): AclEntry[] {
	const daclStart = sddl.indexOf("D:");
	if (daclStart === -1) return [];
	// The SACL follows the DACL, separated by an "S:".
	const rest = sddl.slice(daclStart + 2);
	const saclStart = rest.indexOf("S:");
	const dacl = saclStart === -1 ? rest : rest.slice(0, saclStart);
	const entries: AclEntry[] = [];
	for (const ace of dacl.matchAll(/\(([^()]*)\)/g)) {
		const fields = ace[1].split(";");
		if (fields.length < 6) continue;
		// The type: "A" allows, "D" denies. Anything else is not an
		// access entry.
		if (fields[0].trim().toUpperCase() !== "A") continue;
		const sid = entrySid(fields[5]);
		if (!sid) continue;
		entries.push({ sid, rights: fields[2] });
	}
	return entries;
}

/** The SID of the directory's owner, from the `O:` field of an SDDL
 * string.
 *
 * The owner matters because CREATOR OWNER (`S-1-3-0`) is not an account:
 * it stands for whoever owns the object. An ACL that grants it is
 * private only when the owner is this user. */
export function parseOwnerSid(sddl: string): string | null {
	// The owner sits in the `O:` field. The fields that follow it are
	// separated by a space or a colon, and the group's own `G:` marker is
	// sometimes written straight after the owner: `O:BAG:SYD:...` is the
	// owner `BA` and the group `SY`. The owner is therefore the first
	// token of the field, with a glued group marker taken off.
	const match = /(?:^|[\s:])O:([^\s:]+)/.exec(sddl);
	if (!match) return null;
	let raw = match[1]!.trim().toUpperCase();
	if (!raw) return null;
	// The glued group marker: `BAG` is the owner `BA`, and
	// `S-1-5-21-1-2-3-1001G` is the owner SID without its trailing `G`.
	// It is only stripped when what is left still looks like a SID or an
	// abbreviation, so an owner that ends in `G` is not cut short.
	if (raw.endsWith("G")) {
		const owner = raw.slice(0, -1);
		if (/^S-\d+(?:-\d+)*$/.test(owner) || /^[A-Z]{2}$/.test(owner)) raw = owner;
	}
	return ABBREVIATED_SIDS[raw] ?? raw;
}

/** True when the ACL grants access to nobody but the user and the
 * accounts Windows needs.
 *
 * The comparison is by SID, so it holds on a localized machine. An
 * unknown SID is not private: the rule fails closed, because refusing a
 * registration costs less than reading one another account may read.
 *
 * The owner is checked too: Windows gives the owner implicit WRITE_DAC,
 * so an owner outside the allowlist can rewrite the DACL and read or
 * forge registrations whatever the ACEs grant. */
export function isPrivateAcl(
	entries: AclEntry[],
	identity: WindowsIdentity,
	ownerSid: string | null,
): boolean {
	if (entries.length === 0) return false;
	// An account that is not known cannot be granted access to anything.
	if (!identity.sid) return false;
	const userSid = identity.sid.toUpperCase();
	// The owner must be known and one of the accounts allowed access.
	if (!ownerSid) return false;
	const owner = entrySid(ownerSid);
	if (owner !== userSid && !SYSTEM_SIDS.has(owner)) return false;
	for (const entry of entries) {
		const sid = entrySid(entry.sid);
		if (sid === userSid) continue;
		if (SYSTEM_SIDS.has(sid)) continue;
		// CREATOR OWNER is this user only when this user owns the
		// directory. An owner that is not known, or is another account,
		// makes the entry a grant to somebody else.
		if (sid === CREATOR_OWNER_SID) {
			if (owner !== userSid) return false;
			continue;
		}
		return false;
	}
	return true;
}

/** The SDDL of one path, or null when it cannot be read. */
export function readSddl(dir: string): string | null {
	try {
		const out = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`(Get-Acl -LiteralPath '${dir.replace(/'/g, "''")}').Sddl`,
			],
			{ encoding: "utf8", windowsHide: true, timeout: 10_000 },
		);
		const value = out.trim();
		return value.length > 0 ? value : null;
	} catch {
		return null;
	}
}

/** How long a directory's ACL stays known. The directory is read once
 * per listing, and a listing happens on every tool call. */
const ACL_CACHE_MS = 5_000;
const aclCache = new Map<string, { at: number; value: boolean }>();

/** Whether the directory is private to this user on Windows. */
export function dirIsPrivate(dir: string, identity: WindowsIdentity): boolean {
	const sddl = readSddl(dir);
	if (sddl === null) return false;
	return isPrivateAcl(parseSddl(sddl), identity, parseOwnerSid(sddl));
}

/** Whether the directory is private to this user on Windows, read once
 * and kept briefly.
 *
 * The registration directory is the same for every peer, so reading its
 * ACL once per listing is enough; the answer is kept for a few seconds so
 * a change made from outside is picked up soon. */
export function dirIsPrivateCached(dir: string, identity: WindowsIdentity): boolean {
	const now = Date.now();
	const cached = aclCache.get(dir);
	if (cached && now - cached.at < ACL_CACHE_MS) return cached.value;
	const value = dirIsPrivate(dir, identity);
	aclCache.set(dir, { at: now, value });
	return value;
}

/** Make the directory private: drop the inherited entries and grant the
 * user alone.
 *
 * The grants name the SIDs, not the names: `icacls` accepts a SID in a
 * grant argument, and a localized machine does not know English names.
 *
 * Returns whether the directory is private afterwards. The caller
 * verifies with `dirIsPrivate`, because the ACL cannot be set on a
 * filesystem that has none (a FAT volume). */
export function makeDirPrivate(dir: string, identity: WindowsIdentity): boolean {
	if (!identity.sid) return false;
	try {
		execFileSync(
			"icacls",
			[
				dir,
				"/inheritance:r",
				// The owner is this user, so CREATOR OWNER in the ACL
				// stands for this user and nobody else.
				"/setowner",
				`*${identity.sid}`,
				"/grant:r",
				`*${identity.sid}:(OI)(CI)F`,
				"/grant:r",
				"*S-1-5-18:(OI)(CI)F",
				"/grant:r",
				"*S-1-5-32-544:(OI)(CI)F",
			],
			{ encoding: "utf8", windowsHide: true, stdio: "ignore" },
		);
	} catch {
		return false;
	}
	// The ACL just changed, so what was known about it is stale.
	aclCache.delete(dir);
	return dirIsPrivate(dir, identity);
}

/** The seam the registry uses, so the ACL rules can be stubbed in a
 * test without a Windows machine. */
export type AclSeam = {
	/** Whether the directory grants access to this user alone. */
	isPrivate(dir: string, identity: WindowsIdentity): boolean;
	/** Make the directory private, and report whether it is. */
	makePrivate(dir: string, identity: WindowsIdentity): boolean;
};

/** The real seam: the machine's own ACLs. */
export const winAclSeam: AclSeam = {
	isPrivate: (dir, identity) => dirIsPrivateCached(dir, identity),
	makePrivate: (dir, identity) => makeDirPrivate(dir, identity),
};
