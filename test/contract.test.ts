import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo, stats } from "../memo.ts";
import { ensureStore, inStore, makeSlots, projectStoreDir, runMemoTool, saveSettings, sessionContextBlock, wakeAll } from "../src/store.ts";
import { handleSessionStart, handleStop, handleUserPromptSubmit } from "../src/hook.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { runWorker } from "../src/worker.ts";
import { loadWorkerState, stateDir, updateWorkerState } from "../src/worker-state.ts";
import { makeSandbox, setMarker } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string {
	return makeSandbox(tag, cleanups);
}

function fake(root: string, mode: "note" | "napFail" | "napText" | "sigtermIgnore" | "noteFail" = "note", text = "clean summary"): string {
	const log = join(root, "calls.jsonl");
	const bin = join(root, "fake-claude.mjs");
	let body = "";
	if (mode === "sigtermIgnore") {
		body = `process.on("SIGTERM", () => {});\nreadFileSync(0, "utf8");\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);\nconsole.log("{}");`;
	} else if (mode === "noteFail") {
		body = `readFileSync(0, "utf8");\nconsole.error("fail"); process.exit(1);`;
	} else if (mode === "napFail") {
		body = `readFileSync(0, "utf8");\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2) }) + "\\n");\nconsole.error("fail"); process.exit(1);`;
	} else {
		body = `const input = readFileSync(0, "utf8");\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input, note: process.argv.includes("--json-schema") }) + "\\n");\nif (process.argv.includes("--json-schema")) console.log(JSON.stringify({ structured_output: { save: true, scope: "project", line: "noted line " + Math.random().toString(36).slice(2, 8) } }));\nelse console.log(${JSON.stringify(text)});`;
	}
	writeFileSync(bin, `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from "node:fs";\n${body}\n`);
	chmodSync(bin, 0o755);
	process.env.CLAUDE_OPTMEM_CLAUDE_BIN = bin;
	return log;
}

