import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const MOCK_PI_AI_URL = "pi-test-mock://@earendil-works/pi-ai";
const MOCK_PI_AI_SOURCE = `
export function createAssistantMessageEventStream() {
	const queue = [];
	const waiters = [];
	let ended = false;
	return {
		push(evt) {
			if (waiters.length > 0) {
				waiters.shift()({ value: evt, done: false });
			} else {
				queue.push(evt);
			}
		},
		end() {
			ended = true;
			while (waiters.length > 0) {
				waiters.shift()({ value: undefined, done: true });
			}
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (queue.length > 0) {
						return Promise.resolve({ value: queue.shift(), done: false });
					}
					if (ended) {
						return Promise.resolve({ value: undefined, done: true });
					}
					return new Promise((resolve) => waiters.push(resolve));
				},
			};
		},
	};
}

export function collapseSystemMessages(context) {
	return { messages: Array.isArray(context?.messages) ? context.messages : [] };
}

export function getCurrentSystemPrompt(messages) {
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role === "system" && typeof m.content === "string") return m.content;
	}
	return "";
}

export function getCurrentTools(messages) {
	if (!Array.isArray(messages)) return [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (Array.isArray(m?.tools)) return m.tools;
	}
	return [];
}

export function calculateCost() {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}
`;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-ai") {
			return { url: MOCK_PI_AI_URL, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === MOCK_PI_AI_URL) {
			return { format: "module", source: MOCK_PI_AI_SOURCE, shortCircuit: true };
		}
		return nextLoad(url, context);
	},
});

const { ClaudeSubDriver, filterClaudeCoreTools, resolveClaudeEffort } = await import(
	"../src/claude-driver.ts"
);
const { AgySubDriver, decideAcpPermission, filterAgyCoreTools, resolveAgyModelId } = await import(
	"../src/agy-acp-driver.ts"
);
const { default: registerExtension, findOnPath } = await import("../src/index.ts");

async function collectStreamEvents(stream: AsyncIterable<any>): Promise<any[]> {
	const events: any[] = [];
	for await (const evt of stream) {
		events.push(evt);
	}
	return events;
}

describe("resolveClaudeEffort", () => {
	it("passes through all five Claude effort levels", () => {
		for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
			assert.equal(resolveClaudeEffort(level), level);
		}
	});

	it("maps minimal to low and defaults unknown or undefined to high", () => {
		assert.equal(resolveClaudeEffort("minimal"), "low");
		assert.equal(resolveClaudeEffort(undefined), "high");
		assert.equal(resolveClaudeEffort("unknown"), "high");
	});

	it("clamps to discovered thinkingLevelMap tiers when provided", () => {
		const threeTier = {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		} as const;
		assert.equal(resolveClaudeEffort("minimal", threeTier), "low");
		assert.equal(resolveClaudeEffort("medium", threeTier), "medium");
		assert.equal(resolveClaudeEffort("max", threeTier), "high");
		assert.equal(resolveClaudeEffort(undefined, threeTier), "high");
	});
});

describe("resolveAgyModelId", () => {
	const threeTier = {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: null,
		max: null,
	} as const;
	const fourTier = {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: null,
	} as const;

	it("maps 3-tier models dynamically via thinkingLevelMap", () => {
		assert.equal(resolveAgyModelId("gemini-4-carbon", "minimal", threeTier), "gemini-4-carbon-low");
		assert.equal(resolveAgyModelId("gemini-4-carbon", "low", threeTier), "gemini-4-carbon-low");
		assert.equal(resolveAgyModelId("gemini-4-carbon", "medium", threeTier), "gemini-4-carbon-medium");
		assert.equal(resolveAgyModelId("gemini-4-carbon", undefined, threeTier), "gemini-4-carbon-medium");
		assert.equal(resolveAgyModelId("gemini-4-carbon", "high", threeTier), "gemini-4-carbon-high");
		assert.equal(resolveAgyModelId("gemini-4-carbon", "xhigh", threeTier), "gemini-4-carbon-high");
		assert.equal(resolveAgyModelId("gemini-4-carbon", "max", threeTier), "gemini-4-carbon-high");
	});

	it("maps 4-tier models dynamically via thinkingLevelMap", () => {
		for (const model of ["gemini-4-neon", "gemini-4-hydrogen", "gemini-helium"]) {
			assert.equal(resolveAgyModelId(model, "minimal", fourTier), `${model}-low`);
			assert.equal(resolveAgyModelId(model, "low", fourTier), `${model}-low`);
			assert.equal(resolveAgyModelId(model, "medium", fourTier), `${model}-medium`);
			assert.equal(resolveAgyModelId(model, "high", fourTier), `${model}-high`);
			assert.equal(resolveAgyModelId(model, undefined, fourTier), `${model}-high`);
			assert.equal(resolveAgyModelId(model, "xhigh", fourTier), `${model}-xhigh`);
			assert.equal(resolveAgyModelId(model, "max", fourTier), `${model}-xhigh`);
		}
	});

	it("leaves models without a thinkingLevelMap untouched", () => {
		assert.equal(resolveAgyModelId("gemini-pro-orchestrator", "high"), "gemini-pro-orchestrator");
		assert.equal(resolveAgyModelId("claude-opus-5-5", "high"), "claude-opus-5-5");
		assert.equal(resolveAgyModelId("custom-model", "high"), "custom-model");
	});
});

