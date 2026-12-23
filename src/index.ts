import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	AGY_API,
	AGY_BASE_URL,
	AGY_PROVIDER_ID,
	AgySubDriver,
	discoverAgyModels,
} from "./agy-acp-driver.ts";
import {
	CLAUDE_API,
	CLAUDE_BASE_URL,
	CLAUDE_PROVIDER_ID,
	ClaudeSubDriver,
	discoverClaudeModels,
} from "./claude-driver.ts";
import {
	createSubscriptionProvider,
	DEFAULT_REFRESH_TTL_MS,
	isOfflineEnv,
	isPersistedCatalogFresh,
	readPersistedCatalog,
	resolveBinarySourceTag,
} from "./model-catalog.ts";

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

export default async function (pi: ExtensionAPI): Promise<void> {
	const agyBin = resolveRunnerBinary(process.env.PI_AGY_SUB_BIN, "agy");
	const claudeBin = resolveRunnerBinary(process.env.PI_CLAUDE_SUB_BIN, "claude");
	const offline = isOfflineEnv();

	const agyCached = agyBin ? readPersistedCatalog(AGY_PROVIDER_ID, AGY_API) : undefined;
	const claudeCached = claudeBin
		? readPersistedCatalog(CLAUDE_PROVIDER_ID, CLAUDE_API)
		: undefined;
	const now = Date.now();
	const agyCacheFresh = agyBin
		? isPersistedCatalogFresh(agyCached, agyBin, DEFAULT_REFRESH_TTL_MS, now)
		: false;
	const claudeCacheFresh = claudeBin
		? isPersistedCatalogFresh(claudeCached, claudeBin, DEFAULT_REFRESH_TTL_MS, now)
		: false;

	// Startup discovery: when PI_OFFLINE is not set and the persisted catalog is
	// missing or stale (TTL expired or resolved binary realpath changed), probe
	// once during extension load so non-interactive startup commands
	// (`pi --list-models`, `pi -p --model ...`) see fresh models immediately.
	// Fresh warm starts hydrate from models-store without spawning CLIs; failed
	// re-probes fall back to any cached catalog.
	const [agyBootstrap, claudeBootstrap] = await Promise.all([
		agyBin && !offline && !agyCacheFresh
			? discoverAgyModels(agyBin).catch(() => undefined)
			: Promise.resolve(undefined),
		claudeBin && !offline && !claudeCacheFresh
			? discoverClaudeModels(claudeBin).catch(() => undefined)
			: Promise.resolve(undefined),
	]);
	const agyFreshBootstrap =
		agyBootstrap && agyBootstrap.models.length > 0 ? agyBootstrap : undefined;
	const claudeFreshBootstrap =
		claudeBootstrap && claudeBootstrap.models.length > 0 ? claudeBootstrap : undefined;

	const drivers: Array<{
		dispose(): Promise<void>;
		disposeSync(): void;
		syncFinalizedAssistantMessage(message: unknown): void;
	}> = [];

	if (agyBin) {
		const agyDriver = new AgySubDriver(agyBin);
		drivers.push(agyDriver);

		pi.registerProvider(
			createSubscriptionProvider({
				id: AGY_PROVIDER_ID,
				name: "Antigravity",
				api: AGY_API,
				baseUrl: AGY_BASE_URL,
				authName: "Antigravity CLI subscription",
				authApiKey: "antigravity-subscription",
				resolveBinary: () => resolveRunnerBinary(process.env.PI_AGY_SUB_BIN, "agy"),
				discover: (bin, signal) => discoverAgyModels(bin, signal),
				streamSimple: agyDriver.streamSimple,
				initialCatalog: agyFreshBootstrap ?? agyCached?.catalog,
				initialSource: agyFreshBootstrap
					? resolveBinarySourceTag(agyBin)
					: agyCached?.source,
				initialCheckedAt: agyFreshBootstrap ? undefined : agyCached?.checkedAt,
				initialPersisted: !agyFreshBootstrap && Boolean(agyCached),
			}),
		);
	}

	if (claudeBin) {
		const claudeDriver = new ClaudeSubDriver(claudeBin);
		drivers.push(claudeDriver);

		pi.registerProvider(
			createSubscriptionProvider({
				id: CLAUDE_PROVIDER_ID,
				name: "Claude Code",
				api: CLAUDE_API,
				baseUrl: CLAUDE_BASE_URL,
				authName: "Claude Code CLI subscription",
				authApiKey: "claude-code-subscription",
				resolveBinary: () => resolveRunnerBinary(process.env.PI_CLAUDE_SUB_BIN, "claude"),
				discover: (bin, signal) => discoverClaudeModels(bin, signal),
				streamSimple: claudeDriver.streamSimple,
				initialCatalog: claudeFreshBootstrap ?? claudeCached?.catalog,
				initialSource: claudeFreshBootstrap
					? resolveBinarySourceTag(claudeBin)
					: claudeCached?.source,
				initialCheckedAt: claudeFreshBootstrap ? undefined : claudeCached?.checkedAt,
				initialPersisted: !claudeFreshBootstrap && Boolean(claudeCached),
			}),
		);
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
