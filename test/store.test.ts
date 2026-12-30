import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
	collectTail,
	ensureStore,
	fitBytes,
	globalStoreDir,
	inStore,
	loadSettingsError,
	makeSlots,
	memoryBlock,
	projectRoot,
	projectStoreDir,
	resolveBackgroundConfig,
	runMemoTool,
	savePluginOptionsFromEnv,
	saveSettings,
	sessionContextBlock,
	wakeAll,
} from "../src/store.ts";
import { runMemo } from "../memo.ts";
import { stateDir, updateWorkerState } from "../src/worker-state.ts";
import { makeSandbox } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function sandbox(tag: string): string { return makeSandbox(tag, cleanups); }

test("projectRoot finds git root and projectStoreDir is stable and separate", () => {
	const home = sandbox();
	const repo = join(home, "work", "my repo");
	const sub = join(repo, "src", "deep");
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(sub, { recursive: true });
	assert.equal(projectRoot(sub), realpathSync(repo));
	const p = projectStoreDir(sub);
	assert.equal(p, projectStoreDir(join(repo, "src")));
	assert.notEqual(p, globalStoreDir());
	assert.ok(!p.includes(" "), "slug sanitizes spaces");
});

test("runMemoTool scopes notes and searches both stores when scope omitted", () => {
	sandbox();
	const cwd = mkdtempSync(join(tmpdir(), "claude-optmem-cwd-"));
	cleanups.push(cwd);
	ensureStore(inStorePath("global"));
	ensureStore(inStorePath("project"));

	const g = runMemoTool({ command: "note", scope: "global", args: ["User prefers tabs"] }, cwd);
	assert.equal(g.isError, false);
	const p = runMemoTool({ command: "note", scope: "project", args: ["Uses SQLite locally"] }, cwd);
	assert.equal(p.isError, false);

	const both = runMemoTool({ command: "recall", args: ["prefers|SQLite"] }, cwd);
	assert.match(both.text, /global:\n/);
	assert.match(both.text, /project:\n/);
	assert.match(both.text, /User prefers tabs/);
	assert.match(both.text, /Uses SQLite locally/);

	const onlyProject = runMemoTool({ command: "recall", scope: "project", args: ["prefers|SQLite"] }, cwd);
	assert.doesNotMatch(onlyProject.text, /User prefers tabs/);
	assert.match(onlyProject.text, /Uses SQLite locally/);

	const bad = runMemoTool({ command: "bogus" }, cwd);
	assert.equal(bad.isError, true);
});

function inStorePath(scope: string): string {
	return makeSlots(process.cwd()).find((s) => s.scope === scope)!.dir;
}

test("memoryBlock contains both wakes, tool guidance and subagent rule", () => {
	sandbox();
	const cwd = mkdtempSync(join(tmpdir(), "claude-optmem-cwd-"));
	cleanups.push(cwd);
	const slots = makeSlots(cwd);
	for (const s of slots) {
		ensureStore(s.dir);
		inStore(s.dir, () => runMemo(["note", s.scope === "global" ? "Global fact" : "Project fact"]));
		s.wake = wakeAll(s.dir);
	}
	const block = memoryBlock(slots.filter((s) => s.wake));
	assert.match(block, /Global memory/);
	assert.match(block, /Project memory \(/);
	assert.match(block, /Global fact/);
	assert.match(block, /Project fact/);
	assert.match(block, /Don't run memo/);
	assert.match(block, /mcp__/);
});

test("fitBytes never cuts mid-UTF8 character and never exceeds limit", () => {
	assert.equal(fitBytes("aaaa", 4), "aaaa");
	assert.equal(Buffer.byteLength(fitBytes("ééé", 5), "utf8") <= 5, true);
	assert.equal(fitBytes("ééé", 5), "éé");
});

test("collectTail skips tool results, sidechains and meta and respects marker", () => {
	const entries = [
		{ type: "user", uuid: "u1", message: { role: "user", content: "first question" } },
		{ type: "assistant", uuid: "a1", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "subagent" }] } },
		{ type: "user", uuid: "u2", isMeta: true, message: { role: "user", content: "meta command" } },
		{ type: "user", uuid: "u3", message: { role: "user", content: [{ type: "tool_result", content: "file contents" }] } },
		{ type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "first answer" }, { type: "tool_use", name: "Bash" }] } },
		{ type: "user", uuid: "u4", message: { role: "user", content: "second question" } },
	];
	const initial = collectTail(entries, undefined);
	assert.equal(initial.text, "");
	assert.equal(initial.marker, "u4");
	assert.equal(collectTail(entries, null).text, "user: first question\nassistant: first answer\nuser: second question");
	const afterToolResult = collectTail(entries, "u3");
	assert.equal(afterToolResult.marker, "u4");
	assert.equal(afterToolResult.text, "assistant: first answer\nuser: second question");

	const tail = collectTail(entries, "a2");
	assert.equal(tail.hasUser, true);
	assert.equal(tail.text, "user: second question");
	assert.equal(tail.marker, "u4");

	const missing = collectTail(entries, "gone");
	assert.equal(missing.text, "user: first question\nassistant: first answer\nuser: second question");
	assert.equal(missing.marker, "u4");
});

