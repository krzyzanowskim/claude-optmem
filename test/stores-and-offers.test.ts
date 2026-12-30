import assert from "node:assert/strict";import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo } from "../memo.ts";
import { collectTail, ensureStore, inStore, makeSlots, memoryBlock, runMemoTool, saveSettings, sessionContextBlock } from "../src/store.ts";
import { handleSessionStart, handleStop, handleUserPromptSubmit } from "../src/hook.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { runWorker } from "../src/worker.ts";
import { acquireWorkerRunLock, loadWorkerState, stateDir, updateWorkerState } from "../src/worker-state.ts";
import { getMarker, setMarker, makeSandbox, installFakeClaude as baseFakeClaude } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

function installFake(root: string): string {
	return baseFakeClaude(root);
}

test("project compression still offered on prompts after global offer is skipped by agent", () => {
	const root = sandbox("offerskip");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const slots = makeSlots(repo);
	for (const s of slots) {
		ensureStore(s.dir);
		inStore(s.dir, () => { runMemo(["note", "fact one"]); runMemo(["note", "fact two"]); });
	}
	saveSettings({ autoNap: false });

	const start = handleSessionStart({ session_id: "s", cwd: repo, source: "startup" }, { spawnWorker() {} });
	assert.match(start.hookSpecificOutput?.additionalContext ?? "", /\(global memory\)/);
	const seen: string[] = [];
	for (let i = 0; i < 3; i++) {
		const r = handleUserPromptSubmit({ session_id: "s", cwd: repo });
		const c = r.hookSpecificOutput?.additionalContext ?? "";
		if (c) seen.push(c);
	}
	assert.ok(seen.some((c) => c.includes("(project memory)")), `project compression offered on prompts, got ${JSON.stringify(seen)}`);
});

test("bare nap read does not re-arm the same compression offer in prompts", () => {
	const root = sandbox("barenap");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const s = makeSlots(repo)[1];
	ensureStore(s.dir);
	inStore(s.dir, () => { runMemo(["note", "a"]); runMemo(["note", "b"]); });
	saveSettings({ autoNap: false });
	handleSessionStart({ session_id: "s", cwd: repo, source: "startup" }, { spawnWorker() {} });
	assert.deepEqual(handleUserPromptSubmit({ session_id: "s", cwd: repo }), {});
	runMemoTool({ command: "nap", args: [] }, repo);
	assert.deepEqual(handleUserPromptSubmit({ session_id: "s", cwd: repo }), {}, "bare nap read must not re-arm offer");
});

test("malformed settings file keeps auto-note and auto-compress off, blocks model calls, and warns in status", () => {
	const root = sandbox("badoff");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = installFake(root);
	saveSettings({ autoNote: false, autoNap: false });
	let spawned = 0;
	handleStop({ session_id: "a", cwd: repo }, { spawnWorker() { spawned++; } });
	assert.equal(spawned, 0, "valid opt-out spawns nothing");

	writeFileSync(process.env.CLAUDE_OPTMEM_SETTINGS!, '{"autoNote": false, "autoNap": false,}');
	handleStop({ session_id: "b", cwd: repo }, { spawnWorker() { spawned++; } });
	assert.equal(spawned, 0, "malformed settings must not flip opt-out back to spawning workers");

	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "A sufficiently long user exchange with durable preferences that would normally trigger distillation." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	assert.equal(existsSync(log), false, "worker made zero model calls when settings malformed");

	const status = runOptmemCommand("status", repo).output;
	assert.match(status, /auto-note off · auto-compress off/);
	assert.match(status, /settings/i);
});

