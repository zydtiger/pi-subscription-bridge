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

/**
 * Safe UTF-8 byte ceiling for a single prompt turn. Antigravity ACP truncates
 * individual `USER_INPUT` steps head-only around ~191.6 KB (including its own
 * `<USER_REQUEST>` and metadata tags), which would cut off the trailing live
 * prompt on cold or reset `<core_context_sync>` turns if exceeded.
 */
export const DEFAULT_MAX_PROMPT_BYTES = 160_000;

export interface BuildTurnPromptDeltaOptions {
	maxPromptBytes?: number;
}

export interface MatchedToolTurnContinuation {
	toolResults: Map<string, ToolResultMessage>;
	steeringMessages: string[];
	steeringPrompt: string | null;
}

const COMPACT_USER_ENTRY_BYTES = 8_192;
const COMPACT_SUMMARY_ENTRY_BYTES = 32_768;
const COMPACT_ASSISTANT_TEXT_BYTES = 12_288;
const COMPACT_TOOL_CALL_BYTES = 280;
const COMPACT_TOOL_RESULT_BYTES = 420;

const PI_COMPACTION_SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const PI_BRANCH_SUMMARY_PREFIX =
	"The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";

function isSummaryCheckpointText(text: string): boolean {
	return (
		(text.startsWith(PI_COMPACTION_SUMMARY_PREFIX) ||
			text.startsWith(PI_BRANCH_SUMMARY_PREFIX)) &&
		text.includes("</summary>")
	);
}

function utf8ByteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function sliceUtf8Prefix(buf: Buffer, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (buf.length <= maxBytes) return buf.toString("utf8");
	let end = maxBytes;
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
		end -= 1;
	}
	return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Suffix(buf: Buffer, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (buf.length <= maxBytes) return buf.toString("utf8");
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
		start += 1;
	}
	return buf.subarray(start).toString("utf8");
}

/**
 * Clips the middle of `text` so the returned UTF-8 string never exceeds
 * `maxBytes` and never splits multi-byte codepoints. Favoring a smaller
 * `headRatio` (e.g. `0.3`) preserves trailing instructions and conclusions.
 */
export function clipMiddleUtf8(text: string, maxBytes: number, headRatio = 0.4): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;

	const clampedRatio = Math.min(0.9, Math.max(0.1, headRatio));
	// Iteratively size the omission marker so head + marker + tail <= maxBytes.
	let marker = `\n...[omitted ${buf.length} bytes]...\n`;
	let markerBytes = utf8ByteLength(marker);
	if (markerBytes >= maxBytes) {
		return sliceUtf8Suffix(buf, maxBytes);
	}

	const contentBudget = maxBytes - markerBytes;
	const headBudget = Math.floor(contentBudget * clampedRatio);
	const tailBudget = contentBudget - headBudget;
	const head = sliceUtf8Prefix(buf, headBudget);
	const tail = sliceUtf8Suffix(buf, tailBudget);
	const omittedBytes = Math.max(0, buf.length - utf8ByteLength(head) - utf8ByteLength(tail));
	marker = `\n...[omitted ${omittedBytes} bytes]...\n`;
	markerBytes = utf8ByteLength(marker);

	const total = utf8ByteLength(head) + markerBytes + utf8ByteLength(tail);
	if (total <= maxBytes) {
		return `${head}${marker}${tail}`;
	}
	const adjustedTail = sliceUtf8Suffix(
		buf,
		Math.max(0, maxBytes - utf8ByteLength(head) - markerBytes),
	);
	return `${head}${marker}${adjustedTail}`;
}

function extractUserPromptText(msg: Message): string {
	const text = extractTextFromMessageContent(msg.content);
	if (text.length > 0) return text;
	if (Array.isArray(msg.content)) {
		const hasImage = msg.content.some(
			(item) => item && typeof item === "object" && (item as { type?: unknown }).type === "image",
		);
		if (hasImage) return "[User attached image]";
	}
	return "";
}

interface LedgerEntryPair {
	full: string;
	compact: string;
}