describe("findOnPath", () => {
	it("rejects directories and non-executable files, and accepts executable files", () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-find-on-path-test-"));
		const dir1 = path.join(tmpRoot, "bin1");
		const dir2 = path.join(tmpRoot, "bin2");
		fs.mkdirSync(dir1);
		fs.mkdirSync(dir2);

		// Directory with the binary name
		fs.mkdirSync(path.join(dir1, "dir-tool"));
		// Non-executable regular file
		const noExec = path.join(dir1, "noexec-tool");
		fs.writeFileSync(noExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
		// Executable regular file
		const execTool = path.join(dir1, "exec-tool");
		fs.writeFileSync(execTool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		// Shadowed: non-executable in dir1, executable in dir2
		fs.writeFileSync(path.join(dir1, "shadow-tool"), "#!/bin/sh\n", { mode: 0o644 });
		const shadowExec = path.join(dir2, "shadow-tool");
		fs.writeFileSync(shadowExec, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

		const prevPath = process.env.PATH;
		try {
			process.env.PATH = `${dir1}${path.delimiter}${dir2}`;
			assert.equal(findOnPath("dir-tool"), null);
			assert.equal(findOnPath("noexec-tool"), null);
			assert.equal(findOnPath("exec-tool"), execTool);
			assert.equal(findOnPath("shadow-tool"), shadowExec);
			assert.equal(findOnPath("missing-tool"), null);
		} finally {
			process.env.PATH = prevPath;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});

describe("decideAcpPermission", () => {
	const standardOptions = [
		{ optionId: "allow_once", kind: "allow_once" },
		{ optionId: "reject_once", kind: "reject_once" },
	];

	it("allows call_mcp_tool with ServerName core and built-in search_web", () => {
		const coreRes = decideAcpPermission({
			toolCall: {
				name: "call_mcp_tool",
				args: { ServerName: "core", ToolName: "bash", Arguments: {} },
			},
			options: standardOptions,
		});
		assert.deepEqual(coreRes, { outcome: "selected", optionId: "allow_once" });

		const searchRes = decideAcpPermission({
			toolCall: {
				name: "search_web",
				args: { query: "DeepSeek API pricing" },
			},
			options: standardOptions,
		});
		assert.deepEqual(searchRes, { outcome: "selected", optionId: "allow_once" });
	});

	it("rejects call_mcp_tool for non-core servers and forbidden workspace tools", () => {
		for (const toolCall of [
			{ name: "call_mcp_tool", args: { ServerName: "other" } },
			{ name: "run_command", args: { CommandLine: "ls" } },
			{ name: "edit_file", args: { Path: "/tmp/a.ts" } },
			{ name: "write_file", args: { Path: "/tmp/a.ts" } },
		]) {
			const res = decideAcpPermission({ toolCall, options: standardOptions });
			assert.deepEqual(res, { outcome: "selected", optionId: "reject_once" });
		}
	});

	it("returns cancelled instead of falling back to the last option when only allow options exist", () => {
		const allowOnlyOptions = [
			{ optionId: "allow_once", kind: "allow_once" },
			{ optionId: "allow_always", kind: "allow_always" },
		];
		const res = decideAcpPermission({
			toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } },
			options: allowOnlyOptions,
		});
		assert.deepEqual(res, { outcome: "cancelled" });
	});

	it("permits read_file only for validated /mcp/core/*.json schema files", () => {
		assert.deepEqual(
			decideAcpPermission({
				toolCall: {
					name: "read_file",
					args: { Path: "/home/user/.gemini/mcp/core/bash.json" },
				},
				options: standardOptions,
			}),
			{ outcome: "selected", optionId: "allow_once" },
		);

		assert.deepEqual(
			decideAcpPermission({
				toolCall: {
					name: "read_file",
					args: { path: "/tmp/sandbox/mcp/core/read.json" },
				},
				options: standardOptions,
			}),
			{ outcome: "selected", optionId: "allow_once" },
		);

		const disallowedPaths = [
			"/home/user/.gemini/mcp/core/../../etc/passwd.json",
			"/home/user/.gemini/mcp/core/../other/tool.json",
			"/home/user/.gemini/mcp/core/readme.txt",
			"/home/user/.gemini/mcp/core/.json",
			"/home/user/.gemini/mcp/core/nested/tool.json",
			"/home/user/project/package.json",
			"mcp/core/bash.json",
			"",
		];
		for (const p of disallowedPaths) {
			assert.deepEqual(
				decideAcpPermission({
					toolCall: { name: "read_file", args: { Path: p } },
					options: standardOptions,
				}),
				{ outcome: "selected", optionId: "reject_once" },
				`Expected read_file(${JSON.stringify(p)}) to be rejected`,
			);
		}
	});
});

describe("driver error handling and disposeSync", () => {
	it("ClaudeSubDriver emits a stream error cleanly for a nonexistent binary", async () => {
		const prevEnv = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver("/nonexistent/pi-test-claude-binary");
		try {
			const stream = driver.streamSimple(
				{ id: "claude-opus-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any,
				{ messages: [{ role: "user", content: "hello" }] } as any,
			);
			const events = await collectStreamEvents(stream);
			const errorEvt = events.find((e) => e.type === "error");
			assert.ok(errorEvt, "expected an error event on the stream");
			assert.equal(errorEvt.reason, "error");
			assert.match(errorEvt.error.errorMessage, /ENOENT|process error|stdin error/i);
		} finally {
			await driver.dispose();
			if (prevEnv !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevEnv;
		}
	});

	it("AgySubDriver emits a stream error cleanly for a nonexistent binary", async () => {
		const prevEnv = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver("/nonexistent/pi-test-agy-binary");
		try {
			const stream = driver.streamSimple(
				{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
				{ messages: [{ role: "user", content: "hello" }] } as any,
			);
			const events = await collectStreamEvents(stream);
			const errorEvt = events.find((e) => e.type === "error");
			assert.ok(errorEvt, "expected an error event on the stream");
			assert.equal(errorEvt.reason, "error");
			assert.match(errorEvt.error.errorMessage, /ENOENT|process error|stdin error/i);
		} finally {
			await driver.dispose();
			if (prevEnv !== undefined) process.env.PI_AGY_SUB_BIN = prevEnv;
		}
	});

	it("AgySubDriver.disposeSync removes sandboxDir synchronously", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-dispose-sync-test-"));
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}\nsetInterval(() => {}, 60000);\n`,
			{ mode: 0o755 },
		);

		const prevEnv = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const stream = driver.streamSimple(
				{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
				{ messages: [{ role: "user", content: "hello" }] } as any,
			);

			const session = (driver as any).session;
			const deadline = Date.now() + 3000;
			while (!session.sandboxDir && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}

			const sandboxDir: string | null = session.sandboxDir;
			assert.ok(sandboxDir && fs.existsSync(sandboxDir), "expected sandboxDir to exist before disposeSync");

			driver.disposeSync();
			assert.equal(fs.existsSync(sandboxDir), false, "expected sandboxDir to be removed synchronously");

			const events = await collectStreamEvents(stream);
			assert.ok(
				events.some((e) => e.type === "error"),
				"expected stream to finish with error after disposeSync",
			);
		} finally {
			await driver.dispose();
			if (prevEnv !== undefined) process.env.PI_AGY_SUB_BIN = prevEnv;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("resetProcess resolves suspendedCalls and clears pendingRpcs before clearing state", async () => {
		const claudeDriver = new ClaudeSubDriver("/nonexistent/claude");
		const agyDriver = new AgySubDriver("/nonexistent/agy");
		try {
			const claudeResolved: any[] = [];
			(claudeDriver as any).session.suspendedCalls.push({
				callId: "c1",
				name: "read",
				arguments: {},
				resolveHttp: (r: any) => claudeResolved.push(r),
			});
			await (claudeDriver as any).session.resetProcess();
			assert.equal((claudeDriver as any).session.suspendedCalls.length, 0);
			assert.deepEqual(claudeResolved, [
				{ content: [{ type: "text", text: "Session reset" }], isError: true },
			]);

			const agyResolved: any[] = [];
			(agyDriver as any).session.suspendedCalls.push({
				callId: "a1",
				name: "bash",
				arguments: {},
				resolveHttp: (r: any) => agyResolved.push(r),
			});
			let rpcErr: Error | null = null;
			(agyDriver as any).session.pendingRpcs.set(99, {
				resolve: () => {},
				reject: (e: Error) => {
					rpcErr = e;
				},
			});
			await (agyDriver as any).session.resetProcess();
			assert.equal((agyDriver as any).session.suspendedCalls.length, 0);
			assert.equal((agyDriver as any).session.pendingRpcs.size, 0);
			assert.deepEqual(agyResolved, [
				{ content: [{ type: "text", text: "Session reset" }], isError: true },
			]);
			assert.ok(rpcErr && /reset/i.test((rpcErr as Error).message));
		} finally {
			await claudeDriver.dispose();
			await agyDriver.dispose();
		}
	});

	it("index.ts removes exit listener on session_shutdown and does not register tool_result clipper", async () => {
		const prevAgy = process.env.PI_AGY_SUB_BIN;
		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		process.env.PI_AGY_SUB_BIN = "/nonexistent/agy";
		process.env.PI_CLAUDE_SUB_BIN = "/nonexistent/claude";

		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const mockPi = {
			registerProvider() {},
			on(event: string, fn: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
		};

		const beforeExitListeners = process.listenerCount("exit");
		try {
			await registerExtension(mockPi as any);
			assert.equal(handlers.has("tool_result"), false, "tool_result clipper must be removed");
			assert.equal(process.listenerCount("exit"), beforeExitListeners + 1);

			const shutdownHandlers = handlers.get("session_shutdown") ?? [];
			assert.equal(shutdownHandlers.length, 1);
			await shutdownHandlers[0]!();

			assert.equal(process.listenerCount("exit"), beforeExitListeners);
		} finally {
			if (prevAgy === undefined) delete process.env.PI_AGY_SUB_BIN;
			else process.env.PI_AGY_SUB_BIN = prevAgy;
			if (prevClaude === undefined) delete process.env.PI_CLAUDE_SUB_BIN;
			else process.env.PI_CLAUDE_SUB_BIN = prevClaude;
		}
	});
});

describe("P1/P2 audit regression tests", () => {
	it("dispose() and disposeSync() wake waitForNextStep instead of deadlocking streamSimple", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dispose-wait-test-"));
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`setInterval(() => {}, 60000);\n`,
			{ mode: 0o755 },
		);
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	}
	// Intentionally hang on session/prompt so driver enters waitForNextStep()
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;

		const claudeDriver = new ClaudeSubDriver(fakeClaude);
		const agyDriver = new AgySubDriver(fakeAgy);
		try {
			// ClaudeSubDriver: enter waitForNextStep, then call dispose()
			const claudeStream = claudeDriver.streamSimple(
				{ id: "claude-opus-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any,
				{ messages: [{ role: "user", content: "hang" }] } as any,
			);
			const deadline1 = Date.now() + 3000;
			while (!(claudeDriver as any).session.bridge.stepWaiter && Date.now() < deadline1) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok((claudeDriver as any).session.bridge.stepWaiter, "expected claude driver to be awaiting stepWaiter");
			await claudeDriver.dispose();
			const claudeEvents = await collectStreamEvents(claudeStream);
			assert.ok(claudeEvents.some((e) => e.type === "error"), "expected claude stream to terminate with error");

			// AgySubDriver: enter waitForNextStep after handshake, then call disposeSync()
			const agyStream = agyDriver.streamSimple(
				{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
				{ messages: [{ role: "user", content: "hang" }] } as any,
			);
			const deadline2 = Date.now() + 3000;
			while (!(agyDriver as any).session.bridge.stepWaiter && Date.now() < deadline2) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok((agyDriver as any).session.bridge.stepWaiter, "expected agy driver to be awaiting stepWaiter");
			agyDriver.disposeSync();
			const agyEvents = await collectStreamEvents(agyStream);
			assert.ok(agyEvents.some((e) => e.type === "error"), "expected agy stream to terminate with error");
		} finally {
			await claudeDriver.dispose();
			await agyDriver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("clears stale bufferedDeltas before attaching emitter on the next turn", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stale-deltas-test-"));
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
	console.log(JSON.stringify({ type: "result", result: "fresh-reply", stop_reason: "end_turn" }));
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const claudeDriver = new ClaudeSubDriver(fakeClaude);
		try {
			// Turn 1: establish warm process
			const firstEvents = await collectStreamEvents(
				claudeDriver.streamSimple(
					{ id: "claude-opus-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any,
					{ messages: [{ role: "user", content: "turn 1" }] } as any,
				),
			);
			const firstDone = firstEvents.find((e) => e.type === "done");
			assert.ok(firstDone);

			// Inject stale buffered deltas while deltaSink is detached between turns
			(claudeDriver as any).session.bufferedDeltas.push(
				{ kind: "thinking", delta: "STALE_THINKING" },
				{ kind: "text", delta: "STALE_TEXT" },
			);

			// Turn 2: stale deltas must not leak into Turn 2's emitter
			const secondEvents = await collectStreamEvents(
				claudeDriver.streamSimple(
					{ id: "claude-opus-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any,
					{
						messages: [
							{ role: "user", content: "turn 1" },
							firstDone.message,
							{ role: "user", content: "turn 2" },
						],
					} as any,
				),
			);
			const allDeltas = secondEvents
				.filter((e) => e.type === "text_delta" || e.type === "thinking_delta")
				.map((e) => e.delta)
				.join("");
			assert.equal(allDeltas.includes("STALE_THINKING"), false);
			assert.equal(allDeltas.includes("STALE_TEXT"), false);
			assert.ok(allDeltas.includes("fresh-reply"));
		} finally {
			await claudeDriver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("preserves warm-session sync across message_end formatting while resetting on real transcript edits", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-msg-end-sync-test-"));
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
	console.log(JSON.stringify({ type: "result", result: "中文,reply", stop_reason: "end_turn" }));
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver(fakeClaude);
		try {
			const model = {
				id: "claude-opus-5-5",
				api: "claude-code-stream-json",
				provider: "claude-code",
			} as any;

			// Turn 1
			const turn1Events = await collectStreamEvents(
				driver.streamSimple(model, { messages: [{ role: "user", content: "你好" }] } as any),
			);
			const turn1Done = turn1Events.find((e) => e.type === "done");
			assert.ok(turn1Done);
			const pidAfterTurn1 = (driver as any).session.proc?.pid;
			assert.ok(pidAfterTurn1);

			// Simulate an extension formatting the finalized assistant message in place on message_end
			const formattedTurn1Msg = {
				...turn1Done.message,
				content: [{ type: "text", text: "中文，reply" }],
			};
			driver.syncFinalizedAssistantMessage(formattedTurn1Msg);

			// Turn 2 with formatted message: warm subprocess PID must be preserved
			const turn2Events = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [
						{ role: "user", content: "你好" },
						formattedTurn1Msg,
						{ role: "user", content: "继续" },
					],
				} as any),
			);
			const turn2Done = turn2Events.find((e) => e.type === "done");
			assert.ok(turn2Done);
			assert.equal((driver as any).session.proc?.pid, pidAfterTurn1, "warm subprocess should stay synced");

			// Turn 3 with an edited earlier user message: must detect prefix mismatch and respawn
			await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [
						{ role: "user", content: "你好 (edited)" },
						formattedTurn1Msg,
						{ role: "user", content: "继续" },
						turn2Done.message,
						{ role: "user", content: "第三轮" },
					],
				} as any),
			);
			const pidAfterEdit = (driver as any).session.proc?.pid;
			assert.ok(pidAfterEdit && pidAfterEdit !== pidAfterTurn1, "earlier edit must trigger resetProcess");

			// Turn 4 with truncated history (rewind): must detect length mismatch and respawn
			await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [{ role: "user", content: "rewind" }],
				} as any),
			);
			const pidAfterRewind = (driver as any).session.proc?.pid;
			assert.ok(pidAfterRewind && pidAfterRewind !== pidAfterEdit, "history truncation must trigger resetProcess");
		} finally {
			await driver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("deduplicates multi-block assistant events and accumulates tool_use batch size in ClaudeWarmSession", async () => {
		const driver = new ClaudeSubDriver("/nonexistent/claude");
		try {
			const session = (driver as any).session;
			const thinking: string[] = [];
			const text: string[] = [];
			session.attachDeltaSink({
				onThinkingDelta: (d: string) => thinking.push(d),
				onTextDelta: (d: string) => text.push(d),
			});

			// Stream thinking_delta + text_delta followed by separate per-block assistant frames
			session.handleStdoutLine(
				JSON.stringify({
					type: "stream_event",
					event: { type: "message_start", message: { id: "msg_1" } },
				}),
			);
			session.handleStdoutLine(
				JSON.stringify({
					type: "stream_event",
					event: {
						type: "content_block_delta",
						delta: { type: "thinking_delta", thinking: "plan" },
					},
				}),
			);
			session.handleStdoutLine(
				JSON.stringify({
					type: "stream_event",
					event: {
						type: "content_block_delta",
						delta: { type: "text_delta", text: "answer" },
					},
				}),
			);
			session.handleStdoutLine(
				JSON.stringify({
					type: "assistant",
					message: { id: "msg_1", content: [{ type: "thinking", thinking: "plan" }] },
				}),
			);
			session.handleStdoutLine(
				JSON.stringify({
					type: "assistant",
					message: { id: "msg_1", content: [{ type: "text", text: "answer" }] },
				}),
			);

			assert.deepEqual(thinking, ["plan"]);
			assert.deepEqual(text, ["answer"]);

			// New assistant message ID arriving without a preceding stream_event message_start
			// must reset partial flags so its thinking/text blocks are not dropped
			session.handleStdoutLine(
				JSON.stringify({
					type: "assistant",
					message: {
						id: "msg_2",
						content: [
							{ type: "thinking", thinking: "plan2" },
							{ type: "text", text: "answer2" },
						],
					},
				}),
			);
			assert.deepEqual(thinking, ["plan", "plan2"]);
			assert.deepEqual(text, ["answer", "answer2"]);

			// Native Claude web tools must not pollute expectedBatchSize for core MCP calls
			session.handleStdoutLine(
				JSON.stringify({
					type: "assistant",
					message: {
						id: "msg_2",
						stop_reason: "tool_use",
						content: [
							{ type: "tool_use", id: "native_1", name: "WebSearch" },
							{ type: "tool_use", id: "native_2", name: "WebFetch" },
						],
					},
				}),
			);
			assert.equal(session.bridge.expectedBatchSize, null);

			// Multi-block core MCP tool_use across separate assistant frames for the same message.id
			// (mixed with a native WebSearch block that must be ignored)
			session.handleStdoutLine(
				JSON.stringify({
					type: "assistant",
					message: {
						id: "msg_3",
						stop_reason: null,
						content: [
							{ type: "tool_use", id: "native_3", name: "WebSearch" },
							{ type: "tool_use", id: "tool_1", name: "mcp__core__read" },
						],
					},
				}),
			);
			assert.equal(session.bridge.expectedBatchSize, null);

			session.handleStdoutLine(
				JSON.stringify({
					type: "assistant",
					message: {
						id: "msg_3",
						stop_reason: "tool_use",
						content: [{ type: "tool_use", id: "tool_2", name: "mcp__core__bash" }],
					},
				}),
			);
			assert.equal(session.bridge.expectedBatchSize, 2);
		} finally {
			await driver.dispose();
		}
	});

	it("catches sendRaw errors in handleIncomingAcpRequest instead of throwing synchronously", async () => {
		const driver = new AgySubDriver("/nonexistent/agy");
		try {
			const session = (driver as any).session;
			session.proc = { stdin: { writable: false, write() {} } };

			assert.doesNotThrow(() => {
				session.handleStdoutLine(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 7,
						method: "session/request_permission",
						params: {
							toolCall: { name: "call_mcp_tool", args: { ServerName: "core" } },
							options: [{ optionId: "allow_once", kind: "allow_once" }],
						},
					}),
				);
			});

			const outcome = await session.bridge.waitForNextStep();
			assert.equal(outcome.kind, "error");
			assert.match(outcome.message, /stdin is not writable/i);
		} finally {
			await driver.dispose();
		}
	});

	it("honors pre-aborted and mid-handshake abort signals without hanging or spawning", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-abort-handshake-test-"));
		const spawnMarker = path.join(tmpRoot, "spawned");
		const hangingAgy = path.join(tmpRoot, "hanging-agy");
		fs.writeFileSync(
			hangingAgy,
			`#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(spawnMarker)}, "1");
setInterval(() => {}, 60000);
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;

		const agyDriver = new AgySubDriver(hangingAgy);
		const claudeDriver = new ClaudeSubDriver(hangingAgy);
		try {
			// Pre-aborted AgySubDriver: must terminate with aborted and never spawn
			const preAborted = new AbortController();
			preAborted.abort();
			const preAgyEvents = await collectStreamEvents(
				agyDriver.streamSimple(
					{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
					{ messages: [{ role: "user", content: "hi" }] } as any,
					{ signal: preAborted.signal } as any,
				),
			);
			const preAgyErr = preAgyEvents.find((e) => e.type === "error");
			assert.ok(preAgyErr);
			assert.equal(preAgyErr.reason, "aborted");
			assert.equal(fs.existsSync(spawnMarker), false, "pre-aborted agy must not spawn");

			// Pre-aborted ClaudeSubDriver: must terminate with aborted and never spawn
			const preClaudeEvents = await collectStreamEvents(
				claudeDriver.streamSimple(
					{ id: "claude-opus-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any,
					{ messages: [{ role: "user", content: "hi" }] } as any,
					{ signal: preAborted.signal } as any,
				),
			);
			const preClaudeErr = preClaudeEvents.find((e) => e.type === "error");
			assert.ok(preClaudeErr);
			assert.equal(preClaudeErr.reason, "aborted");
			assert.equal(fs.existsSync(spawnMarker), false, "pre-aborted claude must not spawn");

			// Mid-handshake abort on hanging fake agy
			const midController = new AbortController();
			const startedAt = Date.now();
			const stream = agyDriver.streamSimple(
				{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
				{ messages: [{ role: "user", content: "hi" }] } as any,
				{ signal: midController.signal } as any,
			);
			const deadline = Date.now() + 3000;
			while ((agyDriver as any).session.pendingRpcs.size === 0 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok((agyDriver as any).session.pendingRpcs.size > 0, "expected initialize RPC in flight");
			midController.abort();
			const midEvents = await collectStreamEvents(stream);
			const elapsedMs = Date.now() - startedAt;
			assert.ok(elapsedMs < 3000, `Expected prompt abort, took ${elapsedMs}ms`);
			const midErr = midEvents.find((e) => e.type === "error");
			assert.ok(midErr);
			assert.equal(midErr.reason, "aborted");
		} finally {
			await agyDriver.dispose();
			await claudeDriver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("AgySubDriver does not double-count thoughtTokens inside outputTokens", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-usage-test-"));
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-usage" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				stopReason: "end_turn",
				usage: {
					inputTokens: 9800,
					outputTokens: 870,
					thoughtTokens: 740,
					cachedReadTokens: 1200,
					cachedWriteTokens: 0,
					totalTokens: 10670,
				},
			},
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const events = await collectStreamEvents(
				driver.streamSimple(
					{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
					{ messages: [{ role: "user", content: "hi" }] } as any,
				),
			);
			const doneEvt = events.find((e) => e.type === "done");
			assert.ok(doneEvt, "expected done event");
			assert.equal(doneEvt.message.usage.input, 9800);
			assert.equal(doneEvt.message.usage.output, 870);
			assert.equal(doneEvt.message.usage.cacheRead, 1200);
			assert.equal(doneEvt.message.usage.totalTokens, 11870);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("AgySubDriver uses usage_update.used instead of turn-cumulative session/prompt usage on multi-step turns", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-usage-update-test-"));
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-usage-upd" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		turn += 1;
		if (turn === 1) {
			// Multi-step turn: usage_update progresses per step, while final result.usage is cumulative.
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "usage_update", used: 0, size: 1048576 } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "usage_update", used: 10046, size: 1048576 } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "usage_update", used: 10193, size: 1048576 } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "multi" } } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					stopReason: "end_turn",
					usage: {
						inputTokens: 14439,
						outputTokens: 228,
						cachedReadTokens: 15713,
						cachedWriteTokens: 0,
						thoughtTokens: 140,
						totalTokens: 30380,
					},
				},
			}));
		} else {
			// Single-step turn: promptTotal === usage_update.used, so detailed breakdown is preserved.
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "usage_update", used: 11870, size: 1048576 } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "single" } } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					stopReason: "end_turn",
					usage: {
						inputTokens: 9800,
						outputTokens: 870,
						cachedReadTokens: 1200,
						cachedWriteTokens: 0,
						totalTokens: 11870,
					},
				},
			}));
		}
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const model = { id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any;
			const firstEvents = await collectStreamEvents(
				driver.streamSimple(model, { messages: [{ role: "user", content: "turn 1" }] } as any),
			);
			const firstDone = firstEvents.find((e) => e.type === "done");
			assert.ok(firstDone, "expected first done event");
			assert.equal(firstDone.message.usage.input, 10193);
			assert.equal(firstDone.message.usage.output, 0);
			assert.equal(firstDone.message.usage.cacheRead, 0);
			assert.equal(firstDone.message.usage.totalTokens, 10193);

			const secondEvents = await collectStreamEvents(
				driver.streamSimple(
					model,
					{
						messages: [
							{ role: "user", content: "turn 1" },
							firstDone.message,
							{ role: "user", content: "turn 2" },
						],
					} as any,
				),
			);
			const secondDone = secondEvents.find((e) => e.type === "done");
			assert.ok(secondDone, "expected second done event");
			assert.equal(secondDone.message.usage.input, 9800);
			assert.equal(secondDone.message.usage.output, 870);
			assert.equal(secondDone.message.usage.cacheRead, 1200);
			assert.equal(secondDone.message.usage.totalTokens, 11870);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("AgySubDriver sanitizes non-finite session/prompt usage fields and falls back to usage_update.used", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-nan-usage-test-"));
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-nan" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "usage_update", used: 8420, size: 1048576 } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				stopReason: "end_turn",
				usage: {
					inputTokens: "not-a-number",
					outputTokens: -5,
					cachedReadTokens: null,
					cachedWriteTokens: "NaN",
				},
			},
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const events = await collectStreamEvents(
				driver.streamSimple(
					{ id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any,
					{ messages: [{ role: "user", content: "hi" }] } as any,
				),
			);
			const doneEvt = events.find((e) => e.type === "done");
			assert.ok(doneEvt, "expected done event");
			assert.equal(doneEvt.message.usage.input, 8420);
			assert.equal(doneEvt.message.usage.output, 0);
			assert.equal(doneEvt.message.usage.cacheRead, 0);
			assert.equal(doneEvt.message.usage.cacheWrite, 0);
			assert.equal(doneEvt.message.usage.totalTokens, 8420);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("ClaudeSubDriver prefers latest assistant step usage over turn-cumulative result.usage", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-usage-test-"));
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
rl.on("line", () => {
	turn += 1;
	if (turn === 1) {
		// Step 1 assistant usage
		console.log(JSON.stringify({
			type: "assistant",
			message: {
				id: "msg_1",
				stop_reason: "tool_use",
				usage: {
					input_tokens: 1000,
					output_tokens: 200,
					cache_read_input_tokens: 15000,
					cache_creation_input_tokens: 500,
				},
				content: [{ type: "text", text: "step1" }],
			},
		}));
		// Step 2 final assistant usage (single-step context occupancy)
		console.log(JSON.stringify({
			type: "assistant",
			message: {
				id: "msg_2",
				stop_reason: "end_turn",
				usage: {
					input_tokens: 1200,
					output_tokens: 300,
					cache_read_input_tokens: 16500,
					cache_creation_input_tokens: 0,
				},
				content: [{ type: "text", text: "done" }],
			},
		}));
		// Subagent/internal tool assistant frame (must not overwrite top-level usage)
		console.log(JSON.stringify({
			type: "assistant",
			parent_tool_use_id: "toolu_webfetch_1",
			message: {
				id: "msg_sub_1",
				stop_reason: "end_turn",
				usage: {
					input_tokens: 50,
					output_tokens: 10,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
				content: [{ type: "text", text: "subagent summary" }],
			},
		}));
		// Cumulative result.usage across both steps
		console.log(JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: "end_turn",
			result: "done",
			usage: {
				input_tokens: 2200,
				output_tokens: 500,
				cache_read_input_tokens: 31500,
				cache_creation_input_tokens: 500,
			},
		}));
	} else {
		// No assistant usage emitted -> falls back to result.usage
		console.log(JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: "end_turn",
			result: "fallback",
			usage: {
				input_tokens: 400,
				output_tokens: 50,
				cache_read_input_tokens: 800,
				cache_creation_input_tokens: 100,
			},
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver(fakeClaude);
		try {
			const model = {
				id: "claude-sonnet-4-6",
				api: "claude-code-stream-json",
				provider: "claude-code",
			} as any;
			const firstEvents = await collectStreamEvents(
				driver.streamSimple(model, { messages: [{ role: "user", content: "turn 1" }] } as any),
			);
			const firstDone = firstEvents.find((e) => e.type === "done");
			assert.ok(firstDone, "expected first done event");
			assert.equal(firstDone.message.usage.input, 1200);
			assert.equal(firstDone.message.usage.output, 300);
			assert.equal(firstDone.message.usage.cacheRead, 16500);
			assert.equal(firstDone.message.usage.cacheWrite, 0);
			assert.equal(firstDone.message.usage.totalTokens, 18000);

			const secondEvents = await collectStreamEvents(
				driver.streamSimple(
					model,
					{
						messages: [
							{ role: "user", content: "turn 1" },
							firstDone.message,
							{ role: "user", content: "turn 2" },
						],
					} as any,
				),
			);
			const secondDone = secondEvents.find((e) => e.type === "done");
			assert.ok(secondDone, "expected second done event");
			assert.equal(secondDone.message.usage.input, 400);
			assert.equal(secondDone.message.usage.output, 50);
			assert.equal(secondDone.message.usage.cacheRead, 800);
			assert.equal(secondDone.message.usage.cacheWrite, 100);
			assert.equal(secondDone.message.usage.totalTokens, 1350);
		} finally {
			await driver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("AgySubDriver reports usage_update.used once per planner step on intermediate toolUse turns without coalesce delay", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-tooluse-usage-test-"));
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
const callMcp = (id, name, args) =>
	fetch(mcpUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
	}).then((r) => r.json());

rl.on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-step-usage" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		// Step 1: one usage_update followed by two sequential MCP tool calls from the same planner step.
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "usage_update", used: 18290, size: 1048576 } },
		}));
		const r1 = await callMcp(1, "read", { path: "a.ts" });
		const r2 = await callMcp(2, "read", { path: "b.ts" });

		// Step 2: fresh usage_update before a third tool call.
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "usage_update", used: 24500, size: 1048576 } },
		}));
		const r3 = await callMcp(3, "bash", { command: "echo ok" });

		// Step 3: final response with updated usage_update and cumulative session/prompt usage.
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "usage_update", used: 31000, size: 1048576 } },
		}));
		const summary = [r1, r2, r3].map((r) => r?.result?.content?.[0]?.text || "").join("+");
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				stopReason: "end_turn",
				usage: { inputTokens: 60000, outputTokens: 1500, cachedReadTokens: 0, cachedWriteTokens: 0 },
			},
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const model = { id: "gemini-4-carbon", api: "antigravity-acp", provider: "antigravity" } as any;
			const u1 = { role: "user", content: "audit files" };

			const s1Done = (await collectStreamEvents(driver.streamSimple(model, { messages: [u1] } as any))).find(
				(e) => e.type === "done",
			);
			assert.ok(s1Done);
			assert.equal(s1Done.reason, "toolUse");
			assert.equal(s1Done.message.usage.input, 18290);
			assert.equal(s1Done.message.usage.totalTokens, 18290);
			const c1 = s1Done.message.content.find((b: any) => b.type === "toolCall");
			const tr1 = { role: "toolResult", toolCallId: c1.id, toolName: "read", content: [{ type: "text", text: "A" }], isError: false };

			// Second sequential call from the same planner step must flush promptly and must not double-count 18290.
			const step2Start = Date.now();
			const s2Done = (
				await collectStreamEvents(driver.streamSimple(model, { messages: [u1, s1Done.message, tr1] } as any))
			).find((e) => e.type === "done");
			const step2ElapsedMs = Date.now() - step2Start;
			assert.ok(s2Done);
			assert.equal(s2Done.reason, "toolUse");
			assert.ok(step2ElapsedMs < 60, `Expected immediate flush without coalesce delay, took ${step2ElapsedMs}ms`);
			assert.equal(s2Done.message.usage.input, 0);
			assert.equal(s2Done.message.usage.totalTokens, 0);
			const c2 = s2Done.message.content.find((b: any) => b.type === "toolCall");
			const tr2 = { role: "toolResult", toolCallId: c2.id, toolName: "read", content: [{ type: "text", text: "B" }], isError: false };

			// Step 2 emits fresh usage_update=24500 before call 3.
			const s3Done = (
				await collectStreamEvents(
					driver.streamSimple(model, { messages: [u1, s1Done.message, tr1, s2Done.message, tr2] } as any),
				)
			).find((e) => e.type === "done");
			assert.ok(s3Done);
			assert.equal(s3Done.reason, "toolUse");
			assert.equal(s3Done.message.usage.input, 24500);
			assert.equal(s3Done.message.usage.totalTokens, 24500);
			const c3 = s3Done.message.content.find((b: any) => b.type === "toolCall");
			const tr3 = { role: "toolResult", toolCallId: c3.id, toolName: "bash", content: [{ type: "text", text: "C" }], isError: false };

			// Final stop uses final usage_update=31000 instead of cumulative 61500.
			const s4Done = (
				await collectStreamEvents(
					driver.streamSimple(model, {
						messages: [u1, s1Done.message, tr1, s2Done.message, tr2, s3Done.message, tr3],
					} as any),
				)
			).find((e) => e.type === "done");
			assert.ok(s4Done);
			assert.equal(s4Done.reason, "stop");
			assert.equal(s4Done.message.content[0]?.text, "A+B+C");
			assert.equal(s4Done.message.usage.input, 31000);
			assert.equal(s4Done.message.usage.totalTokens, 31000);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("ClaudeSubDriver reports per-step assistant usage on intermediate toolUse turns without sub-call contamination", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-tooluse-usage-test-"));
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import readline from "node:readline";
const argv = process.argv.slice(2);
const mcpIdx = argv.indexOf("--mcp-config");
const mcpUrl = mcpIdx >= 0 ? JSON.parse(argv[mcpIdx + 1])?.mcpServers?.core?.url || "" : "";
const rl = readline.createInterface({ input: process.stdin });
const callMcp = (id, name, args) =>
	fetch(mcpUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
	}).then((r) => r.json());

