import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo, stats } from "../memo.ts";
import { collectTail, ensureStore, inStore, makeSlots, projectStoreDir, runMemoTool, saveSettings, sessionContextBlock, wakeAll } from "../src/store.ts";
import { handleSessionStart } from "../src/hook.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { runWorker } from "../src/worker.ts";
import { loadWorkerState, stateDir, updateWorkerState } from "../src/worker-state.ts";
import { setMarker, makeSandbox, installFakeClaude as baseFakeClaude } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

function fakeClaude(root: string, noteLine?: string, delayMs = 0): string {
	const log = baseFakeClaude(root);
	if (noteLine !== undefined) process.env.FAKE_CLAUDE_NOTE_JSON = JSON.stringify({ save: true, scope: "project", line: noteLine });
	if (delayMs) process.env.FAKE_CLAUDE_DELAY = String(delayMs);
	return log;
}

test("user prompt followed by more than 4MB of tool output is still distilled", () => {
	const root = sandbox("bigtranscript");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = fakeClaude(root);
	saveSettings({ autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	const user = JSON.stringify({ type: "user", uuid: "u-big", message: { role: "user", content: "Remember this crucial project convention UNIQUE_PROMPT_PINEAPPLE_77 for every deployment we do." } }) + "\n";
	const bigTool = JSON.stringify({ type: "user", uuid: "t-big", message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(5 * 1024 * 1024) }] } }) + "\n";
	writeFileSync(t, user + bigTool);

	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
	assert.equal(calls.length, 1, "worker dispatched note despite 5MB trailing tool output");
	assert.ok(calls[0].includes("UNIQUE_PROMPT_PINEAPPLE_77"), "user prompt text present in distill prompt");
});

test("unwritable state directory still lets compression run, and hook/status surface problem with handoff", () => {
	const root = sandbox("rostate");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	fakeClaude(root);
	saveSettings({ autoNote: true, autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 12; i++) runMemo(["note", "durable fact number " + i]); });
	const before = inStore(pDir, () => stats()).pending;
	assert.ok(before > 0);

	const sDir = stateDir();
	mkdirSync(sDir, { recursive: true });
	chmodSync(sDir, 0o500);
	try {
		const t = join(root, "t.jsonl");
		writeFileSync(t, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "A long durable user preference statement that would try to update session marker in read-only state dir." } }) + "\n");
		const res = runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
		assert.ok(res.compressed > 0, `compression ran despite read-only state dir, got ${res.compressed}`);
		assert.ok(inStore(pDir, () => stats()).pending < before, "pending compressions decreased");
		inStore(pDir, () => { for (let i = 0; i < 4; i++) runMemo(["note", "extra pending fact " + i]); });

		const out = handleSessionStart({ session_id: "s2", cwd: repo, source: "startup" }, { spawnWorker() {} });
		const ctx = out.hookSpecificOutput?.additionalContext ?? "";
		assert.ok(out.systemMessage, "systemMessage reports state dir problem");
		assert.match(String(out.systemMessage), /state|lock|writable|permission|denied/i);
		assert.match(ctx, /a compression is due|Compress memories #/, "hook offers nap handoff when background state cannot run");

		const st = runOptmemCommand("status", repo).output;
		assert.match(st, /state (dir|directory).*not writable|state dir.*unavailable/i);
	} finally {
		chmodSync(sDir, 0o700);
	}
});


