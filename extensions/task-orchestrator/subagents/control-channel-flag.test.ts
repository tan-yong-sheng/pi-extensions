import { describe, expect, test } from "bun:test";
import { CONTROL_CHANNEL_SETTING_KEY, controlChannelEnabled } from "./control-channel-flag.ts";

// #101: the control channel is off by default and has exactly ONE switch.
// These tests pin the read contract: only a literal `true` at
// taskOrchestrator.controlChannel enables it; every other shape is OFF.

describe("CONTROL_CHANNEL_SETTING_KEY", () => {
	test("names the documented key", () => {
		expect(CONTROL_CHANNEL_SETTING_KEY).toBe("taskOrchestrator.controlChannel");
	});
});

describe("controlChannelEnabled", () => {
	test("defaults OFF for absent or non-object settings", () => {
		for (const settings of [undefined, null, false, 0, "", "yes", 42, []]) {
			expect(controlChannelEnabled(settings)).toBe(false);
		}
	});

	test("defaults OFF when the namespace or key is absent", () => {
		expect(controlChannelEnabled({})).toBe(false);
		expect(controlChannelEnabled({ taskOrchestrator: {} })).toBe(false);
		expect(controlChannelEnabled({ taskOrchestrator: { controlChannel: false } })).toBe(false);
	});

	test("is ON only for a literal true", () => {
		expect(controlChannelEnabled({ taskOrchestrator: { controlChannel: true } })).toBe(true);
	});

	test("truthy non-boolean values do NOT enable the channel", () => {
		for (const value of ["true", "yes", 1, {}, []]) {
			expect(controlChannelEnabled({ taskOrchestrator: { controlChannel: value } })).toBe(false);
		}
	});

	test("a non-object namespace does NOT enable the channel", () => {
		for (const value of ["taskOrchestrator", true, 1, null]) {
			expect(controlChannelEnabled({ taskOrchestrator: value })).toBe(false);
		}
	});

	test("other settings keys do not interfere", () => {
		const settings = {
			theme: "dark",
			steeringMode: "all",
			taskOrchestrator: { controlChannel: true, futureKnob: "x" },
		};
		expect(controlChannelEnabled(settings)).toBe(true);
	});
});