function callArgs(log: string): { args: string[]; note?: boolean }[] {
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("worker uses configured model for background calls", () => {
	const root = sandbox("modelcfg");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = fake(root, "note");
	saveSettings({ model: "sonnet", autoNote: true, autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "A long durable preference statement long enough to trigger a model distillation call." } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const calls = callArgs(log);
	assert.equal(calls.length, 1);
	const args = calls[0].args;
	assert.equal(args[args.indexOf("--model") + 1], "sonnet");
});

test("worker never runs compression model calls when autoNap off", () => {
	const root = sandbox("autonapoff");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = fake(root, "napText");
	saveSettings({ autoNote: false, autoNap: false });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact " + i]); });
	const res = runWorker({ cwd: repo, compressOnly: true });
	assert.equal(res.compressed, 0);
	assert.equal(existsSync(log) ? callArgs(log).length : 0, 0, "zero model calls when both switches off");

	saveSettings({ autoNote: false, autoNap: true });
	runWorker({ sessionId: "s", transcriptPath: "", cwd: repo });
	const calls = callArgs(log);
	assert.ok(calls.length > 0 && calls.every((c) => c.args.includes("--json-schema") === false), "no note model calls when autoNote off");
});

test("autonote on and autonap on clear their failure backoffs", () => {
	sandbox("clearback");
	const pDir = projectStoreDir(process.cwd());
	saveSettings({ autoNote: false, autoNap: false });
	updateWorkerState((st) => {
		st.noteFailures = 3;
		st.noteRetryAt = Date.now() + 600_000;
		st.noteError = "prior";
		st.naps[pDir] = { failures: 2, retryAt: Date.now() + 600_000, lastError: "prior nap" };
	}, stateDir());
	assert.equal(runOptmemCommand("autonote on", process.cwd()).code, 0);
	assert.equal(runOptmemCommand("autonap on", process.cwd()).code, 0);
	const st = loadWorkerState(stateDir());
	assert.equal(st.noteRetryAt, 0);
	assert.equal(st.noteFailures, 0);
	assert.equal(st.naps[pDir], undefined, "autonap on resets nap backoff entries");
});

test("import expands ~ to home directory", () => {
	const root = sandbox("tilde");
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	writeFileSync(join(root, "tilde-import.txt"), "2026-01-01 Tilde imported preference line\n");
	const r = runMemoTool({ command: "import", scope: "project", args: ["~/tilde-import.txt"] }, repo);
	assert.equal(r.isError, false, r.text);
	assert.match(runMemoTool({ command: "recall", scope: "project", args: ["Tilde imported"] }, repo).text, /Tilde imported preference line/);
});

test("nap summary strips model bullet and quote prefixes", () => {
	const root = sandbox("napstrip");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	fake(root, "napText", '- "My clean durable summary."');
	saveSettings({ autoNote: false });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact " + i]); });
	runWorker({ cwd: repo, compressOnly: true });
	const zoom = inStore(pDir, () => runMemo(["zoom", "0-3"])).output;
	assert.match(zoom, /My clean durable summary/);
	assert.ok(!zoom.includes('- "My clean'), "bullet/quote prefix stripped: " + zoom);
});

test("Stop and UserPromptSubmit hooks honor CLAUDE_PROJECT_DIR over nested input cwd", () => {
	const root = sandbox("projdir");
	const A = join(root, "A"), B = join(root, "A", "nested");
	mkdirSync(join(A, ".git"), { recursive: true });
	mkdirSync(join(B, ".git"), { recursive: true });
	const pA = projectStoreDir(A);
	ensureStore(pA);
	inStore(pA, () => { runMemo(["note", "one"]); runMemo(["note", "two"]); });
	process.env.CLAUDE_PROJECT_DIR = A;
	saveSettings({ autoNote: false, autoNap: false });

	const spawned: { cwd: string }[] = [];
	handleStop({ session_id: "s", cwd: B, transcript_path: "" }, { spawnWorker: (w) => spawned.push(w as { cwd: string }) });
	assert.equal(spawned.length, 0, "both off -> no stop worker");
	saveSettings({ autoNote: true, autoNap: false });
	handleStop({ session_id: "s", cwd: B, transcript_path: "" }, { spawnWorker: (w) => spawned.push(w as { cwd: string }) });
	assert.equal(spawned.length, 1);
	assert.equal(spawned[0].cwd, A, "Stop worker cwd uses CLAUDE_PROJECT_DIR");

	saveSettings({ autoNote: false, autoNap: false });
	const p = handleUserPromptSubmit({ session_id: "s", cwd: B });
	assert.match(p.hookSpecificOutput?.additionalContext ?? "", /Compress memories/, "UserPromptSubmit uses project store from CLAUDE_PROJECT_DIR");
});

test("one compression run caps background naps at 32 blocks", () => {
	const root = sandbox("cap32");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	fake(root, "napText");
	saveSettings({ autoNote: false, autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	const seed = join(root, "seed.txt");
	writeFileSync(seed, Array.from({ length: 200 }, (_, i) => `2026-01-01 fact ${i}`).join("\n") + "\n");
	inStore(pDir, () => runMemo(["import", seed]));
	const before = inStore(pDir, () => stats()).pending;
	assert.ok(before > 40, "many compressions pending");

	const res = runWorker({ cwd: repo, compressOnly: true });
	assert.equal(res.compressed, 32, "exactly NAPS_PER_IDLE=32 compressions in one run");
	assert.ok(inStore(pDir, () => stats()).pending > 0);
});

test("note failure backoff grows exponentially from 1m to 2m", () => {
	const root = sandbox("backoffgrow");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	fake(root, "noteFail");
	saveSettings({ autoNote: true, autoNap: false });

	const runOnce = () => {
		updateWorkerState((st) => { st.noteRetryAt = 0; }, stateDir());
		const sid = "s" + Math.random();
		setMarker(sid, null, stateDir());
		const t = join(root, "t" + Math.random() + ".jsonl");
		writeFileSync(t, JSON.stringify({ type: "user", uuid: "u" + Math.random(), message: { role: "user", content: "Durable user preference statement with enough characters to trigger a background model call." } }) + "\n");
		const before = Date.now();
		runWorker({ sessionId: sid, transcriptPath: t, cwd: repo });
		return loadWorkerState(stateDir()).noteRetryAt - before;
	};
	const first = runOnce();
	const second = runOnce();
	assert.ok(first >= 55_000 && first < 80_000, `first backoff ~60s got ${first}`);
	assert.ok(second >= 110_000 && second < 135_000, `second backoff ~120s got ${second}`);
});

test("wakeAll joins multi-part wake without Not awake chrome and includes later-part memories", () => {
	const root = sandbox("multipart");
	const dir = join(root, "store");
	ensureStore(dir);
	inStore(dir, () => {
		for (let i = 0; i < 20; i++) runMemo(["note", `Entry ${i} ` + "content ".repeat(25)]);
		runMemo(["config", "WAKE_LINES=96", "PART_CHARS=4000"]);
		for (let i = 0; i < 200; i++) {
			const r = runMemo(["nap"]);
			const m = r.output.match(/^Compress memories #(\d+-\d+)/);
			if (!m) break;
			runMemo(["nap", m[1], "summary block " + i]);
		}
	});
	const w = wakeAll(dir);
	assert.equal(w.refused, false, w.text);
	assert.ok(!w.text.includes("Not awake yet"), "all parts consumed");
	const rawWake = inStore(dir, () => runMemo(["wake"])).output;
	assert.ok(rawWake.includes("Not awake yet"), "fixture produced multiple parts");
	assert.ok(w.text.includes("summary block 19") || w.text.includes("Entry 19"), "later part content present in joined wake");
});

test("unreadable transcript does not drop healthy memory context in SessionStart", () => {
	const root = sandbox("unreadtx");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const g = makeSlots(repo)[0];
	ensureStore(g.dir);
	inStore(g.dir, () => runMemo(["note", "Healthy global memory still injected"]));
	const t = join(root, "unread.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "text" } }) + "\n");
	chmodSync(t, 0o000);
	try {
		const out = handleSessionStart({ session_id: "s", cwd: repo, transcript_path: t, source: "startup" }, { spawnWorker() {} });
		assert.match(out.hookSpecificOutput?.additionalContext ?? "", /Healthy global memory still injected/);
	} finally {
		chmodSync(t, 0o644);
	}
});

test("helper timeout kills SIGTERM-ignoring process promptly", () => {
	const root = sandbox("sigkill");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	fake(root, "sigtermIgnore");
	process.env.CLAUDE_OPTMEM_MODEL_TIMEOUT_MS = "300";
	saveSettings({ autoNote: true, autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: "Long durable user preference statement to trigger one helper call that ignores SIGTERM." } }) + "\n");
	const start = Date.now();
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	const elapsed = Date.now() - start;
	assert.ok(elapsed < 5_000, `timeout must hard-kill SIGTERM-ignoring helper, took ${elapsed}ms`);
	assert.equal(loadWorkerState(stateDir()).noteFailures, 1);
});

test("saveSettings preserves symlink and updates its target file", () => {
	const root = sandbox("symlinkset");
	const target = join(root, "real-settings.json");
	writeFileSync(target, '{"model":"haiku"}\n');
	const link = process.env.CLAUDE_OPTMEM_SETTINGS!;
	symlinkSync(target, link);
	const r = runOptmemCommand("autonote off", root);
	assert.equal(r.code, 0, r.output);
	assert.equal(lstatSync(link).isSymbolicLink(), true, "settings symlink not replaced by regular file");
	assert.match(readFileSync(target, "utf8"), /"autoNote": false/);
});

test("compression backoff does not escalate when run makes partial progress before failure", () => {
	const root = sandbox("partialprogress");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const counterFile = join(root, "calls.count");
	const bin = join(root, "flaky-claude.cjs");
	const script = [
		'#!/usr/bin/env node',
		'const fs = require("node:fs");',
		'const input = fs.readFileSync(0, "utf8");',
		`const cf = ${JSON.stringify(counterFile)};`,
		'let n = 0; try { n = Number(fs.readFileSync(cf, "utf8")) || 0; } catch {}',
		'n++; fs.writeFileSync(cf, String(n));',
		'if (n % 6 === 0) { console.error("rate limit"); process.exit(1); }',
		'console.log("progress summary");',
	].join("\n") + "\n";
	writeFileSync(bin, script);
	chmodSync(bin, 0o755);
	process.env.CLAUDE_OPTMEM_CLAUDE_BIN = bin;
	saveSettings({ autoNote: false, autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => {
		for (let i = 0; i < 64; i++) runMemo(["note", "durable fact number " + i + " about project architecture"]);
	});

	for (let run = 1; run <= 3; run++) {
		updateWorkerState((st) => { if (st.naps[pDir]) st.naps[pDir].retryAt = 0; }, stateDir());
		const res = runWorker({ cwd: repo, compressOnly: true });
		assert.ok(res.compressed > 0, `run ${run} made partial progress`);
		const st = loadWorkerState(stateDir());
		assert.equal(st.naps[pDir]?.failures, 1, `run ${run}: partial progress resets failure streak before current failure`);
		assert.ok(st.naps[pDir]!.retryAt - Date.now() < 90_000, `run ${run}: backoff stays near 1m instead of escalating`);
	}
});
test("sessionContextBlock partially inlines newest lines that fit and points to wake for older rest", () => {
	const root = sandbox("partinline");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => {
		for (let i = 0; i < 35; i++) runMemo(["note", `proj-note-${i} ` + "x".repeat(150)]);
	});
	p.wake = wakeAll(p.dir);
	const block = sessionContextBlock([p]);
	const bytes = Buffer.byteLength(block, "utf8");
	assert.ok(bytes <= 8000, `block within budget, got ${bytes}`);
	assert.ok(block.includes("proj-note-34"), "newest memory line inlined rather than 0 lines deferred");
	assert.match(block, /wake/, "points to memo wake for omitted older entries");
	assert.ok(bytes > 3000, "fills budget with newest lines rather than tiny pointer only");
});

test("headless claude -p / SDK sessions never spawn background workers but still inject memory and handoff", () => {
	const root = sandbox("headless");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const g = makeSlots(repo)[0];
	ensureStore(g.dir);
	inStore(g.dir, () => runMemo(["note", "Global memory still visible in headless"]));
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "headless pending fact " + i]); });

	for (const entrypoint of ["sdk-cli", "sdk-ts", "sdk-py"]) {
		process.env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
		saveSettings({ autoNote: true, autoNap: true });
		const spawned: unknown[] = [];
		handleStop({ session_id: "s", cwd: repo }, { spawnWorker: (w) => spawned.push(w) });
		assert.equal(spawned.length, 0, `${entrypoint} Stop spawns zero background workers`);

		const start = handleSessionStart({ session_id: "s", cwd: repo, transcript_path: "", source: "startup" }, { spawnWorker: (w) => spawned.push(w) });
		assert.equal(spawned.length, 0, `${entrypoint} SessionStart spawns zero background workers`);
		assert.match(start.hookSpecificOutput?.additionalContext ?? "", /Global memory still visible in headless/);
	}

	for (const entrypoint of ["cli", undefined]) {
		if (entrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
		else process.env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
		const spawned: unknown[] = [];
		handleStop({ session_id: "s2", cwd: repo }, { spawnWorker: (w) => spawned.push(w) });
		assert.equal(spawned.length, 1, `interactive entrypoint ${entrypoint ?? "unset"} spawns worker normally`);
	}
});
