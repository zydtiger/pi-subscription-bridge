import crypto from "node:crypto";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";

export function extractTextFromMessageContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (item && typeof item === "object") {
			const block = item as Record<string, unknown>;
			if (block.type === "text" && typeof block.text === "string") {
				parts.push(block.text);
			}
		}
	}
	return parts.join("\n");
}

export function extractToolResultBlocks(
	msg: ToolResultMessage,
): Array<{ type: "text"; text: string }> {
	const text = extractTextFromMessageContent(msg.content);
	return [{ type: "text", text: text || "(empty tool output)" }];
}

export function fingerprintPrefix(messages: Message[], count: number): string {
	const slice = messages.slice(0, count);
	const normalized = slice.map((m) => {
		if (m.role === "user") {
			return {
				role: "user",
				text: extractTextFromMessageContent(m.content),
			};
		}
		if (m.role === "assistant") {
			const blocks = Array.isArray(m.content)
				? m.content.map((raw) => {
						const b = raw as unknown as Record<string, unknown>;
						if (b.type === "text") {
							return { type: "text", text: typeof b.text === "string" ? b.text : "" };
						}
						if (b.type === "toolCall") {
							return {
								type: "toolCall",
								id: b.id ?? "",
								name: b.name ?? "",
								arguments: JSON.stringify(b.arguments ?? {}),
							};
						}
						return { type: String(b.type ?? "") };
					})
				: [{ type: "text", text: extractTextFromMessageContent(m.content) }];
			return { role: "assistant", blocks };
		}
		if (m.role === "toolResult") {
			const tr = m as ToolResultMessage;
			return {
				role: "toolResult",
				toolCallId: tr.toolCallId,
				isError: Boolean(tr.isError),
				text: extractTextFromMessageContent(tr.content),
			};
		}
		return {
			role: m.role,
			text: extractTextFromMessageContent((m as { content?: unknown }).content),
		};
	});
	return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export class SyncedPrefixTracker {
	public count = 0;
	public fingerprint = "";
	private priorFingerprint = "";
	private lastAssistantFingerprint = "";
	private lastAssistantMeta: {
		timestamp: number;
		provider: string;
		model: string;
	} | null = null;

	reset(): void {
		this.count = 0;
		this.fingerprint = "";
		this.priorFingerprint = "";
		this.lastAssistantFingerprint = "";
		this.lastAssistantMeta = null;
	}

	recordTurn(nonSystemBefore: Message[], assistantOutput: AssistantMessage): void {
		const nonSystemAfter = [...nonSystemBefore, assistantOutput];
		this.count = nonSystemAfter.length;
		this.fingerprint = fingerprintPrefix(nonSystemAfter, nonSystemAfter.length);
		this.priorFingerprint = fingerprintPrefix(nonSystemBefore, nonSystemBefore.length);
		this.lastAssistantFingerprint = fingerprintPrefix([assistantOutput], 1);
		this.lastAssistantMeta = {
			timestamp: assistantOutput.timestamp,
			provider: assistantOutput.provider,
			model: assistantOutput.model,
		};
	}

	syncFinalizedAssistantMessage(message: unknown): void {
		if (this.count === 0 || !this.lastAssistantMeta || !message || typeof message !== "object") {
			return;
		}
		const msg = message as Partial<AssistantMessage>;
		if (
			msg.role !== "assistant" ||
			msg.timestamp !== this.lastAssistantMeta.timestamp ||
			msg.provider !== this.lastAssistantMeta.provider ||
			msg.model !== this.lastAssistantMeta.model
		) {
			return;
		}
		this.lastAssistantFingerprint = fingerprintPrefix([msg as Message], 1);
	}

	isSynced(nonSystem: Message[]): boolean {
		if (this.count === 0) return true;
		if (nonSystem.length < this.count) return false;
		if (fingerprintPrefix(nonSystem, this.count) === this.fingerprint) {
			return true;
		}
		if (!this.lastAssistantFingerprint) return false;
		const lastMsg = nonSystem[this.count - 1];
		if (!lastMsg || lastMsg.role !== "assistant") return false;
		return (
			fingerprintPrefix(nonSystem, this.count - 1) === this.priorFingerprint &&
			fingerprintPrefix([lastMsg], 1) === this.lastAssistantFingerprint
		);
	}
}

export function buildTurnPromptDelta(
	messages: Message[],
	syncedCount: number,
): { prompt: string; nonSystemMessages: Message[] } {
	const nonSystem = messages.filter(
		(m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
	);
	const delta = nonSystem.slice(syncedCount);
	if (delta.length === 0) {
		return { prompt: "", nonSystemMessages: nonSystem };
	}

	if (delta.length === 1 && delta[0]!.role === "user") {
		return {
			prompt: extractTextFromMessageContent(delta[0]!.content),
			nonSystemMessages: nonSystem,
		};
	}

	const lastMsg = delta[delta.length - 1]!;
	const isLastUser = lastMsg.role === "user";
	const ledgerMessages = isLastUser ? delta.slice(0, -1) : delta;
	const ledgerLines: string[] = [
		"<core_context_sync>",
		"Prior conversation history managed by Pi Core Harness (do not repeat previous actions):",
	];

	for (const m of ledgerMessages) {
		if (m.role === "user") {
			ledgerLines.push(`[User]: ${extractTextFromMessageContent(m.content)}`);
		} else if (m.role === "assistant") {
			if (Array.isArray(m.content)) {
				for (const b of m.content as any[]) {
					if (b.type === "text" && b.text) {
						ledgerLines.push(`[Assistant]: ${b.text}`);
					} else if (b.type === "toolCall") {
						ledgerLines.push(
							`[Assistant ToolCall ${b.id}]: ${b.name}(${JSON.stringify(b.arguments ?? {})})`,
						);
					}
				}
			} else {
				const text = extractTextFromMessageContent(m.content);
				if (text) {
					ledgerLines.push(`[Assistant]: ${text}`);
				}
			}
		} else if (m.role === "toolResult") {
			const tr = m as ToolResultMessage;
			ledgerLines.push(
				`[ToolResult ${tr.toolCallId}${tr.isError ? " ERROR" : ""}]: ${extractTextFromMessageContent(tr.content)}`,
			);
		}
	}

	ledgerLines.push("</core_context_sync>");
	ledgerLines.push("");
	if (isLastUser) {
		ledgerLines.push(extractTextFromMessageContent(lastMsg.content));
	} else if (lastMsg.role === "toolResult") {
		ledgerLines.push("Continue from the latest tool result above.");
	} else {
		ledgerLines.push("Continue from the latest context above.");
	}

	return {
		prompt: ledgerLines.join("\n"),
		nonSystemMessages: nonSystem,
	};
}

export function matchTrailingToolResults(
	messages: Message[],
	expectedIds: string[],
): Map<string, ToolResultMessage> | null {
	if (expectedIds.length === 0) return null;
	const found = new Map<string, ToolResultMessage>();
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "toolResult") {
			const tr = m as ToolResultMessage;
			if (expectedIds.includes(tr.toolCallId)) {
				found.set(tr.toolCallId, tr);
			}
			continue;
		}
		break;
	}
	if (found.size !== expectedIds.length) return null;
	return found;
}

