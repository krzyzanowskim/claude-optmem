import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo } from "../memo.ts";
import { ensureStore, inStore, makeSlots, projectStoreDir, resolveBackgroundConfig, savePluginOptionsFromEnv } from "../src/store.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { loadWorkerState, stateDir, updateWorkerState } from "../src/worker-state.ts";
import { makeSandbox } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

test("optmem status, status alias, recall and config work across stores", () => {
	const cwd = sandbox();
	const slots = makeSlots(cwd);
	ensureStore(slots[0].dir);
	inStore(slots[0].dir, () => runMemo(["note", "User loves Rust"]));

	const status = runOptmemCommand("", cwd);
	assert.equal(status.code, 0);
	assert.match(status.output, /global: .*1 memory/);
	assert.match(status.output, /project: .*0 memories/);
	assert.match(status.output, /auto-note on · auto-compress on · model: haiku/);
	assert.deepEqual(runOptmemCommand("status", cwd), status);

	const recall = runOptmemCommand("recall loves", cwd);
	assert.equal(recall.code, 0);
	assert.match(recall.output, /User loves Rust/);

	const missingArg = runOptmemCommand("recall", cwd);
	assert.equal(missingArg.code, 1);
	assert.match(missingArg.output, /Usage: \/optmem:optmem recall/);

	const cfg = runOptmemCommand("config global WAKE_LINES=120", cwd);
	assert.equal(cfg.code, 0);
	assert.match(inStore(slots[0].dir, () => runMemo(["config"])).output, /120/);
});

test("optmem autonote, autonap and model update settings; model clears backoffs", () => {
	const cwd = sandbox();
	const slots = makeSlots(cwd);
	assert.match(runOptmemCommand("autonote off", cwd).output, /auto-note off/);
	assert.equal(resolveBackgroundConfig().autoNote, false);

	assert.match(runOptmemCommand("autonote", cwd).output, /auto-note on/);
	assert.equal(resolveBackgroundConfig().autoNote, true);

	assert.match(runOptmemCommand("autonap off", cwd).output, /auto-compress off/);
	assert.equal(resolveBackgroundConfig().autoNap, false);

	assert.equal(runOptmemCommand("autonote maybe", cwd).code, 1);

	updateWorkerState((st) => {
		st.noteFailures = 3;
		st.noteRetryAt = Date.now() + 600000;
		st.naps[slots[0].dir] = { failures: 2, retryAt: Date.now() + 600000 };
	}, stateDir());
	assert.match(runOptmemCommand("model sonnet", cwd).output, /sonnet/);
	assert.equal(resolveBackgroundConfig().model, "sonnet");
	const st = loadWorkerState(stateDir());
	assert.equal(st.noteRetryAt, 0);
	assert.equal(st.noteFailures, 0);
	assert.deepEqual(st.naps, {});

	assert.match(runOptmemCommand("model default", cwd).output, /haiku/);
	assert.equal(resolveBackgroundConfig().model, "haiku");
	assert.equal(runOptmemCommand("bogus", cwd).code, 1);
});

test("optmem status shows background failure and backoff instead of hiding them", () => {
	const cwd = sandbox();
	const pDir = makeSlots(cwd).find((s) => s.scope === "project")!.dir;
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "pending fact " + i]); });
	updateWorkerState((st) => {
		st.noteFailures = 2;
		st.noteRetryAt = Date.now() + 120000;
		st.noteError = "model unavailable";
		st.naps[pDir] = { failures: 1, retryAt: Date.now() + 120000, lastError: "bad summary" };
	}, stateDir());
	const out = runOptmemCommand("status", cwd).output;
	assert.match(out, /model unavailable/);
	assert.match(out, /bad summary/);
});

test("optmem config works when global store and project store are the same directory", () => {
	const cwd = sandbox();
	process.env.MEMORY_DIR = projectStoreDir(cwd);
	const res = runOptmemCommand("config", cwd);
	assert.equal(res.code, 0);
	assert.match(res.output, /OptMem sizes/);
});

test("plugin options cached from hooks are used by CLI without CLAUDE_PLUGIN_OPTION env", () => {
	const cwd = sandbox();
	updateWorkerState((s) => s, stateDir());
	const hookEnv = { CLAUDE_PLUGIN_OPTION_AUTONOTE: "false", CLAUDE_PLUGIN_OPTION_AUTONAP: "true", CLAUDE_PLUGIN_OPTION_MODEL: "sonnet" } as any;
	savePluginOptionsFromEnv(hookEnv);
	const status = runOptmemCommand("status", cwd);
	assert.match(status.output, /auto-note off · auto-compress on · model: sonnet/);
	runOptmemCommand("autonote", cwd);
	assert.equal(resolveBackgroundConfig().autoNote, true);
});

function heredocCommand(): string {
	const md = readFileSync(new URL("../commands/optmem.md", import.meta.url), "utf8");
	assert.ok(md.includes('allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/src/optmem-cli.ts" *)'), md);
	assert.doesNotMatch(md, /Bash\(node:\*\)/);
	const start = md.indexOf("\nnode ");
	assert.ok(start >= 0);
	return md.slice(start + 1).trim();
}

function runSlashThroughShell(root: string, args: string): { code: number; stdout: string } {
	const cmd = heredocCommand()
		.replaceAll("${CLAUDE_PLUGIN_ROOT}", new URL("..", import.meta.url).pathname.replace(/\/$/, ""))
		.replaceAll("${CLAUDE_PROJECT_DIR}", root)
		.replace("$ARGUMENTS", () => args);
	const r = execFileSync("/bin/sh", ["-c", cmd], { cwd: root, encoding: "utf8" });
	return { code: 0, stdout: r };
}

test("slash command passes args via heredoc with no glob, pipe, dollar or backtick interpretation", () => {
	const root = sandbox();
	writeFileSync(join(root, "foobar1"), "");
	writeFileSync(join(root, "foobar2"), "");
	const slots = makeSlots(root);
	ensureStore(slots[1].dir);
	inStore(slots[1].dir, () => {
		runMemo(["note", "The literal token foo*glob appears here"]);
		runMemo(["note", "Server costs $5 per month"]);
		runMemo(["note", "Uses postgres database"]);
	});

	assert.match(runSlashThroughShell(root, "recall foo*").stdout, /foo\*glob appears here/);
	assert.match(runSlashThroughShell(root, "recall postgres|mysql").stdout, /Uses postgres database/);
	assert.match(runSlashThroughShell(root, "recall costs \\$5").stdout, /costs \$5 per month/);
	runSlashThroughShell(root, "recall `touch pwned`x");
	assert.equal(existsSync(join(root, "pwned")), false, "backticks must not execute");
});

test("optmem-cli entry reads heredoc stdin when invoked without argv", () => {
	sandbox();
	const cli = new URL("../src/optmem-cli.ts", import.meta.url).pathname;
	const out = execFileSync(process.execPath, [cli], { input: "status\n", encoding: "utf8", env: { ...process.env } });
	assert.match(out, /global:/);
});
