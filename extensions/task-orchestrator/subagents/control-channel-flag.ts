// control-channel-flag.ts — the single switch for the subagent control
// channel (#101).
//
// The control channel (control-inbox.ts / control-client.ts / runner.ts)
// is OFF by default: a dispatched background subagent runs as a plain
// `pi --mode json -p` child — no inbox minted, no PI_AGENT_INBOX injected.
// ONE namespaced settings.json key turns it on:
//
//   "taskOrchestrator": { "controlChannel": true }
//
// Settings files are not schema-validated, so the namespaced key survives
// the load path (verified against the shipped SDK). Project scope
// (<cwd>/.pi/settings.json) wins over global (<agentDir>/settings.json),
// which is what makes the feature switchable per project without touching
// the global file.
//
// This module is SDK-free on purpose: it takes the already-loaded settings
// object as `unknown` and answers one boolean. The read site
// (subagent.ts's runSingleAgentBackground) is the only place that touches
// SettingsManager, so the flag is read at dispatch time, not module load.

/** The one documented key. Documented in index.ts's header tunables block. */
export const CONTROL_CHANNEL_SETTING_KEY = "taskOrchestrator.controlChannel";

/** True only for a literal `true` at taskOrchestrator.controlChannel.
 * Anything else — absent, false, a string, a number, a non-object parent —
 * is OFF. The default is OFF and only an explicit opt-in turns the control
 * channel on. */
export function controlChannelEnabled(settings: unknown): boolean {
	if (typeof settings !== "object" || settings === null) return false;
	const orchestrator = (settings as Record<string, unknown>)["taskOrchestrator"];
	if (typeof orchestrator !== "object" || orchestrator === null) return false;
	return (orchestrator as Record<string, unknown>)["controlChannel"] === true;
}
