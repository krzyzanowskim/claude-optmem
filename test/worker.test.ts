import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo, stats } from "../memo.ts";
import { handleSessionStart } from "../src/hook.ts";
import { loadWorkerState, stateDir } from "../src/worker-state.ts";
import { runWorker } from "../src/worker.ts";
import { getMarker, installFakeClaude as baseFakeClaude, makeSandbox, setMarker } from "./helpers.ts";
import { ensureStore, inStore, makeSlots, projectStoreDir, saveSettings } from "../src/store.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function setupFakeClaude(mode = "ok"): { logFile: string; root: string } {
	const root = makeSandbox("worker", cleanups);
	const logFile = baseFakeClaude(root);
	if (mode === "fail") process.env.FAKE_CLAUDE_MODE = "fail";
	return { logFile, root };
}

function readCalls(logFile: string): { args: string[]; input: string }[] {
	if (!existsSync(logFile)) return [];
	return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function writeExchange(path: string, user: string, reply: string, suffix: string): void {
	const lines = [
		{ type: "user", uuid: "u-" + suffix, message: { role: "user", content: user } },
		{ type: "assistant", uuid: "a-" + suffix, message: { role: "assistant", content: [{ type: "text", text: reply }] } },
	];
	writeFileSync(path, (existsSync(path) ? readFileSync(path, "utf8") : "") + lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

test("worker auto-note calls claude safely and saves distilled memory to chosen scope", () => {
	const { logFile } = setupFakeClaude();
	saveSettings({ autoNap: false });
	process.env.FAKE_CLAUDE_NOTE_JSON = JSON.stringify({ save: true, scope: "global", line: "User prefers PostgreSQL and Fly.io" });
	const transcript = join(process.env.HOME!, "t.jsonl");
	writeExchange(transcript, "For every project I strongly prefer PostgreSQL and Fly.io deployments from now on.", "Understood, I will remember that preference for PostgreSQL and Fly.io across your projects going forward.", "1");
	const globalDir = makeSlots(process.cwd()).find((s) => s.scope === "global")!.dir;
	ensureStore(globalDir);
	setMarker("s1", null, stateDir());

	const res = runWorker({ sessionId: "s1", transcriptPath: transcript, cwd: process.cwd() });
	assert.equal(res.noted, 1);
	const calls = readCalls(logFile);
	assert.equal(calls.length, 1);
	const args = calls[0].args;
	for (const flag of ["-p", "--safe-mode", "--no-session-persistence"]) assert.ok(args.includes(flag), flag);
	assert.equal(args[args.indexOf("--model") + 1], "haiku");
	assert.equal(args[args.indexOf("--tools") + 1], "");
	assert.ok(args.includes("--json-schema"));

	assert.match(inStore(globalDir, () => runMemo(["recall", "PostgreSQL"])).output, /User prefers PostgreSQL and Fly.io/);
	assert.deepEqual(getMarker("s1", stateDir()), { found: true, marker: "a-1" });
	assert.equal(loadWorkerState(stateDir()).autoNoted.length, 1);
	assert.ok(loadWorkerState(stateDir()).autoNoted[0].includes("global"));
});

test("marker on trailing /exit command or tool_result entry still distills first exchange after resume/compact", () => {
	setupFakeClaude();
	saveSettings({ autoNap: false });
	const cwd = process.cwd();
	for (const [name, trailing] of [
		["exit", { type: "user", uuid: "x1", message: { role: "user", content: "<command-name>/exit</command-name>" } }],
		["toolresult", { type: "user", uuid: "r1", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }],
	] as const) {
		process.env.FAKE_CLAUDE_NOTE_JSON = JSON.stringify({ save: true, scope: "project", line: "Always use PostgreSQL " + name });
		const sid = "sess-" + name;
		const tp = join(process.env.HOME!, name + ".jsonl");
		writeFileSync(tp, JSON.stringify({ type: "user", uuid: "u0-" + name, message: { role: "user", content: "old question before session boundary" } }) + "\n" + JSON.stringify(trailing) + "\n");
		handleSessionStart({ session_id: sid, cwd, transcript_path: tp, source: name === "exit" ? "resume" : "compact" });
		writeExchange(tp, "For every new service always choose PostgreSQL over MySQL without exception.", "Confirmed, PostgreSQL will be the default database for all new services.", "new-" + name);
		const res = runWorker({ sessionId: sid, transcriptPath: tp, cwd });
		assert.equal(res.noted, 1, name + " exchange not dropped");
	}
});

test("short exchanges accumulate instead of being dropped", () => {
	const { logFile } = setupFakeClaude();
	saveSettings({ autoNap: false });
	const transcript = join(process.env.HOME!, "t.jsonl");
	setMarker("s1", null, stateDir());
	writeExchange(transcript, "Always use pnpm, never npm.", "OK.", "1");
	runWorker({ sessionId: "s1", transcriptPath: transcript, cwd: process.cwd() });
	assert.equal(readCalls(logFile).length, 0, "short exchange not yet dispatched");
	assert.equal(getMarker("s1", stateDir()).marker, null, "marker kept so short turn is not lost");

	writeExchange(transcript, "Also please configure the default test runner to use the built-in node test runner for every package.", "Sure, node:test everywhere.", "2");
	runWorker({ sessionId: "s1", transcriptPath: transcript, cwd: process.cwd() });
	const calls = readCalls(logFile);
	assert.equal(calls.length, 1);
	assert.ok(calls[0].input.includes("pnpm"), "short turn text included in later distill");
});

test("worker processes only messages after saved marker and skips tiny or non-user tails", () => {
	const { logFile } = setupFakeClaude();
	saveSettings({ autoNap: false });
	const t = join(process.env.HOME!, "t.jsonl");
	writeExchange(t, "I prefer using PostgreSQL for all new services and deploy with Fly.io.", "Noted, PostgreSQL and Fly.io it is. I will configure the deployment accordingly for the project.", "1");
	setMarker("s1", "a-1", stateDir());
	runWorker({ sessionId: "s1", transcriptPath: t, cwd: process.cwd() });
	assert.equal(readCalls(logFile).length, 0, "nothing after marker -> no model call");

	writeFileSync(t, readFileSync(t, "utf8") + JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }) + "\n");
	runWorker({ sessionId: "s1", transcriptPath: t, cwd: process.cwd() });
	assert.equal(readCalls(logFile).length, 0, "tool_result-only tail -> no auto-note");
});

test("worker compresses pending blocks with nap replies", () => {
	const { logFile } = setupFakeClaude();
	saveSettings({ autoNote: false });
	process.env.FAKE_CLAUDE_NAP_REPLY = '"Packed durable summary of the first sixteen memories."';
	const pDir = makeSlots(process.cwd()).find((s) => s.scope === "project")!.dir;
	ensureStore(pDir);
	const seed = join(process.env.HOME!, "seed.txt");
	writeFileSync(seed, Array.from({ length: 40 }, (_, i) => `2026-01-01 project fact number ${i} about the architecture`).join("\n") + "\n");
	inStore(pDir, () => runMemo(["import", seed]));
	assert.ok(inStore(pDir, () => stats()).pending > 0);

	const res = runWorker({ cwd: process.cwd(), compressOnly: true });
	assert.ok(res.compressed > 0);
	runWorker({ cwd: process.cwd(), compressOnly: true });
	assert.equal(inStore(pDir, () => stats()).pending, 0);
	const calls = readCalls(logFile);
	assert.ok(calls.length > 0 && !calls[0].args.includes("--json-schema"));
	assert.ok(calls.every((c) => !c.input.includes("Run: memo")), "worker model prompt strips CLI Run lines");
	assert.match(inStore(pDir, () => runMemo(["zoom", "0-3"])).output, /Packed durable summary/);
});

test("worker backs off after note model failure and honors note backoff", () => {
	const { logFile } = setupFakeClaude("fail");
	saveSettings({ autoNap: false });
	const transcript = join(process.env.HOME!, "t.jsonl");
	writeExchange(transcript, "Remember this very important durable preference about my editor configuration.", "Acknowledged, editor preference noted for future sessions.", "1");
	setMarker("s1", null, stateDir());

	const first = runWorker({ sessionId: "s1", transcriptPath: transcript, cwd: process.cwd() });
	assert.equal(first.noted, 0);
	const state1 = loadWorkerState(stateDir());
	assert.equal(state1.noteFailures, 1);
	assert.ok(state1.noteRetryAt > Date.now());
	assert.equal(readCalls(logFile).length, 1);

	runWorker({ sessionId: "s1", transcriptPath: transcript, cwd: process.cwd() });
	assert.equal(readCalls(logFile).length, 1, "backoff prevents immediate retry");
});

test("worker strips NUL and control characters from nap summaries", () => {
	setupFakeClaude();
	saveSettings({ autoNote: false });
	process.env.FAKE_CLAUDE_EMIT_NUL = "1";
	const pDir = makeSlots(process.cwd()).find((s) => s.scope === "project")!.dir;
	ensureStore(pDir);
	const seed = join(process.env.HOME!, "seed.txt");
	writeFileSync(seed, Array.from({ length: 8 }, (_, i) => `2026-01-01 durable note ${i}`).join("\n") + "\n");
	inStore(pDir, () => runMemo(["import", seed]));

	runWorker({ cwd: process.cwd(), compressOnly: true });
	assert.equal(inStore(pDir, () => stats()).pending, 0);
	assert.match(inStore(pDir, () => runMemo(["zoom", "0-3"])).output, /Clean summary without junk/);
});

test("nap failure backs off only that store and does not starve other store; retryAt suppresses retries", () => {
	const { logFile } = setupFakeClaude();
	saveSettings({ autoNote: false });
	process.env.FAKE_FAIL_MATCH = "GLOBALPOISON";
	const slots = makeSlots(process.cwd());
	const gDir = slots.find((s) => s.scope === "global")!.dir;
	const pDir = slots.find((s) => s.scope === "project")!.dir;
	ensureStore(gDir);
	ensureStore(pDir);
	for (const [dir, tag] of [[gDir, "GLOBALPOISON"], [pDir, "projectblock"]] as const) {
		const seed = join(process.env.HOME!, tag + ".txt");
		writeFileSync(seed, Array.from({ length: 8 }, (_, i) => `2026-01-01 ${tag} durable note ${i}`).join("\n") + "\n");
		inStore(dir, () => runMemo(["import", seed]));
	}

	runWorker({ cwd: process.cwd(), compressOnly: true });
	const st = loadWorkerState(stateDir());
	assert.equal(st.naps[gDir]?.failures, 1);
	assert.ok(st.naps[gDir]?.retryAt > Date.now());
	assert.equal(inStore(pDir, () => stats()).pending, 0, "project store compressed despite global nap failure");
	assert.ok(inStore(gDir, () => stats()).pending > 0);

	const callsAfterFirst = readCalls(logFile).length;
	runWorker({ cwd: process.cwd(), compressOnly: true });
	assert.equal(readCalls(logFile).length, callsAfterFirst, "global backoff suppresses global retries");
});

test("concurrent workers on same session distill an exchange only once and worker CLI entry works", async () => {
	const { logFile, root } = setupFakeClaude();
	saveSettings({ autoNap: false });
	process.env.FAKE_CLAUDE_NOTE_JSON = JSON.stringify({ save: true, scope: "project", line: "Concurrent distill check" });
	process.env.FAKE_CLAUDE_DELAY = "300";
	const tp = join(root, "t.jsonl");
	writeExchange(tp, "Remember that our deployment pipeline uses blue green deployment on Fridays only for production.", "Blue green Friday deploys confirmed and stored.", "1");
	setMarker("cs", null, stateDir());
	const workerPath = new URL("../src/worker.ts", import.meta.url).pathname;
	const cwd = process.cwd();
	const env = { ...process.env };

	const children = [0, 1].map(() => new Promise<void>((resolve, reject) => {
		const c = spawn(process.execPath, [workerPath, "cs", tp, cwd], { env });
		c.on("close", (code) => (code === 0 ? resolve() : reject(new Error("worker exit " + code))));
	}));
	await Promise.all(children);
	assert.equal(readCalls(logFile).length, 1, "marker advanced atomically so only one worker distills tail");

	const r = spawnSync(process.execPath, [workerPath, "cs", tp, cwd], { env, encoding: "utf8" });
	assert.equal(r.status, 0);
	assert.equal(readCalls(logFile).length, 1);
});

test("real nap write error under store path containing 'already' triggers failure backoff not benign loop", () => {
	const root = makeSandbox("alreadyerr", cleanups);
	const repo = join(root, "already-app");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const logFile = baseFakeClaude(root);
	saveSettings({ autoNote: false, autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => {
		for (let i = 0; i < 8; i++) runMemo(["note", "fact " + i]);
		runMemo(["nap", "0-1", "pre compressed block"]);
	});
	assert.ok(existsSync(join(pDir, "TREE", "2")));
	chmodSync(join(pDir, "TREE", "2"), 0o444);
	try {
		const res = runWorker({ cwd: repo, compressOnly: true });
		assert.equal(res.compressed, 0);
		const calls = readCalls(logFile).length;
		assert.ok(calls <= 2, `real write failure must stop promptly, got ${calls} model calls`);
		const st = loadWorkerState(stateDir());
		assert.equal(st.naps[pDir]?.failures, 1, "failure backoff recorded once");
	} finally {
		chmodSync(join(pDir, "TREE", "2"), 0o644);
	}
});

test("worker continues compressing remaining blocks after napGuarded discards stale summary", () => {
	const root = makeSandbox("discardcont", cleanups);
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	baseFakeClaude(root);
	process.env.FAKE_CLAUDE_MUTATE_ONCE_JSON = JSON.stringify(["supersede", "0", "updated zero fact"]);
	process.env.FAKE_CLAUDE_MUTATE_FLAG = join(root, "mutated.flag");
	process.env.FAKE_CLAUDE_MUTATE_DIR = projectStoreDir(repo);
	process.env.FAKE_CLAUDE_NAP_NUMBERED = "1";
	process.env.FAKE_CLAUDE_NAP_COUNTER = join(root, "napcount.txt");
	saveSettings({ autoNote: false, autoNap: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { for (let i = 0; i < 12; i++) runMemo(["note", "initial durable fact number " + i]); });

	const res = runWorker({ cwd: repo, compressOnly: true });
	assert.ok(res.compressed >= 2, "remaining blocks compressed after first stale discard");
	assert.equal(inStore(pDir, () => stats()).pending, 0, "pending reached zero after continuing");
	assert.equal(loadWorkerState(stateDir()).naps[pDir]?.failures ?? 0, 0, "discarded stale summary not counted as model failure");
	const treeDir = join(pDir, "TREE");
	const treeFiles = readdirSync(treeDir).map((f) => readFileSync(join(treeDir, f), "utf8")).join(" ");
	assert.ok(!new RegExp("summary call 1[^0-9]").test(treeFiles), "discarded first summary never stored");
	assert.ok(treeFiles.includes("summary call"), "later summaries stored");
});
