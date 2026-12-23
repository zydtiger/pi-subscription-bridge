import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	buildTurnPromptDelta,
	extractAgyHostContext,
	fingerprintPrefix,
	matchTrailingToolResults,
} from "../src/transcript-sync.ts";

function userMsg(text: string): Message {
	return { role: "user", content: text } as Message;
}

function assistantMsg(content: unknown): Message {
	return { role: "assistant", content } as Message;
}

function toolResultMsg(toolCallId: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "test_tool",
		content: [{ type: "text", text }],
		isError,
		timestamp: 0,
	} as ToolResultMessage;
}

describe("fingerprintPrefix", () => {
	it("returns a SHA-256 hex digest and detects edits after character 120", () => {
		const prefix = "a".repeat(150);
		const m1 = [userMsg(`${prefix} first`)];
		const m2 = [userMsg(`${prefix} second`)];

		const fp1 = fingerprintPrefix(m1, 1);
		const fp2 = fingerprintPrefix(m2, 1);

		assert.match(fp1, /^[0-9a-f]{64}$/);
		assert.notEqual(fp1, fp2);
		assert.equal(fp1, fingerprintPrefix(m1, 1));
	});

	it("detects assistant text and toolCall argument/id/name changes", () => {
		const base = [
			assistantMsg([
				{ type: "text", text: "Let me check." },
				{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
			]),
		];
		const diffText = [
			assistantMsg([
				{ type: "text", text: "Let me inspect." },
				{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
			]),
		];
		const diffArgs = [
			assistantMsg([
				{ type: "text", text: "Let me check." },
				{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "b.ts" } },
			]),
		];
		const diffId = [
			assistantMsg([
				{ type: "text", text: "Let me check." },
				{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "a.ts" } },
			]),
		];

		const fpBase = fingerprintPrefix(base, 1);
		assert.notEqual(fpBase, fingerprintPrefix(diffText, 1));
		assert.notEqual(fpBase, fingerprintPrefix(diffArgs, 1));
		assert.notEqual(fpBase, fingerprintPrefix(diffId, 1));
	});

	it("detects toolResult content and isError changes", () => {
		const tr1 = [toolResultMsg("call_1", "output A", false)];
		const tr2 = [toolResultMsg("call_1", "output B", false)];
		const trErr = [toolResultMsg("call_1", "output A", true)];

		const fp1 = fingerprintPrefix(tr1, 1);
		assert.notEqual(fp1, fingerprintPrefix(tr2, 1));
		assert.notEqual(fp1, fingerprintPrefix(trErr, 1));
	});
});

describe("buildTurnPromptDelta", () => {
	it("returns bare user text for a single new user message", () => {
		const { prompt, nonSystemMessages } = buildTurnPromptDelta([userMsg("Hello world")], 0);
		assert.equal(prompt, "Hello world");
		assert.equal(nonSystemMessages.length, 1);
	});

	it("wraps prior turns in <core_context_sync> and emits trailing user message outside", () => {
		const messages: Message[] = [
			userMsg("First question"),
			assistantMsg([{ type: "text", text: "First answer" }]),
			userMsg("Follow-up question"),
		];
		const { prompt } = buildTurnPromptDelta(messages, 0);
		assert.ok(prompt.startsWith("<core_context_sync>\n"));
		assert.ok(prompt.includes("[User]: First question"));
		assert.ok(prompt.includes("[Assistant]: First answer"));
		assert.ok(prompt.endsWith("</core_context_sync>\n\nFollow-up question"));
	});

	it("wraps a single trailing toolResult (delta.length === 1) inside <core_context_sync>", () => {
		const messages: Message[] = [
			userMsg("Run test"),
			assistantMsg([{ type: "toolCall", id: "c1", name: "bash", arguments: { cmd: "ls" } }]),
			toolResultMsg("c1", "file1.ts\nfile2.ts", false),
		];
		const { prompt } = buildTurnPromptDelta(messages, 2);
		assert.ok(prompt.startsWith("<core_context_sync>\n"));
		assert.ok(prompt.includes("[ToolResult c1]: file1.ts\nfile2.ts"));
		assert.ok(prompt.includes("</core_context_sync>\n\nContinue from the latest tool result above."));
		assert.ok(!prompt.endsWith("file1.ts\nfile2.ts"));
	});

	it("wraps multi-message delta ending in error toolResult inside <core_context_sync>", () => {
		const messages: Message[] = [
			userMsg("Run build"),
			assistantMsg([{ type: "toolCall", id: "c2", name: "bash", arguments: { cmd: "make" } }]),
			toolResultMsg("c2", "compile failed", true),
		];
		const { prompt } = buildTurnPromptDelta(messages, 0);
		assert.ok(prompt.includes("[User]: Run build"));
		assert.ok(prompt.includes('[Assistant ToolCall c2]: bash({"cmd":"make"})'));
		assert.ok(prompt.includes("[ToolResult c2 ERROR]: compile failed"));
		assert.ok(prompt.endsWith("</core_context_sync>\n\nContinue from the latest tool result above."));
	});
});

describe("matchTrailingToolResults", () => {
	it("matches trailing toolResult messages regardless of order", () => {
		const messages: Message[] = [
			userMsg("hi"),
			toolResultMsg("c2", "two"),
			toolResultMsg("c1", "one"),
		];
		const matched = matchTrailingToolResults(messages, ["c1", "c2"]);
		assert.ok(matched);
		assert.equal(matched.size, 2);
		assert.equal(matched.get("c1")?.toolCallId, "c1");
		assert.equal(matched.get("c2")?.toolCallId, "c2");
	});

	it("returns null when expected IDs are empty, incomplete, or interrupted by non-toolResult", () => {
		const messages: Message[] = [
			toolResultMsg("c1", "one"),
			userMsg("interrupted"),
			toolResultMsg("c2", "two"),
		];
		assert.equal(matchTrailingToolResults(messages, []), null);
		assert.equal(matchTrailingToolResults(messages, ["c1", "c2"]), null);
		assert.equal(matchTrailingToolResults(messages, ["c2", "c3"]), null);
	});
});

describe("extractAgyHostContext", () => {
	it("extracts allowed sections and extra content while omitting conflicting Pi sections", () => {
		const rawMessages = [
			{
				role: "system",
				sections: {
					preamble: "ignored preamble",
					tools: "ignored tools",
					rules: "ignored rules",
					docs: "ignored docs",
					model: "ignored model",
					cwd: "CWD: /repo",
					project_context: "AGENTS.md content",
					skills: "Skill list",
					custom_section: "Custom info",
				},
				content: "Extra system note",
			},
			{
				role: "system",
				sections: {
					skills: null,
				},
			},
			userMsg("User prompt should be ignored"),
		] as unknown as Message[];

		const ctx = extractAgyHostContext(rawMessages);
		assert.ok(ctx.includes("CWD: /repo"));
		assert.ok(ctx.includes("AGENTS.md content"));
		assert.ok(ctx.includes("Custom info"));
		assert.ok(ctx.includes("Extra system note"));
		assert.ok(!ctx.includes("Skill list"));
		assert.ok(!ctx.includes("ignored preamble"));
		assert.ok(!ctx.includes("ignored tools"));
		assert.ok(!ctx.includes("User prompt should be ignored"));
	});
});
