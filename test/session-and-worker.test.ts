import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo } from "../memo.ts";
import { ensureStore, inStore, makeSlots, projectStoreDir, runMemoTool, saveSettings } from "../src/store.ts";
import { handleSessionStart, handleUserPromptSubmit } from "../src/hook.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { runWorker } from "../src/worker.ts";
import { acquireWorkerRunLock, loadWorkerState, stateDir } from "../src/worker-state.ts";
import { setMarker, makeSandbox, installFakeClaude as baseFakeClaude } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

function installFakeClaude(root: string): string {
	return baseFakeClaude(root);
}

function napAll(dir: string): void {
	inStore(dir, () => {
		for (let i = 0; i < 5000; i++) {
			const r = runMemo(["nap"]);
			const x = r.output.match(/^Compress memories #(\d+-\d+)/);
			if (!x) break;
			runMemo(["nap", x[1], "summary of block with several words"]);
		}
	});
}


test("refused snapshot refresh belongs to each session and never lost across projects or sessions, and stays small", () => {
	const root = sandbox("refused");
	const A = join(root, "A"), B = join(root, "B");
	mkdirSync(join(A, ".git"), { recursive: true });
	mkdirSync(join(B, ".git"), { recursive: true });
	const dir = projectStoreDir(A);
	ensureStore(dir);
	const seed = join(root, "seed.txt");
	writeFileSync(seed, Array.from({ length: 120 }, (_, i) => `2026-01-01 project A durable decision number ${i} ` + "word ".repeat(20)).join("\n") + "\n");
	inStore(dir, () => runMemo(["import", seed]));
	const nos = { spawnWorker() {} };

	handleSessionStart({ session_id: "A", cwd: A, source: "startup" }, nos);
	handleSessionStart({ session_id: "B", cwd: B, source: "startup" }, nos);
	napAll(dir);
	const promptA = handleUserPromptSubmit({ session_id: "A", cwd: A });
	const ctxA = promptA.hookSpecificOutput?.additionalContext ?? "";
	assert.ok(ctxA.length > 0, "unrelated B SessionStart must not clear A's pending snapshot refresh");
	assert.ok(Buffer.byteLength(ctxA, "utf8") <= 8000, `refresh context ${Buffer.byteLength(ctxA, "utf8")} bytes too large`);

});

test("refused refresh survives other-session prompts and gives each session its own refresh within byte budget", () => {
	const root = sandbox("refused2");
	const A = join(root, "A"), B = join(root, "B");
	mkdirSync(join(A, ".git"), { recursive: true });
	mkdirSync(join(B, ".git"), { recursive: true });
	const seed = join(root, "seed.txt");
	writeFileSync(seed, Array.from({ length: 120 }, (_, i) => `2026-01-01 durable decision number ${i} ` + "word ".repeat(20)).join("\n") + "\n");
	const dirA = projectStoreDir(A);
	ensureStore(dirA);
	inStore(dirA, () => runMemo(["import", seed]));
	const nos = { spawnWorker() {} };

	handleSessionStart({ session_id: "A1", cwd: A, source: "startup" }, nos);
	handleSessionStart({ session_id: "A2", cwd: A, source: "startup" }, nos);
	napAll(dirA);

	const bPrompt = handleUserPromptSubmit({ session_id: "B-no-flag", cwd: A });
	assert.deepEqual(bPrompt, {});

	const a1 = handleUserPromptSubmit({ session_id: "A1", cwd: A });
	const a2 = handleUserPromptSubmit({ session_id: "A2", cwd: A });
	const c1 = a1.hookSpecificOutput?.additionalContext ?? "";
	const c2 = a2.hookSpecificOutput?.additionalContext ?? "";
	assert.ok(c1.includes("Project memory"), "A1 got its refresh after B prompt");
	assert.ok(c2.includes("Project memory"), "A2 got its own refresh (not consumed by A1)");
	assert.ok(Buffer.byteLength(c1, "utf8") <= 8000 && Buffer.byteLength(c2, "utf8") <= 8000);
});

test("compact boundary or rewind dropping marker branch still auto-notes the next exchange", () => {
	const root = sandbox("rewind");
	const repo = join(root, "R");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = installFakeClaude(root);
	saveSettings({ autoNap: false });
	const u = (id: string, p: string | null, t: string) => ({ type: "user", uuid: id, parentUuid: p, message: { role: "user", content: t } });
	const a = (id: string, p: string, t: string) => ({ type: "assistant", uuid: id, parentUuid: p, message: { role: "assistant", content: [{ type: "text", text: t }] } });
	const L = "We decided the billing service must always use Postgres advisory locks and never Redis for coordination.";

	for (const mode of ["compact", "rewind"]) {
		const sid = "s-" + mode;
		const t = join(root, mode + ".jsonl");
		const put = (es: unknown[]) => writeFileSync(t, (existsSync(t) ? readFileSync(t, "utf8") : "") + es.map((e) => JSON.stringify(e)).join("\n") + "\n");
		put([u("u1", null, "hello"), a("a1", "u1", "hi"), u("u2", "a1", "more"), a("a2", "u2", "ok")]);
		handleSessionStart({ session_id: sid, cwd: repo, transcript_path: t, source: "compact" }, { spawnWorker() {} });
		if (mode === "compact") {
			put([
				{ type: "system", subtype: "compact_boundary", uuid: "cb", parentUuid: null, logicalParentUuid: "a2" },
				{ ...u("sum", "cb", "This session is being continued"), isCompactSummary: true },
				u("u3", "sum", L),
				a("a3", "u3", "Understood"),
			]);
		} else {
			put([u("u3", "a1", L), a("a3", "u3", "Understood")]);
		}
		const beforeCount = existsSync(log) ? readFileSync(log, "utf8").split("Postgres advisory locks").length - 1 : 0;
		runWorker({ sessionId: sid, transcriptPath: t, cwd: repo });
		const afterCount = readFileSync(log, "utf8").split("Postgres advisory locks").length - 1;
		assert.equal(afterCount - beforeCount, 1, `${mode}: new exchange after branch change distilled once`);
	}
});

test("non-empty stale state lock never hangs SessionStart and state lock timeout rejects instead of spinning", () => {
	const root = sandbox("spin");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	inStore(makeSlots(repo)[0].dir, () => { runMemo(["init"]); return runMemo(["note", "Healthy global memory line"]); });
	const sDir = stateDir();
	mkdirSync(join(sDir, "state.lock"), { recursive: true });
	writeFileSync(join(sDir, "state.lock", "junk"), "x");
	const old = new Date(Date.now() - 120_000);
	utimesSync(join(sDir, "state.lock"), old, old);

	const hookPath = new URL("../src/hook.ts", import.meta.url).pathname;
	const r = spawnSync(process.execPath, [hookPath, "session-start"], {
		input: JSON.stringify({ session_id: "x", cwd: repo, source: "startup" }),
		encoding: "utf8",
		timeout: 8_000,
	});
	assert.equal(r.signal, null, `hook timed out (killed by ${r.signal}) on stale lock`);
	assert.equal(r.status, 0);
	assert.match(JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? "", /Healthy global memory line/);

	const wsPath = new URL("../src/worker-state.ts", import.meta.url).pathname;
	const child = spawnSync(
		process.execPath,
		["--input-type=module", "-e", `import { withStateLock } from ${JSON.stringify(wsPath)}; try { withStateLock(() => {}, ${JSON.stringify(sDir)}, 80); console.log("no-throw"); } catch (e) { console.log("threw"); }`],
		{ encoding: "utf8", timeout: 5_000 },
	);
	assert.equal(child.signal, null);
	assert.equal(child.stdout.trim(), "threw");

	const d2 = join(root, "ro-state");
	mkdirSync(join(d2, "state.lock"), { recursive: true });
	writeFileSync(join(d2, "state.lock", "junk"), "x");
	utimesSync(join(d2, "state.lock"), old, old);
	chmodSync(d2, 0o500);
	try {
		const r2 = spawnSync(process.execPath, [hookPath, "session-start"], {
			input: JSON.stringify({ session_id: "y", cwd: repo, source: "startup" }),
			encoding: "utf8",
			timeout: 8_000,
			env: { ...process.env, CLAUDE_OPTMEM_STATE_DIR: d2 },
		});
		assert.equal(r2.signal, null, "read-only state dir + stale lock must not hang hook");
		assert.match(JSON.parse(r2.stdout).hookSpecificOutput?.additionalContext ?? "", /Healthy global memory line/);
	} finally {
		chmodSync(d2, 0o700);
	}
});

test("unrelated note added during compression does not discard paid summary or abort the batch", () => {
	const root = sandbox("midnote");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	new URL("../memo.ts", import.meta.url).href;
	const pDir = projectStoreDir(repo);
	installFakeClaude(root);
	process.env.FAKE_CLAUDE_ADD_NOTE_DIR = pDir;
	process.env.FAKE_CLAUDE_ADD_NOTE_FLAG = join(root, "added.flag");
	saveSettings({ autoNote: false, autoNap: true });
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 13; i++) runMemo(["note", `initial durable fact number ${i}`]); });

	const res = runWorker({ cwd: repo, compressOnly: true });
	assert.ok(res.compressed >= 4, `expected batch to continue past first block, compressed=${res.compressed}`);
	assert.match(readFileSync(join(pDir, "TREE", "2"), "utf8"), /summary/, "first block summary submitted despite new note");
});

