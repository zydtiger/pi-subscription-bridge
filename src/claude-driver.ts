import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import os from "node:os";
import readline from "node:readline";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	collapseSystemMessages,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Model,
	type SimpleStreamOptions,
	type ThinkingLevelMap,
	type Tool,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	buildSubprocessEnv,
	CoroutineMcpBridge,
	type SuspendedMcpCall,
} from "./mcp-bridge.ts";
import {
	type CatalogBuildOptions,
	type DiscoveredCatalog,
	extractSupportedEffortTiers,
	normalizeClaudeCatalog,
} from "./model-catalog.ts";
import { type LiveDeltaSink, StreamBlockEmitter } from "./stream-emitter.ts";
import {
	buildTurnPromptDelta,
	extractToolResultBlocks,
	matchToolTurnContinuation,
	SyncedPrefixTracker,
} from "./transcript-sync.ts";

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const CLAUDE_PROVIDER_ID = "claude-code";
export const CLAUDE_API: Api = "claude-code-stream-json";
export const CLAUDE_BASE_URL = "http://127.0.0.1/claude-code";

const CLAUDE_DISCOVERY_TIMEOUT_MS = 15_000;
const CLAUDE_STEER_STDIN_SETTLE_MS = 20;
const CLAUDE_NATIVE_TOOLS = "WebSearch,WebFetch";

function writeStdinAndSettle(
	stdin: NodeJS.WritableStream,
	payload: string,
	settleMs: number,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(new Error("Request was aborted"));
	}
	return new Promise<void>((resolve, reject) => {
		let done = false;
		let timer: NodeJS.Timeout | null = null;
		const finish = (err?: Error) => {
			if (done) return;
			done = true;
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (err) reject(err);
			else resolve();
		};
		const onAbort = () => finish(new Error("Request was aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			stdin.write(payload, (err) => {
				if (err) {
					finish(err instanceof Error ? err : new Error(String(err)));
					return;
				}
				timer = setTimeout(() => finish(), settleMs);
			});
		} catch (err) {
			finish(err instanceof Error ? err : new Error(String(err)));
		}
	});
}
const CLAUDE_SUPPRESSED_CORE_TOOLS = new Set(["web_search", "web_fetch"]);
const CLAUDE_EFFORT_SET = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

export function filterClaudeCoreTools(tools: Tool[]): Tool[] {
	return tools.filter((t) => !CLAUDE_SUPPRESSED_CORE_TOOLS.has(t.name));
}

function toNonNegativeFinite(value: unknown): number {
	const num = Number(value ?? 0);
	return Number.isFinite(num) && num > 0 ? num : 0;
}

interface StepUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

function applyUsageToOutput(
	output: AssistantMessage,
	model: Model<Api>,
	usage: StepUsage,
): void {
	output.usage.input = usage.input;
	output.usage.output = usage.output;
	output.usage.cacheRead = usage.cacheRead;
	output.usage.cacheWrite = usage.cacheWrite;
	output.usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	calculateCost(model, output.usage);
}

function isCoreMcpToolUseName(name: unknown): boolean {
	return typeof name === "string" && name.startsWith("mcp__core__");
}

function computeToolsSignature(tools: Tool[]): string {
	return JSON.stringify(
		tools.map((t) => ({
			name: t.name,
			description: t.description ?? "",
			parameters: t.parameters ?? null,
		})),
	);
}

export function resolveClaudeEffort(
	reasoning?: string,
	thinkingLevelMap?: ThinkingLevelMap,
): ClaudeEffort {
	const supported = extractSupportedEffortTiers(thinkingLevelMap).filter(
		(tier): tier is ClaudeEffort => CLAUDE_EFFORT_SET.has(tier),
	);
	if (supported.length > 0) {
		if (reasoning) {
			const mapped = thinkingLevelMap?.[reasoning as keyof ThinkingLevelMap];
			if (typeof mapped === "string" && supported.includes(mapped as ClaudeEffort)) {
				return mapped as ClaudeEffort;
			}
			if (reasoning === "minimal") {
				return supported[0]!;
			}
			if (reasoning === "xhigh" || reasoning === "max") {
				return supported[supported.length - 1]!;
			}
		}
		return supported.includes("high") ? "high" : supported[supported.length - 1]!;
	}

	switch (reasoning) {
		case "low":
		case "medium":
		case "high":
		case "xhigh":
		case "max":
			return reasoning;
		case "minimal":
			return "low";
		default:
			return "high";
	}
}

