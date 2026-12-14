// win-acl.test.ts
//
// The Windows isolation the POSIX mode bits give on Linux (ADR-0016).
//
// The SDDL is parsed here so the rule is testable on any host: the
// parsers are pure, so the ACL rule is checked without a Windows machine.

import { describe, expect, test } from "bun:test";
import { isPrivateAcl, parseOwnerSid, parseSddl, type WindowsIdentity } from "./win-acl.ts";

/** The account the session runs as, in the shape the rule reads it. */
const alice: WindowsIdentity = {
	sid: "S-1-5-21-1-2-3-1001",
	qualified: "HOST\\alice",
	user: "alice",
};

describe("the Windows ACL", () => {
	test("the SDDL is parsed into the accounts it names", () => {
		const entries = parseSddl(
			"O:BAG:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;GR;;;S-1-5-32-545)",
		);
		expect(entries.map((entry) => entry.sid)).toEqual([
			"S-1-5-18",
			"S-1-5-21-1-2-3-1001",
			"S-1-5-32-545",
		]);
		expect(entries.every((entry) => entry.rights.length > 0)).toBe(true);
	});

	test("the abbreviated system accounts are resolved", () => {
		// `icacls` prints the well-known accounts by their abbreviation
		// in the SDDL, so `SY` is SYSTEM and `BA` is Administrators.
		const entries = parseSddl("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;S-1-5-21-1-2-3-1001)");
		expect(entries.map((entry) => entry.sid)).toEqual([
			"S-1-5-18",
			"S-1-5-32-544",
			"S-1-5-21-1-2-3-1001",
		]);
	});

	test("a deny entry is not an access grant", () => {
		// A deny entry takes access away, so it cannot make a directory
		// less private and it is not read as a grant.
		const entries = parseSddl("O:BAG:BAD:P(D;;FA;;;S-1-5-32-545)(A;;FA;;;S-1-5-21-1-2-3-1001)");
		expect(entries.map((entry) => entry.sid)).toEqual(["S-1-5-21-1-2-3-1001"]);
	});

	test("an ACL that grants the user alone is private", () => {
		const sddl = "O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)";
		expect(isPrivateAcl(parseSddl(sddl), alice, parseOwnerSid(sddl))).toBe(true);
	});

	test("an ACL that grants another user is not private", () => {
		const sddl =
			"O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;S-1-5-21-1-2-3-2002)";
		expect(isPrivateAcl(parseSddl(sddl), alice, parseOwnerSid(sddl))).toBe(false);
	});

	test("the system accounts do not make an ACL public", () => {
		const sddl =
			"O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)(A;;FA;;;S-1-5-21-1-2-3-1001)";
		expect(isPrivateAcl(parseSddl(sddl), alice, parseOwnerSid(sddl))).toBe(true);
	});

	test("the creator owner is this user when this user owns the directory", () => {
		// CREATOR OWNER is not an account: it stands for the owner of the
		// directory. The owner is this user, so the grant is this user's.
		const entries = parseSddl(
			"O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-3-0)(A;;FA;;;S-1-5-21-1-2-3-1001)",
		);
		expect(isPrivateAcl(entries, alice, "S-1-5-21-1-2-3-1001")).toBe(true);
	});

	test("the creator owner is another account when somebody else owns the directory", () => {
		// The directory belongs to another account, so CREATOR OWNER
		// stands for them, and the grant is not this user's.
		const entries = parseSddl(
			"O:S-1-5-21-9-9-9-1001:G:BAD:P(A;;FA;;;S-1-3-0)(A;;FA;;;S-1-5-21-1-2-3-1001)",
		);
		expect(isPrivateAcl(entries, alice, "S-1-5-21-9-9-9-1001")).toBe(false);
	});

	test("the creator owner is refused when the owner is not known", () => {
		const entries = parseSddl("O:BAG:BAD:P(A;;FA;;;S-1-3-0)");
		expect(isPrivateAcl(entries, alice, null)).toBe(false);
	});

	test("the owner is read out of the SDDL", () => {
		expect(parseOwnerSid("O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-5-18)")).toBe(
			"S-1-5-21-1-2-3-1001",
		);
		// The well-known accounts are abbreviated in the SDDL.
		expect(parseOwnerSid("O:SY:G:BA:P(A;;FA;;;S-1-5-18)")).toBe("S-1-5-18");
		expect(parseOwnerSid("O:BA:G:BA:P(A;;FA;;;S-1-5-18)")).toBe("S-1-5-32-544");
		expect(parseOwnerSid("G:BAD:P(A;;FA;;;S-1-5-18)")).toBeNull();
	});

	test("the owner is read out of a real SDDL string", () => {
		// Windows writes the owner and the group in one field, with the
		// group's own `G:` marker glued to the owner: `O:BAG:SYD:...` is
		// the owner `BA` and the group `SY`.
		expect(parseOwnerSid("O:BAG:SYD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)")).toBe(
			"S-1-5-32-544",
		);
		expect(
			parseOwnerSid(
				"O:S-1-5-21-1-2-3-1001G:SYD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)",
			),
		).toBe("S-1-5-21-1-2-3-1001");
		// The fields may also be separated by a space.
		expect(parseOwnerSid("O:S-1-5-21-1-2-3-1001 G:SYD:P(A;;FA;;;S-1-5-18)")).toBe(
			"S-1-5-21-1-2-3-1001",
		);
	});

	test("a real SDDL string is read as private when it grants only the user", () => {
		// The owner here is the Administrators group and the group field
		// follows it, as Windows writes it.
		const sddl =
			"O:BAG:SYD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)";
		expect(isPrivateAcl(parseSddl(sddl), alice, parseOwnerSid(sddl))).toBe(true);
	});

	test("the creator owner alias is resolved", () => {
		// `CO` is the SDDL abbreviation for CREATOR OWNER.
		const entries = parseSddl("O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;CO)");
		expect(entries.map((entry) => entry.sid)).toEqual(["S-1-3-0"]);
	});

	test("a shared group makes an ACL public", () => {
		// The Users group is everybody, so an ACL that grants it is
		// not private.
		const sddl = "O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-5-32-545)(A;;FA;;;S-1-5-21-1-2-3-1001)";
		expect(isPrivateAcl(parseSddl(sddl), alice, parseOwnerSid(sddl))).toBe(false);
	});

	test("an account of the same name on another machine is not this user", () => {
		// The accounts are compared by SID, so another account that
		// happens to carry the same name is not this user.
		const entries = parseSddl("O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-5-21-9-9-9-1001)");
		expect(isPrivateAcl(entries, alice, "S-1-5-21-1-2-3-1001")).toBe(false);
	});

	test("an empty ACL is not private", () => {
		expect(isPrivateAcl([], alice, "S-1-5-21-1-2-3-1001")).toBe(false);
	});

	test("an unknown account is not private", () => {
		// The rule fails closed: an account that cannot be resolved is
		// not granted to be this user.
		const entries = parseSddl("O:S-1-5-21-1-2-3-1001:G:BAD:P(A;;FA;;;S-1-5-21-4-4-4-2002)");
		expect(isPrivateAcl(entries, alice, "S-1-5-21-1-2-3-1001")).toBe(false);
	});

	test("an account that is not known cannot own a private directory", () => {
		const entries = parseSddl("O:BAG:BAD:P(A;;FA;;;S-1-5-18)");
		expect(isPrivateAcl(entries, { sid: "", qualified: "", user: "" }, "S-1-5-32-544")).toBe(false);
	});

	test("a foreign owner is not private even with a user-only ACL", () => {
		// Windows gives the owner implicit WRITE_DAC, so an owner outside
		// the allowlist can rewrite the DACL whatever the ACEs grant.
		const sddl = "O:S-1-5-21-9-9-9-1001:G:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)";
		expect(isPrivateAcl(parseSddl(sddl), alice, parseOwnerSid(sddl))).toBe(false);
	});

	test("an owner that is not known is not private", () => {
		// The SDDL carries no owner, so the owner cannot be checked and
		// the rule fails closed.
		const entries = parseSddl("G:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)");
		expect(isPrivateAcl(entries, alice, parseOwnerSid("G:BAD:P(A;;FA;;;S-1-5-21-1-2-3-1001)"))).toBe(
			false,
		);
	});

	test("the system accounts can own a private directory", () => {
		// The Administrators group and SYSTEM are on the allowlist, so a
		// directory they own is private when the ACL grants only allowed
		// accounts.
		const sddl = "O:BA:G:BAD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-21-1-2-3-1001)";
		expect(isPrivateAcl(parseSddl(sddl), alice, parseOwnerSid(sddl))).toBe(true);
	});
});