rl.on("line", async () => {
	// Step 1: assistant frame with usage + MCP tool call
	console.log(JSON.stringify({
		type: "assistant",
		message: {
			id: "msg_step1",
			stop_reason: "tool_use",
			usage: { input_tokens: 1100, output_tokens: 180, cache_read_input_tokens: 14000, cache_creation_input_tokens: 400 },
			content: [{ type: "tool_use", id: "toolu_1", name: "mcp__core__read", input: { path: "a.ts" } }],
		},
	}));
	const r1 = await callMcp(1, "read", { path: "a.ts" });

	// Subagent frame between steps must not overwrite top-level usage
	console.log(JSON.stringify({
		type: "assistant",
		parent_tool_use_id: "toolu_sub_1",
		message: {
			id: "msg_sub",
			stop_reason: "end_turn",
			usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			content: [{ type: "text", text: "subagent" }],
		},
	}));

	// Step 2: fresh top-level assistant frame + MCP tool call
	console.log(JSON.stringify({
		type: "assistant",
		message: {
			id: "msg_step2",
			stop_reason: "tool_use",
			usage: { input_tokens: 1300, output_tokens: 220, cache_read_input_tokens: 15500, cache_creation_input_tokens: 0 },
			content: [{ type: "tool_use", id: "toolu_2", name: "mcp__core__bash", input: { command: "echo ok" } }],
		},
	}));
	const r2 = await callMcp(2, "bash", { command: "echo ok" });

	// Step 3: final assistant frame + cumulative result
	const text = (r1?.result?.content?.[0]?.text || "") + "+" + (r2?.result?.content?.[0]?.text || "");
	console.log(JSON.stringify({
		type: "assistant",
		message: {
			id: "msg_step3",
			stop_reason: "end_turn",
			usage: { input_tokens: 1400, output_tokens: 250, cache_read_input_tokens: 17000, cache_creation_input_tokens: 0 },
			content: [{ type: "text", text }],
		},
	}));
	console.log(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		stop_reason: "end_turn",
		result: text,
		usage: { input_tokens: 3800, output_tokens: 650, cache_read_input_tokens: 46500, cache_creation_input_tokens: 400 },
	}));
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver(fakeClaude);
		try {
			const model = {
				id: "claude-sonnet-5-5",
				api: "claude-code-stream-json",
				provider: "claude-code",
			} as any;
			const u1 = { role: "user", content: "check repo" };

			const s1Done = (await collectStreamEvents(driver.streamSimple(model, { messages: [u1] } as any))).find(
				(e) => e.type === "done",
			);
			assert.ok(s1Done);
			assert.equal(s1Done.reason, "toolUse");
			assert.equal(s1Done.message.usage.input, 1100);
			assert.equal(s1Done.message.usage.output, 180);
			assert.equal(s1Done.message.usage.cacheRead, 14000);
			assert.equal(s1Done.message.usage.cacheWrite, 400);
			assert.equal(s1Done.message.usage.totalTokens, 15680);
			const c1 = s1Done.message.content.find((b: any) => b.type === "toolCall");
			const tr1 = { role: "toolResult", toolCallId: c1.id, toolName: "read", content: [{ type: "text", text: "R1" }], isError: false };

			const s2Done = (
				await collectStreamEvents(driver.streamSimple(model, { messages: [u1, s1Done.message, tr1] } as any))
			).find((e) => e.type === "done");
			assert.ok(s2Done);
			assert.equal(s2Done.reason, "toolUse");
			assert.equal(s2Done.message.usage.input, 1300);
			assert.equal(s2Done.message.usage.output, 220);
			assert.equal(s2Done.message.usage.cacheRead, 15500);
			assert.equal(s2Done.message.usage.cacheWrite, 0);
			assert.equal(s2Done.message.usage.totalTokens, 17020);
			const c2 = s2Done.message.content.find((b: any) => b.type === "toolCall");
			const tr2 = { role: "toolResult", toolCallId: c2.id, toolName: "bash", content: [{ type: "text", text: "R2" }], isError: false };

			const s3Done = (
				await collectStreamEvents(
					driver.streamSimple(model, { messages: [u1, s1Done.message, tr1, s2Done.message, tr2] } as any),
				)
			).find((e) => e.type === "done");
			assert.ok(s3Done);
			assert.equal(s3Done.reason, "stop");
			assert.equal(s3Done.message.content[0]?.text, "R1+R2");
			assert.equal(s3Done.message.usage.input, 1400);
			assert.equal(s3Done.message.usage.output, 250);
			assert.equal(s3Done.message.usage.cacheRead, 17000);
			assert.equal(s3Done.message.usage.cacheWrite, 0);
			assert.equal(s3Done.message.usage.totalTokens, 18650);
		} finally {
			await driver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("AgySubDriver resets warm subprocess instead of resuming suspendedCalls after mid-turn split-turn compaction", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-split-compact-test-"));
		const spawnLog = path.join(tmpRoot, "spawns.jsonl");
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ event: "spawn" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
rl.on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-split" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		const promptText = msg.params?.prompt?.[0]?.text || "";
		fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ event: "prompt", text: promptText }) + "\\n");
		if (promptText.includes("<core_context_sync>")) {
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "compacted-ok" } } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } },
			}));
			return;
		}
		// Initial turn invokes an MCP tool call and waits for its HTTP response.
		try {
			const res = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "read", arguments: { path: "README.md" } },
				}),
			});
			const payload = await res.json();
			const toolText = payload?.result?.content?.[0]?.text || "";
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "resumed:" + toolText } } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 30 } },
			}));
		} catch {
			// Expected when aborted by resetProcess()
		}
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const model = { id: "gemini-4-neon", api: "antigravity-acp", provider: "antigravity" } as any;
			const userMsg = { role: "user", content: "read README.md" };
			const step1Events = await collectStreamEvents(
				driver.streamSimple(model, { messages: [userMsg] } as any),
			);
			const step1Done = step1Events.find((e) => e.type === "done");
			assert.ok(step1Done, "expected toolUse done event");
			assert.equal(step1Done.reason, "toolUse");
			const toolCall = step1Done.message.content.find((b: any) => b.type === "toolCall");
			assert.ok(toolCall, "expected toolCall block");

			// Simulate mid-turn split-turn compaction: original user message replaced by summary,
			// while trailing toolUse + matching toolResult remain intact.
			const compactedUser = { role: "user", content: "[Compaction summary of earlier turn]" };
			const toolResult = {
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: "read",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
			};
			const step2Events = await collectStreamEvents(
				driver.streamSimple(
					model,
					{ messages: [compactedUser, step1Done.message, toolResult] } as any,
				),
			);
			const step2Done = step2Events.find((e) => e.type === "done");
			assert.ok(step2Done, "expected compacted turn_done event");
			assert.equal(step2Done.reason, "stop");
			assert.equal(step2Done.message.content[0]?.text, "compacted-ok");

			const logEntries = fs
				.readFileSync(spawnLog, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(
				logEntries.filter((e) => e.event === "spawn").length,
				2,
				"split-turn compaction must respawn agy subprocess",
			);
			const prompts = logEntries.filter((e) => e.event === "prompt");
			assert.equal(prompts.length, 2);
			assert.match(prompts[1].text, /<core_context_sync>/);
			assert.match(prompts[1].text, /Compaction summary of earlier turn/);
			assert.match(prompts[1].text, /Continue from the latest tool result above/);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("ClaudeSubDriver resets warm subprocess instead of resuming suspendedCalls after mid-turn split-turn compaction", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-split-compact-test-"));
		const spawnLog = path.join(tmpRoot, "spawns.jsonl");
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ event: "spawn" }) + "\\n");
const argv = process.argv.slice(2);
const mcpIdx = argv.indexOf("--mcp-config");
const mcpUrl = mcpIdx >= 0 ? JSON.parse(argv[mcpIdx + 1])?.mcpServers?.core?.url || "" : "";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
	const frame = JSON.parse(line);
	const promptText = String(frame?.message?.content ?? "");
	fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ event: "prompt", text: promptText }) + "\\n");
	if (promptText.includes("<core_context_sync>")) {
		console.log(JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: "end_turn",
			result: "compacted-ok",
			usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
		}));
		return;
	}
	try {
		const res = await fetch(mcpUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "read", arguments: { path: "README.md" } },
			}),
		});
		const payload = await res.json();
		const toolText = payload?.result?.content?.[0]?.text || "";
		console.log(JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: "end_turn",
			result: "resumed:" + toolText,
			usage: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
		}));
	} catch {
		// Expected when aborted by resetProcess()
	}
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver(fakeClaude);
		try {
			const model = {
				id: "claude-sonnet-4-6",
				api: "claude-code-stream-json",
				provider: "claude-code",
			} as any;
			const userMsg = { role: "user", content: "read README.md" };
			const step1Events = await collectStreamEvents(
				driver.streamSimple(model, { messages: [userMsg] } as any),
			);
			const step1Done = step1Events.find((e) => e.type === "done");
			assert.ok(step1Done, "expected toolUse done event");
			assert.equal(step1Done.reason, "toolUse");
			const toolCall = step1Done.message.content.find((b: any) => b.type === "toolCall");
			assert.ok(toolCall, "expected toolCall block");

			// Simulate mid-turn split-turn compaction with trailing matching toolResult
			const compactedUser = { role: "user", content: "[Compaction summary of earlier turn]" };
			const toolResult = {
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: "read",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
			};
			const step2Events = await collectStreamEvents(
				driver.streamSimple(
					model,
					{ messages: [compactedUser, step1Done.message, toolResult] } as any,
				),
			);
			const step2Done = step2Events.find((e) => e.type === "done");
			assert.ok(step2Done, "expected compacted turn_done event");
			assert.equal(step2Done.reason, "stop");
			assert.equal(step2Done.message.content[0]?.text, "compacted-ok");

			const logEntries = fs
				.readFileSync(spawnLog, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(
				logEntries.filter((e) => e.event === "spawn").length,
				2,
				"split-turn compaction must respawn claude subprocess",
			);
			const prompts = logEntries.filter((e) => e.event === "prompt");
			assert.equal(prompts.length, 2);
			assert.match(prompts[1].text, /<core_context_sync>/);
			assert.match(prompts[1].text, /Compaction summary of earlier turn/);
			assert.match(prompts[1].text, /Continue from the latest tool result above/);
		} finally {
			await driver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("AgySubDriver steers mid-turn across chained sequential tool calls without resetting the warm session", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-warm-steer-test-"));
		const eventLog = path.join(tmpRoot, "events.jsonl");
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const log = (obj) => fs.appendFileSync(${JSON.stringify(eventLog)}, JSON.stringify(obj) + "\\n");
log({ event: "spawn", pid: process.pid });

const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let activePromptId = null;
let promptCount = 0;

rl.on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-steer" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		promptCount += 1;
		const thisCount = promptCount;
		const promptText = msg.params?.prompt?.[0]?.text || "";
		log({ event: "prompt", count: thisCount, id: msg.id, text: promptText });

		if (thisCount === 1) {
			activePromptId = msg.id;
			// Real agy acp invokes call_mcp_tool sequentially: wait for call #1 before call #2.
			const r1 = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "read", arguments: { path: "common.md" } },
				}),
			}).then((r) => r.json());
			const out1 = r1?.result?.content?.[0]?.text || "";
			log({ event: "call1_resolved", out1, activePromptId });

			// Under steering, activePromptId is now prompt #2's RPC id!
			// Perform a second chained tool call under the steered turn before finishing.
			const r2 = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "read", arguments: { path: "design-rules.md" } },
				}),
			}).then((r) => r.json());
			const out2 = r2?.result?.content?.[0]?.text || "";

			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "usage_update", used: 18450, size: 1048576 } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "steered-done:" + out1 + "+" + out2 },
					},
				},
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: activePromptId,
				result: {
					stopReason: "end_turn",
					usage: { inputTokens: 4000, outputTokens: 250, cachedReadTokens: 14200 },
				},
			}));
		} else if (thisCount === 2) {
			// Real agy acp retires the previous session/prompt RPC immediately upon receiving a steering prompt!
			const retiredId = activePromptId;
			activePromptId = msg.id;
			log({ event: "retire_prev_prompt", retiredId, newActiveId: activePromptId });
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: retiredId,
				result: {
					stopReason: "end_turn",
					usage: { inputTokens: 10000, outputTokens: 100, cachedReadTokens: 0 },
				},
			}));
		} else if (thisCount === 3) {
			// Subsequent ordinary user turn on the same warm session
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "turn2-warm:" + promptText },
					},
				},
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					stopReason: "end_turn",
					usage: { inputTokens: 500, outputTokens: 50, cachedReadTokens: 18500 },
				},
			}));
		}
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const model = { id: "gemini-4-carbon", api: "antigravity-acp", provider: "antigravity" } as any;
			const u1 = { role: "user", content: "other repos dont have the design rules right?" };

			// Step 1: emits call #1 (read common.md)
			const s1Events = await collectStreamEvents(driver.streamSimple(model, { messages: [u1] } as any));
			const s1Done = s1Events.find((e) => e.type === "done");
			assert.ok(s1Done);
			assert.equal(s1Done.reason, "toolUse");
			const calls1 = s1Done.message.content.filter((b: any) => b.type === "toolCall");
			assert.equal(calls1.length, 1);
			const initialPid = (driver as any).session.proc?.pid;
			assert.ok(initialPid);

			// Simulate message_end in-place formatting on the toolUse assistant message
			const formattedS1Msg = { ...s1Done.message };
			driver.syncFinalizedAssistantMessage(formattedS1Msg);

			// Step 2: tool result arrives PLUS two queued mid-turn steering user messages
			const trRead = {
				role: "toolResult",
				toolCallId: calls1[0].id,
				toolName: calls1[0].name,
				content: [{ type: "text", text: "READ_OK" }],
				isError: false,
			};
			const steer1 = {
				role: "user",
				content: "and also are you sure your design rules are included?",
			};
			const steer2 = {
				role: "user",
				content: "check design-rules.md too before answering",
			};

			const s2Events = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [u1, formattedS1Msg, trRead, steer1, steer2],
				} as any),
			);
			const s2Done = s2Events.find((e) => e.type === "done");
			assert.ok(s2Done, "retired prompt #1 must not prematurely terminate the steered step");
			assert.equal(s2Done.reason, "toolUse", "steered step must yield the second-round tool call");
			assert.equal((driver as any).session.proc?.pid, initialPid, "warm agy PID must be preserved");

			const calls2 = s2Done.message.content.filter((b: any) => b.type === "toolCall");
			assert.equal(calls2.length, 1);
			assert.equal(calls2[0].arguments.path, "design-rules.md");

			// Step 3: resume second-round tool call normally -> completes steered turn
			const trDesign = {
				role: "toolResult",
				toolCallId: calls2[0].id,
				toolName: "read",
				content: [{ type: "text", text: "RULES_OK" }],
				isError: false,
			};
			const s3Events = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [u1, formattedS1Msg, trRead, steer1, steer2, s2Done.message, trDesign],
				} as any),
			);
			const s3Done = s3Events.find((e) => e.type === "done");
			assert.ok(s3Done);
			assert.equal(s3Done.reason, "stop");
			assert.equal(s3Done.message.content[0]?.text, "steered-done:READ_OK+RULES_OK");
			assert.equal(s3Done.message.usage.cacheRead, 14200);
			assert.equal((driver as any).session.proc?.pid, initialPid);

			// Step 4: subsequent normal user turn stays synced on the exact same warm session (no <core_context_sync> reset)
			const uNext = { role: "user", content: "great, now summarize" };
			const s4Events = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [
						u1,
						formattedS1Msg,
						trRead,
						steer1,
						steer2,
						s2Done.message,
						trDesign,
						s3Done.message,
						uNext,
					],
				} as any),
			);
			const s4Done = s4Events.find((e) => e.type === "done");
			assert.ok(s4Done);
			assert.equal(s4Done.reason, "stop");
			assert.equal(s4Done.message.content[0]?.text, "turn2-warm:great, now summarize");
			assert.equal((driver as any).session.proc?.pid, initialPid);

			const entries = fs
				.readFileSync(eventLog, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(entries.filter((e) => e.event === "spawn").length, 1, "must spawn agy only once");

			// Verify steering prompt #2 was ingested and retired prompt #1 BEFORE call1 HTTP response resolved!
			const retireIdx = entries.findIndex((e) => e.event === "retire_prev_prompt");
			const call1Idx = entries.findIndex((e) => e.event === "call1_resolved");
			assert.ok(retireIdx > 0 && call1Idx > retireIdx, "steering RPC handoff must precede HTTP tool resolution");

			const prompts = entries.filter((e) => e.event === "prompt");
			assert.equal(prompts.length, 3);
			assert.equal(
				prompts[1].text,
				"and also are you sure your design rules are included?\n\ncheck design-rules.md too before answering",
			);
			assert.equal(prompts[2].text, "great, now summarize");
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("ClaudeSubDriver folds mid-turn steering user frames before resolving MCP tool calls without resetting the warm session", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-warm-steer-test-"));
		const eventLog = path.join(tmpRoot, "events.jsonl");
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import fs from "node:fs";
import readline from "node:readline";
const log = (obj) => fs.appendFileSync(${JSON.stringify(eventLog)}, JSON.stringify(obj) + "\\n");
log({ event: "spawn", pid: process.pid });

const argv = process.argv.slice(2);
const mcpIdx = argv.indexOf("--mcp-config");
const mcpUrl = mcpIdx >= 0 ? JSON.parse(argv[mcpIdx + 1])?.mcpServers?.core?.url || "" : "";
const rl = readline.createInterface({ input: process.stdin });

let inToolRound = false;
const midTurnFolded = [];
let turnCount = 0;

rl.on("line", async (line) => {
	const frame = JSON.parse(line);
	const text = String(frame?.message?.content ?? "");
	if (inToolRound) {
		midTurnFolded.push(text);
		log({ event: "folded_mid_turn", text });
		return;
	}
	turnCount += 1;
	log({ event: "turn_start", turnCount, text });
	if (turnCount === 1) {
		inToolRound = true;
		console.log(JSON.stringify({
			type: "assistant",
			message: {
				id: "msg_batch_1",
				stop_reason: "tool_use",
				usage: { input_tokens: 800, output_tokens: 120, cache_read_input_tokens: 11000, cache_creation_input_tokens: 0 },
				content: [
					{ type: "tool_use", id: "toolu_ls", name: "mcp__core__ls", input: { path: "docs" } },
					{ type: "tool_use", id: "toolu_read", name: "mcp__core__read", input: { path: "README.md" } },
				],
			},
		}));
		const [resLs, resRead] = await Promise.all([
			fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "ls", arguments: { path: "docs" } },
				}),
			}).then((r) => r.json()),
			fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "read", arguments: { path: "README.md" } },
				}),
			}).then((r) => r.json()),
		]);
		inToolRound = false;
		const toolOut = (resLs?.result?.content?.[0]?.text || "") + "+" + (resRead?.result?.content?.[0]?.text || "");
		log({ event: "tool_resolved", toolOut, foldedSnapshot: [...midTurnFolded] });
		const reply = "claude-steered:" + toolOut + "|folded:" + midTurnFolded.splice(0).join(";");
		console.log(JSON.stringify({
			type: "assistant",
			message: {
				id: "msg_steered_1",
				stop_reason: "end_turn",
				usage: { input_tokens: 900, output_tokens: 80, cache_read_input_tokens: 12000, cache_creation_input_tokens: 0 },
				content: [{ type: "text", text: reply }],
			},
		}));
		console.log(JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: "end_turn",
			result: reply,
			usage: { input_tokens: 1800, output_tokens: 120, cache_read_input_tokens: 24000, cache_creation_input_tokens: 0 },
		}));
	} else {
		const reply = "claude-turn2:" + text;
		console.log(JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			stop_reason: "end_turn",
			result: reply,
			usage: { input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 13000, cache_creation_input_tokens: 0 },
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver(fakeClaude);
		try {
			const model = {
				id: "claude-sonnet-5-5",
				api: "claude-code-stream-json",
				provider: "claude-code",
			} as any;
			const u1 = { role: "user", content: "inspect docs" };

			const s1Events = await collectStreamEvents(driver.streamSimple(model, { messages: [u1] } as any));
			const s1Done = s1Events.find((e) => e.type === "done");
			assert.ok(s1Done);
			assert.equal(s1Done.reason, "toolUse");
			const calls = s1Done.message.content.filter((b: any) => b.type === "toolCall");
			assert.equal(calls.length, 2);
			assert.equal(s1Done.message.usage.totalTokens, 11920);
			const initialPid = (driver as any).session.proc?.pid;
			assert.ok(initialPid);

			// Deliver tool results out of order PLUS two queued mid-turn steering messages
			const trRead = {
				role: "toolResult",
				toolCallId: calls[1].id,
				toolName: calls[1].name,
				content: [{ type: "text", text: "README_OK" }],
				isError: false,
			};
			const trLs = {
				role: "toolResult",
				toolCallId: calls[0].id,
				toolName: calls[0].name,
				content: [{ type: "text", text: "ARCHITECTURE.md" }],
				isError: false,
			};
			const steerA = { role: "user", content: "focus on design rules" };
			const steerB = { role: "user", content: "include cross-repo behavior" };

			const s2Events = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [u1, s1Done.message, trRead, trLs, steerA, steerB],
				} as any),
			);
			const s2Done = s2Events.find((e) => e.type === "done");
			assert.ok(s2Done);
			assert.equal(s2Done.reason, "stop");
			assert.equal(
				s2Done.message.content[0]?.text,
				"claude-steered:ARCHITECTURE.md+README_OK|folded:focus on design rules;include cross-repo behavior",
			);
			assert.equal((driver as any).session.proc?.pid, initialPid, "warm claude PID must be preserved");

			// Subsequent Turn 2 stays synced on the warm subprocess
			const u2 = { role: "user", content: "next question" };
			const s3Events = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [u1, s1Done.message, trRead, trLs, steerA, steerB, s2Done.message, u2],
				} as any),
			);
			const s3Done = s3Events.find((e) => e.type === "done");
			assert.ok(s3Done);
			assert.equal(s3Done.message.content[0]?.text, "claude-turn2:next question");
			assert.equal((driver as any).session.proc?.pid, initialPid);

			const entries = fs
				.readFileSync(eventLog, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(entries.filter((e) => e.event === "spawn").length, 1, "must spawn claude only once");
			const resolvedEvt = entries.find((e) => e.event === "tool_resolved");
			assert.deepEqual(resolvedEvt?.foldedSnapshot, [
				"focus on design rules",
				"include cross-repo behavior",
			]);
		} finally {
			await driver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("AgySubDriver bounds cold-resumed 500KB+ transcripts below agy acp truncation limits and preserves the trailing question", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-cold-budget-test-"));
		const capturedPromptFile = path.join(tmpRoot, "prompt.txt");
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-budget" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		const promptText = msg.params?.prompt?.[0]?.text || "";
		fs.writeFileSync(${JSON.stringify(capturedPromptFile)}, promptText, "utf8");
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answered-tail" } } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: { stopReason: "end_turn", usage: { inputTokens: 20000, outputTokens: 30 } },
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const messages: any[] = [];
			for (let i = 0; i < 25; i++) {
				messages.push({ role: "user", content: `Earlier task #${i}` });
				messages.push({
					role: "assistant",
					content: [
						{ type: "text", text: `Completed task #${i}` },
						{ type: "toolCall", id: `tc_${i}`, name: "read", arguments: { path: `f_${i}.ts` } },
					],
				});
				messages.push({
					role: "toolResult",
					toolCallId: `tc_${i}`,
					toolName: "read",
					content: [{ type: "text", text: "X".repeat(25_000) }],
					isError: false,
				});
			}
			messages.push({
				role: "user",
				content: "FINAL_LIVE_QUESTION: is config/agents/pi completely removed now?",
			});

			const events = await collectStreamEvents(
				driver.streamSimple(
					{ id: "gemini-4-carbon", api: "antigravity-acp", provider: "antigravity" } as any,
					{ messages } as any,
				),
			);
			const doneEvt = events.find((e) => e.type === "done");
			assert.ok(doneEvt);
			assert.equal(doneEvt.reason, "stop");

			const sentPrompt = fs.readFileSync(capturedPromptFile, "utf8");
			const sentBytes = Buffer.byteLength(sentPrompt, "utf8");
			assert.ok(sentBytes <= 160_000, `Expected <= 160000 UTF-8 bytes on wire, got ${sentBytes}`);
			assert.ok(
				sentPrompt.endsWith(
					"</core_context_sync>\n\nFINAL_LIVE_QUESTION: is config/agents/pi completely removed now?",
				),
			);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("isolates cacheRetention:'none' and disableContinuation side calls from active warm sessions in both drivers", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ephemeral-side-call-test-"));
		const agySpawnsFile = path.join(tmpRoot, "agy-spawns.jsonl");
		const claudeSpawnsFile = path.join(tmpRoot, "claude-spawns.jsonl");
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");

		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(agySpawnsFile)}, JSON.stringify({ pid: process.pid }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
rl.on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-" + process.pid } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		const promptText = msg.params?.prompt?.[0]?.text || "";
		if (promptText.includes("START_TOOL")) {
			const res = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "read", arguments: { path: "a.txt" } },
				}),
			});
			const payload = await res.json();
			const out = payload?.result?.content?.[0]?.text || "";
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RESUMED:" + out } } },
			}));
			console.log(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 99 } },
			}));
			return;
		}
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SUMMARY_OK:" + process.pid } } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		fs.writeFileSync(
			fakeClaude,
			`import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(claudeSpawnsFile)}, JSON.stringify({ pid: process.pid }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	const text = msg?.message?.content?.[0]?.text || "";
	console.log(JSON.stringify({
		type: "result",
		result: (text.includes("SUMMARIZE") ? "CLAUDE_SUMMARY" : "CLAUDE_MAIN") + ":" + process.pid,
		stop_reason: "end_turn",
	}));
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;

		const agyDriver = new AgySubDriver(fakeAgy);
		const claudeDriver = new ClaudeSubDriver(fakeClaude);
		try {
			const agyModel = { id: "gemini-4-carbon", api: "antigravity-acp", provider: "antigravity" } as any;
			const tools = [
				{
					name: "read",
					description: "Read file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			];

			// Start a main warm Agy tool turn so main session has an active PID + suspendedCalls
			const step1 = await collectStreamEvents(
				agyDriver.streamSimple(agyModel, {
					messages: [
						{ role: "system", content: "Host", tools },
						{ role: "user", content: "START_TOOL" },
					],
				} as any),
			);
			const step1Done = step1.find((e) => e.type === "done");
			assert.equal(step1Done?.reason, "toolUse");
			const warmAgyPid = (agyDriver as any).session.proc?.pid;
			assert.ok(warmAgyPid);
			assert.equal((agyDriver as any).session.suspendedCalls.length, 1);

			// Run a Pi compaction-style summarization side call (cacheRetention: "none", no tools)
			const sideEvents = await collectStreamEvents(
				agyDriver.streamSimple(
					agyModel,
					{ messages: [{ role: "user", content: "Summarize prior conversation" }] } as any,
					{ cacheRetention: "none" } as any,
				),
			);
			const sideDone = sideEvents.find((e) => e.type === "done");
			assert.equal(sideDone?.reason, "stop");
			assert.equal((agyDriver as any).ephemeralSessions.size, 0, "ephemeral session must dispose after completion");
			assert.equal((agyDriver as any).session.proc?.pid, warmAgyPid, "main warm Agy PID must survive side call");
			assert.equal((agyDriver as any).session.suspendedCalls.length, 1, "suspended tool call must survive side call");

			// Resume the suspended tool call on the intact warm Agy session!
			const toolCall = step1Done.message.content.find((b: any) => b.type === "toolCall");
			const step2 = await collectStreamEvents(
				agyDriver.streamSimple(agyModel, {
					messages: [
						{ role: "system", content: "Host", tools },
						{ role: "user", content: "START_TOOL" },
						step1Done.message,
						{
							role: "toolResult",
							toolCallId: toolCall.id,
							toolName: "read",
							content: [{ type: "text", text: "FILE_PAYLOAD" }],
							isError: false,
						},
					],
				} as any),
			);
			const step2Done = step2.find((e) => e.type === "done");
			assert.equal(step2Done?.reason, "stop");
			assert.equal((agyDriver as any).session.proc?.pid, warmAgyPid);
			assert.match(
				step2Done.message.content.map((b: any) => b.text || "").join(""),
				/RESUMED:FILE_PAYLOAD/,
			);

			// Verify ClaudeSubDriver similarly isolates disableContinuation / cacheRetention: "none"
			const claudeModel = { id: "claude-sonnet-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any;
			const c1 = await collectStreamEvents(
				claudeDriver.streamSimple(claudeModel, { messages: [{ role: "user", content: "turn 1" }] } as any),
			);
			const c1Done = c1.find((e) => e.type === "done");
			const warmClaudePid = (claudeDriver as any).session.proc?.pid;
			assert.ok(warmClaudePid);

			const cSide = await collectStreamEvents(
				claudeDriver.streamSimple(
					claudeModel,
					{ messages: [{ role: "user", content: "SUMMARIZE branch" }] } as any,
					{ disableContinuation: true } as any,
				),
			);
			assert.ok(cSide.some((e) => e.type === "done"));
			assert.equal((claudeDriver as any).ephemeralSessions.size, 0);
			assert.equal((claudeDriver as any).session.proc?.pid, warmClaudePid);

			const c2 = await collectStreamEvents(
				claudeDriver.streamSimple(claudeModel, {
					messages: [
						{ role: "user", content: "turn 1" },
						c1Done.message,
						{ role: "user", content: "turn 2" },
					],
				} as any),
			);
			assert.ok(c2.some((e) => e.type === "done"));
			assert.equal((claudeDriver as any).session.proc?.pid, warmClaudePid);
		} finally {
			await agyDriver.dispose();
			await claudeDriver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("resets stale warm session cleanly on mid-turn split-turn compaction + concurrent steering", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-split-compact-steer-test-"));
		const promptsFile = path.join(tmpRoot, "prompts.jsonl");
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
rl.on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-" + process.pid } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		const text = msg.params?.prompt?.[0]?.text || "";
		fs.appendFileSync(${JSON.stringify(promptsFile)}, JSON.stringify({ pid: process.pid, text }) + "\\n");
		if (text.includes("TURN_BEFORE_SPLIT_COMPACT")) {
			await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "read", arguments: { path: "big.txt" } },
				}),
			});
			return;
		}
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "POST_COMPACT_STEERED_OK" } } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 8 } },
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const model = { id: "gemini-4-carbon", api: "antigravity-acp", provider: "antigravity" } as any;
			const tools = [
				{
					name: "read",
					description: "Read file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			];
			const turn1 = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [
						{ role: "system", content: "Host", tools },
						{ role: "user", content: "OLD_TURN_1" },
						{ role: "assistant", content: [{ type: "text", text: "OLD_REPLY_1" }] },
						{ role: "user", content: "TURN_BEFORE_SPLIT_COMPACT" },
					],
				} as any),
			);
			const turn1Done = turn1.find((e) => e.type === "done");
			assert.equal(turn1Done?.reason, "toolUse");
			const pidBefore = (driver as any).session.proc?.pid;
			const toolCall = turn1Done.message.content.find((b: any) => b.type === "toolCall");

			// Simulate Pi threshold split-turn auto-compaction replacing earlier prefix with compactionSummary
			// while a user steering message was also queued during the tool call
			const compactedSummary =
				"The conversation history before this point was compacted into the following summary:\n\n<summary>\nEarlier context summary.\n</summary>";
			const turn2 = await collectStreamEvents(
				driver.streamSimple(model, {
					messages: [
						{ role: "system", content: "Host", tools },
						{ role: "user", content: compactedSummary },
						turn1Done.message,
						{
							role: "toolResult",
							toolCallId: toolCall.id,
							toolName: "read",
							content: [{ type: "text", text: "BIG_TOOL_OUTPUT" }],
							isError: false,
						},
						{ role: "user", content: "STEER_AFTER_SPLIT_COMPACT: include DRAGONFRUIT" },
					],
				} as any),
			);
			const turn2Done = turn2.find((e) => e.type === "done");
			assert.equal(turn2Done?.reason, "stop");
			const pidAfter = (driver as any).session.proc?.pid;
			assert.ok(pidAfter && pidAfter !== pidBefore, "diverged prefix after compaction must respawn cleanly");

			const logged = fs
				.readFileSync(promptsFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			const replayPrompt = logged[logged.length - 1]!.text as string;
			assert.ok(replayPrompt.includes("<summary>\nEarlier context summary.\n</summary>"));
			assert.ok(replayPrompt.includes("BIG_TOOL_OUTPUT"));
			assert.ok(
				replayPrompt.endsWith("</core_context_sync>\n\nSTEER_AFTER_SPLIT_COMPACT: include DRAGONFRUIT"),
			);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});

describe("native web tool routing", () => {
	const sampleTools = [
		{ name: "read", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
		{ name: "web_search", description: "DeepSeek web search", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
		{ name: "web_fetch", description: "DeepSeek web fetch", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
	] as any;

	it("filters suppressed web tools per driver while keeping other Pi tools", () => {
		assert.deepEqual(
			filterAgyCoreTools(sampleTools).map((t) => t.name),
			["read", "web_fetch"],
		);
		assert.deepEqual(
			filterClaudeCoreTools(sampleTools).map((t) => t.name),
			["read"],
		);
	});

	it("AgySubDriver omits web_search from core MCP and directs searches to built-in search_web", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-web-tools-test-"));
		const captureFile = path.join(tmpRoot, "capture.json");
		const fakeAgy = path.join(tmpRoot, "fake-agy");
		fs.writeFileSync(
			fakeAgy,
			`#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let routingAppend = "";
