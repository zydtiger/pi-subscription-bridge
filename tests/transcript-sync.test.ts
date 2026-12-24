import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	buildTurnPromptDelta,
	clipMiddleUtf8,
	DEFAULT_MAX_PROMPT_BYTES,
	extractAgyHostContext,
	fingerprintPrefix,
	matchToolTurnContinuation,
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

	it("emits multiple consecutive unanswered user prompts directly without wrapping earlier ones as prior history", () => {
		const messages: Message[] = [
			userMsg("First live instruction"),
			userMsg("Second queued steering instruction"),
		];
		const { prompt } = buildTurnPromptDelta(messages, 0);
		assert.equal(prompt.includes("<core_context_sync>"), false);
		assert.equal(prompt, "First live instruction\n\nSecond queued steering instruction");
	});

	it("places all trailing consecutive unanswered user prompts outside <core_context_sync> after prior history", () => {
		const messages: Message[] = [
			userMsg("Initial task"),
			assistantMsg([{ type: "toolCall", id: "c1", name: "ls", arguments: { path: "." } }]),
			toolResultMsg("c1", "AGENTS.md\nsrc", false),
			userMsg("Steer A: check global rules"),
			userMsg("Steer B: verify design principles"),
		];
		const { prompt } = buildTurnPromptDelta(messages, 0);
		assert.ok(prompt.startsWith("<core_context_sync>\n"));
		assert.ok(prompt.includes("[User]: Initial task"));
		assert.ok(prompt.includes("[ToolResult c1]: AGENTS.md\nsrc"));
		assert.equal(prompt.includes("[User]: Steer A"), false);
		assert.ok(
			prompt.endsWith(
				"</core_context_sync>\n\nSteer A: check global rules\n\nSteer B: verify design principles",
			),
		);
	});

	it("bounds 1MB+ historical transcripts within DEFAULT_MAX_PROMPT_BYTES while preserving recent context and trailing user prompts", () => {
		const messages: Message[] = [];
		// 35 early turns with huge 30KB tool results (>1MB total, mirroring real long Pi sessions)
		for (let i = 0; i < 35; i++) {
			messages.push(userMsg(`Early user question #${i}`));
			messages.push(
				assistantMsg([
					{ type: "text", text: `Early assistant conclusion #${i}` },
					{
						type: "toolCall",
						id: `call_${i}`,
						name: "read",
						arguments: { path: `/repo/file_${i}.ts`, blob: "x".repeat(2_000) },
					},
				]),
			);
			messages.push(
				toolResultMsg(
					`call_${i}`,
					`HEAD_${i}\n${"payload_line_0123456789\n".repeat(1_300)}TAIL_${i}`,
					false,
				),
			);
		}
		// Recent design-rules turn + trailing steering questions
		messages.push(userMsg("Recent user turn about design habits"));
		messages.push(
			assistantMsg([
				{ type: "text", text: "Recent assistant summary on layered rules" },
				{ type: "toolCall", id: "call_recent", name: "ls", arguments: { path: "docs" } },
			]),
		);
		messages.push(toolResultMsg("call_recent", "RECENT_EXACT_LS_OUTPUT_ARCHITECTURE_MD", false));
		messages.push(userMsg("First trailing question about other repos"));
		messages.push(userMsg("Second trailing question: are you sure your design rules are included?"));

		const { prompt } = buildTurnPromptDelta(messages, 0);
		const byteLen = Buffer.byteLength(prompt, "utf8");
		assert.ok(
			byteLen <= DEFAULT_MAX_PROMPT_BYTES,
			`Expected <= ${DEFAULT_MAX_PROMPT_BYTES} bytes, got ${byteLen}`,
		);
		assert.equal(prompt.includes("\ufffd"), false, "must not split UTF-8 codepoints");
		// All user/assistant prose fits because old 30KB tool outputs were compacted first
		assert.ok(prompt.includes("[User]: Early user question #0"));
		assert.ok(prompt.includes("[Assistant]: Early assistant conclusion #0"));
		assert.ok(prompt.includes("...[omitted "), "expected old oversized tool outputs to be compacted");
		// Recent tool output is upgraded back to full verbatim text
		assert.ok(prompt.includes("[ToolResult call_recent]: RECENT_EXACT_LS_OUTPUT_ARCHITECTURE_MD"));
		// Both trailing user questions sit intact at the very tail
		assert.ok(
			prompt.endsWith(
				"</core_context_sync>\n\nFirst trailing question about other repos\n\nSecond trailing question: are you sure your design rules are included?",
			),
		);
	});

	it("omits earliest entries with an explicit notice under tight custom maxPromptBytes while keeping the tail and valid UTF-8", () => {
		const messages: Message[] = [];
		for (let i = 0; i < 20; i++) {
			messages.push(userMsg(`第 ${i} 轮用户提问 🚀 ${"甲乙丙丁".repeat(30)}`));
			messages.push(assistantMsg([{ type: "text", text: `第 ${i} 轮回答 🎯 ${"戊己庚辛".repeat(30)}` }]));
		}
		messages.push(userMsg("最终追问：设计规则写进去了吗？"));

		const budget = 2_400;
		const { prompt } = buildTurnPromptDelta(messages, 0, { maxPromptBytes: budget });
		const byteLen = Buffer.byteLength(prompt, "utf8");
		assert.ok(byteLen <= budget, `Expected <= ${budget} bytes, got ${byteLen}`);
		assert.equal(prompt.includes("\ufffd"), false);
		assert.match(prompt, /\[\.\.\. \d+ earlier history entries omitted to fit prompt budget \.\.\.\]/);
		assert.ok(prompt.includes("第 19 轮回答"));
		assert.ok(prompt.endsWith("</core_context_sync>\n\n最终追问：设计规则写进去了吗？"));
	});

	it("clips a single oversized user paste in the middle while preserving head, tail, and UTF-8 integrity", () => {
		const bigPaste = `OPENING_CONTEXT_中文 🚀\n${"中段内容🔥".repeat(5_000)}\nTRAILING_QUESTION_结尾问题？`;
		const { prompt } = buildTurnPromptDelta([userMsg(bigPaste)], 0, { maxPromptBytes: 1_200 });
		assert.ok(Buffer.byteLength(prompt, "utf8") <= 1_200);
		assert.equal(prompt.includes("\ufffd"), false);
		assert.ok(prompt.startsWith("OPENING_CONTEXT_中文"));
		assert.ok(prompt.endsWith("TRAILING_QUESTION_结尾问题？"));
	});

	it("keeps Pi compactionSummary and branchSummary checkpoints inside <core_context_sync> with a 32KB floor", () => {
		const richSummaryBody = `## Goal\nPreserve layered design rules.\n${"- Key decision entry with exact path references\n".repeat(380)}## Next Steps\nAnswer the user's cross-repo question.`;
		assert.ok(
			Buffer.byteLength(richSummaryBody, "utf8") > 16_000,
			"summary body should exceed regular 8KB user compact cap",
		);
		const compactionMsg = userMsg(
			`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${richSummaryBody}\n</summary>`,
		);

		// 1. Retain-none compaction ([compactionSummary, newPrompt]): summary stays in ledger, live prompt outside
		const retainNone = buildTurnPromptDelta(
			[compactionMsg, userMsg("LIVE_AFTER_RETAIN_NONE: does common.md link work in other repos?")],
			0,
		);
		assert.ok(retainNone.prompt.startsWith("<core_context_sync>\n"));
		assert.ok(retainNone.prompt.includes(richSummaryBody));
		assert.ok(
			retainNone.prompt.endsWith(
				"</core_context_sync>\n\nLIVE_AFTER_RETAIN_NONE: does common.md link work in other repos?",
			),
		);

		// 2. Auto-compaction resume with only compactionSummary and no new user prompt yet
		const resumeOnly = buildTurnPromptDelta([compactionMsg], 0);
		assert.ok(resumeOnly.prompt.includes(richSummaryBody));
		assert.ok(resumeOnly.prompt.endsWith("</core_context_sync>\n\nContinue from the latest context above."));

		// 3. Normal/split-turn compaction with 200KB of kept tool outputs: 18KB summary survives unclipped
		const splitMessages: Message[] = [compactionMsg];
		for (let i = 0; i < 8; i++) {
			splitMessages.push(
				assistantMsg([{ type: "toolCall", id: `kept_${i}`, name: "read", arguments: { path: `f${i}` } }]),
			);
			splitMessages.push(toolResultMsg(`kept_${i}`, "Z".repeat(28_000), false));
		}
		splitMessages.push(userMsg("FINAL_POST_COMPACT_QUESTION"));

		const postCompact = buildTurnPromptDelta(splitMessages, 0);
		assert.ok(Buffer.byteLength(postCompact.prompt, "utf8") <= DEFAULT_MAX_PROMPT_BYTES);
		assert.ok(
			postCompact.prompt.includes(richSummaryBody),
			"compaction summary under 32KB should remain unclipped while kept 28KB tool outputs compact",
		);
		assert.ok(postCompact.prompt.endsWith("</core_context_sync>\n\nFINAL_POST_COMPACT_QUESTION"));
	});
});

