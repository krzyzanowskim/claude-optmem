import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo, stats } from "../memo.ts";
import { ensureStore, inStore, makeSlots, projectStoreDir, resolveBackgroundConfig, runMemoTool, saveSettings } from "../src/store.ts";
import { handleSessionStart, handleUserPromptSubmit, spawnDetachedWorker } from "../src/hook.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { runWorker } from "../src/worker.ts";
import { stateDir, updateWorkerState } from "../src/worker-state.ts";
import { setMarker, makeSandbox, installFakeClaude as baseFakeClaude } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

function fakeClaude(root: string): string {
	return baseFakeClaude(root);
}

function readCalls(log: string): { note: boolean; input: string; workerEnv: string }[] {
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("stale leafUuid hint earlier in transcript does not freeze branch or skip later exchanges", () => {
	const root = sandbox("leafstale");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = fakeClaude(root);
	process.env.FAKE_CLAUDE_COUNTER_FILE = join(root, "counter.txt");
	saveSettings({ autoNap: false });

	const t = join(root, "t.jsonl");
	const u = (id: string, parent: string | null, text: string) => JSON.stringify({ type: "user", uuid: id, parentUuid: parent, message: { role: "user", content: text } }) + "\n";
	const a = (id: string, parent: string, text: string) => JSON.stringify({ type: "assistant", uuid: id, parentUuid: parent, message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
	writeFileSync(t, u("u1", null, "hi") + a("a1", "u1", "hello") + JSON.stringify({ type: "last-prompt", leafUuid: "a1" }) + "\n");
	handleSessionStart({ session_id: "s", cwd: repo, transcript_path: t, source: "resume" }, { spawnWorker() {} });
	let lastId = "a1";
	for (let turn = 1; turn <= 3; turn++) {
		const uid = "u" + (turn + 1), aid = "a" + (turn + 1);
		writeFileSync(t, readFileSync(t, "utf8") + u(uid, lastId, `Turn ${turn} durable project preference about always enabling strict lint rules in every repository.`) + a(aid, uid, "ack"));
		lastId = aid;
		runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	}
	const noteCalls = readCalls(log).filter((c) => c.note);
	assert.equal(noteCalls.length, 3, "all three exchanges after stale leafUuid distilled");
});

test("failing compression still hands work to agent and note shows task after backoff timer expires", () => {
	const root = sandbox("stalled");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact " + i]); });
	saveSettings({ autoNap: true });
	updateWorkerState((st) => {
		st.naps[p.dir] = { failures: 2, retryAt: Date.now() - 120_000, lastError: "still broken" };
	}, stateDir());

	const prompt = handleUserPromptSubmit({ session_id: "s", cwd: repo });
	assert.match(prompt.hookSpecificOutput?.additionalContext ?? "", /Compress memories #/);
	inStore(p.dir, () => runMemo(["note", "another fact"]));
	const noteReply = runMemoTool({ command: "note", scope: "project", args: ["one more fact"] }, repo);
	assert.match(noteReply.text, /Compress memories #/, "note does not hide task as healthy while store failing");
});

test("SessionStart caches plugin options so calls without env vars still see them", () => {
	const root = sandbox("optcache");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	process.env.CLAUDE_PLUGIN_OPTION_AUTONOTE = "false";
	process.env.CLAUDE_PLUGIN_OPTION_AUTONAP = "false";
	process.env.CLAUDE_PLUGIN_OPTION_MODEL = "sonnet";
	handleSessionStart({ session_id: "s", cwd: repo, transcript_path: "", source: "startup" }, { spawnWorker() {} });
	delete process.env.CLAUDE_PLUGIN_OPTION_AUTONOTE;
	delete process.env.CLAUDE_PLUGIN_OPTION_AUTONAP;
	delete process.env.CLAUDE_PLUGIN_OPTION_MODEL;

	const cfg = resolveBackgroundConfig();
	assert.equal(cfg.autoNote, false);
	assert.equal(cfg.autoNap, false);
	assert.equal(cfg.model, "sonnet");
});

test("spawnDetachedWorker with compressOnly runs real worker that skips note distillation", async () => {
	const root = sandbox("spawnco");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = fakeClaude(root);
	saveSettings({ autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "seed fact " + i]); });
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u-new", message: { role: "user", content: "A long durable exchange line that would be auto-noted if worker were not compress-only mode." } }) + "\n");
	setMarker("s", null, stateDir());
	spawnDetachedWorker({ sessionId: "s", transcriptPath: t, cwd: repo, compressOnly: true });

	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const calls = readCalls(log);
		const hasWork = calls.length > 0;
		let running = true;
		if (hasWork) {
			const ps = execFileSync("ps", ["-ax", "-o", "args="], { encoding: "utf8" });
			running = ps.split("\n").some((l) => l.includes("worker.ts") && l.includes(repo) && !l.includes("ps -ax"));
		}
		if (hasWork && !running) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	const calls = readCalls(log);
	assert.ok(calls.some((c) => !c.note), "worker actually ran compression model calls (hasWork)");
	assert.equal(calls.filter((c) => c.note).length, 0, "compress-only worker made zero note model calls");
	assert.equal(inStore(pDir, () => stats()).pending, 0, "compress-only worker compressed pending blocks");
});

test("auto-note prompt includes already-known memories from stores", () => {
	const root = sandbox("known");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = fakeClaude(root);
	saveSettings({ autoNap: false });
	const g = makeSlots(repo)[0];
	ensureStore(g.dir);
	inStore(g.dir, () => runMemo(["note", "Existing global fact about enjoying tea"]));
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "A new exchange about coffee brewing methods and morning routines that is long enough to distill." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const calls = readCalls(log).filter((c) => c.note);
	assert.equal(calls.length, 1);
	assert.match(calls[0].input, /Already known/);
	assert.match(calls[0].input, /enjoying tea/);
});

test("over-long auto-note line from model is trimmed to store byte limit so note succeeds", () => {
	const root = sandbox("longnote");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const longLine = "durable prefix ".padEnd(650, "x");
	fakeClaude(root);
	process.env.FAKE_CLAUDE_NOTE_JSON = JSON.stringify({ save: true, scope: "project", line: longLine });
	saveSettings({ autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "A durable preference statement that should be trimmed to fit the memory entry byte limit cleanly." } }) + "\n");
	const res = runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	assert.equal(res.noted, 1, "long note trimmed instead of rejected for length");
	const pDir = projectStoreDir(repo);
	const rec = inStore(pDir, () => runMemo(["recall", "durable prefix"])).output;
	assert.match(rec, /durable prefix/);
	const line = rec.split("\n").find((l) => l.startsWith("#"))!;
	assert.ok(Buffer.byteLength(line) <= 280 + 20, "line within budget: " + Buffer.byteLength(line));
});

test("over-long nap summary from model is trimmed to block byte limit so compression succeeds", () => {
	const root = sandbox("longnap");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const longSummary = "summary text ".padEnd(400, "y");
	fakeClaude(root);
	process.env.FAKE_CLAUDE_NAP_REPLY = longSummary;
	saveSettings({ autoNote: false });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact " + i]); });
	const before = inStore(pDir, () => stats()).pending;
	const res = runWorker({ cwd: repo, compressOnly: true });
	assert.ok(res.compressed >= 1, "long summary trimmed so nap succeeded");
	assert.ok(inStore(pDir, () => stats()).pending < before);
});

test("control characters and NUL in model note line are stripped so note saves cleanly", () => {
	const root = sandbox("ctrlnote");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	fakeClaude(root);
	process.env.FAKE_CLAUDE_NOTE_JSON = JSON.stringify({ save: true, scope: "project", line: "Clean\u0000 memory\u0007 line" });
	saveSettings({ autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "A durable user preference with control characters in model output to verify sanitization." } }) + "\n");
	const res = runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	assert.equal(res.noted, 1, "control chars stripped so note accepted");
	const pDir = projectStoreDir(repo);
	const rec = inStore(pDir, () => runMemo(["recall", "Clean"])).output;
	assert.match(rec, /Clean memory line/);
	assert.ok(!rec.includes("\u0007"));
});