rl.on("line", async (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/new") {
		mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
		routingAppend = msg.params?._meta?.antigravity?.systemPrompt?.append || "";
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-web" } }));
	} else if (msg.method === "session/set_model") {
		console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else if (msg.method === "session/prompt") {
		const res = await fetch(mcpUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		const listPayload = await res.json();
		fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
			routingAppend,
			mcpToolNames: (listPayload.result?.tools || []).map((t) => t.name),
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
		}));
		console.log(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id,
			result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
		}));
	}
});
`,
			{ mode: 0o755 },
		);

		const prevAgy = process.env.PI_AGY_SUB_BIN;
		delete process.env.PI_AGY_SUB_BIN;
		const driver = new AgySubDriver(fakeAgy);
		try {
			const events = await collectStreamEvents(
				driver.streamSimple(
					{ id: "gemini-4-carbon", api: "antigravity-acp", provider: "antigravity" } as any,
					{
						messages: [
							{ role: "system", content: "", tools: sampleTools },
							{ role: "user", content: "search something" },
						],
					} as any,
				),
			);
			assert.ok(events.some((e) => e.type === "done"));
			const captured = JSON.parse(fs.readFileSync(captureFile, "utf8"));
			assert.deepEqual(captured.mcpToolNames, ["read", "web_fetch"]);
			assert.match(captured.routingAppend, /built-in `search_web`/);
			assert.equal(captured.routingAppend.includes('ToolName: "web_search"'), false);
			assert.equal(captured.routingAppend.includes('ToolName: "web_fetch"'), true);
		} finally {
			await driver.dispose();
			if (prevAgy !== undefined) process.env.PI_AGY_SUB_BIN = prevAgy;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("ClaudeSubDriver enables built-in WebSearch/WebFetch and omits web_search/web_fetch from core MCP", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-web-tools-test-"));
		const captureFile = path.join(tmpRoot, "capture.json");
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import fs from "node:fs";
import readline from "node:readline";
const argv = process.argv.slice(2);
const getArg = (flag) => {
	const idx = argv.indexOf(flag);
	return idx >= 0 ? argv[idx + 1] : undefined;
};
const mcpConfig = JSON.parse(getArg("--mcp-config") || "{}");
const mcpUrl = mcpConfig?.mcpServers?.core?.url || "";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async () => {
	const res = await fetch(mcpUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});
	const listPayload = await res.json();
	fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
		toolsFlag: getArg("--tools"),
		systemPrompt: getArg("--system-prompt"),
		mcpToolNames: (listPayload.result?.tools || []).map((t) => t.name),
	}));
	console.log(JSON.stringify({ type: "result", result: "ok", stop_reason: "end_turn" }));
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver(fakeClaude);
		try {
			const events = await collectStreamEvents(
				driver.streamSimple(
					{ id: "claude-sonnet-5-5", api: "claude-code-stream-json", provider: "claude-code" } as any,
					{
						messages: [
							{ role: "system", content: "Base prompt", tools: sampleTools },
							{ role: "user", content: "search something" },
						],
					} as any,
				),
			);
			assert.ok(events.some((e) => e.type === "done"));
			const captured = JSON.parse(fs.readFileSync(captureFile, "utf8"));
			assert.equal(captured.toolsFlag, "WebSearch,WebFetch");
			assert.deepEqual(captured.mcpToolNames, ["read"]);
			assert.match(captured.systemPrompt, /`WebSearch` and `WebFetch`/);
			assert.equal(captured.systemPrompt.includes("`web_search`"), false);
			assert.equal(captured.systemPrompt.includes("`web_fetch`"), false);
		} finally {
			await driver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("ClaudeSubDriver omits --effort for non-reasoning models and clamps effort for reasoning models", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-effort-test-"));
		const captureFile = path.join(tmpRoot, "argv.jsonl");
		const fakeClaude = path.join(tmpRoot, "fake-claude.mjs");
		fs.writeFileSync(
			fakeClaude,
			`import fs from "node:fs";
