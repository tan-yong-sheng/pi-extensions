/**
 * Shared constants for the Pi host seam.
 *
 * `HOST_PACKAGES` — the packages Pi supplies to extensions at runtime (Pi
 * docs/packages.md). They must be declared in peerDependencies and never
 * bundled. Listed here rather than in each tool because the gate and the
 * watcher must agree on what "the seam" is: the gate enforces Tier 1 against
 * this set while the watcher only records drift, so a second hand-maintained
 * copy would let the two silently disagree about which packages count.
 *
 * `PROBE_DIR` — scratch directory for generated probe files. Never
 * hand-edited; excluded from tsconfig and the source scans.
 */
export const HOST_PACKAGES = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-agent-core",
	"typebox",
] as const;

/** Scratch directory for generated probe files. Never hand-edited. */
export const PROBE_DIR = "lib/.probes";