test("large store is partially inlined with newest lines after small global store while staying within budget", () => {
	const root = sandbox("partialinline");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const slots = makeSlots(repo);
	ensureStore(slots[0].dir);
	ensureStore(slots[1].dir);
	inStore(slots[0].dir, () => runMemo(["note", "Global tea preference"]));
	inStore(slots[1].dir, () => {
		for (let i = 0; i < 40; i++) runMemo(["note", `Project fact number ${i} ` + "pad".repeat(50)]);
	});
	slots[0].wake = wakeAll(slots[0].dir);
	slots[1].wake = wakeAll(slots[1].dir);
	const block = sessionContextBlock(slots);
	assert.ok(Buffer.byteLength(block, "utf8") <= 8000);
	assert.ok(block.includes("Global tea preference"), "small global store still inlined when project store large");
	assert.ok(block.includes("Project fact number 39"), "newest project lines inlined in remaining budget");

	const serverPath = new URL("../src/mcp-server.ts", import.meta.url).pathname;
	const r = spawnSync(process.execPath, [serverPath], {
		input: [
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
			JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
			JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
		].join("\n") + "\n",
		encoding: "utf8",
	});
	const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
	const desc = lines.find((m) => m.id === 2).result.tools[0].description as string;
	assert.ok(!desc.includes("Snapshots of both are already in your context"), "tool description no longer claims both always in context: " + desc.slice(0, 200));
	assert.match(desc, /deferred|wake/);
});

test("bash stdout and bash input command blocks are excluded from auto-note tail", () => {
	const entries = [
		{ type: "user", uuid: "u1", message: { role: "user", content: "Normal question about project setup conventions please." } },
		{ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Answer" }] } },
		{ type: "user", uuid: "b1", message: { role: "user", content: "<bash-stdout>STRIPE_KEY=sk_live_abc123</bash-stdout>" } },
		{ type: "user", uuid: "b2", message: { role: "user", content: "<bash-input>cat .env</bash-input>" } },
	];
	const out = collectTail(entries, "a1");
	assert.ok(!out.text.includes("STRIPE_KEY"), "bash stdout secret excluded");
	assert.ok(!out.text.includes("cat .env"), "bash input excluded");
	assert.equal(out.hasUser, false, "only bash blocks after marker has no user prompt text");
});

test("note failure backoff resets to zero after a subsequent successful note", () => {
	const root = sandbox("notereset");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	fakeClaude(root);
	saveSettings({ autoNap: false });
	const flag = join(root, "fail.flag");
	writeFileSync(flag, "1");
	process.env.FAKE_FAIL_FLAG_FILE = flag;

	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "First durable preference statement that will fail its model call for testing backoff." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	assert.equal(loadWorkerState(stateDir()).noteFailures, 1);

	rmSync(flag);
	updateWorkerState((st) => { st.noteRetryAt = 0; }, stateDir());
	writeFileSync(t, readFileSync(t, "utf8") + JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: "Second durable preference statement that should succeed and clear note failure backoff." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const st = loadWorkerState(stateDir());
	assert.equal(st.noteFailures, 0, "noteFailures reset after successful note");
	assert.equal(st.noteError, undefined, "noteError cleared after success");
});

test("optmem-cli piped output larger than 64KB is not truncated by process.exit", () => {
	const root = sandbox("clipipe");
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	const cfg = runMemoTool({ command: "config", scope: "project", args: ["PART_CHARS=500000"] }, repo);
	assert.equal(cfg.isError, false);
	const seed = join(root, "seed.txt");
	writeFileSync(seed, Array.from({ length: 300 }, (_, i) => `2026-01-01 matchword durable note ${i} ` + "z".repeat(200)).join("\n") + "\n");
	const imp = runMemoTool({ command: "import", scope: "project", args: [seed] }, repo);
	assert.equal(imp.isError, false, imp.text);

	const cliPath = new URL("../src/optmem-cli.ts", import.meta.url).pathname;
	const r = spawnSync(process.execPath, [cliPath, "recall", "matchword"], {
		cwd: repo,
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
		env: { ...process.env },
	});
	assert.equal(r.status, 0);
	assert.ok(Buffer.byteLength(r.stdout, "utf8") > 70_000, `expected >70KB stdout, got ${Buffer.byteLength(r.stdout, "utf8")}`);
	assert.match(r.stdout.trim(), /300 match/);
});