test("delete and supersede re-arm compression handoff offer", () => {
	const root = sandbox("reoffer");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => { runMemo(["note", "first fact"]); runMemo(["note", "second fact"]); });
	saveSettings({ autoNap: false });
	handleSessionStart({ session_id: "s", cwd: repo, source: "startup" }, { spawnWorker() {} });
	assert.deepEqual(handleUserPromptSubmit({ session_id: "s", cwd: repo }), {});

	runMemoTool({ command: "supersede", scope: "project", args: ["0", "first fact updated"] }, repo);
	const afterSup = handleUserPromptSubmit({ session_id: "s", cwd: repo });
	assert.ok(afterSup.hookSpecificOutput?.additionalContext, "supersede re-arms offer");

	handleSessionStart({ session_id: "s", cwd: repo, source: "compact" }, { spawnWorker() {} });
	assert.deepEqual(handleUserPromptSubmit({ session_id: "s", cwd: repo }), {});
	runMemoTool({ command: "delete", scope: "project", args: ["0"] }, repo);
	const afterDel = handleUserPromptSubmit({ session_id: "s", cwd: repo });
	assert.ok(afterDel.hookSpecificOutput?.additionalContext, "delete re-arms offer");
});

test("autonap on with one broken store still returns success and starts compression for healthy store", () => {
	const root = sandbox("autonapbroken");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact " + i]); });
	const blocker = join(root, "blocker");
	writeFileSync(blocker, "file");
	process.env.MEMORY_DIR = join(blocker, "gm");

	const spawned: unknown[] = [];
	const r = runOptmemCommand("autonap on", repo, { spawnWorker: (w) => spawned.push(w) });
	assert.equal(r.code, 0, r.output);
	assert.equal(spawned.length, 1);
});