test("collectTail clips each message to 400 chars and caps total text at 6000", () => {
	const one = collectTail([{ type: "user", uuid: "u1", message: { role: "user", content: "x".repeat(500) } }], null);
	assert.equal(one.text, "user: " + "x".repeat(400) + "…");
	assert.equal(one.text.length, 407);
	const many = Array.from({ length: 25 }, (_, i) => ({ type: "user", uuid: "m" + i, message: { role: "user", content: "x".repeat(400) } }));
	const out = collectTail(many, null);
	assert.equal(out.marker, "m24");
	assert.equal(Array.from(out.text).length, 6000);
});

test("settings persistence and background config precedence", () => {
	sandbox();
	assert.equal(loadSettingsError(), undefined);
	const defaults = resolveBackgroundConfig({ CLAUDE_PLUGIN_OPTION_AUTONOTE: "false" });
	assert.equal(defaults.autoNote, false);
	assert.equal(defaults.autoNap, true);
	assert.equal(defaults.model, "haiku");

	saveSettings({ autoNote: true, autoNap: false, model: "sonnet" });
	const cfg = resolveBackgroundConfig({
		CLAUDE_PLUGIN_OPTION_AUTONOTE: "false",
		CLAUDE_PLUGIN_OPTION_AUTONAP: "true",
		CLAUDE_PLUGIN_OPTION_MODEL: "opus",
	});
	assert.deepEqual(cfg, { autoNote: true, autoNap: false, model: "sonnet" });
});

test("ensureStore creates store once without clobbering memories", () => {
	sandbox();
	const dir = inStorePath("global");
	ensureStore(dir);
	inStore(dir, () => runMemo(["note", "keep me"]));
	ensureStore(dir);
	assert.match(inStore(dir, () => runMemo(["recall", "keep"])).output, /keep me/);
	assert.ok(existsSync(dir));
});


test("runMemoTool rejects invalid scope without touching stores and treats Cannot wake as instruction", () => {
	sandbox();
	const cwd = mkdtempSync(join(tmpdir(), "claude-optmem-cwd-"));
	cleanups.push(cwd);
	const p = runMemoTool({ command: "note", scope: "project", args: ["Keep project note safe"] }, cwd);
	assert.equal(p.isError, false);
	const del = runMemoTool({ command: "delete", scope: "Global" as any, args: ["0"] }, cwd);
	assert.equal(del.isError, true);
	assert.match(runMemoTool({ command: "recall", scope: "project", args: ["Keep project"] }, cwd).text, /Keep project note safe/);

	const cwd2 = mkdtempSync(join(tmpdir(), "claude-optmem-cwd2-"));
	cleanups.push(cwd2);
	const pDir = makeSlots(cwd2).find((s) => s.scope === "project")!.dir;
	ensureStore(pDir);
	inStore(pDir, () => runMemo(["config", "WAKE_LINES=2"]));
	const seed = join(cwd2, "seed.txt");
	writeFileSync(seed, Array.from({ length: 100 }, (_, i) => "2026-01-01 durable fact " + i).join("\n") + "\n");
	inStore(pDir, () => runMemo(["import", seed]));
	const wake = runMemoTool({ command: "wake", scope: "project" }, cwd2);
	assert.match(wake.text, /Cannot wake/);
	assert.equal(wake.isError, false);
});

