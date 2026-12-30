import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runMemo } from "../memo.ts";
import { ensureStore, inStore, makeSlots, runMemoTool, saveSettings, sessionContextBlock, wakeAll } from "../src/store.ts";
import { handleSessionStart, handleUserPromptSubmit } from "../src/hook.ts";
import { makeSandbox } from "./helpers.ts";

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

test("large global store does not starve project store of inline lines and unused global share rolls over", () => {
	const root = sandbox("globalbig");
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const slots = makeSlots(repo);
	ensureStore(slots[0].dir);
	ensureStore(slots[1].dir);
	inStore(slots[0].dir, () => {
		for (let i = 0; i < 30; i++) runMemo(["note", `Global preference number ${i} ` + "g".repeat(190)]);
	});
	inStore(slots[1].dir, () => {
		for (let i = 0; i < 3; i++) runMemo(["note", `proj-unique-fact-${i} about local build`]);
	});
	slots[0].wake = wakeAll(slots[0].dir);
	slots[1].wake = wakeAll(slots[1].dir);

	const block = sessionContextBlock(slots);
	assert.ok(Buffer.byteLength(block, "utf8") <= 8000, "within inline budget");
	assert.match(block, /proj-unique-fact-/);
	for (let i = 0; i < 3; i++) assert.ok(block.includes(`proj-unique-fact-${i}`), `project fact ${i} inline`);
	assert.ok(block.includes("Global preference number"), "global lines also inlined");

	const tinyRoot = mkdtempSync(join(tmpdir(), "optmem-tinyg-"));
	cleanups.push(tinyRoot);
	process.env.MEMORY_DIR = join(tinyRoot, "gm");
	const smallGlobalSlots = makeSlots(join(tinyRoot, "repo"));
	ensureStore(smallGlobalSlots[0].dir);
	ensureStore(smallGlobalSlots[1].dir);
	inStore(smallGlobalSlots[0].dir, () => runMemo(["note", "Single tiny global"]));
	inStore(smallGlobalSlots[1].dir, () => {
		for (let i = 0; i < 40; i++) runMemo(["note", `Big project line ${i} ` + "p".repeat(180)]);
	});
	smallGlobalSlots[0].wake = wakeAll(smallGlobalSlots[0].dir);
	smallGlobalSlots[1].wake = wakeAll(smallGlobalSlots[1].dir);
	const block2 = sessionContextBlock(smallGlobalSlots);
	assert.ok(Buffer.byteLength(block2, "utf8") <= 7000);
	assert.ok(Buffer.byteLength(block2, "utf8") >= 5_500, "rollover fills unused global budget with project lines, got " + Buffer.byteLength(block2, "utf8"));
	assert.ok(block2.includes("Single tiny global"), "small global fits in its share");
	assert.ok(block2.includes("Big project line 39"), "newest project lines inline");
	assert.ok(block2.includes("Big project line 20"), "an older project line beyond initial share is inlined via rollover");
});

test("headless sessions keep compression tasks in note and wake and hand off via SessionStart and prompt hooks", () => {
	const root = sandbox("headmid");
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-ts";
	saveSettings({ autoNap: true, autoNote: true });

	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => { for (let i = 0; i < 4; i++) runMemo(["note", "seed fact " + i]); });

	const start2 = handleSessionStart({ session_id: "hs2", cwd: repo, transcript_path: "", source: "startup" }, { spawnWorker() {} });
	const startCtx = start2.hookSpecificOutput?.additionalContext ?? "";
	assert.match(startCtx, /Compress memories #/, "SessionStart hands off due compression in headless");

	const note1 = runMemoTool({ command: "note", scope: "project", args: ["headless note five"] }, repo);
	assert.match(note1.text, /Compress memories #/, "note does not strip compression task in headless");
	const note2 = runMemoTool({ command: "note", scope: "project", args: ["headless note six"] }, repo);
	assert.match(note2.text, /Compress memories #/, "subsequent note still includes compression task");

	const wake = runMemoTool({ command: "wake", scope: "project", args: [] }, repo);
	assert.match(wake.text, /Compress memories #/, "headless wake keeps compression task");

	const prompt = handleUserPromptSubmit({ session_id: "hs", cwd: repo });
	assert.match(prompt.hookSpecificOutput?.additionalContext ?? "", /Compress memories #/, "prompt hook also offers due handoff in headless");
});

test("headless UserPromptSubmit offers due compression when not already offered in that session", () => {
	const root = sandbox("headprompt");
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
	saveSettings({ autoNap: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => { for (let i = 0; i < 6; i++) runMemo(["note", "fact " + i]); });

	const start = handleSessionStart({ session_id: "hs", cwd: repo, transcript_path: "", source: "startup" }, { spawnWorker() {} });
	assert.match(start.hookSpecificOutput?.additionalContext ?? "", /Compress memories #/);
	const firstPrompt = handleUserPromptSubmit({ session_id: "hs", cwd: repo });
	assert.deepEqual(firstPrompt, {}, "same range not repeated right after SessionStart");

	inStore(p.dir, () => {
		const r = runMemo(["nap"]);
		const m = r.output.match(/#(\d+-\d+)/)!;
		runMemo(["nap", m[1], "summary of first range"]);
	});
	const nextPrompt = handleUserPromptSubmit({ session_id: "hs", cwd: repo });
	assert.match(nextPrompt.hookSpecificOutput?.additionalContext ?? "", /Compress memories #/, "next due range handed off via prompt hook in headless");
});

test("interactive sessions with healthy autoNap still strip compression task from note", () => {
	const root = sandbox("interstrip");
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
	saveSettings({ autoNap: true });
	const p = makeSlots(repo)[1];
	ensureStore(p.dir);
	inStore(p.dir, () => { for (let i = 0; i < 4; i++) runMemo(["note", "fact " + i]); });
	const r = runMemoTool({ command: "note", scope: "project", args: ["fifth note"] }, repo);
	assert.doesNotMatch(r.text, /Compress memories #/);
});

test("two large stores share inline budget without exceeding it and both keep newest lines", () => {
	const root = sandbox("twobig");
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const slots = makeSlots(repo);
	ensureStore(slots[0].dir);
	ensureStore(slots[1].dir);
	inStore(slots[0].dir, () => {
		for (let i = 0; i < 30; i++) runMemo(["note", `global-long-${i} ` + "g".repeat(200)]);
	});
	inStore(slots[1].dir, () => {
		for (let i = 0; i < 30; i++) runMemo(["note", `project-long-${i} ` + "p".repeat(200)]);
	});
	slots[0].wake = wakeAll(slots[0].dir);
	slots[1].wake = wakeAll(slots[1].dir);
	const block = sessionContextBlock(slots);
	const bytes = Buffer.byteLength(block, "utf8");
	assert.ok(bytes <= 7000, `combined block must stay within 7000 budget, got ${bytes}`);
	assert.ok(block.includes("global-long-29"), "newest global line inline");
	assert.ok(block.includes("project-long-29"), "newest project line inline");
});
