import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	collapseSystemMessages,
	createAssistantMessageEventStream,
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
	type EffortTier,
	extractSupportedEffortTiers,
	normalizeAgyCatalog,
} from "./model-catalog.ts";
import { type LiveDeltaSink, StreamBlockEmitter } from "./stream-emitter.ts";
import {
	buildTurnPromptDelta,
	clipMiddleUtf8,
	DEFAULT_MAX_PROMPT_BYTES,
	extractAgyHostContext,
	extractToolResultBlocks,
	matchToolTurnContinuation,
	SyncedPrefixTracker,
} from "./transcript-sync.ts";

interface PendingRpc {
	resolve: (result: any) => void;
	reject: (err: Error) => void;
}

const HANDSHAKE_TIMEOUT_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 15_000;
const STEER_HANDOFF_TIMEOUT_MS = 200;

function waitForPromptHandoff(
	settled: Promise<void>,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(new Error("Request was aborted"));
	}
	return new Promise<void>((resolve, reject) => {
		let done = false;
		const finish = (err?: Error) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (err) reject(err);
			else resolve();
		};
		const onAbort = () => finish(new Error("Request was aborted"));
		const timer = setTimeout(() => finish(), timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });
		settled.then(
			() => finish(),
			() => finish(),
		);
	});
}

export const AGY_PROVIDER_ID = "antigravity";
export const AGY_API: Api = "antigravity-acp";
export const AGY_BASE_URL = "http://127.0.0.1/antigravity";

const AGY_SUPPRESSED_CORE_TOOLS = new Set(["web_search"]);

export function filterAgyCoreTools(tools: Tool[]): Tool[] {
	return tools.filter((t) => !AGY_SUPPRESSED_CORE_TOOLS.has(t.name));
}

export type AcpPermissionOutcome =
	| { outcome: "selected"; optionId: string }
	| { outcome: "cancelled" };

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

function computeToolsSignature(tools: Tool[]): string {
	return JSON.stringify(
		tools.map((t) => ({
			name: t.name,
			description: t.description ?? "",
			parameters: t.parameters ?? null,
		})),
	);
}

function isPermittedCoreMcpSchemaRead(rawPath: unknown): boolean {
	if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0")) {
		return false;
	}
	const slashPath = rawPath.replace(/\\/g, "/");
	if (!slashPath.startsWith("/")) {
		return false;
	}
	const rawSegments = slashPath.split("/");
	if (rawSegments.includes("..")) {
		return false;
	}
	const normalized = path.posix.normalize(slashPath);
	const dir = path.posix.dirname(normalized);
	const base = path.posix.basename(normalized);
	const inCoreDir = dir === "/mcp/core" || dir.endsWith("/mcp/core");
	return inCoreDir && base.endsWith(".json") && base.length > ".json".length;
}

export function decideAcpPermission(params: Record<string, any>): AcpPermissionOutcome {
	const toolCall = params.toolCall ?? {};
	const toolName = String(toolCall.name ?? "");
	const args =
		toolCall.args && typeof toolCall.args === "object"
			? (toolCall.args as Record<string, unknown>)
			: {};
	const serverName = String(args.ServerName ?? "");
	const options: Array<{ optionId: string; kind?: string }> = Array.isArray(params.options)
		? params.options
		: [];

	const isCoreMcp = toolName === "call_mcp_tool" && serverName === "core";
	const isNativeSearch = toolName === "search_web";
	const isCoreSchemaRead =
		toolName === "read_file" && isPermittedCoreMcpSchemaRead(args.Path ?? args.path);
	const permitted = isCoreMcp || isNativeSearch || isCoreSchemaRead;

	const findOption = (keyword: string) =>
		options.find(
			(o) =>
				String(o.kind ?? "")
					.toLowerCase()
					.includes(keyword) ||
				String(o.optionId ?? "")
					.toLowerCase()
					.includes(keyword),
		)?.optionId;

	if (permitted) {
		const chosen = findOption("allow") ?? options[0]?.optionId ?? "allow";
		return { outcome: "selected", optionId: chosen };
	}

	const rejectOption = findOption("reject") ?? findOption("deny");
	return rejectOption
		? { outcome: "selected", optionId: rejectOption }
		: { outcome: "cancelled" };
}