test("auto-note still runs while compression run lock is held by another session", () => {
	const root = sandbox("notelock");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	installFakeClaude(root);
	process.env.FAKE_CLAUDE_NOTE = JSON.stringify({ save: true, scope: "project", line: "Session B durable preference saved during A compression" });
	saveSettings({ autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	seedPendingQuick(pDir, root);
	setMarker("sB", null, stateDir());
	const t = join(root, "b.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "uB", message: { role: "user", content: "For this project I always want compact JSON output and never pretty printed JSON in our config generator." } }) + "\n" + JSON.stringify({ type: "assistant", uuid: "aB", message: { role: "assistant", content: [{ type: "text", text: "Understood, compact JSON it is for the config generator." }] } }) + "\n");

	const held = acquireWorkerRunLock(stateDir());
	assert.ok(held);
	try {
		const res = runWorker({ sessionId: "sB", transcriptPath: t, cwd: repo });
		assert.equal(res.noted, 1, "note ran while another session's compression lock held");
	} finally {
		held.release();
	}
	assert.match(inStore(pDir, () => runMemo(["recall", "Session B durable"])).output, /Session B durable preference/);
});

function seedPendingQuick(dir: string, root: string): void {
	const seed = join(root, "qs.txt");
	writeFileSync(seed, Array.from({ length: 8 }, (_, i) => `2026-01-01 quick fact ${i}`).join("\n") + "\n");
	inStore(dir, () => runMemo(["import", seed]));
}

test("nap command failure (blank summary) is recorded as store failure and surfaced in status", () => {
	const root = sandbox("blanknap");
	const repo = join(root, "R");
	mkdirSync(join(repo, ".git"), { recursive: true });
	saveSettings({ autoNote: false });
	const dir = projectStoreDir(repo);
	ensureStore(dir);
	const s = join(root, "s.txt");
	writeFileSync(s, Array.from({ length: 32 }, (_, i) => `2026-01-01 fact ${i}`).join("\n") + "\n");
	inStore(dir, () => runMemo(["import", s]));
	for (let i = 0; i < 200; i++) {
		const r = inStore(dir, () => runMemo(["nap"]));
		const x = r.output.match(/^Compress memories #(\d+-\d+)/);
		if (!x || x[1] === "0-31") break;
		inStore(dir, () => runMemo(["nap", x[1], "s"]));
	}
	const fd = openSync(join(dir, "TREE", "16"), "r+");
	writeSync(fd, Buffer.alloc(287, 0x20), 0, 287, 0);
	closeSync(fd);

	runWorker({ cwd: repo, compressOnly: true });
	const nb = loadWorkerState(stateDir()).naps[dir];
	assert.ok(nb && nb.failures >= 1, "nap error recorded in naps backoff state");
	assert.match(String(nb?.lastError), /blank/);
	const status = runOptmemCommand("status", repo).output;
	assert.match(status, /blank/);
});

test("malformed settings file is never overwritten by settings commands", () => {
	const root = sandbox("badset");
	const file = process.env.CLAUDE_OPTMEM_SETTINGS!;
	const broken = '{"autoNote": false, "model":"sonnet",}';
	writeFileSync(file, broken);
	const r = runOptmemCommand("autonote off", root);
	assert.equal(r.code, 1);
	assert.equal(readFileSync(file, "utf8"), broken, "malformed settings file must stay byte-identical");
});

test("duplicate model note is not counted as newly saved and never shows #?", () => {
	const root = sandbox("dup");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	installFakeClaude(root);
	process.env.FAKE_CLAUDE_NOTE = JSON.stringify({ save: true, scope: "project", line: "Project prefers strict null checks everywhere" });
	saveSettings({ autoNap: false });

	for (const [sid, u] of [["d1", "u1"], ["d2", "u2"]] as const) {
		setMarker(sid, null, stateDir());
		const t = join(root, sid + ".jsonl");
		writeFileSync(t, JSON.stringify({ type: "user", uuid: u, message: { role: "user", content: "For all TypeScript code in this project we must enable strict null checks and never disable them in tsconfig." } }) + "\n");
	}
	const first = runWorker({ sessionId: "d1", transcriptPath: join(root, "d1.jsonl"), cwd: repo });
	const second = runWorker({ sessionId: "d2", transcriptPath: join(root, "d2.jsonl"), cwd: repo });
	assert.equal(first.noted, 1);
	assert.equal(second.noted, 0, "Already noted duplicate not counted as new save");
	assert.equal(loadWorkerState(stateDir()).noteFailures, 0, "duplicate note does not trigger failure backoff");
	const autoNoted = loadWorkerState(stateDir()).autoNoted;
	assert.equal(autoNoted.length, 1);
	assert.ok(autoNoted.every((l) => !l.includes("?")), autoNoted.join("\n"));
});

test("non-array args to runMemoTool is rejected with isError instead of silently ignored", () => {
	const root = sandbox("args");
	const bad = runMemoTool({ command: "config", args: "WAKE_LINES=5" as any }, root);
	assert.equal(bad.isError, true);
	const after = runMemoTool({ command: "config", args: [] }, root);
	assert.match(after.text, /WAKE_LINES\s+96/);
});

test("refused refresh keeps still-refused store flags for later prompts while refreshing recovered stores", () => {
	const root = sandbox("partialref");
	const A = join(root, "A");
	mkdirSync(join(A, ".git"), { recursive: true });
	const slots = makeSlots(A);
	const seed = join(root, "seed.txt");
	writeFileSync(seed, Array.from({ length: 120 }, (_, i) => `2026-01-01 fact ${i}`).join("\n") + "\n");
	for (const s of slots) {
		ensureStore(s.dir);
		inStore(s.dir, () => runMemo(["import", seed]));
	}
	handleSessionStart({ session_id: "ps", cwd: A, source: "startup" }, { spawnWorker() {} });

	napAll(slots[1].dir);
	const first = handleUserPromptSubmit({ session_id: "ps", cwd: A });
	assert.ok(first.hookSpecificOutput?.additionalContext, "recovered store refreshed");

	napAll(slots[0].dir);
	const second = handleUserPromptSubmit({ session_id: "ps", cwd: A });
	assert.ok(second.hookSpecificOutput?.additionalContext, "remaining refused store flag preserved after partial refresh");
});