export async function discoverClaudeModels(
	claudeBin: string,
	signal?: AbortSignal,
	options?: Partial<CatalogBuildOptions> & { timeoutMs?: number },
): Promise<DiscoveredCatalog> {
	if (signal?.aborted) {
		throw new Error("Claude model discovery aborted");
	}
	const timeoutMs = options?.timeoutMs ?? CLAUDE_DISCOVERY_TIMEOUT_MS;
	const args = [
		"-p",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--verbose",
		"--no-session-persistence",
		"--setting-sources",
		"",
		"--disable-slash-commands",
	];
	const isJsScript = claudeBin.endsWith(".mjs") || claudeBin.endsWith(".js");
	const spawnCmd = isJsScript ? process.env.NODE_BIN || "node" : claudeBin;
	const spawnArgs = isJsScript ? [claudeBin, ...args] : args;

	const proc = spawn(spawnCmd, spawnArgs, {
		cwd: os.tmpdir(),
		stdio: ["pipe", "pipe", "pipe"],
		env: buildSubprocessEnv(),
	});

	let stderrTail = "";
	const requestId = "pi-discover";

	return await new Promise<DiscoveredCatalog>((resolve, reject) => {
		let settled = false;
		let rl: readline.Interface | null = null;
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			rl?.close();
			try {
				proc.kill("SIGKILL");
			} catch {
				// ignore
			}
		};
		const finish = (err: Error | null, catalog?: DiscoveredCatalog) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (err) reject(err);
			else resolve(catalog!);
		};
		const onAbort = () => finish(new Error("Claude model discovery aborted"));
		const timer = setTimeout(() => {
			finish(new Error(`claude initialize timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });

		proc.stderr.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
		});

		rl = readline.createInterface({ input: proc.stdout });
		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			let msg: any;
			try {
				msg = JSON.parse(trimmed);
			} catch {
				return;
			}
			if (!msg || typeof msg !== "object") return;
			if (
				msg.type === "control_response" &&
				msg.response &&
				msg.response.request_id === requestId
			) {
				if (msg.response.subtype !== "success") {
					finish(
						new Error(
							msg.response.error ||
								`claude initialize failed: ${JSON.stringify(msg.response)}`,
						),
					);
					return;
				}
				const catalog = normalizeClaudeCatalog(msg.response.response, {
					providerId: options?.providerId ?? CLAUDE_PROVIDER_ID,
					api: options?.api ?? CLAUDE_API,
					baseUrl: options?.baseUrl ?? CLAUDE_BASE_URL,
				});
				if (catalog.models.length === 0) {
					finish(new Error("Claude model discovery returned no models"));
					return;
				}
				finish(null, catalog);
			}
		});

		proc.on("error", (err) => {
			finish(
				new Error(
					`claude discovery error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				),
			);
		});
		proc.stdin.on("error", (err) => {
			finish(
				new Error(
					`claude discovery stdin error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				),
			);
		});
		proc.on("exit", (code, sig) => {
			finish(
				new Error(
					`claude discovery exited (code=${code}, signal=${sig})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				),
			);
		});

		try {
			proc.stdin.write(
				`${JSON.stringify({
					type: "control_request",
					request_id: requestId,
					request: { subtype: "initialize" },
				})}\n`,
			);
		} catch (err) {
			finish(err instanceof Error ? err : new Error(String(err)));
		}
	});
}

