import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import { buildSubprocessEnv, CoroutineMcpBridge } from "../src/mcp-bridge.ts";

interface HttpResponse {
	status: number;
	body: string;
}

function httpPost(
	port: number,
	path: string,
	body: string,
	options?: { host?: string; method?: string; agent?: http.Agent; keepAlive?: boolean },
): Promise<HttpResponse> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port,
				path,
				method: options?.method ?? "POST",
				agent: options?.agent,
				headers: {
					Host: options?.host ?? `127.0.0.1:${port}`,
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(body, "utf8"),
					...(options?.keepAlive ? { Connection: "keep-alive" } : {}),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

describe("CoroutineMcpBridge", () => {
	it("authenticates loopback requests by per-session token path and Host header", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 20 });
		try {
			const url = await bridge.start();
			const parsed = new URL(url);
			assert.equal(parsed.hostname, "127.0.0.1");
			assert.match(parsed.pathname, /^\/mcp\/[0-9a-f]{48}$/);

			const pingPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

			// Valid token path + 127.0.0.1 Host
			const okIp = await httpPost(bridge.port, parsed.pathname, pingPayload);
			assert.equal(okIp.status, 200);
			assert.deepEqual(JSON.parse(okIp.body), { jsonrpc: "2.0", id: 1, result: {} });

			// Valid token path + localhost Host
			const okLocalhost = await httpPost(bridge.port, parsed.pathname, pingPayload, {
				host: `localhost:${bridge.port}`,
			});
			assert.equal(okLocalhost.status, 200);

			// Wrong paths rejected with 404 and empty body (including same-length wrong token)
			const sameLenWrongToken = `/mcp/${parsed.pathname.endsWith("0") ? "1".repeat(48) : "0".repeat(48)}`;
			for (const badPath of [
				"/mcp",
				"/mcp/wrongtoken",
				`${parsed.pathname}/extra`,
				sameLenWrongToken,
			]) {
				const res = await httpPost(bridge.port, badPath, pingPayload);
				assert.equal(res.status, 404);
				assert.equal(res.body, "");
			}

			// Bad Host headers rejected with 403 and empty body
			for (const badHost of ["evil.example:80", "127.0.0.1:9999", "localhost"]) {
				const res = await httpPost(bridge.port, parsed.pathname, pingPayload, {
					host: badHost,
				});
				assert.equal(res.status, 403);
				assert.equal(res.body, "");
			}

			// Non-POST rejected with 405
			const badMethod = await httpPost(bridge.port, parsed.pathname, "", { method: "GET" });
			assert.equal(badMethod.status, 405);
			assert.equal(badMethod.body, "");
		} finally {
			await bridge.close();
		}
	});

	it("preserves full JSON Schema fields in tools/list", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 20 });
		try {
			bridge.setTools([
				{
					name: "complex_tool",
					description: "Tool with rich schema",
					parameters: {
						type: "object",
						properties: {
							mode: { anyOf: [{ type: "string" }, { type: "null" }] },
							item: { $ref: "#/$defs/Item" },
						},
						required: ["mode"],
						additionalProperties: false,
						$defs: {
							Item: { type: "object", properties: { id: { type: "number" } } },
						},
					} as any,
				},
				{
					name: "minimal_tool",
					description: "Tool with empty schema",
					parameters: {} as any,
				},
			]);

			const url = await bridge.start();
			const path = new URL(url).pathname;

			const res = await httpPost(
				bridge.port,
				path,
				JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
			);
			assert.equal(res.status, 200);
			const parsed = JSON.parse(res.body);
			const [complex, minimal] = parsed.result.tools;

			assert.equal(complex.name, "complex_tool");
			assert.equal(complex.inputSchema.additionalProperties, false);
			assert.deepEqual(complex.inputSchema.$defs, {
				Item: { type: "object", properties: { id: { type: "number" } } },
			});
			assert.deepEqual(complex.inputSchema.required, ["mode"]);
			assert.deepEqual(complex.inputSchema.properties.mode, {
				anyOf: [{ type: "string" }, { type: "null" }],
			});

			assert.equal(minimal.inputSchema.type, "object");
			assert.deepEqual(minimal.inputSchema.properties, {});
		} finally {
			await bridge.close();
		}
	});

	it("flushes immediately without timer delay when coalesceMs is 0", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 0 });
		try {
			const url = await bridge.start();
			const path = new URL(url).pathname;

			for (let i = 1; i <= 3; i++) {
				const stepPromise = bridge.waitForNextStep();
				const startedAt = Date.now();
				const callReq = httpPost(
					bridge.port,
					path,
					JSON.stringify({
						jsonrpc: "2.0",
						id: 100 + i,
						method: "tools/call",
						params: { name: "read", arguments: { path: `f${i}.ts` } },
					}),
				);
				const outcome = await stepPromise;
				const elapsedMs = Date.now() - startedAt;
				assert.ok(elapsedMs < 50, `Expected immediate flush for call #${i}, took ${elapsedMs}ms`);
				assert.equal(outcome.kind, "tool_calls");
				assert.equal(outcome.calls.length, 1);
				assert.equal(outcome.calls[0]!.arguments.path, `f${i}.ts`);
				outcome.calls[0]!.resolveHttp({
					content: [{ type: "text", text: `ok:${i}` }],
					isError: false,
				});
				const res = await callReq;
				assert.equal(res.status, 200);
				assert.equal(JSON.parse(res.body).result.content[0].text, `ok:${i}`);
			}
		} finally {
			await bridge.close();
		}
	});

	it("coalesces tool calls and flushes immediately when expectedBatchSize is reached", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 500 });
		try {
			const url = await bridge.start();
			const path = new URL(url).pathname;

			bridge.setExpectedToolBatchSize(2);
			const stepPromise = bridge.waitForNextStep();
			const startedAt = Date.now();

			const req1 = httpPost(
				bridge.port,
				path,
				JSON.stringify({
					jsonrpc: "2.0",
					id: 10,
					method: "tools/call",
					params: { name: "read", arguments: { path: "a.ts" } },
				}),
			);
			const req2 = httpPost(
				bridge.port,
				path,
				JSON.stringify({
					jsonrpc: "2.0",
					id: 11,
					method: "tools/call",
					params: { name: "read", arguments: { path: "b.ts" } },
				}),
			);

			const outcome = await stepPromise;
			const elapsedMs = Date.now() - startedAt;
			assert.ok(elapsedMs < 350, `Expected immediate flush, took ${elapsedMs}ms`);
			assert.equal(outcome.kind, "tool_calls");
			assert.equal(outcome.calls.length, 2);

			for (const call of outcome.calls) {
				call.resolveHttp({
					content: [{ type: "text", text: `ok:${String(call.arguments.path)}` }],
					isError: false,
				});
			}

			const [res1, res2] = await Promise.all([req1, req2]);
			assert.equal(res1.status, 200);
			assert.equal(res2.status, 200);
			assert.equal(JSON.parse(res1.body).result.content[0].text, "ok:a.ts");
			assert.equal(JSON.parse(res2.body).result.content[0].text, "ok:b.ts");
		} finally {
			await bridge.close();
		}
	});

	it("preserves both queued tool_calls and turn_done in FIFO order when stepWaiter is null", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 500 });
		try {
			const url = await bridge.start();
			const path = new URL(url).pathname;

			// Fire a tools/call without calling waitForNextStep yet so stepWaiter is null
			// and the call sits in queuedCalls behind coalesceTimer.
			const callReq = httpPost(
				bridge.port,
				path,
				JSON.stringify({
					jsonrpc: "2.0",
					id: 20,
					method: "tools/call",
					params: { name: "bash", arguments: { cmd: "echo hi" } },
				}),
			);

			// Give the HTTP server a moment to receive and queue the tool call.
			await new Promise((r) => setTimeout(r, 30));

			// Now deliver turn_done while stepWaiter is still null.
			bridge.deliverOutcome({ kind: "turn_done", resultText: "all done", stopReason: "stop" });

			const first = await bridge.waitForNextStep();
			assert.equal(first.kind, "tool_calls");
			assert.equal(first.calls.length, 1);
			assert.equal(first.calls[0]!.name, "bash");

			first.calls[0]!.resolveHttp({
				content: [{ type: "text", text: "hi" }],
				isError: false,
			});

			const second = await bridge.waitForNextStep();
			assert.equal(second.kind, "turn_done");
			assert.equal(second.resultText, "all done");

			const callRes = await callReq;
			assert.equal(callRes.status, 200);
			assert.equal(JSON.parse(callRes.body).result.content[0].text, "hi");
		} finally {
			await bridge.close();
		}
	});

	it("handles waitForNextStep abort signal (both pre-aborted and mid-wait)", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 20 });
		try {
			const preAborted = new AbortController();
			preAborted.abort();
			const immediate = await bridge.waitForNextStep(preAborted.signal);
			assert.deepEqual(immediate, { kind: "error", message: "Request was aborted" });

			const controller = new AbortController();
			const pending = bridge.waitForNextStep(controller.signal);
			controller.abort();
			const aborted = await pending;
			assert.deepEqual(aborted, { kind: "error", message: "Request was aborted" });
		} finally {
			await bridge.close();
		}
	});

	it("completes close() promptly even with an open keep-alive HTTP connection", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 20 });
		const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000 });
		try {
			const url = await bridge.start();
			const path = new URL(url).pathname;

			const res = await httpPost(
				bridge.port,
				path,
				JSON.stringify({ jsonrpc: "2.0", id: 30, method: "ping" }),
				{ agent, keepAlive: true },
			);
			assert.equal(res.status, 200);

			const startedAt = Date.now();
			await bridge.close();
			const elapsedMs = Date.now() - startedAt;
			assert.ok(elapsedMs < 500, `Expected close() to finish promptly, took ${elapsedMs}ms`);
		} finally {
			agent.destroy();
			await bridge.close();
		}
	});

	it("survives aborted/malformed raw client requests without throwing", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 20 });
		try {
			const url = await bridge.start();
			const path = new URL(url).pathname;

			await new Promise<void>((resolve) => {
				const sock = net.connect(bridge.port, "127.0.0.1", () => {
					sock.write(
						`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nContent-Length: 100\r\n\r\n{"partial":`,
					);
					setTimeout(() => {
						sock.destroy();
						resolve();
					}, 20);
				});
				sock.on("error", () => resolve());
			});

			const res = await httpPost(
				bridge.port,
				path,
				JSON.stringify({ jsonrpc: "2.0", id: 31, method: "ping" }),
			);
			assert.equal(res.status, 200);
		} finally {
			await bridge.close();
		}
	});

	it("wakes pending waitForNextStep promptly on abortQueuedCalls() and close()", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 500 });
		try {
			const controller = new AbortController();
			const pending1 = bridge.waitForNextStep(controller.signal);
			bridge.abortQueuedCalls("Process reset");
			const outcome1 = await pending1;
			assert.deepEqual(outcome1, { kind: "error", message: "Process reset" });

			const pending2 = bridge.waitForNextStep();
			await bridge.close();
			const outcome2 = await pending2;
			assert.deepEqual(outcome2, { kind: "error", message: "Bridge shutting down" });
		} finally {
			await bridge.close();
		}
	});

	it("does not flush queued tool calls when delivering an error outcome", async () => {
		const bridge = new CoroutineMcpBridge({ coalesceMs: 500 });
		try {
			const url = await bridge.start();
			const path = new URL(url).pathname;

			const callReq = httpPost(
				bridge.port,
				path,
				JSON.stringify({
					jsonrpc: "2.0",
					id: 40,
					method: "tools/call",
					params: { name: "bash", arguments: { cmd: "echo dead" } },
				}),
			);

			// Give the HTTP server a moment to queue the call behind coalesceTimer.
			await new Promise((r) => setTimeout(r, 30));

			bridge.deliverOutcome({ kind: "error", message: "Child process crashed" });

			const outcome = await bridge.waitForNextStep();
			assert.deepEqual(outcome, { kind: "error", message: "Child process crashed" });

			const callRes = await callReq;
			assert.equal(callRes.status, 200);
			const parsed = JSON.parse(callRes.body);
			assert.equal(parsed.result.isError, true);
			assert.equal(parsed.result.content[0].text, "Child process crashed");
		} finally {
			await bridge.close();
		}
	});
});

