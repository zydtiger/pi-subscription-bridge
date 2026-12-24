import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";

export interface SuspendedMcpCall {
	callId: string;
	name: string;
	arguments: ToolCall["arguments"];
	resolveHttp: (result: {
		content: Array<{ type: "text"; text: string }>;
		isError: boolean;
	}) => void;
}

export type StepOutcome =
	| {
			kind: "tool_calls";
			calls: SuspendedMcpCall[];
	  }
	| {
			kind: "turn_done";
			resultText?: string;
			stopReason?: "stop" | "length";
			usage?: {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
			};
	  }
	| {
			kind: "error";
			message: string;
	  };

/**
 * Scrubs parent IDE session/hook variables and disables nested stop-hook reply
 * checks in child `agy acp` / `claude -p` processes so only the outer Pi
 * harness reports status and validates final replies.
 */
export function buildSubprocessEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (
			key === "ORCA_PANE_KEY" ||
			key === "ORCA_AGENT_PANE" ||
			key === "ORCA_STRUCTURED_SESSION" ||
			key.startsWith("ORCA_AGENT_HOOK_")
		) {
			continue;
		}
		env[key] = value;
	}
	env.REPLY_CHECK_DISABLE = "1";
	env.REPLY_CHECK_MODE = "off";
	return env;
}

/**
 * Loopback HTTP Streamable MCP Server that suspends `tools/call` JSON-RPC
 * requests mid-flight, yields them back to Pi's `streamSimple` loop, and
 * resolves the held HTTP responses on the subsequent `streamSimple` call after
 * Pi executes its native tools and runs centralized `tool_result` hooks.
 */
export class CoroutineMcpBridge {
	private server: http.Server | null = null;
	private token = "";
	public port = 0;
	public url = "";

	private tools: Tool[] = [];
	private callSeq = 0;

	private queuedCalls: SuspendedMcpCall[] = [];
	private expectedBatchSize: number | null = null;
	private coalesceTimer: NodeJS.Timeout | null = null;
	private stepWaiter: ((outcome: StepOutcome) => void) | null = null;
	private outcomeQueue: StepOutcome[] = [];

	/**
	 * Short window (ms) to merge separate loopback HTTP `tools/call` requests from
	 * one parallel LLM step into a single Pi `toolUse` turn when the batch size is
	 * not yet known via `setExpectedToolBatchSize`. Set to `0` to flush every call
	 * immediately for clients that dispatch MCP tools strictly sequentially.
	 */
	public readonly coalesceMs: number;

	constructor(options?: { coalesceMs?: number }) {
		this.coalesceMs = options?.coalesceMs ?? 75;
	}

	setTools(tools: Tool[]): void {
		this.tools = tools;
	}