test("50 newer sessions do not evict an idle live session marker and 40-day-old files are age-pruned", () => {
	const root = sandbox("prune");
	const d = stateDir();
	setMarker("live", "u1", d);
	for (let i = 0; i < 60; i++) setMarker("other-" + i, "m" + i, d);
	assert.deepEqual(getMarker("live", d), { found: true, marker: "u1" });

	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = installFake(root);
	saveSettings({ autoNap: false });
	setMarker("worker-live", null, d);
	for (let i = 0; i < 55; i++) setMarker("burst-" + i, "x", d);
	const t = join(root, "live.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "uLive", message: { role: "user", content: "LIVE durable user preference to always pin production dependencies to exact versions in package.json." } }) + "\n");
	runWorker({ sessionId: "worker-live", transcriptPath: t, cwd: repo });
	assert.ok(existsSync(log), "live session not evicted by 55 newer sessions");

	const sessionsDir = join(d, "sessions");
	const files = readdirSyncNames(sessionsDir);
	const target = files[0];
	const full = join(sessionsDir, target);
	const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
	utimesSync(full, old, old);
	const stamp = join(d, "sessions.pruned");
	if (existsSync(stamp)) utimesSync(stamp, old, old);
	setMarker("trigger-after-age", "m", d);
	assert.equal(existsSync(full), false, "40-day-old session file age-pruned");
});

function readdirSyncNames(p: string): string[] {
	return readdirSync(p).filter((f) => f.endsWith(".json")).sort();
}

test("rewinding one turn distills new exchange without re-sending pre-session or pre-rewind old history", () => {
	const entries = [
		{ type: "user", uuid: "oldU", parentUuid: null, message: { role: "user", content: "OLD HISTORY from last month about something else entirely" } },
		{ type: "assistant", uuid: "oldA", parentUuid: "oldU", message: { role: "assistant", content: [{ type: "text", text: "old answer from last month" }] } },
		{ type: "user", uuid: "rwU", parentUuid: "oldA", message: { role: "user", content: "Rewind point question" } },
		{ type: "assistant", uuid: "markerA", parentUuid: "rwU", message: { role: "assistant", content: [{ type: "text", text: "abandoned answer" }] } },
		{ type: "user", uuid: "newU", parentUuid: "rwU", message: { role: "user", content: "New exchange after rewinding one turn, long enough to dispatch now." } },
		{ type: "assistant", uuid: "newA", parentUuid: "newU", message: { role: "assistant", content: [{ type: "text", text: "fresh answer" }] } },
	];
	const out = collectTail(entries, "markerA");
	assert.ok(out.text.includes("New exchange after rewinding one turn"));
	assert.ok(!out.text.includes("OLD HISTORY"), "pre-rewind history not re-sent");
	assert.ok(!out.text.includes("abandoned answer"), "abandoned branch answer not re-sent");
});

test("marker advances monotonically across sequential worker runs as transcript grows", () => {
	const root = sandbox("marker");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	installFake(root);
	saveSettings({ autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "First message with enough durable content to trigger background distillation of this preference." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const m1 = getMarker("s", stateDir()).marker;
	writeFileSync(t, readFileSync(t, "utf8") + JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: "Second follow-up message with additional durable context about the same project convention." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const m2 = getMarker("s", stateDir()).marker;
	assert.equal(m1, "u1");
	assert.equal(m2, "u2");
});

test("agent nap via memo tool clears store backoff and expired backoff is not shown as active backoff", () => {
	const root = sandbox("backoff");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const s = makeSlots(repo)[1];
	ensureStore(s.dir);
	inStore(s.dir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact " + i]); });
	inStore(s.dir, () => runMemo(["nap"]));

	updateWorkerState((st) => {
		st.naps[s.dir] = { failures: 1, retryAt: Date.now() + 600_000, lastError: "boom" };
	}, stateDir());
	runMemoTool({ command: "nap", args: [] }, repo);
	const prompt = inStore(s.dir, () => runMemo(["nap"])).output;
	const range = prompt.match(/#(\d+-\d+)/)![1];
	const r = runMemoTool({ command: "nap", scope: "project", args: [range, "summary from agent"] }, repo);
	assert.equal(r.isError, false);
	assert.equal(loadWorkerState(stateDir()).naps[s.dir], undefined, "successful agent nap clears backoff entry");

	updateWorkerState((st) => {
		st.naps[s.dir] = { failures: 1, retryAt: Date.now() - 5_000, lastError: "old" };
	}, stateDir());
	assert.doesNotMatch(runOptmemCommand("status", repo).output, /backing off until/);
});



test("large session block does not tell agent to wake a store still marked rebuilding", () => {
	const root = sandbox("conflict");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const slots = makeSlots(repo);
	ensureStore(slots[0].dir);
	inStore(slots[0].dir, () => {
		for (let i = 0; i < 60; i++) runMemo(["note", `fact ${i} ` + "word ".repeat(20)]);
	});
	slots[0].wake = { text: Array.from({ length: 40 }, (_, i) => `#${i} line`).join("\n") + "\n" + "x".repeat(6000), refused: false, limit: 280 };
	slots[1].wake = { text: "Cannot wake: ... Do the 116 compressions below.\nCompress memories #0-1 ...", refused: true, limit: 280 };
	const block = memoryBlock(slots);
	assert.doesNotMatch(block, /Compress memories #0-1/);
	const big = sessionContextBlock(slots);
	const projSection = big.split("### ").find((p) => p.includes("Project memory")) ?? "";
	assert.ok(!projSection.includes('command "wake"'), `rebuilding project section must not instruct wake: ${projSection}`);
});



test("failed store init surfaces underlying init error rather than misleading No memory message", () => {
	const root = sandbox("initfail");
	const blocker = join(root, "blocker-file");
	writeFileSync(blocker, "not a directory");
	process.env.MEMORY_DIR = join(blocker, "memory");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const out = handleSessionStart({ session_id: "s", cwd: repo, source: "startup" }, { spawnWorker() {} });
	const msg = String(out.systemMessage ?? "") + String(out.hookSpecificOutput?.additionalContext ?? "");
	assert.ok(!msg.includes("No memory at"), `init failure reported as No memory: ${msg}`);
	assert.ok(msg.length > 0);
});

test("worker recursion guard blocks all hook paths and worker run lock touch extends lease", () => {
	const root = sandbox("guard");
	process.env.CLAUDE_OPTMEM_WORKER = "1";
	let spawned = 0;
	assert.deepEqual(handleSessionStart({ session_id: "s", cwd: "/tmp" }, { spawnWorker() { spawned++; } }), {});
	assert.deepEqual(handleStop({ session_id: "s", cwd: "/tmp" }, { spawnWorker() { spawned++; } }), {});
	assert.deepEqual(handleUserPromptSubmit({ session_id: "s", cwd: "/tmp" }), {});
	assert.equal(spawned, 0);
	delete process.env.CLAUDE_OPTMEM_WORKER;

	const d = join(root, "lockdir");
	const l = acquireWorkerRunLock(d, 300);
	assert.ok(l);
	const firstMtime = statSyncMtime(join(d, "worker.run.lock"));
	const start = Date.now();
	while (Date.now() - start < 200) {}
	l.touch();
	const secondMtime = statSyncMtime(join(d, "worker.run.lock"));
	assert.ok(secondMtime > firstMtime, "touch updates lock mtime");
	l.release();
});

function statSyncMtime(p: string): number {
	return statSync(p).mtimeMs;
}

test("relative import resolves against cwd and compact summary text excluded from tail", () => {
	const root = sandbox("importrel");
	const otherCwd = mkdtempSync(join(tmpdir(), "optmem-other-cwd-"));
	cleanups.push(otherCwd);
	writeFileSync(join(root, "batch.txt"), "2026-01-01 Imported fact from relative file\n");
	const r = runMemoTool({ command: "import", args: ["batch.txt"] }, root);
	assert.equal(r.isError, false, r.text);
	assert.match(runMemoTool({ command: "recall", args: ["relative file"] }, root).text, /Imported fact/);

	const tail = collectTail([
		{ type: "user", uuid: "s1", isCompactSummary: true, message: { role: "user", content: "SUMMARY_META_TEXT should not be distilled" } },
		{ type: "user", uuid: "u9", message: { role: "user", content: "Real user question after compaction boundary for durable preference distillation." } },
	], null);
	assert.ok(!tail.text.includes("SUMMARY_META_TEXT"), "compact summary metadata text excluded from distill tail");
});
