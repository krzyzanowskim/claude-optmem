import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo } from "../memo.ts";
import { ensureStore, inStore, lastTranscriptUuid, loadSettingsError, makeSlots, projectStoreDir, resolveBackgroundConfig, runMemoTool, saveSettings } from "../src/store.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { runWorker } from "../src/worker.ts";
import { acquireWorkerRunLock, loadWorkerState, stateDir, updateWorkerState } from "../src/worker-state.ts";
import { setMarker, makeSandbox } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

test("memo wake tool strips trailing compression task when background healthy and keeps it when autoNap off", () => {
	const root = sandbox("wakestrip");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact number " + i]); });
	saveSettings({ autoNap: true });
	const wOn = runMemoTool({ command: "wake", scope: "project", args: [] }, repo);
	assert.match(wOn.text, /You are awake\./);
	assert.doesNotMatch(wOn.text, /Compress memories #|Run: memo nap/);

	saveSettings({ autoNap: false });
	const wOff = runMemoTool({ command: "wake", scope: "project", args: [] }, repo);
	assert.match(wOff.text, /Compress memories #/);
});

test("bare nap read keeps store failure backoff while summary submit clears it", () => {
	const root = sandbox("barekeep");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const s = makeSlots(repo)[1];
	ensureStore(s.dir);
	inStore(s.dir, () => { runMemo(["note", "one"]); runMemo(["note", "two"]); });
	updateWorkerState((st) => {
		st.naps[s.dir] = { failures: 4, retryAt: Date.now() + 600_000, lastError: "boom" };
	}, stateDir());

	runMemoTool({ command: "nap", args: [] }, repo);
	const afterBare = loadWorkerState(stateDir()).naps[s.dir];
	assert.equal(afterBare?.failures, 4, "read-only nap must not clear failure backoff");

	const prompt = inStore(s.dir, () => runMemo(["nap"])).output;
	const range = prompt.match(/#(\d+-\d+)/)![1];
	runMemoTool({ command: "nap", scope: "project", args: [range, "agent summary"] }, repo);
	assert.equal(loadWorkerState(stateDir()).naps[s.dir], undefined, "submitting a summary clears backoff");
});

test("unscoped recall and search return healthy store results when other store cannot be created", () => {
	const root = sandbox("partialrecall");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => runMemo(["note", "Pineapple healthy project fact"]));
	const blocker = join(root, "blocker-file");
	writeFileSync(blocker, "x");
	process.env.MEMORY_DIR = join(blocker, "memory");

	const rec = runMemoTool({ command: "recall", args: ["Pineapple"] }, repo);
	assert.equal(rec.isError, false, rec.text);
	assert.match(rec.text, /Pineapple healthy project fact/);
	assert.match(rec.text, /global/i);

	const sr = runMemoTool({ command: "search", args: ["Pineapple"] }, repo);
	assert.equal(sr.isError, false, sr.text);
	assert.match(sr.text, /Pineapple healthy project fact/);

	const cli = runOptmemCommand("recall Pineapple", repo);
	assert.equal(cli.code, 0);
	assert.match(cli.output, /Pineapple healthy project fact/);
});

test("stale compression run lock is reclaimed after ttl while fresh run lock blocks second acquirer", () => {
	const root = sandbox("runlock");
	const d = join(root, "state");
	const first = acquireWorkerRunLock(d, 50_000);
	assert.ok(first);
	try {
		assert.equal(acquireWorkerRunLock(d, 50_000), null, "fresh lock not stolen");
	} finally {
		first.release();
	}

	const held = acquireWorkerRunLock(d, 50_000);
	assert.ok(held);
	const lockPath = join(d, "worker.run.lock");
	const old = new Date(Date.now() - 60_000);
	utimesSync(lockPath, old, old);
	const reclaimed = acquireWorkerRunLock(d, 50_000);
	assert.ok(reclaimed, "stale lock older than ttl reclaimed");
	reclaimed.release();
	held.release();
});

test("worker touches compression run lock mtime between model calls so it never ages out mid-loop", () => {
	const root = sandbox("touchloop");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const mtimesFile = join(root, "mtimes.log");
	const bin = join(root, "fake-claude.mjs");
	writeFileSync(bin, `#!${process.execPath}
import { appendFileSync, readFileSync, statSync } from "node:fs";
readFileSync(0, "utf8");
if (!process.argv.includes("--json-schema")) {
  const lockP = process.env.CLAUDE_OPTMEM_STATE_DIR + "/worker.run.lock";
  const m = statSync(lockP).mtimeMs;
  appendFileSync(${JSON.stringify(mtimesFile)}, String(m) + "\\n");
}
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8);
console.log("summary of block facts");
`);
	chmodSync(bin, 0o755);
	process.env.CLAUDE_OPTMEM_CLAUDE_BIN = bin;
	saveSettings({ autoNote: false });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 12; i++) runMemo(["note", "fact " + i]); });

	runWorker({ cwd: repo, compressOnly: true });
	const ms = readFileSync(mtimesFile, "utf8").trim().split("\n").map(Number);
	assert.ok(ms.length >= 4, "multiple nap calls ran");
	assert.ok(new Set(ms).size >= 2, "lock mtime advanced between model calls (touch called)");
});

