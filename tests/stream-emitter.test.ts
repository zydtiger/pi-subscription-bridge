import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { StreamBlockEmitter } from "../src/stream-emitter.ts";

function createTestHarness() {
	const events: Array<Record<string, unknown>> = [];
	const stream = {
		push(event: Record<string, unknown>) {
			events.push(event);
		},
	} as unknown as AssistantMessageEventStream;

	const output = {
		role: "assistant",
		content: [],
	} as unknown as AssistantMessage;

	const emitter = new StreamBlockEmitter(stream, output);
	return { events, output, emitter };
}

describe("StreamBlockEmitter", () => {
	it("emits start once and sequences thinking and text deltas cleanly", () => {
		const { events, output, emitter } = createTestHarness();

		// Empty deltas should be ignored without starting the stream.
		emitter.onThinkingDelta("");
		emitter.onTextDelta("");
		assert.equal(events.length, 0);

		emitter.onThinkingDelta("Plan: ");
		emitter.onThinkingDelta("check files");
		emitter.onTextDelta("Hello ");
		emitter.onTextDelta("world");
		emitter.closeActiveBlock();
		// Second closeActiveBlock is a no-op.
		emitter.closeActiveBlock();

		assert.equal(emitter.sawThinking, true);
		assert.equal(emitter.sawText, true);

		assert.deepEqual(
			events.map((e) => e.type),
			[
				"start",
				"thinking_start",
				"thinking_delta",
				"thinking_delta",
				"thinking_end",
				"text_start",
				"text_delta",
				"text_delta",
				"text_end",
			],
		);

		assert.equal(events[1]!.contentIndex, 0);
		assert.equal(events[4]!.content, "Plan: check files");
		assert.equal(events[5]!.contentIndex, 1);
		assert.equal(events[8]!.content, "Hello world");

		assert.deepEqual(output.content, [
			{ type: "thinking", thinking: "Plan: check files", thinkingSignature: "" },
			{ type: "text", text: "Hello world" },
		]);
	});

	it("switches cleanly between text and thinking blocks multiple times", () => {
		const { events, emitter } = createTestHarness();

		emitter.onTextDelta("part 1");
		emitter.onThinkingDelta("re-checking");
		emitter.onTextDelta("part 2");
		emitter.closeActiveBlock();

		assert.deepEqual(
			events.map((e) => [e.type, e.contentIndex ?? null]),
			[
				["start", null],
				["text_start", 0],
				["text_delta", 0],
				["text_end", 0],
				["thinking_start", 1],
				["thinking_delta", 1],
				["thinking_end", 1],
				["text_start", 2],
				["text_delta", 2],
				["text_end", 2],
			],
		);
	});

	it("closes active block before emitting toolcall_start/delta/end events", () => {
		const { events, output, emitter } = createTestHarness();

		emitter.onThinkingDelta("Need to read file");
		emitter.emitToolCalls([
			{
				callId: "mcp_call_1",
				name: "read",
				arguments: { path: "README.md" },
				resolveHttp: () => {},
			},
			{
				callId: "mcp_call_2",
				name: "bash",
				arguments: { cmd: "pwd" },
				resolveHttp: () => {},
			},
		]);

		assert.deepEqual(
			events.map((e) => e.type),
			[
				"start",
				"thinking_start",
				"thinking_delta",
				"thinking_end",
				"toolcall_start",
				"toolcall_delta",
				"toolcall_end",
				"toolcall_start",
				"toolcall_delta",
				"toolcall_end",
			],
		);

		assert.equal(events[4]!.contentIndex, 1);
		assert.equal(events[5]!.delta, '{"path":"README.md"}');
		assert.equal(events[7]!.contentIndex, 2);
		assert.equal(events[8]!.delta, '{"cmd":"pwd"}');
		assert.equal(output.content.length, 3);
		assert.deepEqual(output.content[1], {
			type: "toolCall",
			id: "mcp_call_1",
			name: "read",
			arguments: { path: "README.md" },
		});
	});
});