describe("clipMiddleUtf8", () => {
	it("never splits multi-byte CJK or 4-byte emoji across arbitrary byte caps", () => {
		const sample = "前缀中文🚀🎨🧪中间大量文本🎉🔥✨后缀结论检查！".repeat(8);
		for (const cap of [1, 2, 3, 5, 17, 31, 48, 64, 95, 128]) {
			const clipped = clipMiddleUtf8(sample, cap, 0.35);
			assert.ok(
				Buffer.byteLength(clipped, "utf8") <= cap,
				`cap=${cap} produced ${Buffer.byteLength(clipped, "utf8")} bytes`,
			);
			assert.equal(clipped.includes("\ufffd"), false, `cap=${cap} produced U+FFFD`);
		}
	});
});

describe("matchToolTurnContinuation", () => {
	it("matches out-of-order tool results with no steering messages", () => {
		const nonSystem: Message[] = [
			userMsg("start"),
			assistantMsg([
				{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				{ type: "toolCall", id: "c2", name: "ls", arguments: {} },
			]),
			toolResultMsg("c2", "two"),
			toolResultMsg("c1", "one"),
		];
		const matched = matchToolTurnContinuation(nonSystem, 2, ["c1", "c2"]);
		assert.ok(matched);
		assert.equal(matched.toolResults.size, 2);
		assert.equal(matched.toolResults.get("c1")?.content[0]?.type, "text");
		assert.deepEqual(matched.steeringMessages, []);
		assert.equal(matched.steeringPrompt, null);
	});

	it("matches tool results followed by single or multiple steering user messages", () => {
		const nonSystem: Message[] = [
			userMsg("start"),
			assistantMsg([{ type: "toolCall", id: "c1", name: "ls", arguments: {} }]),
			toolResultMsg("c1", "dir_list"),
			userMsg("Steer 1: wait, check other repos too"),
			userMsg("   "),
			userMsg("Steer 2: and verify design rules"),
		];
		const matched = matchToolTurnContinuation(nonSystem, 2, ["c1"]);
		assert.ok(matched);
		assert.equal(matched.toolResults.size, 1);
		assert.deepEqual(matched.steeringMessages, [
			"Steer 1: wait, check other repos too",
			"Steer 2: and verify design rules",
		]);
		assert.equal(
			matched.steeringPrompt,
			"Steer 1: wait, check other repos too\n\nSteer 2: and verify design rules",
		);
	});

	it("returns null on mismatched toolCallIds, duplicate results, or trailing non-user messages", () => {
		const basePrefix: Message[] = [
			userMsg("start"),
			assistantMsg([{ type: "toolCall", id: "c1", name: "ls", arguments: {} }]),
		];
		assert.equal(matchToolTurnContinuation([...basePrefix, toolResultMsg("c1", "ok")], 2, []), null);
		assert.equal(
			matchToolTurnContinuation([...basePrefix, toolResultMsg("wrong", "ok")], 2, ["c1"]),
			null,
		);
		assert.equal(
			matchToolTurnContinuation(
				[...basePrefix, toolResultMsg("c1", "ok"), toolResultMsg("extra", "no")],
				2,
				["c1"],
			),
			null,
		);
		assert.equal(
			matchToolTurnContinuation(
				[
					...basePrefix,
					toolResultMsg("c1", "ok"),
					userMsg("steer"),
					assistantMsg([{ type: "text", text: "unexpected assistant" }]),
				],
				2,
				["c1"],
			),
			null,
		);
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