/**
 * Maps a clean Pi base model ID (`gemini-4-hydrogen`) + Pi thinking/effort level
 * to Antigravity ACP's concrete `modelId` (`gemini-4-hydrogen-low`) using the
 * model's dynamically discovered `thinkingLevelMap`.
 */
export function resolveAgyModelId(
	baseModelId: string,
	reasoning?: string,
	thinkingLevelMap?: ThinkingLevelMap,
): string {
	const supported = extractSupportedEffortTiers(thinkingLevelMap);
	if (supported.length === 0) {
		return baseModelId;
	}

	if (reasoning) {
		const mapped = thinkingLevelMap?.[reasoning as keyof ThinkingLevelMap];
		if (typeof mapped === "string" && supported.includes(mapped as EffortTier)) {
			return `${baseModelId}-${mapped}`;
		}
		if (reasoning === "minimal") {
			return `${baseModelId}-${supported[0]!}`;
		}
		if (reasoning === "xhigh" || reasoning === "max") {
			return `${baseModelId}-${supported[supported.length - 1]!}`;
		}
	}

	let fallback: EffortTier;
	if (supported.includes("xhigh") && supported.includes("high")) {
		fallback = "high";
	} else if (supported.includes("medium")) {
		fallback = "medium";
	} else if (supported.includes("high")) {
		fallback = "high";
	} else {
		fallback = supported[supported.length - 1]!;
	}
	return `${baseModelId}-${fallback}`;
}