class ClaudeWarmSession {
	private proc: ChildProcessWithoutNullStreams | null = null;
	// Claude emits parallel `mcp__core__*` `tool_use` blocks in `assistant` frames
	// and calls `setExpectedToolBatchSize(count)` for immediate 0ms flush once all
	// HTTP requests arrive; 40ms is only a fallback window if a `tools/call` lands
	// before the batch count is finalized.
	private bridge = new CoroutineMcpBridge({ coalesceMs: 40 });
	private sessionGeneration = 0;
	private activeModelId = "";
	private activeEffort: ClaudeEffort | undefined = undefined;
	private activeSystemPrompt = "";
	private activeToolsSignature = "";

	public syncedPrefix = new SyncedPrefixTracker();
	public suspendedCalls: SuspendedMcpCall[] = [];

	private deltaSink: LiveDeltaSink | null = null;
	private bufferedDeltas: Array<{ kind: "thinking" | "text"; delta: string }> = [];
	private sawPartialThinkingInStep = false;
	private sawPartialTextInStep = false;
	private currentAssistantMessageId = "";
	private seenToolUseIds = new Set<string>();
	private anonymousToolUseCount = 0;
	private lastStepUsage: StepUsage | null = null;
	private pendingStepUsage: StepUsage | null = null;

	private readonly defaultClaudeBin: string;

	constructor(defaultClaudeBin: string) {
		this.defaultClaudeBin = defaultClaudeBin;
	}

	attachDeltaSink(sink: LiveDeltaSink | null): void {
		this.deltaSink = sink;
		if (sink && this.bufferedDeltas.length > 0) {
			const pending = this.bufferedDeltas.splice(0, this.bufferedDeltas.length);
			for (const item of pending) {
				if (item.kind === "thinking") sink.onThinkingDelta(item.delta);
				else sink.onTextDelta(item.delta);
			}
		}
	}

	private pushDelta(kind: "thinking" | "text", delta: string): void {
		if (!delta) return;
		if (this.deltaSink) {
			if (kind === "thinking") this.deltaSink.onThinkingDelta(delta);
			else this.deltaSink.onTextDelta(delta);
		} else {
			this.bufferedDeltas.push({ kind, delta });
		}
	}