	async start(): Promise<string> {
		if (this.server) return this.url;

		const token = crypto.randomBytes(24).toString("hex");
		const expectedPath = `/mcp/${token}`;

		const server = http.createServer((req, res) => {
			res.on("error", () => {
				// Ignore write errors on aborted client sockets.
			});

			const host = (req.headers.host ?? "").toLowerCase();
			if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
				res.writeHead(403, { "Content-Length": "0" }).end();
				return;
			}

			const reqBuf = Buffer.from(req.url ?? "", "utf8");
			const expectedBuf = Buffer.from(expectedPath, "utf8");
			const pathMatches =
				reqBuf.length === expectedBuf.length && crypto.timingSafeEqual(reqBuf, expectedBuf);
			if (!pathMatches) {
				res.writeHead(404, { "Content-Length": "0" }).end();
				return;
			}

			if (req.method !== "POST") {
				res.writeHead(405, { "Content-Length": "0" }).end();
				return;
			}

			let aborted = false;
			req.on("error", () => {
				aborted = true;
				if (!res.writableEnded) {
					res.destroy();
				}
			});
			req.on("aborted", () => {
				aborted = true;
			});

			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => {
				if (!aborted) chunks.push(chunk);
			});
			req.on("end", () => {
				if (aborted || res.writableEnded) return;
				const raw = Buffer.concat(chunks).toString("utf8");
				this.handleRpc(raw, res);
			});
		});

		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});

		const addr = server.address() as AddressInfo;
		this.token = token;
		this.server = server;
		this.port = addr.port;
		this.url = `http://127.0.0.1:${this.port}${expectedPath}`;
		return this.url;
	}

	private sendJson(res: http.ServerResponse, status: number, payload?: unknown): void {
		if (res.writableEnded) return;
		if (payload === undefined) {
			res.writeHead(status, { "Content-Length": "0" }).end();
			return;
		}
		const body = Buffer.from(JSON.stringify(payload), "utf8");
		res.writeHead(status, {
			"Content-Type": "application/json",
			"Content-Length": String(body.length),
		});
		res.end(body);
	}

	private handleRpc(raw: string, res: http.ServerResponse): void {
		let msg: { id?: unknown; method?: string; params?: Record<string, any> };
		try {
			msg = JSON.parse(raw);
		} catch {
			this.sendJson(res, 400, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" },
			});
			return;
		}

		const { id, method, params } = msg;

		if (id === undefined || id === null) {
			this.sendJson(res, 202);
			return;
		}

		if (method === "server/discover") {
			this.sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
			return;
		}

		if (method === "initialize") {
			this.sendJson(res, 200, {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: { name: "pi-core-mcp-bridge", version: "0.2.2" },
				},
			});
			return;
		}

		if (method === "ping") {
			this.sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
			return;
		}

		if (method === "tools/list") {
			const mcpTools = this.tools.map((t) => {
				const schema = (t.parameters ?? {}) as Record<string, unknown>;
				return {
					name: t.name,
					description: t.description ?? `Pi core tool: ${t.name}`,
					inputSchema: {
						...schema,
						type: schema.type ?? "object",
						properties: (schema.properties as Record<string, unknown>) ?? {},
					},
				};
			});
			this.sendJson(res, 200, {
				jsonrpc: "2.0",
				id,
				result: { tools: mcpTools },
			});
			return;
		}

		if (method === "tools/call") {
			const toolName = String(params?.name ?? "");
			const toolArgs =
				params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
					? (params.arguments as ToolCall["arguments"])
					: {};
			const callId = `mcp_call_${++this.callSeq}`;

			const suspended: SuspendedMcpCall = {
				callId,
				name: toolName,
				arguments: toolArgs,
				resolveHttp: (result) => {
					this.sendJson(res, 200, {
						jsonrpc: "2.0",
						id,
						result: {
							content: result.content,
							isError: result.isError,
						},
					});
				},
			};

			this.queuedCalls.push(suspended);
			this.maybeFlushToolBatch();
			return;
		}

		this.sendJson(res, 200, {
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Unsupported MCP method: ${String(method)}` },
		});
	}

	setExpectedToolBatchSize(count: number): void {
		this.expectedBatchSize = count > 0 ? count : null;
		this.maybeFlushToolBatch();
	}

	private maybeFlushToolBatch(): void {
		if (this.queuedCalls.length === 0) return;

		if (this.expectedBatchSize !== null && this.queuedCalls.length >= this.expectedBatchSize) {
			if (this.coalesceTimer) {
				clearTimeout(this.coalesceTimer);
				this.coalesceTimer = null;
			}
			this.flushQueuedCalls();
			return;
		}

		if (this.coalesceMs <= 0) {
			if (this.coalesceTimer) {
				clearTimeout(this.coalesceTimer);
				this.coalesceTimer = null;
			}
			this.flushQueuedCalls();
			return;
		}

		if (!this.coalesceTimer) {
			this.coalesceTimer = setTimeout(() => {
				this.coalesceTimer = null;
				this.flushQueuedCalls();
			}, this.coalesceMs);
		}
	}

	private flushQueuedCalls(): void {
		if (this.queuedCalls.length === 0) return;
		const batch = this.queuedCalls.splice(0, this.queuedCalls.length);
		this.expectedBatchSize = null;
		this.deliverOutcome({ kind: "tool_calls", calls: batch });
	}

	deliverOutcome(outcome: StepOutcome): void {
		if (outcome.kind === "turn_done" && this.queuedCalls.length > 0) {
			if (this.coalesceTimer) {
				clearTimeout(this.coalesceTimer);
				this.coalesceTimer = null;
			}
			this.flushQueuedCalls();
		} else if (outcome.kind === "error") {
			if (this.coalesceTimer) {
				clearTimeout(this.coalesceTimer);
				this.coalesceTimer = null;
			}
			this.expectedBatchSize = null;
			const pending = this.queuedCalls.splice(0, this.queuedCalls.length);
			for (const call of pending) {
				call.resolveHttp({
					content: [{ type: "text", text: outcome.message }],
					isError: true,
				});
			}
		}
		if (this.stepWaiter) {
			const waiter = this.stepWaiter;
			this.stepWaiter = null;
			waiter(outcome);
		} else {
			this.outcomeQueue.push(outcome);
		}
	}

	waitForNextStep(signal?: AbortSignal): Promise<StepOutcome> {
		if (this.outcomeQueue.length > 0) {
			return Promise.resolve(this.outcomeQueue.shift()!);
		}
		return new Promise<StepOutcome>((resolve) => {
			const onAbort = () => {
				if (this.stepWaiter === finish) {
					this.stepWaiter = null;
				}
				resolve({ kind: "error", message: "Request was aborted" });
			};
			const finish = (outcome: StepOutcome) => {
				signal?.removeEventListener("abort", onAbort);
				resolve(outcome);
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			this.stepWaiter = finish;
		});
	}

	abortQueuedCalls(reason = "Aborted by Pi Core Harness"): void {
		if (this.coalesceTimer) {
			clearTimeout(this.coalesceTimer);
			this.coalesceTimer = null;
		}
		this.expectedBatchSize = null;
		this.outcomeQueue = [];
		const pending = this.queuedCalls.splice(0, this.queuedCalls.length);
		for (const call of pending) {
			call.resolveHttp({
				content: [{ type: "text", text: reason }],
				isError: true,
			});
		}
		if (this.stepWaiter) {
			const waiter = this.stepWaiter;
			this.stepWaiter = null;
			waiter({ kind: "error", message: reason });
		}
	}

	async close(): Promise<void> {
		this.abortQueuedCalls("Bridge shutting down");
		if (!this.server) return;
		const srv = this.server;
		this.server = null;
		await new Promise<void>((resolve) => {
			srv.close(() => resolve());
			srv.closeIdleConnections?.();
			srv.closeAllConnections?.();
		});
	}
}