test("status omits compression error lines when store has zero pending compressions", () => {
	const root = sandbox("nopend");
	const repo = join(root, "repo");
	const slots = makeSlots(repo);
	ensureStore(slots[1].dir);
	inStore(slots[1].dir, () => runMemo(["note", "single settled-free fact"]));
	updateWorkerState((st) => {
		st.naps[slots[1].dir] = { failures: 3, retryAt: Date.now() - 1000, lastError: "stale external error" };
	}, stateDir());
	const status = runOptmemCommand("status", repo).output;
	assert.doesNotMatch(status, /stale external error/);
	assert.doesNotMatch(status, /backing off until/);
});

test("SessionStart without existing transcript file does not cause old history to be distilled", () => {
	const root = sandbox("notxp");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = fakeClaude(root);
	saveSettings({ autoNap: false });
	const t = join(root, "not-yet.jsonl");
	handleSessionStart({ session_id: "s", cwd: repo, transcript_path: t, source: "resume" }, { spawnWorker() {} });
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "old1", message: { role: "user", content: "Old pre-session history that must never be distilled into memory." } }) + "\n" + JSON.stringify({ type: "assistant", uuid: "olda", message: { role: "assistant", content: [{ type: "text", text: "old answer from before session started here." }] } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	assert.equal(readCalls(log).length, 0, "pre-session history not distilled after transcript appears");
	writeFileSync(t, readFileSync(t, "utf8") + JSON.stringify({ type: "user", uuid: "new1", message: { role: "user", content: "Fresh new preference after session start: always use trailing commas in JSON5 config files for this project." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const calls = readCalls(log);
	assert.equal(calls.length, 1, "next new exchange after initialization distilled");
	assert.ok(calls[0].input.includes("trailing commas") && !calls[0].input.includes("Old pre-session history"), "only new exchange sent");
});

test("missing or empty command in memo tool returns isError true", () => {
	const root = sandbox("nocmd");
	assert.equal(runMemoTool({ command: "" } as any, root).isError, true);
	assert.equal(runMemoTool({} as any, root).isError, true);
});