test("runMemoTool note strips nap task when background auto-compress healthy and keeps it when off or stalled", () => {
	sandbox();
	const cwd = mkdtempSync(join(tmpdir(), "claude-optmem-cwd-"));
	cleanups.push(cwd);
	const pDir = makeSlots(cwd).find((s) => s.scope === "project")!.dir;
	ensureStore(pDir);
	inStore(pDir, () => {
		runMemo(["note", "first fact"]);
		return runMemo(["note", "second fact"]);
	});
	const onReply = runMemoTool({ command: "note", scope: "project", args: ["third fact"] }, cwd);
	assert.match(onReply.text, /Saved as #/);
	assert.doesNotMatch(onReply.text, /Compress memories/);

	saveSettings({ autoNap: false });
	const offReply = runMemoTool({ command: "note", scope: "project", args: ["fourth fact"] }, cwd);
	assert.match(offReply.text, /Compress memories/);
	assert.match(offReply.text, /Submit this compression/);
	assert.match(offReply.text, /"project"/);

	saveSettings({ autoNap: true });
	updateWorkerState((s) => {
		s.naps[pDir] = { failures: 1, retryAt: Date.now() + 60000 };
	}, stateDir());
	const stalledReply = runMemoTool({ command: "note", scope: "project", args: ["fifth fact"] }, cwd);
	assert.match(stalledReply.text, /Submit this compression/);
});

test("sessionContextBlock inlines small snapshots and instructs live memo wake for large ones without snapshot files", () => {
	const root = sandbox();
	const cwd = mkdtempSync(join(tmpdir(), "claude-optmem-cwd-"));
	cleanups.push(cwd);
	const slots = makeSlots(cwd);
	for (const s of slots) ensureStore(s.dir);
	inStore(slots[1].dir, () => runMemo(["note", "TAIL_SENTINEL_MEMORY"]));
	slots[1].wake = wakeAll(slots[1].dir);
	slots[0].wake = wakeAll(slots[0].dir);
	const smallBlock = sessionContextBlock(slots);
	assert.match(smallBlock, /Global memory/);
	assert.ok(Buffer.byteLength(smallBlock) <= 8000);

	const gDir = slots[0].dir;
	const seed = join(root, "big.txt");
	writeFileSync(seed, Array.from({ length: 96 }, (_, i) => "2026-01-01 long preference fact number " + i + " " + "x".repeat(150)).join("\n") + "\n");
	inStore(gDir, () => runMemo(["import", seed]));
	slots[0].wake = wakeAll(gDir);
	const largeBlock = sessionContextBlock(slots);
	assert.ok(Buffer.byteLength(largeBlock, "utf8") < 8000, "inline context stays under spill budget");
	assert.match(largeBlock.slice(0, 1500), /wake/);
	assert.match(largeBlock, /"global"|scope/);
	assert.doesNotMatch(largeBlock, /Compress memories #/);
});

test("resolveBackgroundConfig falls back to cached plugin options written by hooks", () => {
	sandbox();
	savePluginOptionsFromEnv({ CLAUDE_PLUGIN_OPTION_AUTONOTE: "false", CLAUDE_PLUGIN_OPTION_MODEL: "sonnet" } as any);
	const cfg = resolveBackgroundConfig({});
	assert.equal(cfg.autoNote, false);
	assert.equal(cfg.model, "sonnet");
	savePluginOptionsFromEnv({} as any);
	const reset = resolveBackgroundConfig({});
	assert.equal(reset.autoNote, true);
	assert.equal(reset.model, "haiku");
});

test("unscoped search runs ranked search on both stores and refused wake omits raw compression tasks from memoryBlock", () => {
	sandbox();
	const cwd = mkdtempSync(join(tmpdir(), "claude-optmem-cwd-"));
	cleanups.push(cwd);
	const slots = makeSlots(cwd);
	inStore(makeSlots(cwd)[0].dir, () => { ensureStore(slots[0].dir); return runMemo(["note", "alpha database one beta"]); });
	inStore(slots[1].dir, () => { ensureStore(slots[1].dir); return runMemo(["note", "alpha database two"]); });
	const sr = runMemoTool({ command: "search", args: ["alpha database"] }, cwd);
	assert.equal(sr.isError, false);
	assert.match(sr.text, /ranked/);
	assert.match(sr.text, /global:/);
	assert.match(sr.text, /project:/);
	const cwd3 = mkdtempSync(join(tmpdir(), "claude-optmem-cwd3-"));
	cleanups.push(cwd3);
	const freshSlots = makeSlots(cwd3);
	ensureStore(freshSlots[1].dir);
	inStore(freshSlots[1].dir, () => runMemo(["config", "WAKE_LINES=2"]));
	writeFileSync(join(cwd3, "ref.txt"), Array.from({ length: 60 }, (_, i) => "2026-01-01 fact " + i).join("\n"));
	inStore(freshSlots[1].dir, () => runMemo(["import", join(cwd3, "ref.txt")]));
	freshSlots[1].wake = wakeAll(freshSlots[1].dir);
	freshSlots[0].wake = wakeAll(freshSlots[0].dir);
	assert.equal(freshSlots[1].wake.refused, true);
	assert.doesNotMatch(memoryBlock(freshSlots), /Compress memories #/);
});

test("collectTail follows active parentUuid branch rather than abandoned turns", () => {
	const entries = [
		{ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "start" } },
		{ type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: "reply1" }] } },
		{ type: "user", uuid: "abandoned-u", parentUuid: "a1", message: { role: "user", content: "abandoned branch preference always use Heroku deploy" } },
		{ type: "assistant", uuid: "abandoned-a", parentUuid: "abandoned-u", message: { role: "assistant", content: [{ type: "text", text: "Heroku ok" }] } },
		{ type: "user", uuid: "active-u", parentUuid: "a1", message: { role: "user", content: "active branch question about tests and refactoring instead" } },
		{ type: "assistant", uuid: "active-a", parentUuid: "active-u", message: { role: "assistant", content: [{ type: "text", text: "active answer" }] } },
	];
	const out = collectTail(entries, "a1");
	assert.equal(out.text, "user: active branch question about tests and refactoring instead\nassistant: active answer");
});
