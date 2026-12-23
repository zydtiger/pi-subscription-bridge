import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AgySubDriver } from "./agy-acp-driver.ts";
import { ClaudeSubDriver } from "./claude-driver.ts";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const AGY_FOUR_TIER_EFFORTS = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
} as const;

const AGY_THREE_TIER_EFFORTS = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
	max: null,
} as const;

const CLAUDE_FIVE_TIER_EFFORTS = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
} as const;

function isExecutableFile(candidate: string): boolean {
	try {
		if (!fs.statSync(candidate).isFile()) return false;
		fs.accessSync(candidate, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function findOnPath(binary: string): string | null {
	const pathEnv = process.env.PATH ?? "";
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, binary);
		if (isExecutableFile(candidate)) {
			return candidate;
		}
	}
	return null;
}

export function isDisabledBinaryOverride(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "off" || normalized === "0";
}

export function resolveRunnerBinary(
	envOverride: string | undefined,
	fallbackName: string,
): string | null {
	const trimmed = envOverride?.trim() ?? "";
	if (!trimmed) {
		return findOnPath(fallbackName);
	}
	if (isDisabledBinaryOverride(trimmed)) {
		return null;
	}
	return trimmed;
}

export default function (pi: ExtensionAPI): void {
	const agyBin = resolveRunnerBinary(process.env.PI_AGY_SUB_BIN, "agy");
	const claudeBin = resolveRunnerBinary(process.env.PI_CLAUDE_SUB_BIN, "claude");

	const drivers: Array<{
		dispose(): Promise<void>;
		disposeSync(): void;
		syncFinalizedAssistantMessage(message: unknown): void;
	}> = [];

	if (agyBin) {
		const agyDriver = new AgySubDriver(agyBin);
		drivers.push(agyDriver);

		pi.registerProvider("antigravity", {
			name: "Antigravity",
			baseUrl: "http://127.0.0.1/antigravity",
			apiKey: "antigravity-subscription",
			api: "antigravity-acp",
			models: [
				{
					id: "gemini-4-hydrogen",
					name: "Gemini 4 Hydrogen",
					reasoning: true,
					thinkingLevelMap: AGY_FOUR_TIER_EFFORTS,
					input: ["text"],
					cost: ZERO_COST,
					contextWindow: 1048576,
					maxTokens: 65536,
				},
				{
					id: "gemini-4-carbon",
					name: "Gemini 4 Carbon",
					reasoning: true,
					thinkingLevelMap: AGY_THREE_TIER_EFFORTS,
					input: ["text"],
					cost: ZERO_COST,
					contextWindow: 1048576,
					maxTokens: 65536,
				},
				{
					id: "gemini-4-neon",
					name: "Gemini 4 Neon",
					reasoning: true,
					thinkingLevelMap: AGY_FOUR_TIER_EFFORTS,
					input: ["text"],
					cost: ZERO_COST,
					contextWindow: 1048576,
					maxTokens: 65536,
				},
				{
					id: "gemini-helium",
					name: "Gemini Helium",
					reasoning: true,
					thinkingLevelMap: AGY_FOUR_TIER_EFFORTS,
					input: ["text"],
					cost: ZERO_COST,
					contextWindow: 1048576,
					maxTokens: 65536,
				},
			] as any,
			streamSimple: agyDriver.streamSimple,
		});
	}

	if (claudeBin) {
		const claudeDriver = new ClaudeSubDriver(claudeBin);
		drivers.push(claudeDriver);

		pi.registerProvider("claude-code", {
			name: "Claude Code",
			baseUrl: "http://127.0.0.1/claude-code",
			apiKey: "claude-code-subscription",
			api: "claude-code-stream-json",
			models: [
				{
					id: "claude-opus-5-5",
					name: "Claude Opus 5.5",
					reasoning: true,
					thinkingLevelMap: CLAUDE_FIVE_TIER_EFFORTS,
					input: ["text"],
					cost: ZERO_COST,
					contextWindow: 1000000,
					maxTokens: 64000,
				},
				{
					id: "claude-sonnet-5-5",
					name: "Claude Sonnet 5.5",
					reasoning: true,
					thinkingLevelMap: CLAUDE_FIVE_TIER_EFFORTS,
					input: ["text"],
					cost: ZERO_COST,
					contextWindow: 1000000,
					maxTokens: 64000,
				},
			] as any,
			streamSimple: claudeDriver.streamSimple,
		});
	}

	if (drivers.length > 0) {
		const syncFinalized = (event: { message?: unknown }) => {
			if (!event?.message) return;
			for (const driver of drivers) {
				driver.syncFinalizedAssistantMessage(event.message);
			}
		};
		pi.on("message_end", syncFinalized);
		pi.on("turn_end", syncFinalized);

		const cleanup = () => {
			for (const driver of drivers) {
				driver.disposeSync();
			}
		};
		pi.on("session_shutdown", async () => {
			process.off("exit", cleanup);
			await Promise.allSettled(drivers.map((d) => d.dispose()));
		});
		process.once("exit", cleanup);
	}
}
