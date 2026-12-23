import type {
	AssistantMessage,
	AssistantMessageEventStream,
	TextContent,
	ThinkingContent,
} from "@earendil-works/pi-ai";
import type { SuspendedMcpCall } from "./mcp-bridge.ts";

export interface LiveDeltaSink {
	onThinkingDelta(delta: string): void;
	onTextDelta(delta: string): void;
}

/**
 * Maintains balanced `thinking_*`, `text_*`, and `toolcall_*` block events on a
 * Pi `AssistantMessageEventStream`, forwarding chunks in real time as they arrive.
 */
export class StreamBlockEmitter implements LiveDeltaSink {
	private started = false;
	private activeBlock: { kind: "thinking" | "text"; index: number } | null = null;
	public sawThinking = false;
	public sawText = false;

	private readonly stream: AssistantMessageEventStream;
	private readonly output: AssistantMessage;

	constructor(stream: AssistantMessageEventStream, output: AssistantMessage) {
		this.stream = stream;
		this.output = output;
	}

	ensureStarted(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	onThinkingDelta(delta: string): void {
		if (!delta) return;
		this.ensureStarted();
		this.sawThinking = true;

		if (this.activeBlock && this.activeBlock.kind !== "thinking") {
			this.closeActiveBlock();
		}
		if (!this.activeBlock) {
			this.output.content.push({ type: "thinking", thinking: "", thinkingSignature: "" });
			const index = this.output.content.length - 1;
			this.activeBlock = { kind: "thinking", index };
			this.stream.push({ type: "thinking_start", contentIndex: index, partial: this.output });
		}

		const block = this.output.content[this.activeBlock.index] as ThinkingContent;
		block.thinking += delta;
		this.stream.push({
			type: "thinking_delta",
			contentIndex: this.activeBlock.index,
			delta,
			partial: this.output,
		});
	}

	onTextDelta(delta: string): void {
		if (!delta) return;
		this.ensureStarted();
		this.sawText = true;

		if (this.activeBlock && this.activeBlock.kind !== "text") {
			this.closeActiveBlock();
		}
		if (!this.activeBlock) {
			this.output.content.push({ type: "text", text: "" });
			const index = this.output.content.length - 1;
			this.activeBlock = { kind: "text", index };
			this.stream.push({ type: "text_start", contentIndex: index, partial: this.output });
		}

		const block = this.output.content[this.activeBlock.index] as TextContent;
		block.text += delta;
		this.stream.push({
			type: "text_delta",
			contentIndex: this.activeBlock.index,
			delta,
			partial: this.output,
		});
	}

	closeActiveBlock(): void {
		if (!this.activeBlock) return;
		const { kind, index } = this.activeBlock;
		this.activeBlock = null;

		if (kind === "thinking") {
			const block = this.output.content[index] as ThinkingContent;
			this.stream.push({
				type: "thinking_end",
				contentIndex: index,
				content: block.thinking,
				partial: this.output,
			});
		} else {
			const block = this.output.content[index] as TextContent;
			this.stream.push({
				type: "text_end",
				contentIndex: index,
				content: block.text,
				partial: this.output,
			});
		}
	}

	emitToolCalls(calls: SuspendedMcpCall[]): void {
		this.ensureStarted();
		this.closeActiveBlock();

		for (const call of calls) {
			const toolBlock = {
				type: "toolCall" as const,
				id: call.callId,
				name: call.name,
				arguments: call.arguments,
			};
			this.output.content.push(toolBlock);
			const index = this.output.content.length - 1;
			this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.output });
			this.stream.push({
				type: "toolcall_delta",
				contentIndex: index,
				delta: JSON.stringify(call.arguments),
				partial: this.output,
			});
			this.stream.push({
				type: "toolcall_end",
				contentIndex: index,
				toolCall: toolBlock,
				partial: this.output,
			});
		}
	}
}