function formatLedgerEntry(msg: Message): LedgerEntryPair | null {
	if (msg.role === "user") {
		const text = extractUserPromptText(msg);
		const full = `[User]: ${text}`;
		const cap = isSummaryCheckpointText(text)
			? COMPACT_SUMMARY_ENTRY_BYTES
			: COMPACT_USER_ENTRY_BYTES;
		return {
			full,
			compact: clipMiddleUtf8(full, cap, 0.4),
		};
	}

	if (msg.role === "assistant") {
		const fullParts: string[] = [];
		const compactParts: string[] = [];
		if (Array.isArray(msg.content)) {
			for (const b of msg.content as any[]) {
				if (b.type === "text" && b.text) {
					const line = `[Assistant]: ${b.text}`;
					fullParts.push(line);
					compactParts.push(clipMiddleUtf8(line, COMPACT_ASSISTANT_TEXT_BYTES, 0.35));
				} else if (b.type === "toolCall") {
					const line = `[Assistant ToolCall ${b.id}]: ${b.name}(${JSON.stringify(b.arguments ?? {})})`;
					fullParts.push(line);
					compactParts.push(clipMiddleUtf8(line, COMPACT_TOOL_CALL_BYTES, 0.65));
				}
			}
		} else {
			const text = extractTextFromMessageContent(msg.content);
			if (text) {
				const line = `[Assistant]: ${text}`;
				fullParts.push(line);
				compactParts.push(clipMiddleUtf8(line, COMPACT_ASSISTANT_TEXT_BYTES, 0.35));
			}
		}
		if (fullParts.length === 0) return null;
		return {
			full: fullParts.join("\n"),
			compact: compactParts.join("\n"),
		};
	}

	if (msg.role === "toolResult") {
		const tr = msg as ToolResultMessage;
		const full = `[ToolResult ${tr.toolCallId}${tr.isError ? " ERROR" : ""}]: ${extractTextFromMessageContent(tr.content)}`;
		return {
			full,
			compact: clipMiddleUtf8(full, COMPACT_TOOL_RESULT_BYTES, 0.55),
		};
	}

	return null;
}

function fitLedgerEntriesToBudget(entries: LedgerEntryPair[], budgetBytes: number): string[] {
	if (entries.length === 0 || budgetBytes <= 0) return [];

	// Fast path: check if full fidelity fits completely.
	let fullBytes = 0;
	for (let i = 0; i < entries.length; i++) {
		if (i > 0) fullBytes += 1;
		fullBytes += utf8ByteLength(entries[i]!.full);
	}
	if (fullBytes <= budgetBytes) {
		return entries.map((e) => e.full);
	}

	// Stage 1: check if all entries fit in compact form without omitting any turns.
	const compactLens = entries.map((e) => utf8ByteLength(e.compact));
	let allCompactBytes = 0;
	for (let i = 0; i < compactLens.length; i++) {
		if (i > 0) allCompactBytes += 1;
		allCompactBytes += compactLens[i]!;
	}

	let startIndex = 0;
	let omissionLine: string | null = null;
	let usedBytes = 0;
	const selected: string[] = [];

	if (allCompactBytes <= budgetBytes) {
		for (const e of entries) {
			selected.push(e.compact);
		}
		usedBytes = allCompactBytes;
	} else {
		// Walk backwards from newest to oldest so the tail is never lost.
		const maxBanner = `[... ${entries.length} earlier history entries omitted to fit prompt budget ...]`;
		const bannerReserve = utf8ByteLength(maxBanner) + 1;
		const entryBudget = Math.max(0, budgetBytes - bannerReserve);

		let accBytes = 0;
		startIndex = entries.length;
		for (let i = entries.length - 1; i >= 0; i--) {
			const addBytes = (startIndex < entries.length ? 1 : 0) + compactLens[i]!;
			if (accBytes + addBytes > entryBudget) {
				break;
			}
			accBytes += addBytes;
			startIndex = i;
		}

		if (startIndex === entries.length) {
			// Even the single newest compact entry exceeded entryBudget: clip it directly.
			startIndex = entries.length - 1;
			const omittedCount = startIndex;
			omissionLine =
				omittedCount > 0
					? `[... ${omittedCount} earlier history entries omitted to fit prompt budget ...]`
					: null;
			const prefixCost = omissionLine ? utf8ByteLength(omissionLine) + 1 : 0;
			const remaining = Math.max(0, budgetBytes - prefixCost);
			if (remaining > 0) {
				selected.push(clipMiddleUtf8(entries[startIndex]!.compact, remaining, 0.4));
			} else if (omissionLine) {
				omissionLine = clipMiddleUtf8(omissionLine, budgetBytes, 0.5);
			}
			return omissionLine ? [omissionLine, ...selected] : selected;
		}

		if (startIndex > 0) {
			omissionLine = `[... ${startIndex} earlier history entries omitted to fit prompt budget ...]`;
		}
		for (let i = startIndex; i < entries.length; i++) {
			selected.push(entries[i]!.compact);
		}
		usedBytes = accBytes + (omissionLine ? utf8ByteLength(omissionLine) + (selected.length > 0 ? 1 : 0) : 0);
	}

	// Stage 2: upgrade the most recent entries back from compact to full fidelity.
	let slackBytes = Math.max(0, budgetBytes - usedBytes);
	for (let offset = selected.length - 1; offset >= 0 && slackBytes > 0; offset--) {
		const entry = entries[startIndex + offset]!;
		const extra = utf8ByteLength(entry.full) - utf8ByteLength(selected[offset]!);
		if (extra > 0 && extra <= slackBytes) {
			selected[offset] = entry.full;
			slackBytes -= extra;
		}
	}

	return omissionLine ? [omissionLine, ...selected] : selected;
}