export async function discoverAgyModels(
	agyBin: string,
	signal?: AbortSignal,
	options?: Partial<CatalogBuildOptions> & { timeoutMs?: number },
): Promise<DiscoveredCatalog> {
	if (signal?.aborted) {
		throw new Error("Antigravity model discovery aborted");
	}
	const timeoutMs = options?.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;
	const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-acp-discover-"));
	let proc: ChildProcessWithoutNullStreams | null = null;
	let rl: readline.Interface | null = null;

	try {
		const args = [
			"acp",
			"--include-default-customizations=false",
			`--gemini-dir=${sandboxDir}`,
		];
		const isJsScript = agyBin.endsWith(".mjs") || agyBin.endsWith(".js");
		const spawnCmd = isJsScript ? process.env.NODE_BIN || "node" : agyBin;
		const spawnArgs = isJsScript ? [agyBin, ...args] : args;

		const child = spawn(spawnCmd, spawnArgs, {
			cwd: sandboxDir,
			stdio: ["pipe", "pipe", "pipe"],
			env: buildSubprocessEnv(),
		});
		proc = child;

		let stderrTail = "";
		const pending = new Map<number, PendingRpc>();

		const rejectAll = (err: Error) => {
			for (const entry of pending.values()) {
				entry.reject(err);
			}
			pending.clear();
		};

		const sendRpc = (id: number, method: string, params: unknown): Promise<any> =>
			new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Antigravity model discovery aborted"));
					return;
				}
				const remainingMs = deadline - Date.now();
				if (remainingMs <= 0) {
					reject(new Error(`agy acp ${method} timed out after ${timeoutMs}ms`));
					return;
				}
				const timer = setTimeout(() => {
					signal?.removeEventListener("abort", onAbort);
					if (pending.delete(id)) {
						reject(new Error(`agy acp ${method} timed out after ${timeoutMs}ms`));
					}
				}, remainingMs);
				const onAbort = () => {
					clearTimeout(timer);
					if (pending.delete(id)) {
						reject(new Error("Antigravity model discovery aborted"));
					}
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				pending.set(id, {
					resolve: (value) => {
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						resolve(value);
					},
					reject: (err) => {
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						reject(err);
					},
				});
				try {
					child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
				} catch (err) {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					pending.delete(id);
					reject(err instanceof Error ? err : new Error(String(err)));
				}
			});

		child.stderr.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
		});

		rl = readline.createInterface({ input: child.stdout });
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
			if (typeof msg.method === "string") {
				if (msg.id !== undefined) {
					const reply =
						msg.method === "session/request_permission"
							? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
							: {
									jsonrpc: "2.0",
									id: msg.id,
									error: { code: -32601, message: `Unsupported ACP client callback: ${msg.method}` },
								};
					try {
						child.stdin.write(`${JSON.stringify(reply)}\n`);
					} catch {
						// ignore write failure during shutdown
					}
				}
				return;
			}
			if (msg.id !== undefined && pending.has(Number(msg.id))) {
				const entry = pending.get(Number(msg.id))!;
				pending.delete(Number(msg.id));
				if (msg.error) {
					entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
				} else {
					entry.resolve(msg.result);
				}
			}
		});

		child.on("error", (err) => {
			rejectAll(
				new Error(
					`agy acp discovery error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				),
			);
		});
		child.stdin.on("error", (err) => {
			rejectAll(
				new Error(
					`agy acp discovery stdin error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				),
			);
		});
		child.on("exit", (code, sig) => {
			rejectAll(
				new Error(
					`agy acp discovery exited (code=${code}, signal=${sig})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				),
			);
		});

		await sendRpc(1, "initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "pi-core-agy-bridge", version: "0.2.2" },
		});
		const created = await sendRpc(2, "session/new", {
			cwd: sandboxDir,
			mcpServers: [],
		});
		const catalog = normalizeAgyCatalog(created, {
			providerId: options?.providerId ?? AGY_PROVIDER_ID,
			api: options?.api ?? AGY_API,
			baseUrl: options?.baseUrl ?? AGY_BASE_URL,
		});
		if (catalog.models.length === 0) {
			throw new Error("Antigravity model discovery returned no models");
		}
		return catalog;
	} finally {
		rl?.close();
		try {
			proc?.kill("SIGKILL");
		} catch {
			// ignore
		}
		try {
			fs.rmSync(sandboxDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
}

class AgyAcpWarmSession {
	private proc: ChildProcessWithoutNullStreams | null = null;
	// Antigravity ACP dispatches `call_mcp_tool` strictly sequentially (waiting
	// for each HTTP response before requesting permission for the next call), so
	// flush immediately instead of paying a dead coalesce timer on every call.
	private bridge = new CoroutineMcpBridge({ coalesceMs: 0 });
	private sessionGeneration = 0;
	private sandboxDir: string | null = null;
	private sessionId = "";
	private currentAgyModelId = "";
	private currentHostContext = "";
	private activeToolsSignature = "";
	private rpcSeq = 0;
	private pendingRpcs = new Map<number, PendingRpc>();

	public syncedPrefix = new SyncedPrefixTracker();
	public suspendedCalls: SuspendedMcpCall[] = [];
	public handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS;

	private onActiveProcessError: ((message: string, clearProc: boolean) => void) | null = null;
	private deltaSink: LiveDeltaSink | null = null;
	private bufferedDeltas: Array<{ kind: "thinking" | "text"; delta: string }> = [];
	private lastContextUsed: number | null = null;
	private pendingStepContextUsed: number | null = null;
	private promptTurnSeq = 0;
	private activePromptSettled: Promise<void> = Promise.resolve();

	private readonly defaultAgyBin: string;

	constructor(defaultAgyBin: string) {
		this.defaultAgyBin = defaultAgyBin;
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

	async ensureSession(
		targetAgyModelId: string,
		hostContext: string,
		tools: Tool[],
		signal?: AbortSignal,
	): Promise<CoroutineMcpBridge> {
		if (signal?.aborted) {
			throw new Error("Request was aborted");
		}
		const bridgedTools = filterAgyCoreTools(tools);
		this.bridge.setTools(bridgedTools);
		const mcpUrl = await this.bridge.start();
		if (signal?.aborted) {
			throw new Error("Request was aborted");
		}
		const toolsSignature = computeToolsSignature(bridgedTools);

		if (
			this.proc &&
			this.proc.exitCode === null &&
			this.sessionId &&
			this.currentHostContext === hostContext &&
			this.activeToolsSignature === toolsSignature
		) {
			if (this.currentAgyModelId !== targetAgyModelId) {
				await this.sendRpc(
					"session/set_model",
					{
						sessionId: this.sessionId,
						modelId: targetAgyModelId,
					},
					{ signal, timeoutMs: this.handshakeTimeoutMs },
				);
				this.currentAgyModelId = targetAgyModelId;
			}
			return this.bridge;
		}

		await this.resetProcess();
		if (signal?.aborted) {
			throw new Error("Request was aborted");
		}
		const envBin = process.env.PI_AGY_SUB_BIN?.trim();
		if (envBin) {
			const normalized = envBin.toLowerCase();
			if (normalized === "off" || normalized === "0") {
				throw new Error("Antigravity provider is disabled via PI_AGY_SUB_BIN");
			}
		}
		const agyBin = envBin || this.defaultAgyBin;

		const gen = this.sessionGeneration;
		this.currentHostContext = hostContext;
		this.activeToolsSignature = toolsSignature;
		this.sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-acp-sandbox-"));
		const proc = spawn(
			agyBin,
			[
				"acp",
				"--include-default-customizations=false",
				`--gemini-dir=${this.sandboxDir}`,
			],
			{
				cwd: this.sandboxDir,
				stdio: ["pipe", "pipe", "pipe"],
				env: buildSubprocessEnv(),
			},
		);
		this.proc = proc;

		let stderrTail = "";
		let outcomeDelivered = false;
		const failActiveProcess = (message: string, clearProc: boolean) => {
			if (this.sessionGeneration !== gen || this.proc !== proc) return;
			if (clearProc) {
				this.proc = null;
			}
			const err = new Error(message);
			this.rejectPendingRpcs(err);
			if (outcomeDelivered) return;
			outcomeDelivered = true;
			this.bridge.deliverOutcome({ kind: "error", message: err.message });
		};
		this.onActiveProcessError = failActiveProcess;

		proc.stderr.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
		});

		const rl = readline.createInterface({ input: proc.stdout });
		rl.on("line", (line) => {
			if (this.sessionGeneration !== gen || this.proc !== proc) return;
			this.handleStdoutLine(line);
		});

		proc.on("error", (err) => {
			failActiveProcess(
				`agy acp process error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				true,
			);
		});

		proc.stdin.on("error", (err) => {
			failActiveProcess(
				`agy acp stdin error: ${err.message}${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				false,
			);
		});

		proc.on("exit", (code, sig) => {
			failActiveProcess(
				`agy acp exited (code=${String(code)}, signal=${String(sig)})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
				true,
			);
		});

		await this.sendRpc(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: "pi-core-agy-bridge", version: "0.2.2" },
			},
			{ signal, timeoutMs: this.handshakeTimeoutMs },
		);

		const hostCwd = process.cwd();
		const toolSummaries = bridgedTools
			.map((t) => {
				const props = Object.keys(((t.parameters as any)?.properties ?? {}) as object);
				const req = new Set<string>(
					Array.isArray((t.parameters as any)?.required) ? (t.parameters as any).required : [],
				);
				const sig = props.map((k) => `"${k}"${req.has(k) ? "" : "?"}`).join(", ");
				return `   - \`ToolName: "${t.name}"\`, \`Arguments: { ${sig} }\``;
			})
			.join("\n");

		const routingDirective = [
			"CRITICAL CORE HARNESS ROUTING RULES:",
			`1. Your real workspace directory is \`${hostCwd}\`, managed exclusively by the Pi Core Harness.`,
			"2. Built-in workspace tools (`run_command`, `edit_file`, `write_file`) are FORBIDDEN; only built-in `search_web` and reading `<appDataDir>/mcp/core/*.json` schema files with `read_file` are permitted.",
			"3. Use your built-in `search_web` tool for web searches.",
			"4. For EVERY workspace or other host action (including loading `SKILL.md` files listed in `<skills>`), call `call_mcp_tool` with `ServerName: \"core\"` using these Pi Core tool signatures:",
			toolSummaries,
			hostContext ? `\n${hostContext}` : "",
		].join("\n");

		const created = await this.sendRpc(
			"session/new",
			{
				cwd: this.sandboxDir,
				mcpServers: [
					{
						type: "http",
						name: "core",
						url: mcpUrl,
						headers: [],
					},
				],
				_meta: {
					antigravity: {
						systemPrompt: {
							append: routingDirective,
						},
					},
				},
			},
			{ signal, timeoutMs: this.handshakeTimeoutMs },
		);

		this.sessionId = String(created?.sessionId ?? "");
		if (!this.sessionId) {
			throw new Error("agy acp session/new did not return a sessionId");
		}

		await this.sendRpc(
			"session/set_model",
			{
				sessionId: this.sessionId,
				modelId: targetAgyModelId,
			},
			{ signal, timeoutMs: this.handshakeTimeoutMs },
		);
		this.currentAgyModelId = targetAgyModelId;

		return this.bridge;
	}

	private sendRaw(payload: unknown): void {
		if (!this.proc || !this.proc.stdin.writable) {
			throw new Error("agy acp stdin is not writable");
		}
		this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private sendRpc(
		method: string,
		params: Record<string, unknown>,
		options?: { signal?: AbortSignal; timeoutMs?: number },
	): Promise<any> {
		const signal = options?.signal;
		if (signal?.aborted) {
			return Promise.reject(new Error("Request was aborted"));
		}
		const id = ++this.rpcSeq;
		return new Promise((resolve, reject) => {
			let timer: NodeJS.Timeout | null = null;
			const cleanup = () => {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				signal?.removeEventListener("abort", onAbort);
			};
			const settleResolve = (result: any) => {
				cleanup();
				resolve(result);
			};
			const settleReject = (err: Error) => {
				cleanup();
				reject(err);
			};
			const onAbort = () => {
				if (this.pendingRpcs.delete(id)) {
					settleReject(new Error("Request was aborted"));
				}
			};

			this.pendingRpcs.set(id, { resolve: settleResolve, reject: settleReject });
			signal?.addEventListener("abort", onAbort, { once: true });
			if (options?.timeoutMs && options.timeoutMs > 0) {
				timer = setTimeout(() => {
					if (this.pendingRpcs.delete(id)) {
						settleReject(
							new Error(`agy acp RPC "${method}" timed out after ${options.timeoutMs}ms`),
						);
					}
				}, options.timeoutMs);
			}

			try {
				this.sendRaw({ jsonrpc: "2.0", id, method, params });
			} catch (err) {
				if (this.pendingRpcs.delete(id)) {
					settleReject(err instanceof Error ? err : new Error(String(err)));
				}
			}
		});
	}

	private handleStdoutLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) return;
		let msg: Record<string, any>;
		try {
			msg = JSON.parse(trimmed);
		} catch {
			return;
		}
		if (!msg || typeof msg !== "object") return;

		if (typeof msg.method === "string" && msg.id !== undefined) {
			this.handleIncomingAcpRequest(msg.id, msg.method, msg.params ?? {});
			return;
		}

		if (typeof msg.method === "string") {
			if (msg.method === "session/update") {
				const upd = msg.params?.update;
				const kind = upd?.sessionUpdate;
				if (kind === "agent_message_chunk" && upd?.content?.type === "text") {
					this.pushDelta("text", String(upd.content.text ?? ""));
				} else if (kind === "agent_thought_chunk" && upd?.content?.type === "text") {
					this.pushDelta("thinking", String(upd.content.text ?? ""));
				} else if (kind === "usage_update") {
					const used = Number(upd?.used);
					if (Number.isFinite(used) && used > 0) {
						this.lastContextUsed = used;
						this.pendingStepContextUsed = used;
					}
				}
			}
			return;
		}

		if (msg.id !== undefined) {
			const pending = this.pendingRpcs.get(msg.id);
			if (!pending) return;
			this.pendingRpcs.delete(msg.id);
			if (msg.error) {
				pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
			} else {
				pending.resolve(msg.result);
			}
		}
	}

	private handleIncomingAcpRequest(
		id: number | string,
		method: string,
		params: Record<string, any>,
	): void {
		try {
			if (method === "session/request_permission") {
				const outcome = decideAcpPermission(params);
				this.sendRaw({
					jsonrpc: "2.0",
					id,
					result: { outcome },
				});
				return;
			}

			this.sendRaw({
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Unsupported ACP client callback: ${method}` },
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (this.onActiveProcessError) {
				this.onActiveProcessError(`agy acp callback write error: ${message}`, false);
			} else {
				this.rejectPendingRpcs(new Error(message));
				this.bridge.deliverOutcome({ kind: "error", message });
			}
		}
	}

	clearDeltaBuffer(): void {
		this.bufferedDeltas = [];
	}

	consumePendingStepUsage(): StepUsage | null {
		const used = this.pendingStepContextUsed;
		this.pendingStepContextUsed = null;
		if (used === null) return null;
		return { input: used, output: 0, cacheRead: 0, cacheWrite: 0 };
	}

	private dispatchPromptRpc(promptText: string): Promise<void> {
		const gen = this.sessionGeneration;
		const seq = ++this.promptTurnSeq;
		const prevSettled = this.activePromptSettled;

		let markSettled = () => {};
		this.activePromptSettled = new Promise<void>((resolve) => {
			markSettled = resolve;
		});

		this.sendRpc("session/prompt", {
			sessionId: this.sessionId,
			prompt: [{ type: "text", text: promptText }],
		})
			.then((res) => {
				markSettled();
				if (this.sessionGeneration !== gen || this.promptTurnSeq !== seq) return;
				const u = res?.usage ?? {};
				const promptUsage = {
					input: toNonNegativeFinite(u.inputTokens),
					// ACP `outputTokens` already includes `thoughtTokens` (totalTokens = inputTokens + outputTokens).
					output: toNonNegativeFinite(u.outputTokens),
					cacheRead: toNonNegativeFinite(u.cachedReadTokens),
					cacheWrite: toNonNegativeFinite(u.cachedWriteTokens),
				};
				const promptTotal =
					promptUsage.input +
					promptUsage.output +
					promptUsage.cacheRead +
					promptUsage.cacheWrite;
				// `session/prompt` returns turn-cumulative usage across all tool steps,
				// whereas `session/update` `usage_update.used` reports single-step
				// context occupancy. Keep `promptUsage` when single-step (or when
				// `usage_update` is absent), and use `lastContextUsed` on multi-step turns.
				const lastUsed = this.lastContextUsed;
				this.lastContextUsed = null;
				this.pendingStepContextUsed = null;
				const usage =
					lastUsed !== null && (promptTotal === 0 || promptTotal > lastUsed)
						? {
								input: lastUsed,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
							}
						: promptUsage;
				this.bridge.deliverOutcome({
					kind: "turn_done",
					stopReason: res?.stopReason === "max_tokens" ? "length" : "stop",
					usage,
				});
			})
			.catch((err) => {
				markSettled();
				if (this.sessionGeneration !== gen || this.promptTurnSeq !== seq) return;
				this.bridge.deliverOutcome({
					kind: "error",
					message: err instanceof Error ? err.message : String(err),
				});
			});

		return prevSettled;
	}

	startPromptTurn(promptText: string): void {
		this.clearDeltaBuffer();
		this.lastContextUsed = null;
		this.pendingStepContextUsed = null;
		void this.dispatchPromptRpc(promptText);
	}

	async steerPromptTurn(promptText: string, signal?: AbortSignal): Promise<void> {
		this.clearDeltaBuffer();
		this.lastContextUsed = null;
		this.pendingStepContextUsed = null;
		const prevSettled = this.dispatchPromptRpc(promptText);
		await waitForPromptHandoff(prevSettled, STEER_HANDOFF_TIMEOUT_MS, signal);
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

	private rejectPendingRpcs(err: Error): void {
		if (this.pendingRpcs.size === 0) return;
		const entries = Array.from(this.pendingRpcs.values());
		this.pendingRpcs.clear();
		for (const pending of entries) {
			pending.reject(err);
		}
	}

	private cleanupSandboxDirSync(): void {
		if (this.sandboxDir) {
			const dir = this.sandboxDir;
			this.sandboxDir = null;
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// ignore best-effort temp cleanup
			}
		}
	}

	async resetProcess(): Promise<void> {
		this.sessionGeneration += 1;
		this.onActiveProcessError = null;
		this.resolveSuspendedCalls("Session reset");
		this.rejectPendingRpcs(new Error("AGY ACP session reset"));
		this.bridge.abortQueuedCalls("AGY ACP session reset");
		this.sessionId = "";
		this.currentAgyModelId = "";
		this.currentHostContext = "";
		this.activeToolsSignature = "";
		this.syncedPrefix.reset();
		this.lastContextUsed = null;
		this.pendingStepContextUsed = null;
		this.promptTurnSeq += 1;
		this.activePromptSettled = Promise.resolve();
		this.clearDeltaBuffer();

		if (this.proc) {
			const p = this.proc;
			this.proc = null;
			if (p.pid !== undefined && p.exitCode === null && p.signalCode === null) {
				p.kill("SIGTERM");
				await new Promise<void>((resolve) => {
					const t = setTimeout(() => {
						p.kill("SIGKILL");
						resolve();
					}, 1500);
					p.once("exit", () => {
						clearTimeout(t);
						resolve();
					});
				});
			}
		}

		this.cleanupSandboxDirSync();
	}

	disposeSync(): void {
		this.sessionGeneration += 1;
		this.onActiveProcessError = null;
		this.resolveSuspendedCalls("Session reset");
		this.rejectPendingRpcs(new Error("AGY ACP session disposed"));
		this.bridge.abortQueuedCalls("AGY ACP session disposed");
		this.sessionId = "";
		this.currentAgyModelId = "";
		this.currentHostContext = "";
		this.activeToolsSignature = "";
		this.syncedPrefix.reset();
		this.lastContextUsed = null;
		this.pendingStepContextUsed = null;
		this.promptTurnSeq += 1;
		this.activePromptSettled = Promise.resolve();
		this.clearDeltaBuffer();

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

		this.cleanupSandboxDirSync();
	}

	async dispose(): Promise<void> {
		await this.resetProcess();
		await this.bridge.close();
	}
}

export class AgySubDriver {
	private readonly defaultAgyBin: string;
	private session: AgyAcpWarmSession;
	private ephemeralSessions = new Set<AgyAcpWarmSession>();

	constructor(defaultAgyBin = "agy") {
		this.defaultAgyBin = defaultAgyBin;
		this.session = new AgyAcpWarmSession(defaultAgyBin);
	}

	streamSimple = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();
		const hostContext = extractAgyHostContext(context.messages);
		const transcript = collapseSystemMessages(context);
		const tools = getCurrentTools(transcript.messages);
		const targetAgyModelId = resolveAgyModelId(
			model.id,
			options?.reasoning,
			model.thinkingLevelMap,
		);
		const isEphemeral =
			options?.disableContinuation === true || options?.cacheRetention === "none";
		const activeSession = isEphemeral
			? new AgyAcpWarmSession(this.defaultAgyBin)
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
				let bridge = await activeSession.ensureSession(
					targetAgyModelId,
					hostContext,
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
					activeSession.clearDeltaBuffer();
					activeSession.attachDeltaSink(emitter);
					if (matchedContinuation.steeringPrompt) {
						const boundedSteer = clipMiddleUtf8(
							matchedContinuation.steeringPrompt,
							DEFAULT_MAX_PROMPT_BYTES,
							0.3,
						);
						await activeSession.steerPromptTurn(boundedSteer, options?.signal);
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
						bridge = await activeSession.ensureSession(
							targetAgyModelId,
							hostContext,
							tools,
							options?.signal,
						);
					}

					const { prompt } = buildTurnPromptDelta(
						transcript.messages,
						activeSession.syncedPrefix.count,
					);
					activeSession.clearDeltaBuffer();
					activeSession.attachDeltaSink(emitter);
					activeSession.startPromptTurn(prompt);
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
