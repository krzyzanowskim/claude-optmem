import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSessionState, updateSessionState } from "../src/worker-state.ts";

export function setMarker(id: string, marker: string | null, dir?: string): void {
	updateSessionState(id, (s) => {
		s.marker = marker;
	}, dir);
}

export function getMarker(id: string, dir?: string): { found: boolean; marker: string | null } {
	const s = getSessionState(id, dir);
	return { found: Object.hasOwn(s, "marker"), marker: typeof s.marker === "string" ? s.marker : null };
}

export function clearFakeEnv(): void {
	for (const k of Object.keys(process.env)) {
		if (k.startsWith("FAKE_") || k.startsWith("CLAUDE_PLUGIN_OPTION")) delete process.env[k];
	}
	process.env.CLAUDE_OPTMEM_CLAUDE_BIN = "/usr/bin/false";
}

export function makeSandbox(tag: string, cleanups: string[]): string {
	const root = mkdtempSync(join(tmpdir(), `optmem-t-${tag}-`));
	cleanups.push(root);
	process.env.HOME = root;
	process.env.CLAUDE_OPTMEM_STATE_DIR = join(root, "state");
	process.env.CLAUDE_OPTMEM_SETTINGS = join(root, "settings.json");
	delete process.env.MEMORY_DIR;
	delete process.env.CLAUDE_PROJECT_DIR;
	delete process.env.CLAUDE_OPTMEM_WORKER;
	delete process.env.CLAUDE_OPTMEM_MODEL_TIMEOUT_MS;
	delete process.env.CLAUDE_CODE_ENTRYPOINT;
	clearFakeEnv();
	return root;
}

export function installFakeClaude(root: string): string {
	clearFakeEnv();
	const fixture = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
	chmodSync(fixture, 0o755);
	const logFile = join(root, "fake-claude-calls.log");
	process.env.CLAUDE_OPTMEM_CLAUDE_BIN = fixture;
	process.env.FAKE_CLAUDE_LOG = logFile;
	return logFile;
}