test("model call timeout is enforced and worker records failure instead of hanging", () => {
	const root = sandbox("timeout");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const bin = join(root, "slow-claude.mjs");
	writeFileSync(bin, `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000); console.log("{}"); });
`);
	chmodSync(bin, 0o755);
	process.env.CLAUDE_OPTMEM_CLAUDE_BIN = bin;
	process.env.CLAUDE_OPTMEM_MODEL_TIMEOUT_MS = "400";
	saveSettings({ autoNote: true, autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "A long durable user preference statement that will trigger one background model call for memory distillation." } }) + "\n");

	const start = Date.now();
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const elapsed = Date.now() - start;
	assert.ok(elapsed < 4_000, `model timeout not enforced: took ${elapsed}ms`);
	const st = loadWorkerState(stateDir());
	assert.equal(st.noteFailures, 1, "timed out model call recorded as note failure");
	assert.ok(st.noteError, "timeout error message recorded");
});

test("worker passes CLAUDE_OPTMEM_WORKER=1 env to helper model child to prevent hook recursion", () => {
	const root = sandbox("recurseenv");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const envLog = join(root, "env.log");
	const bin = join(root, "fake-claude.mjs");
	writeFileSync(bin, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(envLog)}, String(process.env.CLAUDE_OPTMEM_WORKER) + "\\n");
if (process.argv.includes("--json-schema")) console.log(JSON.stringify({ structured_output: { save: false, scope: "project", line: "" } }));
else console.log("summary line");
`);
	chmodSync(bin, 0o755);
	process.env.CLAUDE_OPTMEM_CLAUDE_BIN = bin;
	saveSettings({ autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 4; i++) runMemo(["note", "fact " + i]); });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "A long durable user preference statement long enough to trigger the background note model call." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const vals = readFileSync(envLog, "utf8").trim().split("\n").filter(Boolean);
	assert.ok(vals.length >= 2, "both note and nap child calls ran");
	assert.ok(vals.every((v) => v === "1"), "every helper child gets CLAUDE_OPTMEM_WORKER=1: " + vals.join(","));
});

test("expired note backoff is not reported as active backing off until past time", () => {
	const root = sandbox("expnote");
	const repo = join(root, "repo");
	updateWorkerState((st) => {
		st.noteFailures = 2;
		st.noteRetryAt = Date.now() - 3_600_000;
		st.noteError = "past model failure";
	}, stateDir());
	const status = runOptmemCommand("status", repo).output;
	assert.doesNotMatch(status, /auto-note backing off until/);
	assert.match(status, /past model failure/);
});

test("unresolvable trailing leafUuid falls back to last real uuid instead of null", () => {
	const entries = [
		{ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "hi" } },
		{ type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: "hello" } },
		{ type: "last-prompt", leafUuid: "missing-uuid" },
	];
	assert.equal(lastTranscriptUuid(entries), "a1");
});

test("settings file that is array, primitive or has invalid field types is never overwritten and fails safe to off", () => {
	for (const bad of ["[]", '"off"', "null", '{"autoNote":"off"}']) {
		const root = sandbox("settypes");
		const f = process.env.CLAUDE_OPTMEM_SETTINGS!;
		writeFileSync(f, bad);
		const r = runOptmemCommand("autonote off", root);
		assert.equal(r.code, 1, `expected error for settings ${bad}`);
		assert.equal(readFileSync(f, "utf8"), bad, "settings file left unchanged");
		assert.ok(loadSettingsError(), "loadSettingsError set for " + bad);
		const cfg = resolveBackgroundConfig();
		assert.equal(cfg.autoNote, false);
		assert.equal(cfg.autoNap, false);
		cleanups.pop() && rmSync(root, { recursive: true, force: true });
	}
});