/**
 * Extracts Pi's domain context sections (`cwd`, `project_context` from global and
 * ancestor `AGENTS.md` files, `skills` from `~/.agents/skills` and `.agents/skills`,
 * plus any custom appended system text) while omitting Pi's direct-tool `<tools>`,
 * `<rules>`, and `<docs>` boilerplate that would conflict with Antigravity's
 * `call_mcp_tool` wrapper.
 */
export function extractAgyHostContext(rawMessages: Message[]): string {
	const mergedSections: Record<string, string> = {};
	const extraBlocks: string[] = [];

	for (const msg of rawMessages) {
		if ((msg.role as string) !== "system") continue;
		const sys = msg as unknown as {
			content?: unknown;
			sections?: Record<string, string | null>;
		};
		if (sys.sections && typeof sys.sections === "object") {
			for (const [k, v] of Object.entries(sys.sections)) {
				if (v === null) {
					delete mergedSections[k];
				} else if (typeof v === "string" && v.trim()) {
					mergedSections[k] = v.trim();
				}
			}
		}
		const contentText = extractTextFromMessageContent(sys.content).trim();
		if (contentText) {
			extraBlocks.push(contentText);
		}
	}

	const selected: string[] = [];
	for (const key of ["cwd", "project_context", "skills"]) {
		if (mergedSections[key]) {
			selected.push(mergedSections[key]!);
		}
	}
	for (const [key, val] of Object.entries(mergedSections)) {
		if (!["preamble", "tools", "rules", "docs", "model", "cwd", "project_context", "skills"].includes(key)) {
			selected.push(val);
		}
	}
	selected.push(...extraBlocks);
	return selected.join("\n\n");
}