	async ensureStarted(
		modelId: string,
		effort: ClaudeEffort | undefined,
		systemPrompt: string,
		tools: Tool[],
		signal?: AbortSignal,
	): Promise<CoroutineMcpBridge> {
		if (signal?.aborted) {
			throw new Error("Request was aborted");
		}
		const bridgedTools = filterClaudeCoreTools(tools);
		this.bridge.setTools(bridgedTools);
		const mcpUrl = await this.bridge.start();
		if (signal?.aborted) {
			throw new Error("Request was aborted");
		}
		const toolsSignature = computeToolsSignature(bridgedTools);

		if (
			this.proc &&
			this.proc.exitCode === null &&
			this.activeModelId === modelId &&
			this.activeEffort === effort &&
			this.activeSystemPrompt === systemPrompt &&
			this.activeToolsSignature === toolsSignature
		) {
			return this.bridge;
		}

		await this.resetProcess();
		if (signal?.aborted) {
			throw new Error("Request was aborted");
		}
		const gen = this.sessionGeneration;
		this.activeModelId = modelId;
		this.activeEffort = effort;
		this.activeSystemPrompt = systemPrompt;
		this.activeToolsSignature = toolsSignature;

		const envBin = process.env.PI_CLAUDE_SUB_BIN?.trim();
		if (envBin) {
			const normalized = envBin.toLowerCase();
			if (normalized === "off" || normalized === "0") {
				throw new Error("Claude Code provider is disabled via PI_CLAUDE_SUB_BIN");
			}
		}
		const claudeBin = envBin || this.defaultClaudeBin;
		const mcpConfig = JSON.stringify({
			mcpServers: {
				core: {
					type: "http",
					url: mcpUrl,
				},
			},
		});

		const toolListText =
			bridgedTools.length > 0 ? ` (${bridgedTools.map((t) => `\`${t.name}\``).join(", ")})` : "";
		const corePrompt = [
			systemPrompt || "You are an AI coding assistant running inside Pi Core Harness.",
			"",
			`IMPORTANT: Built-in workspace tools are disabled; only built-in \`WebSearch\` and \`WebFetch\` are available. Use \`WebSearch\` and \`WebFetch\` for web lookups, and use ONLY the \`mcp__core__*\` MCP tools provided by the \`core\` MCP server${toolListText} to inspect files, edit code, and run commands.`,
		].join("\n");

		const args = [
			"-p",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--verbose",
			"--include-partial-messages",
			"--no-session-persistence",
			"--tools",
			CLAUDE_NATIVE_TOOLS,
			"--mcp-config",
			mcpConfig,
			"--strict-mcp-config",
			"--setting-sources",
			"",
			"--disable-slash-commands",
			"--permission-mode",
			"bypassPermissions",
			"--model",
			modelId,
			...(effort ? ["--effort", effort] : []),
			"--system-prompt",
			corePrompt,
		];

		const env = buildSubprocessEnv();
		const isJsScript = claudeBin.endsWith(".mjs") || claudeBin.endsWith(".js");
		const spawnCmd = isJsScript ? process.env.NODE_BIN || "node" : claudeBin;
		const spawnArgs = isJsScript ? [claudeBin, ...args] : args;
		const proc = spawn(spawnCmd, spawnArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			env,
		});
		this.proc = proc;

		let stderrTail = "";
		let outcomeDelivered = false;
		const deliverProcessError = (message: string, clearProc: boolean) => {
			if (this.sessionGeneration !== gen || this.proc !== proc) return;
			if (clearProc) {
				this.proc = null;
			}
			if (outcomeDelivered) return;
			outcomeDelivered = true;
			this.bridge.deliverOutcome({ kind: "error", message });
		};

		proc.stderr.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
		});

		const rl = readline.createInterface({ input: proc.stdout });
		rl.on("line", (line) => {
			if (this.sessionGeneration !== gen || this.proc !== proc) return;
			this.handleStdoutLine(line);
		});

		proc.on("error", (err) => {
			deliverProcessError(
				`claude stream-json process error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				true,
			);
		});

		proc.stdin.on("error", (err) => {
			deliverProcessError(
				`claude stream-json stdin error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				false,
			);
		});

		proc.on("exit", (code, sig) => {
			deliverProcessError(
				`claude stream-json exited (code=${String(code)}, signal=${String(sig)})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				true,
			);
		});

		return this.bridge;
	}

	private handleStdoutLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) return;
		let evt: Record<string, any>;
		try {
			evt = JSON.parse(trimmed);
		} catch {
			return;
		}
		if (!evt || typeof evt !== "object") return;

		// Real-time token deltas when `--include-partial-messages` is active
		if (evt.type === "stream_event" && evt.event) {
			const inner = evt.event;
			if (inner.type === "message_start") {
				this.sawPartialThinkingInStep = false;
				this.sawPartialTextInStep = false;
				this.currentAssistantMessageId =
					typeof inner.message?.id === "string" ? inner.message.id : "";
				this.seenToolUseIds.clear();
				this.anonymousToolUseCount = 0;
				return;
			}
			if (inner.type === "content_block_delta" && inner.delta) {
				if (inner.delta.type === "thinking_delta" && typeof inner.delta.thinking === "string") {
					this.sawPartialThinkingInStep = true;
					this.pushDelta("thinking", inner.delta.thinking);
				} else if (inner.delta.type === "text_delta" && typeof inner.delta.text === "string") {
					this.sawPartialTextInStep = true;
					this.pushDelta("text", inner.delta.text);
				}
			}
			return;
		}

		if (evt.type === "assistant" && evt.message) {
			const msg = evt.message;
			const isSubagentFrame =
				evt.parent_tool_use_id !== undefined && evt.parent_tool_use_id !== null;
			if (msg.usage && !isSubagentFrame) {
				const stepUsage = {
					input: toNonNegativeFinite(msg.usage.input_tokens),
					output: toNonNegativeFinite(msg.usage.output_tokens),
					cacheRead: toNonNegativeFinite(msg.usage.cache_read_input_tokens),
					cacheWrite: toNonNegativeFinite(msg.usage.cache_creation_input_tokens),
				};
				if (
					stepUsage.input + stepUsage.output + stepUsage.cacheRead + stepUsage.cacheWrite > 0
				) {
					this.lastStepUsage = stepUsage;
					this.pendingStepUsage = stepUsage;
				}
			}
			if (typeof msg.id === "string" && msg.id && msg.id !== this.currentAssistantMessageId) {
				this.currentAssistantMessageId = msg.id;
				this.sawPartialThinkingInStep = false;
				this.sawPartialTextInStep = false;
				this.seenToolUseIds.clear();
				this.anonymousToolUseCount = 0;
			}
			const blocks = Array.isArray(msg.content) ? msg.content : [];
			for (const b of blocks) {
				if (
					b?.type === "thinking" &&
					typeof b.thinking === "string" &&
					b.thinking &&
					!this.sawPartialThinkingInStep
				) {
					this.pushDelta("thinking", b.thinking);
				} else if (
					b?.type === "text" &&
					typeof b.text === "string" &&
					b.text &&
					!this.sawPartialTextInStep
				) {
					this.pushDelta("text", b.text);
				} else if (b?.type === "tool_use" && isCoreMcpToolUseName(b.name)) {
					if (typeof b.id === "string" && b.id) {
						this.seenToolUseIds.add(b.id);
					} else {
						this.anonymousToolUseCount += 1;
					}
				}
			}

			const totalToolUses = this.seenToolUseIds.size + this.anonymousToolUseCount;
			if (totalToolUses > 0 && msg.stop_reason !== null) {
				this.bridge.setExpectedToolBatchSize(totalToolUses);
			}
			return;
		}

		if (evt.type === "result") {
			this.sawPartialThinkingInStep = false;
			this.sawPartialTextInStep = false;
			this.currentAssistantMessageId = "";
			this.seenToolUseIds.clear();
			this.anonymousToolUseCount = 0;
			// `result.usage` is turn-cumulative across all tool steps, whereas
			// `assistant` frames carry single-step request usage. Prefer the latest
			// non-zero `assistant` step usage so Pi tracks current context occupancy.
			const stepUsage = this.lastStepUsage;
			this.lastStepUsage = null;
			this.pendingStepUsage = null;
			const usage = stepUsage
				? stepUsage
				: evt.usage
					? {
							input: toNonNegativeFinite(evt.usage.input_tokens),
							output: toNonNegativeFinite(evt.usage.output_tokens),
							cacheRead: toNonNegativeFinite(evt.usage.cache_read_input_tokens),
							cacheWrite: toNonNegativeFinite(evt.usage.cache_creation_input_tokens),
						}
					: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

			if (evt.is_error) {
				this.bridge.deliverOutcome({
					kind: "error",
					message:
						typeof evt.result === "string" && evt.result
							? evt.result
							: "Claude CLI returned is_error=true",
				});
				return;
			}

			this.bridge.deliverOutcome({
				kind: "turn_done",
				resultText: typeof evt.result === "string" ? evt.result : undefined,
				stopReason: evt.stop_reason === "max_tokens" ? "length" : "stop",
				usage,
			});
		}
	}

	resetStepFlags(): void {
		this.bufferedDeltas = [];
		this.sawPartialThinkingInStep = false;
		this.sawPartialTextInStep = false;
		this.currentAssistantMessageId = "";
		this.seenToolUseIds.clear();
		this.anonymousToolUseCount = 0;
	}

	consumePendingStepUsage(): StepUsage | null {
		const usage = this.pendingStepUsage;
		this.pendingStepUsage = null;
		return usage;
	}

	sendUserPrompt(text: string): void {
		if (!this.proc || !this.proc.stdin.writable) {
			throw new Error("Claude warm process stdin is not writable");
		}
		this.resetStepFlags();
		this.lastStepUsage = null;
		this.pendingStepUsage = null;
		const frame = JSON.stringify({
			type: "user",
			message: {
				role: "user",
				content: text,
			},
		});
		this.proc.stdin.write(`${frame}\n`);
	}

	async sendSteeringPrompts(prompts: string[], signal?: AbortSignal): Promise<void> {
		if (prompts.length === 0) return;
		if (!this.proc || !this.proc.stdin.writable) {
			throw new Error("Claude warm process stdin is not writable");
		}
		this.resetStepFlags();
		this.lastStepUsage = null;
		this.pendingStepUsage = null;
		const payload = `${prompts
			.map((text) =>
				JSON.stringify({
					type: "user",
					message: {
						role: "user",
						content: text,
					},
				}),
			)
			.join("\n")}\n`;
		await writeStdinAndSettle(this.proc.stdin, payload, CLAUDE_STEER_STDIN_SETTLE_MS, signal);
	}

	private resolveSuspendedCalls(reason: string): void {
		const suspended = this.suspendedCalls.splice(0, this.suspendedCalls.length);
		for (const call of suspended) {
			call.resolveHttp({
				content: [{ type: "text", text: reason }],
				isError: true,
			});
		}
	}

	async resetProcess(): Promise<void> {
		this.sessionGeneration += 1;
		this.resolveSuspendedCalls("Session reset");
		this.bridge.abortQueuedCalls("Session reset");
		this.activeModelId = "";
		this.activeEffort = undefined;
		this.activeSystemPrompt = "";
		this.activeToolsSignature = "";
		this.syncedPrefix.reset();
		this.resetStepFlags();
		this.lastStepUsage = null;
		this.pendingStepUsage = null;
		if (this.proc) {
			const p = this.proc;
			this.proc = null;
			if (p.pid !== undefined && p.exitCode === null && p.signalCode === null) {
				p.kill("SIGTERM");
				await new Promise<void>((resolve) => {
					const t = setTimeout(() => {
						p.kill("SIGKILL");
						resolve();
					}, 1000);
					p.once("exit", () => {
						clearTimeout(t);
						resolve();
					});
				});
			}
		}
	}

	disposeSync(): void {
		this.sessionGeneration += 1;
		this.resolveSuspendedCalls("Session reset");
		this.bridge.abortQueuedCalls("Session disposed");
		this.activeModelId = "";
		this.activeEffort = undefined;
		this.activeSystemPrompt = "";
		this.activeToolsSignature = "";
		this.syncedPrefix.reset();
		this.resetStepFlags();
		this.lastStepUsage = null;
		this.pendingStepUsage = null;
		if (this.proc) {
			const p = this.proc;
			this.proc = null;
			if (p.pid !== undefined && p.exitCode === null && p.signalCode === null) {
				try {
					p.kill("SIGTERM");
				} catch {
					// ignore best-effort exit cleanup
				}
			}
		}
	}

	async dispose(): Promise<void> {
		await this.resetProcess();
		await this.bridge.close();
	}
}

export class ClaudeSubDriver {
	private readonly defaultClaudeBin: string;
	private session: ClaudeWarmSession;
	private ephemeralSessions = new Set<ClaudeWarmSession>();

	constructor(defaultClaudeBin = "claude") {
		this.defaultClaudeBin = defaultClaudeBin;
		this.session = new ClaudeWarmSession(defaultClaudeBin);
	}

	streamSimple = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();
		const transcript = collapseSystemMessages(context);
		const systemPrompt = getCurrentSystemPrompt(transcript.messages);
		const tools = getCurrentTools(transcript.messages);
		const hasEffortTiers = extractSupportedEffortTiers(model.thinkingLevelMap).length > 0;
		const effort: ClaudeEffort | undefined =
			model.reasoning === false && !hasEffortTiers && options?.reasoning === undefined
				? undefined
				: resolveClaudeEffort(options?.reasoning, model.thinkingLevelMap);
		const isEphemeral =
			options?.disableContinuation === true || options?.cacheRetention === "none";
		const activeSession = isEphemeral
			? new ClaudeWarmSession(this.defaultClaudeBin)
			: this.session;
		if (isEphemeral) {
			this.ephemeralSessions.add(activeSession);
		}

		(async () => {
			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "pending",
				timestamp: Date.now(),
			};
			const emitter = new StreamBlockEmitter(stream, output);

			try {
				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}
				let bridge = await activeSession.ensureStarted(
					model.id,
					effort,
					systemPrompt,
					tools,
					options?.signal,
				);

				const nonSystem = transcript.messages.filter(
					(m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
				);
				const expectedIds = activeSession.suspendedCalls.map((c) => c.callId);
				const isPrefixSynced = activeSession.syncedPrefix.isSynced(nonSystem);
				const matchedContinuation =
					activeSession.suspendedCalls.length > 0 && isPrefixSynced
						? matchToolTurnContinuation(nonSystem, activeSession.syncedPrefix.count, expectedIds)
						: null;

				emitter.ensureStarted();

				if (matchedContinuation) {
					activeSession.resetStepFlags();
					activeSession.attachDeltaSink(emitter);
					if (matchedContinuation.steeringMessages.length > 0) {
						await activeSession.sendSteeringPrompts(
							matchedContinuation.steeringMessages,
							options?.signal,
						);
					}
					const toResume = activeSession.suspendedCalls.splice(
						0,
						activeSession.suspendedCalls.length,
					);
					for (const call of toResume) {
						const tr = matchedContinuation.toolResults.get(call.callId)!;
						call.resolveHttp({
							content: extractToolResultBlocks(tr),
							isError: Boolean(tr.isError),
						});
					}
				} else {
					if (activeSession.suspendedCalls.length > 0 || !isPrefixSynced) {
						await activeSession.resetProcess();
						bridge = await activeSession.ensureStarted(
							model.id,
							effort,
							systemPrompt,
							tools,
							options?.signal,
						);
					}

					const { prompt } = buildTurnPromptDelta(
						transcript.messages,
						activeSession.syncedPrefix.count,
					);
					activeSession.resetStepFlags();
					activeSession.attachDeltaSink(emitter);
					activeSession.sendUserPrompt(prompt);
				}

				const outcome = await bridge.waitForNextStep(options?.signal);
				activeSession.attachDeltaSink(null);

				if (outcome.kind === "error") {
					throw new Error(outcome.message);
				}

				if (outcome.kind === "tool_calls") {
					activeSession.suspendedCalls = outcome.calls;
					emitter.emitToolCalls(outcome.calls);
					const stepUsage = activeSession.consumePendingStepUsage();
					if (stepUsage) {
						applyUsageToOutput(output, model, stepUsage);
					}
					output.stopReason = "toolUse";
					activeSession.syncedPrefix.recordTurn(nonSystem, output);
					stream.push({ type: "done", reason: "toolUse", message: output });
					stream.end();
					return;
				}

				if (!emitter.sawText && outcome.resultText) {
					emitter.onTextDelta(outcome.resultText);
				}
				emitter.closeActiveBlock();

				if (outcome.usage) {
					applyUsageToOutput(output, model, outcome.usage);
				}

				output.stopReason = outcome.stopReason ?? "stop";

				activeSession.syncedPrefix.recordTurn(nonSystem, output);

				stream.push({ type: "done", reason: output.stopReason, message: output });
				stream.end();
			} catch (error) {
				activeSession.attachDeltaSink(null);
				await activeSession.resetProcess();
				emitter.closeActiveBlock();
				output.stopReason = options?.signal?.aborted ? "aborted" : "error";
				output.errorMessage = error instanceof Error ? error.message : String(error);
				stream.push({ type: "error", reason: output.stopReason, error: output });
				stream.end();
			} finally {
				if (isEphemeral) {
					this.ephemeralSessions.delete(activeSession);
					await activeSession.dispose();
				}
			}
		})();

		return stream;
	};

	syncFinalizedAssistantMessage(message: unknown): void {
		this.session.syncedPrefix.syncFinalizedAssistantMessage(message);
	}

	disposeSync(): void {
		this.session.disposeSync();
		for (const ep of this.ephemeralSessions) {
			ep.disposeSync();
		}
		this.ephemeralSessions.clear();
	}

	async dispose(): Promise<void> {
		const ephemerals = Array.from(this.ephemeralSessions);
		this.ephemeralSessions.clear();
		await Promise.allSettled([this.session.dispose(), ...ephemerals.map((ep) => ep.dispose())]);
	}
}