export function buildTurnPromptDelta(
	messages: Message[],
	syncedCount: number,
	options?: BuildTurnPromptDeltaOptions,
): { prompt: string; nonSystemMessages: Message[] } {
	const maxPromptBytes = options?.maxPromptBytes ?? DEFAULT_MAX_PROMPT_BYTES;
	const nonSystem = messages.filter(
		(m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
	);
	const delta = nonSystem.slice(syncedCount);
	if (delta.length === 0) {
		return { prompt: "", nonSystemMessages: nonSystem };
	}

	let trailingUserStart = delta.length;
	while (trailingUserStart > 0 && delta[trailingUserStart - 1]!.role === "user") {
		const candidateText = extractTextFromMessageContent(delta[trailingUserStart - 1]!.content);
		if (isSummaryCheckpointText(candidateText)) {
			break;
		}
		trailingUserStart -= 1;
	}

	// All new messages are unanswered live user prompts (single turn or queued steering batch).
	if (trailingUserStart === 0) {
		const rawPrompt =
			delta.length === 1
				? extractTextFromMessageContent(delta[0]!.content)
				: delta
						.map((m) => extractUserPromptText(m))
						.filter((t) => t.length > 0)
						.join("\n\n");
		const prompt =
			maxPromptBytes > 0 ? clipMiddleUtf8(rawPrompt, maxPromptBytes, 0.3) : rawPrompt;
		return { prompt, nonSystemMessages: nonSystem };
	}

	const ledgerMessages = delta.slice(0, trailingUserStart);
	const trailingUsers = delta.slice(trailingUserStart);
	const lastMsg = delta[delta.length - 1]!;

	let rawTrailing: string;
	if (trailingUsers.length > 0) {
		const parts = trailingUsers.map((m) => extractUserPromptText(m)).filter((t) => t.length > 0);
		rawTrailing =
			parts.length > 0
				? parts.join("\n\n")
				: extractTextFromMessageContent(trailingUsers[trailingUsers.length - 1]!.content);
	} else if (lastMsg.role === "toolResult") {
		rawTrailing = "Continue from the latest tool result above.";
	} else {
		rawTrailing = "Continue from the latest context above.";
	}

	const headerLines = [
		"<core_context_sync>",
		"Prior conversation history managed by Pi Core Harness (do not repeat previous actions):",
	];
	const headerText = headerLines.join("\n");
	const closingTag = "</core_context_sync>";
	const entries: LedgerEntryPair[] = [];
	for (const m of ledgerMessages) {
		const formatted = formatLedgerEntry(m);
		if (formatted) {
			entries.push(formatted);
		}
	}

	if (maxPromptBytes <= 0) {
		return {
			prompt: [...headerLines, ...entries.map((e) => e.full), closingTag, "", rawTrailing].join(
				"\n",
			),
			nonSystemMessages: nonSystem,
		};
	}

	const fixedWrapperBytes =
		utf8ByteLength(headerText) + 1 + utf8ByteLength(closingTag) + 2; // "\n" + "</core_context_sync>\n\n"
	if (fixedWrapperBytes >= maxPromptBytes) {
		return {
			prompt: clipMiddleUtf8(rawTrailing, maxPromptBytes, 0.3),
			nonSystemMessages: nonSystem,
		};
	}

	// Reserve room for recent ledger context even if the trailing user paste itself is huge.
	const minLedgerReserve =
		entries.length > 0
			? Math.min(24_000, Math.floor((maxPromptBytes - fixedWrapperBytes) * 0.25))
			: 0;
	const maxTrailingBytes = Math.max(1, maxPromptBytes - fixedWrapperBytes - minLedgerReserve);
	const trailingText = clipMiddleUtf8(rawTrailing, maxTrailingBytes, 0.3);

	const remainingForLedger =
		maxPromptBytes - fixedWrapperBytes - utf8ByteLength(trailingText) - (entries.length > 0 ? 1 : 0);
	const fittedLedger = fitLedgerEntriesToBudget(entries, remainingForLedger);

	return {
		prompt: [headerText, ...fittedLedger, closingTag, "", trailingText].join("\n"),
		nonSystemMessages: nonSystem,
	};
}

/**
 * Matches a warm tool-turn continuation starting at `syncedCount`: every
 * suspended `callId` in `expectedIds` must match the leading `toolResult`
 * batch (in any order), optionally followed by one or more mid-turn steering
 * `user` messages queued while the tools ran.
 */
export function matchToolTurnContinuation(
	nonSystemMessages: Message[],
	syncedCount: number,
	expectedIds: string[],
): MatchedToolTurnContinuation | null {
	if (expectedIds.length === 0) return null;
	if (syncedCount < 0 || syncedCount + expectedIds.length > nonSystemMessages.length) {
		return null;
	}

	const expectedSet = new Set(expectedIds);
	if (expectedSet.size !== expectedIds.length) return null;

	const toolResults = new Map<string, ToolResultMessage>();
	const resultEnd = syncedCount + expectedIds.length;
	for (let i = syncedCount; i < resultEnd; i++) {
		const m = nonSystemMessages[i]!;
		if (m.role !== "toolResult") return null;
		const tr = m as ToolResultMessage;
		if (!expectedSet.has(tr.toolCallId) || toolResults.has(tr.toolCallId)) {
			return null;
		}
		toolResults.set(tr.toolCallId, tr);
	}

	const steeringMessages: string[] = [];
	for (let i = resultEnd; i < nonSystemMessages.length; i++) {
		const m = nonSystemMessages[i]!;
		if (m.role !== "user") return null;
		const text = extractUserPromptText(m);
		if (isSummaryCheckpointText(text)) return null;
		if (text.trim().length > 0) {
			steeringMessages.push(text);
		}
	}

	return {
		toolResults,
		steeringMessages,
		steeringPrompt: steeringMessages.length > 0 ? steeringMessages.join("\n\n") : null,
	};
}

export function matchTrailingToolResults(
	messages: Message[],
	expectedIds: string[],
): Map<string, ToolResultMessage> | null {
	if (expectedIds.length === 0) return null;
	const expectedSet = new Set(expectedIds);
	if (expectedSet.size !== expectedIds.length) return null;
	const found = new Map<string, ToolResultMessage>();
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "toolResult") {
			const tr = m as ToolResultMessage;
			if (!expectedSet.has(tr.toolCallId) || found.has(tr.toolCallId)) {
				return null;
			}
			found.set(tr.toolCallId, tr);
			if (found.size === expectedIds.length) {
				break;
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
