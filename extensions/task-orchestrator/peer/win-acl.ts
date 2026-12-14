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
// `icacls` is the tool Windows ships for this. Its output is parsed here
// so the rule is testable on any host: the parsers are pure, and the
// command runner is the only part that touches the machine.

import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

/** The Windows account the session runs as. */
export function currentUser(): string {
	try {
		return userInfo().username;
	} catch {
		return "";
	}
}

/** A principal named in an ACL entry, with the rights it holds. */
export type AclEntry = {
	/** The principal: a user, a group, or a well-known SID name. */
	principal: string;
	/** The rights: F (full), M (modify), R (read), W (write), ... */
	rights: string;
	/** True when the entry is inherited from the parent. */
	inherited: boolean;
};

/** The principals Windows needs beside the user. */
const SYSTEM_PRINCIPALS = [
	"NT AUTHORITY\\SYSTEM",
	"BUILTIN\\ADMINISTRATORS",
	"CREATOR OWNER",
	"CREATOR GROUP",
];

/** The rights letters `icacls` uses. */
const RIGHT_LETTERS = "FMRWXDN";

/** Parse the `icacls` output of one path.
 *
 * The output names the path and then one entry per line, indented:
 *
 *     C:\peers NT AUTHORITY\SYSTEM:(I)(F)
 *               BUILTIN\Administrators:(I)(F)
 *               alice:(F)
 *
 * The flags come in parentheses (I for inherited, OI/CI for the children)
 * and the rights letter may sit in a group of its own or after them.
 */
export function parseAcl(output: string, path?: string): AclEntry[] {
	const entries: AclEntry[] = [];
	for (const line of output.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const groups = [...trimmed.matchAll(/\(([^()]*)\)/g)];
		if (groups.length === 0) continue;
		// The principal is everything before the first group. On the
		// first line the path shares it, so the path is dropped - the
		// path is known, so it is matched exactly rather than guessed
		// from the shape of the line.
		let principal = trimmed.slice(0, groups[0].index).trim();
		if (path && principal.startsWith(path)) {
			principal = principal.slice(path.length).trim();
		}
		principal = principal.replace(/:$/, "").trim();
		if (!principal) continue;
		// The rights are the last group that carries a rights letter.
		let rights = "";
		let rightsIndex = -1;
		for (const [index, group] of groups.entries()) {
			if ([...group[1]].some((letter) => RIGHT_LETTERS.includes(letter))) {
				rights = group[1];
				rightsIndex = index;
			}
		}
		if (rightsIndex === -1) continue;
		const flags = groups
			.slice(0, rightsIndex)
			.map((group) => group[1])
			.join(" ");
		entries.push({ principal, rights, inherited: flags.includes("I") });
	}
	return entries;
}

/** True when the ACL grants access to nobody but the user and the
 * accounts Windows needs.
 *
 * `user` is the account the session runs as, compared
 * case-insensitively: Windows principals are not case-sensitive.
 */
export function isPrivateAcl(entries: AclEntry[], user: string): boolean {
	if (entries.length === 0) return false;
	for (const entry of entries) {
		const principal = entry.principal.toLowerCase();
		if (principal === user.toLowerCase()) continue;
		// A machine-qualified name ("HOST\\alice") is this user too.
		if (principal.endsWith(`\\${user.toLowerCase()}`)) continue;
		if (SYSTEM_PRINCIPALS.some((system) => system.toLowerCase() === principal)) continue;
		return false;
	}
	return true;
}

/** The `icacls` output for one path, or null when it cannot be read. */
export function readAcl(dir: string): string | null {
	try {
		return execFileSync("icacls", [dir], { encoding: "utf8", windowsHide: true });
	} catch {
		return null;
	}
}

/** Whether the directory is private to this user on Windows. */
export function dirIsPrivate(dir: string, user: string): boolean {
	const output = readAcl(dir);
	if (output === null) return false;
	return isPrivateAcl(parseAcl(output, dir), user);
}

/** Make the directory private: drop the inherited entries and grant the
 * user alone.
 *
 * Returns whether the directory is private afterwards. The caller
 * verifies with `dirIsPrivate`, because `icacls` can fail on a
 * filesystem that has no ACLs (a FAT volume). */
export function makeDirPrivate(dir: string, user: string): boolean {
	try {
		execFileSync(
			"icacls",
			[dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`, "/grant:r", "SYSTEM:(OI)(CI)F"],
			{ encoding: "utf8", windowsHide: true, stdio: "ignore" },
		);
	} catch {
		return false;
	}
	return dirIsPrivate(dir, user);
}

/** The seam the registry uses, so the ACL rules can be stubbed in a
 * test without a Windows machine. */
export type AclSeam = {
	/** Whether the directory grants access to this user alone. */
	isPrivate(dir: string, user: string): boolean;
	/** Make the directory grant access to this user alone. */
	makePrivate(dir: string, user: string): boolean;
};

/** The seam backed by `icacls`. */
export const winAclSeam: AclSeam = { isPrivate: dirIsPrivate, makePrivate: makeDirPrivate };