import readline from "node:readline";
const argv = process.argv.slice(2);
const effortIdx = argv.indexOf("--effort");
const hasEffort = effortIdx >= 0;
const effortValue = hasEffort ? argv[effortIdx + 1] : null;
const modelIdx = argv.indexOf("--model");
const modelValue = modelIdx >= 0 ? argv[modelIdx + 1] : null;
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ model: modelValue, hasEffort, effort: effortValue }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
	console.log(JSON.stringify({ type: "result", result: "ok", stop_reason: "end_turn" }));
});
`,
			{ mode: 0o755 },
		);

		const prevClaude = process.env.PI_CLAUDE_SUB_BIN;
		delete process.env.PI_CLAUDE_SUB_BIN;
		const driver = new ClaudeSubDriver(fakeClaude);
		try {
			// 1. Non-reasoning model with no effort tiers and reasoning=undefined -> omit --effort
			const nonReasoningModel = {
				id: "claude-legacy-fast",
				api: "claude-code-stream-json",
				provider: "claude-code",
				reasoning: false,
			} as any;
			const e1 = await collectStreamEvents(
				driver.streamSimple(nonReasoningModel, {
					messages: [{ role: "user", content: "hello" }],
				} as any),
			);
			assert.ok(e1.some((e) => e.type === "done"));

			// 2. Reasoning model with 3-tier thinkingLevelMap -> clamp "max" to "high"
			const reasoningModel = {
				id: "claude-haiku-5-5",
				api: "claude-code-stream-json",
				provider: "claude-code",
				reasoning: true,
				thinkingLevelMap: {
					off: null,
					minimal: null,
					low: "low",
					medium: "medium",
					high: "high",
					xhigh: null,
					max: null,
				},
			} as any;
			const e2 = await collectStreamEvents(
				driver.streamSimple(
					reasoningModel,
					{ messages: [{ role: "user", content: "think" }] } as any,
					{ reasoning: "max" } as any,
				),
			);
			assert.ok(e2.some((e) => e.type === "done"));

			// 3. Same reasoning model with "medium" -> respawns with --effort medium
			const e3 = await collectStreamEvents(
				driver.streamSimple(
					reasoningModel,
					{ messages: [{ role: "user", content: "think medium" }] } as any,
					{ reasoning: "medium" } as any,
				),
			);
			assert.ok(e3.some((e) => e.type === "done"));

			const spawns = fs
				.readFileSync(captureFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.deepEqual(spawns, [
				{ model: "claude-legacy-fast", hasEffort: false, effort: null },
				{ model: "claude-haiku-5-5", hasEffort: true, effort: "high" },
				{ model: "claude-haiku-5-5", hasEffort: true, effort: "medium" },
			]);
		} finally {
			await driver.dispose();
			if (prevClaude !== undefined) process.env.PI_CLAUDE_SUB_BIN = prevClaude;
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