describe("buildSubprocessEnv", () => {
	it("scrubs parent IDE hook variables, disables nested reply checks, and preserves unrelated env", () => {
		const keys = [
			"ORCA_PANE_KEY",
			"ORCA_AGENT_PANE",
			"ORCA_STRUCTURED_SESSION",
			"ORCA_AGENT_HOOK_STOP",
			"ORCA_AGENT_HOOK_START",
			"PI_SUB_BRIDGE_TEST_KEEP",
			"REPLY_CHECK_DISABLE",
			"REPLY_CHECK_MODE",
		] as const;
		const saved = new Map<string, string | undefined>();
		for (const key of keys) {
			saved.set(key, process.env[key]);
		}

		try {
			process.env.ORCA_PANE_KEY = "pane-1";
			process.env.ORCA_AGENT_PANE = "1";
			process.env.ORCA_STRUCTURED_SESSION = "sess-1";
			process.env.ORCA_AGENT_HOOK_STOP = "/hook/stop";
			process.env.ORCA_AGENT_HOOK_START = "/hook/start";
			process.env.PI_SUB_BRIDGE_TEST_KEEP = "keep-me";
			delete process.env.REPLY_CHECK_DISABLE;
			delete process.env.REPLY_CHECK_MODE;

			const env = buildSubprocessEnv();
			assert.equal("ORCA_PANE_KEY" in env, false);
			assert.equal("ORCA_AGENT_PANE" in env, false);
			assert.equal("ORCA_STRUCTURED_SESSION" in env, false);
			assert.equal("ORCA_AGENT_HOOK_STOP" in env, false);
			assert.equal("ORCA_AGENT_HOOK_START" in env, false);
			assert.equal(env.PI_SUB_BRIDGE_TEST_KEEP, "keep-me");
			assert.equal(env.REPLY_CHECK_DISABLE, "1");
			assert.equal(env.REPLY_CHECK_MODE, "off");

			// Must not mutate parent process.env
			assert.equal(process.env.ORCA_PANE_KEY, "pane-1");
			assert.equal(process.env.REPLY_CHECK_DISABLE, undefined);
		} finally {
			for (const [key, value] of saved.entries()) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});
