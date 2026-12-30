import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo, stats } from "../memo.ts";
import { ensureStore, inStore, makeSlots, projectStoreDir, runMemoTool, saveSettings } from "../src/store.ts";
import { handleSessionStart, handleUserPromptSubmit } from "../src/hook.ts";
import { runWorker } from "../src/worker.ts";
import { acquireWorkerRunLock, loadWorkerState, stateDir, updateWorkerState } from "../src/worker-state.ts";
import { setMarker, makeSandbox, installFakeClaude as baseFakeClaude } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

function writeFakeClaude(root: string): string {
	return baseFakeClaude(root);
}

function seed(dir: string, root: string, n: number, fn: (i: number) => string): void {
	ensureStore(dir);
	const p = join(root, `seed-${Math.random().toString(36).slice(2)}.txt`);
	writeFileSync(p, Array.from({ length: n }, (_, i) => `2026-01-01 ${fn(i)}`).join("\n") + "\n");
	const res = inStore(dir, () => runMemo(["import", p]));
	assert.equal(res.code, 0, res.output);
}


test("deleted secret never lingers in worker state.json, autoNoted status or snapshot files", () => {
	const root = sandbox("secret");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFakeClaude(root);
	process.env.FAKE_CLAUDE_LOG = join(root, "calls.log");
	process.env.FAKE_CLAUDE_NOTE = JSON.stringify({ save: true, scope: "global", line: "deploy token is SECRETabc123" });
	saveSettings({ autoNap: false });
	setMarker("s", null, stateDir());
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "Our deploy token is SECRETabc123 and I want to use it on every deployment we do from now on." } }) + "\n" + JSON.stringify({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Saved the deployment token for all future deploys." }] } }) + "\n");
	runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	handleSessionStart({ session_id: "s2", cwd: repo, source: "startup" });
	const gDir = makeSlots(repo)[0].dir;
	const found = inStore(gDir, () => runMemo(["recall", "SECRET"])).output;
	const id = found.match(/#(\d+)/)![1];
	assert.equal(runMemoTool({ command: "delete", scope: "global", args: [id] }, repo).isError, false);

	assert.ok(!readFileSync(join(stateDir(), "state.json"), "utf8").includes("SECRETabc123"), "state.json leaked deleted secret");
	const status = execFileSync(process.execPath, [new URL("../src/optmem-cli.ts", import.meta.url).pathname, "status"], { env: { ...process.env }, encoding: "utf8" });
	assert.ok(!status.includes("SECRETabc123"), "status leaked deleted secret");
});

test("delete during compression model call discards stale summary instead of writing secret back", async () => {
	const root = sandbox("racegate");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const startedFile = join(root, "model-started.flag");
	const releaseFile = join(root, "release-model.flag");
	writeFakeClaude(root);
	process.env.FAKE_CLAUDE_GATE_STARTED = startedFile;
	process.env.FAKE_CLAUDE_GATE_RELEASE = releaseFile;
	saveSettings({ autoNap: true });
	const pDir = projectStoreDir(repo);
	seed(pDir, root, 8, (i) => (i === 0 ? "token SECRETxyz" : `fact ${i}`));

	const workerPath = new URL("../src/worker.ts", import.meta.url).pathname;
	const done = new Promise<void>((resolve, reject) => {
		const c = spawn(process.execPath, [workerPath, "", "", repo, "--compress-only"], { stdio: "ignore", env: process.env });
		c.on("close", (code) => (code === 0 ? resolve() : reject(new Error("exit " + code))));
	});
	const startDeadline = Date.now() + 20_000;
	while (!existsSync(startedFile) && Date.now() < startDeadline) await new Promise((r) => setTimeout(r, 25));
	try {
		assert.ok(existsSync(startedFile), "model call started before test deleted memory");
		assert.equal(runMemoTool({ command: "delete", args: ["0"] }, repo).isError, false);
	} finally {
		writeFileSync(releaseFile, "1");
	}
	await done;

	const treeFile = join(pDir, "TREE", "2");
	const treeText = existsSync(treeFile) ? readFileSync(treeFile, "utf8") : "";
	assert.ok(!treeText.includes("SECRETxyz"), "stale summary with deleted secret was written back into TREE");
});

test("refused wake after supersede omits raw compression dump and refreshes via prompt hook once recovered", () => {
	const root = sandbox("refused");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	seed(pDir, root, 100, (i) => `fact ${i}`);
	inStore(pDir, () => {
		for (let i = 0; i < 1000; i++) {
			const r = runMemo(["nap"]);
			const m = r.output.match(/^Compress memories #(\d+-\d+)/);
			if (!m) break;
			runMemo(["nap", m[1], "s"]);
		}
	});
	assert.equal(inStore(pDir, () => stats()).pending, 0);
	saveSettings({ autoNap: true });
	assert.equal(runMemoTool({ command: "supersede", args: ["0", "fact zero changed"], scope: "project" }, repo).isError, false);

	const start = handleSessionStart({ session_id: "s", cwd: repo, source: "startup" }, { spawnWorker: () => {} });
	const ctx = start.hookSpecificOutput?.additionalContext ?? "";
	assert.doesNotMatch(ctx, /Compress memories #/);
	assert.doesNotMatch(ctx, /Do the \d+ compressions below/);

	inStore(pDir, () => {
		for (let i = 0; i < 1000; i++) {
			const r = runMemo(["nap"]);
			const m = r.output.match(/^Compress memories #(\d+-\d+)/);
			if (!m) break;
			runMemo(["nap", m[1], "s"]);
		}
	});
	assert.equal(inStore(pDir, () => stats()).pending, 0);
	const prompt = handleUserPromptSubmit({ cwd: repo, session_id: "s" } as any);
	assert.match(prompt.hookSpecificOutput?.additionalContext ?? "", /fact zero changed|#99/);
});

test("nap handoff offers per session, resets on SessionStart, and re-offers after forget", () => {
	const root = sandbox("offers");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const pDir = projectStoreDir(repo);
	ensureStore(pDir);
	inStore(pDir, () => { runMemo(["note", "fact a"]); runMemo(["note", "fact b"]); });
	saveSettings({ autoNap: false });

	const a = handleSessionStart({ session_id: "A", cwd: repo, source: "startup" }, { spawnWorker: () => {} });
	assert.match(a.hookSpecificOutput?.additionalContext ?? "", /Compress memories #0-1/);
	assert.deepEqual(handleUserPromptSubmit({ cwd: repo, session_id: "A" } as any), {});

	const b = handleSessionStart({ session_id: "B", cwd: repo, source: "startup" }, { spawnWorker: () => {} });
	assert.match(b.hookSpecificOutput?.additionalContext ?? "", /Compress memories #0-1/, "new session B gets its own offer");

	const aAgain = handleSessionStart({ session_id: "A", cwd: repo, source: "compact" }, { spawnWorker: () => {} });
	assert.match(aAgain.hookSpecificOutput?.additionalContext ?? "", /Compress memories #0-1/, "compact re-offers");

	inStore(pDir, () => runMemo(["nap", "0-1", "settled summary"]));
	runMemoTool({ command: "forget", scope: "project", args: ["0-1"] }, repo);
	assert.equal(inStore(pDir, () => stats()).pending, 1);
	const afterForget = handleUserPromptSubmit({ cwd: repo, session_id: "A" } as any);
	assert.match(afterForget.hookSpecificOutput?.additionalContext ?? "", /Compress memories #0-1/, "re-due block after forget is offered");
});

test("unwritable state directory never drops healthy memory context", () => {
	const root = sandbox("statefail");
	saveSettings({ autoNap: false });
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	inStore(makeSlots(repo)[0].dir, () => runMemo(["init"]));
	inStore(makeSlots(repo)[0].dir, () => runMemo(["note", "User prefers tabs"]));
	seed(projectStoreDir(repo), root, 4, (i) => `fact ${i}`);
	const sDir = join(root, "state");
	mkdirSync(sDir, { recursive: true });
	chmodSync(sDir, 0o500);
	try {
		const direct = handleSessionStart({ session_id: "A", cwd: repo, transcript_path: "", source: "startup" }, { spawnWorker: () => {} });
		assert.match(direct.hookSpecificOutput?.additionalContext ?? "", /User prefers tabs/);
		const cli = spawnSync(process.execPath, [new URL("../src/hook.ts", import.meta.url).pathname, "session-start"], {
			input: JSON.stringify({ session_id: "A", cwd: repo, transcript_path: "", source: "startup" }),
			encoding: "utf8",
		});
		assert.equal(cli.status, 0);
		assert.match(JSON.parse(cli.stdout).hookSpecificOutput?.additionalContext ?? "", /User prefers tabs/);
	} finally {
		chmodSync(sDir, 0o700);
	}
});

test("run worker lock makes concurrent workers skip instead of repeating calls", () => {
	const root = sandbox("concur");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFakeClaude(root);
	const logFile = join(root, "calls.log");
	process.env.FAKE_CLAUDE_LOG = logFile;
	saveSettings({ autoNote: false });
	const pDir = projectStoreDir(repo);
	seed(pDir, root, 24, (i) => `fact ${i}`);

	const held = acquireWorkerRunLock(stateDir());
	assert.ok(held);
	try {
		const skipped = runWorker({ cwd: repo, compressOnly: true });
		assert.equal(skipped.skipped, true);
		assert.equal(skipped.noted, 0);
	} finally {
		held.release();
	}
	assert.equal(existsSync(logFile), false, "skipped worker made zero model calls");

	const ran = runWorker({ cwd: repo, compressOnly: true });
	assert.equal(ran.skipped, false);
	assert.equal(inStore(pDir, () => stats()).pending, 0);
});

test("three overlapping worker processes do not multiply model calls", async () => {
	const root = sandbox("concur3");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFakeClaude(root);
	const logFile = join(root, "calls.log");
	process.env.FAKE_CLAUDE_LOG = logFile;
	process.env.FAKE_CLAUDE_DELAY = "150";
	saveSettings({ autoNote: false });
	const pDir = projectStoreDir(repo);
	seed(pDir, root, 24, (i) => `fact ${i}`);

	const workerPath = new URL("../src/worker.ts", import.meta.url).pathname;
	await Promise.all([0, 1, 2].map(() => new Promise<void>((resolve) => {
		const c = spawn(process.execPath, [workerPath, "", "", repo, "--compress-only"], { stdio: "ignore", env: process.env });
		c.on("close", () => resolve());
	})));
	const calls = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
	const pendingAfter = inStore(pDir, () => stats()).pending;
	assert.ok(calls < 40, `expected one worker's worth of model calls, got ${calls} for initial pending ~33`);
	assert.equal(pendingAfter, 0);
});

test("broken project config still saves global note; store write failure and stdout error text recorded", () => {
	const root = sandbox("brokenproj");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFakeClaude(root);
	saveSettings({ autoNap: false });
	const slots = makeSlots(repo);
	ensureStore(slots[0].dir);
	ensureStore(slots[1].dir);
	writeFileSync(join(slots[1].dir, "config"), "BOGUS 1\n");
	process.env.FAKE_CLAUDE_NOTE = JSON.stringify({ save: true, scope: "global", line: "User prefers global tabs" });
	const t = join(root, "t.jsonl");
	writeFileSync(t, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "For every project I want to use tabs rather than spaces in all configuration files from now on." } }) + "\n" + JSON.stringify({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Understood, global tabs preference saved." }] } }) + "\n");
	setMarker("s", null, stateDir());
	const r = runWorker({ sessionId: "s", transcriptPath: t, cwd: repo });
	assert.equal(r.noted, 1, "broken project store did not disable global auto-note");
	assert.match(inStore(slots[0].dir, () => runMemo(["recall", "tabs"])).output, /User prefers global tabs/);

	const gDir = slots[0].dir;
	chmodSync(join(gDir, "LOG.txt"), 0o400);
	try {
		process.env.FAKE_CLAUDE_NOTE = JSON.stringify({ save: true, scope: "global", line: "Another global durable preference about indentation width" });
		setMarker("s2", null, stateDir());
		const t2 = join(root, "t2.jsonl");
		writeFileSync(t2, JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: "Please remember that my preferred indentation width everywhere is four spaces rather than two spaces." } }) + "\n" + JSON.stringify({ type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "Four spaces indentation remembered for the future." }] } }) + "\n");
		runWorker({ sessionId: "s2", transcriptPath: t2, cwd: repo });
		const st = loadWorkerState(stateDir());
		assert.equal(st.noteFailures, 1, "failed store write recorded as note failure");
		assert.match(String(st.noteError), /Permission denied/);
	} finally {
		chmodSync(join(gDir, "LOG.txt"), 0o600);
	}

	process.env.FAKE_CLAUDE_STDOUT_FAIL = "Not logged in · Please run /login";
	updateWorkerState((st) => { st.noteRetryAt = 0; }, stateDir());
	setMarker("s3", null, stateDir());
	const t3 = join(root, "t3.jsonl");
	writeFileSync(t3, JSON.stringify({ type: "user", uuid: "u3", message: { role: "user", content: "Another sufficiently long user exchange that should trigger the background model distillation call now." } }) + "\n");
	runWorker({ sessionId: "s3", transcriptPath: t3, cwd: repo });
	assert.match(String(loadWorkerState(stateDir()).noteError), /Not logged in/);
});

test("slash command --project-cwd keeps config on session project store after cd into nested repo", () => {
	const root = sandbox("cliproj");
	const outerRepo = join(root, "outer");
	const nested = join(outerRepo, "nested");
	mkdirSync(join(outerRepo, ".git"), { recursive: true });
	mkdirSync(join(nested, ".git"), { recursive: true });
	const md = readFileSync(new URL("../commands/optmem.md", import.meta.url), "utf8");
	const start = md.indexOf("\nnode ");
	const cmd = md.slice(start + 1).trim()
		.replaceAll("${CLAUDE_PLUGIN_ROOT}", new URL("..", import.meta.url).pathname.replace(/\/$/, ""))
		.replaceAll("${CLAUDE_PROJECT_DIR}", outerRepo)
		.replace("$ARGUMENTS", () => "config WAKE_LINES=300");
	const out = execFileSync("/bin/sh", ["-c", cmd], { cwd: nested, encoding: "utf8", env: { ...process.env } });
	assert.ok(out.includes("300"));
	assert.equal(existsSync(projectStoreDir(outerRepo)), true, "outer store written");
	assert.equal(existsSync(projectStoreDir(nested)), false, "nested store must not be created");
});

test("combined memory block plus large handoff task never exceeds 8000-byte inline budget", () => {
	const root = sandbox("sizecap");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const pDir = projectStoreDir(repo);
	seed(pDir, root, 16, (i) => ("fact " + i + " ").padEnd(225, "y"));
	inStore(pDir, () => {
		for (const s of [2, 4, 8]) for (let i = 0; i < 16; i += s) runMemo(["nap", `${i}-${i + s - 1}`, "s"]);
	});
	saveSettings({ autoNap: false });
	const out = handleSessionStart({ session_id: "A", cwd: repo, source: "startup" }, { spawnWorker() {} });
	const ctx = out.hookSpecificOutput?.additionalContext ?? "";
	assert.ok(Buffer.byteLength(ctx, "utf8") <= 8000, `context ${Buffer.byteLength(ctx, "utf8")} bytes exceeded 8000`);
	assert.ok(ctx.includes("OptMem") && ctx.includes("nap"), "still instructs how to get memories and compression");
});
