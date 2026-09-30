import { describe, expect, test } from "bun:test";
import { createAgentFromJson, inlineAgentToConfig, validateInlineAgent } from "./agent-inline.ts";

describe("agent-inline Phase 1 gate", () => {
	test("accepts a minimal agent (name/description/prompt only)", () => {
		const result = createAgentFromJson({ name: "x", description: "when to use x", prompt: "Be x." });
		expect("error" in result).toBe(false);
		if ("error" in result) return;
		expect(result).toEqual({
			name: "x",
			description: "when to use x",
			systemPrompt: "Be x.",
			source: "inline",
			filePath: "<inline:x>",
		});
	});

	test("maps optional tools/model through, copies the tools array", () => {
		const tools = ["read", "grep"];
		const result = createAgentFromJson({ name: "y", description: "d", prompt: "p", tools, model: "acme/model" });
		expect("error" in result).toBe(false);
		if ("error" in result) return;
		expect(result.tools).toEqual(["read", "grep"]);
		expect(result.tools).not.toBe(tools);
		expect(result.model).toBe("acme/model");
	});

	test("rejects bad fields with field-specific errors, no fs involved", () => {
		expect(createAgentFromJson({ description: "d", prompt: "p" })).toEqual({
			error: expect.stringContaining("agentInline.name"),
		});
		expect(createAgentFromJson({ name: "x", description: "", prompt: "p" })).toEqual({
			error: expect.stringContaining("agentInline.description"),
		});
		expect(createAgentFromJson({ name: "x", description: "d", prompt: "" })).toEqual({
			error: expect.stringContaining("agentInline.prompt"),
		});
		expect(createAgentFromJson({ name: "x", description: "d", prompt: "p", tools: ["read", 1] })).toEqual({
			error: expect.stringContaining("agentInline.tools"),
		});
		expect(createAgentFromJson({ name: "x", description: "d", prompt: "p", model: "" })).toEqual({
			error: expect.stringContaining("agentInline.model"),
		});
		expect(createAgentFromJson("x")).toEqual({ error: expect.stringContaining("must be an object") });
		expect(validateInlineAgent(null)).toContain("must be an object");
	});

	test("rejects whitespace-only values (would run without instructions)", () => {
		expect(createAgentFromJson({ name: "  ", description: "d", prompt: "p" })).toEqual({
			error: expect.stringContaining("agentInline.name"),
		});
		expect(createAgentFromJson({ name: "x", description: "  ", prompt: "p" })).toEqual({
			error: expect.stringContaining("agentInline.description"),
		});
		expect(createAgentFromJson({ name: "x", description: "d", prompt: "  \n " })).toEqual({
			error: expect.stringContaining("agentInline.prompt"),
		});
		expect(createAgentFromJson({ name: "x", description: "d", prompt: "p", tools: ["read", "  "] })).toEqual({
			error: expect.stringContaining("agentInline.tools"),
		});
		expect(createAgentFromJson({ name: "x", description: "d", prompt: "p", model: "  " })).toEqual({
			error: expect.stringContaining("agentInline.model"),
		});
	});

	test("inlineAgentToConfig stamps the inline filePath marker", () => {
		expect(inlineAgentToConfig({ name: "z", description: "d", prompt: "p" }).filePath).toBe("<inline:z>");
	});
});

describe("agent-inline label-delimiter guard", () => {
	test("rejects names containing ; or newlines (label delimiter injection)", () => {
		expect(createAgentFromJson({ name: "x;chain:1", description: "d", prompt: "p" })).toEqual({
			error: expect.stringContaining("agentInline.name"),
		});
		expect(createAgentFromJson({ name: "x\ntail:1", description: "d", prompt: "p" })).toEqual({
			error: expect.stringContaining("agentInline.name"),
		});
	});
});
