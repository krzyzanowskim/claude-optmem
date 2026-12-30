import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo } from "../memo.ts";
import { ensureStore, inStore, makeSlots, projectStoreDir, saveSettings, savePluginOptionsFromEnv } from "../src/store.ts";
import { handleSessionStart, handleStop, handleUserPromptSubmit } from "../src/hook.ts";
import { stateDir, updateWorkerState } from "../src/worker-state.ts";
import { getMarker, makeSandbox } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

function transcript(root: string): string {
	const p = join(root, "transcript.jsonl");
	writeFileSync(
		p,
		[
			JSON.stringify({ type: "user", uuid: "old-1", message: { role: "user", content: "earlier history that should not be distilled" } }),
			JSON.stringify({ type: "assistant", uuid: "old-2", message: { role: "assistant", content: [{ type: "text", text: "earlier answer" }] } }),
		].join("\n") + "\n",
	);
	return p;
}

function seedPending(dir: string, filePath: string, count = 8, tag = "fact"): void {
	ensureStore(dir);
	const seed = join(filePath, "seed.txt");
	writeFileSync(seed, Array.from({ length: count }, (_, i) => `2026-01-01 ${tag} ${i}`).join("\n") + "\n");
	inStore(dir, () => runMemo(["import", seed]));
}

test("SessionStart creates stores, injects wakes, and resets marker on startup, resume and clear", () => {
	const root = sandbox();
	const tp = transcript(root);
	const cwd = join(root, "repo");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const g = makeSlots(cwd).find((s) => s.scope === "global")!;
	inStore(g.dir, () => runMemo(["init"]));
	inStore(g.dir, () => runMemo(["note", "User likes concise answers"]));

	const spawned: unknown[] = [];
	const out = handleSessionStart(
		{ session_id: "sess-1", cwd, transcript_path: tp, source: "startup" },
		{ spawnWorker: (args) => spawned.push(args) },
	);
	const context = out.hookSpecificOutput?.additionalContext ?? "";
	assert.equal(out.hookSpecificOutput?.hookEventName, "SessionStart");
	assert.match(context, /User likes concise answers/);
	assert.match(context, /Project memory \(/);
	for (const s of makeSlots(cwd)) assert.ok(existsSync(s.dir));
	assert.deepEqual(getMarker("sess-1", stateDir()), { found: true, marker: "old-2" });
	assert.equal(spawned.length, 0);

	const tp2 = join(root, "resume.jsonl");
	writeFileSync(tp2, JSON.stringify({ type: "user", uuid: "res-9", message: { role: "user", content: "last pre-resume message" } }) + "\n");
	handleSessionStart(
		{ session_id: "sess-1", cwd, transcript_path: tp2, source: "resume" },
		{ spawnWorker: (args) => spawned.push(args) },
	);
	assert.deepEqual(getMarker("sess-1", stateDir()), { found: true, marker: "res-9" }, "resume resets to latest history so pre-resume tail not distilled");

	const tp3 = join(root, "after-clear.jsonl");
	writeFileSync(tp3, JSON.stringify({ type: "user", uuid: "clear-1", message: { role: "user", content: "fresh conversation after clear" } }) + "\n");
	handleSessionStart(
		{ session_id: "sess-1", cwd, transcript_path: tp3, source: "clear" },
		{ spawnWorker: (args) => spawned.push(args) },
	);
	assert.deepEqual(getMarker("sess-1", stateDir()), { found: true, marker: "clear-1" });
});

test("SessionStart uses CLAUDE_PROJECT_DIR for project store rather than drifting cwd", () => {
	const root = sandbox();
	const plain = join(root, "plain");
	const sub = join(plain, "sub");
	mkdirSync(sub, { recursive: true });
	process.env.CLAUDE_PROJECT_DIR = plain;
	handleSessionStart({ session_id: "s1", cwd: sub, transcript_path: "", source: "startup" });
	assert.ok(existsSync(projectStoreDir(plain)));
	assert.ok(!existsSync(projectStoreDir(sub)));
});

test("SessionStart offers due nap when autoNap off or stalled, and UserPromptSubmit offers each block once", () => {
	const root = sandbox();
	const cwd = root;
	const p = makeSlots(cwd).find((s) => s.scope === "project")!;
	seedPending(p.dir, root);

	saveSettings({ autoNap: false });
	const deps = { spawnWorker: () => {} };
	const startOff = handleSessionStart({ session_id: "s", cwd, source: "startup" }, deps);
	assert.match(startOff.hookSpecificOutput?.additionalContext ?? "", /Compress memories #0-1/);
	assert.deepEqual(handleUserPromptSubmit({ cwd, session_id: "s" }), {}, "same range already offered at SessionStart");

	inStore(p.dir, () => {
		runMemo(["nap", "0-1", "summary of first block"]);
	});
	const nextPrompt = handleUserPromptSubmit({ cwd, session_id: "s" });
	assert.match(nextPrompt.hookSpecificOutput?.additionalContext ?? "", /Compress memories #2-3/);

	saveSettings({ autoNap: true });
	updateWorkerState((s) => {
		s.naps[p.dir] = { failures: 2, retryAt: Date.now() + 120000 };
	}, stateDir());
	assert.deepEqual(handleUserPromptSubmit({ cwd, session_id: "s" }), {}, "healthy autoNap logic does not nag same already-offered block");
	inStore(p.dir, () => {
		runMemo(["nap", "2-3", "summary of second block"]);
	});
	const stalled = handleUserPromptSubmit({ cwd, session_id: "s" });
	assert.match(stalled.hookSpecificOutput?.additionalContext ?? "", /Compress memories #4-5/);
});

test("SessionStart surfaces broken store errors via systemMessage while keeping healthy store", () => {
	const root = sandbox();
	const cwd = join(root, "repo");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const slots = makeSlots(cwd);
	for (const s of slots) {
		inStore(s.dir, () => runMemo(["init"]));
	}
	inStore(slots[0].dir, () => runMemo(["note", "Precious global fact"]));
	writeFileSync(join(slots[0].dir, "config"), readFileSync(join(slots[0].dir, "config"), "utf8") + "ENTRY_CHARS = 999\n");

	const out = handleSessionStart({ session_id: "s", cwd, transcript_path: transcript(root), source: "startup" });
	assert.match(String(out.systemMessage ?? ""), /global/i);
	assert.match(out.hookSpecificOutput?.additionalContext ?? "", /Project memory/);
});

test("SessionStart kicks compression worker when compressions pending and autoNap on", () => {
	const root = sandbox();
	const cwd = root;
	const p = makeSlots(cwd).find((s) => s.scope === "project")!;
	seedPending(p.dir, root, 8);

	const spawned: any[] = [];
	handleSessionStart(
		{ session_id: "sess-2", cwd, transcript_path: transcript(root), source: "startup" },
		{ spawnWorker: (args) => spawned.push(args) },
	);
	assert.equal(spawned.length, 1);
	assert.equal(spawned[0].compressOnly, true);
	assert.equal(spawned[0].cwd, cwd);

	saveSettings({ autoNap: false });
	handleSessionStart(
		{ session_id: "sess-3", cwd, transcript_path: transcript(root), source: "startup" },
		{ spawnWorker: (args) => spawned.push(args) },
	);
	assert.equal(spawned.length, 1);
});

test("Stop spawns detached worker unless suppressed", () => {
	sandbox();
	const spawned: any[] = [];
	const deps = { spawnWorker: (args: any) => spawned.push(args) };
	const base = { session_id: "s1", transcript_path: "/tmp/t.jsonl", cwd: "/tmp" };

	handleStop({ ...base, stop_hook_active: true }, deps);
	assert.equal(spawned.length, 1, "non-blocking stop hook runs worker on stop_hook_active turns too");

	handleStop(base, deps);
	assert.equal(spawned.length, 2);
	assert.equal(spawned[1].sessionId, "s1");

	saveSettings({ autoNote: false, autoNap: false });
	handleStop(base, deps);
	assert.equal(spawned.length, 2, "both disabled -> no spawn");

	process.env.CLAUDE_OPTMEM_WORKER = "1";
	handleStop(base, deps);
	assert.equal(spawned.length, 2, "worker env -> no spawn");
	delete process.env.CLAUDE_OPTMEM_WORKER;
});

test("plugin options cached from hooks alone suppress Stop worker without saved settings", () => {
	sandbox();
	savePluginOptionsFromEnv({ CLAUDE_PLUGIN_OPTION_AUTONOTE: "false", CLAUDE_PLUGIN_OPTION_AUTONAP: "false" } as any);
	const spawned: any[] = [];
	handleStop({ session_id: "s", cwd: "/tmp", transcript_path: "" }, { spawnWorker: (a) => spawned.push(a) });
	assert.equal(spawned.length, 0);
});

test("hooks.json wires SessionStart, Stop, and UserPromptSubmit to existing hook.ts", () => {
	const raw = JSON.parse(readFileSync(new URL("../hooks/hooks.json", import.meta.url), "utf8"));
	const scriptPath = new URL("../src/hook.ts", import.meta.url).pathname;
	assert.ok(existsSync(scriptPath));
	assert.ok(Array.isArray(raw.hooks.SessionStart));
	assert.equal(raw.hooks.SessionStart[0].matcher, "startup|resume|clear|compact");
	assert.equal(raw.hooks.SessionStart[0].hooks[0].command, "node");
	assert.ok(raw.hooks.SessionStart[0].hooks[0].args.includes("session-start"));
	assert.ok(raw.hooks.Stop[0].hooks[0].args.includes("stop"));
	assert.ok(raw.hooks.UserPromptSubmit[0].hooks[0].args.includes("user-prompt-submit"));
});

test("CLI hook entry works via subprocess and symlinked path and stop spawns worker end-to-end", async () => {
	const root = sandbox();
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const linkDir = join(root, "plugin-link");
	symlinkSync(new URL("..", import.meta.url).pathname, linkDir);

	const tp = join(root, "t.jsonl");
	const fakeBin = join(root, "fake-claude.mjs");
	const fakeLog = join(root, "calls.jsonl");
	writeFileSync(
		fakeBin,
		`#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args: process.argv.slice(2), input }) + "\\n");
console.log(JSON.stringify({ structured_output: { save: false, scope: "project", line: "" } }));
`,
	);
	chmodSync(fakeBin, 0o755);
	const env = {
		...process.env,
		HOME: root,
		MEMORY_DIR: join(root, "gm"),
		CLAUDE_OPTMEM_STATE_DIR: join(root, "state"),
		CLAUDE_OPTMEM_SETTINGS: join(root, "settings.json"),
		CLAUDE_PLUGIN_ROOT: linkDir,
		CLAUDE_OPTMEM_CLAUDE_BIN: fakeBin,
		FAKE_CLAUDE_LOG: fakeLog,
	};

	const startOut = execFileSync(process.execPath, [join(linkDir, "src", "hook.ts"), "session-start"], {
		input: JSON.stringify({ session_id: "cli-1", cwd: repo, transcript_path: tp, source: "startup" }),
		env,
		encoding: "utf8",
	});
	assert.ok(JSON.parse(startOut).hookSpecificOutput.additionalContext.includes("Memory"));

saveSettings({ autoNap: false });
	writeFileSync(
		tp,
		JSON.stringify({ type: "user", uuid: "u-new", message: { role: "user", content: "I want to remember that all our staging servers run on port 8443 from now on." } }) + "\n",
	);
	execFileSync(process.execPath, [join(linkDir, "src", "hook.ts"), "stop"], {
		input: JSON.stringify({ session_id: "cli-1", transcript_path: tp, cwd: repo }),
		env,
	});
	let firstCall: any = null;
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		if (!firstCall && existsSync(fakeLog)) {
			for (const line of readFileSync(fakeLog, "utf8").split("\n").filter(Boolean)) {
				try {
					const j = JSON.parse(line);
					if (j.input) {
						firstCall = j;
						break;
					}
				} catch {}
			}
		}
		if (firstCall) {
			const ps = execFileSync("ps", ["-ax", "-o", "args="], { encoding: "utf8" });
			const running = ps.split("\n").some((l) => l.includes("worker.ts") && l.includes(repo) && !l.includes("ps -ax"));
			if (!running) break;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	assert.ok(firstCall, "stop CLI spawned detached worker which called fake claude before 20s deadline");
	assert.ok(firstCall.input.includes("staging servers run on port 8443"));
	assert.equal(getMarker("cli-1", stateDir()).marker !== null, true);
});

test("user-prompt-submit CLI mode returns due compression context when autoNap off", () => {
	const root = sandbox();
	saveSettings({ autoNap: false });
	const p = makeSlots(root).find((s) => s.scope === "project")!;
	seedPending(p.dir, root, 8);
	const out = spawnSync(process.execPath, [new URL("../src/hook.ts", import.meta.url).pathname, "user-prompt-submit"], {
		input: JSON.stringify({ cwd: root, session_id: "s-cli-prompt" }),
		env: { ...process.env, HOME: root },
		encoding: "utf8",
	});
	assert.equal(out.status, 0);
	const parsed = JSON.parse(out.stdout);
	assert.match(parsed.hookSpecificOutput?.additionalContext ?? "", /Compress memories #0-1/);
});
