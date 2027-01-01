import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "../hooks/transcript.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { ensureStore, projectStoreDir, runMemoTool } from "../src/store.ts";
import { makeSandbox } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

const hooks = new Map<string, any>();
(globalThis as any).h = (type: string, props: object, ...children: unknown[]) => ({ type, props, children });
register(((_event: string, matcher: any, hook: any) => hooks.set(matcher.component, hook)) as any);

const engine = { ui: { resolve: () => ({ Box: "Box", Text: "Text" }) } };
const draw = (component: string, props: object): any => hooks.get(component)(engine, { component, props }, () => "default row");

const MEMO = "mcp__plugin_optmem_memo__memo";

function call(params: any, cwd: string) {
	const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memo", arguments: params } };
	const run = spawnSync(process.execPath, [fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url))], {
		input: `${JSON.stringify(request)}\n`,
		encoding: "utf8",
		env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
	});
	const { result } = JSON.parse(run.stdout);
	const output = result.isError ? `Error: ${result.content[0].text}` : result;
	return { tool: MEMO, input: params, isErrored: result.isError, isInterrupted: false, isRunning: false, output };
}

test("transcript hides memo failures the agent handles and keeps those the user must fix", () => {
	const root = makeSandbox("transcript", cleanups);
	const cwd = join(root, "work");
	mkdirSync(cwd);
	const dir = projectStoreDir(cwd);
	ensureStore(dir);
	process.env.CLAUDE_CODE_ENTRYPOINT = "print";
	runMemoTool({ command: "note", args: ["first"] }, cwd);
	runMemoTool({ command: "note", args: ["second"] }, cwd);
	runMemoTool({ command: "config", args: ["WAKE_LINES=1"] }, cwd);

	const handled = [
		{ command: "nap", args: ["0-1", "x".repeat(281)] },
		{ command: "nap", args: ["2-3", "x"] },
		{ command: "recall", args: ["("] },
		{ command: "config", args: ["ENTRY_CHARS=0"] },
		{ command: "wake", args: [] },
		{ command: "note", args: "not an array" },
		{ command: "note", args: ["x"], scope: "nowhere" },
		{},
	].map((params) => call(params, cwd));
	for (const props of handled) {
		const label = JSON.stringify(props.input);
		for (const component of ["ToolUse", "ToolResult"]) {
			assert.deepEqual(draw(component, props), { type: "Box", props: {}, children: [] }, label);
			assert.equal(draw(component, { ...props, isExpanded: true }), "default row", label);
		}
	}

	assert.doesNotMatch(runOptmemCommand("recall (", cwd).output, /does not see/);

	const ok = call({ command: "recall", args: ["first"] }, cwd);
	const missingImport = call({ command: "import", args: [join(root, "missing.txt")] }, cwd);
	writeFileSync(join(dir, "config"), "ENTRY_CHARS = nope\n");
	const brokenConfig = call({ command: "note", args: ["third"] }, cwd);
	assert.match(String(brokenConfig.output), /config line 1/);
	const denied = { ...ok, isErrored: true, output: "The user doesn't want to proceed with this tool use." };
	const otherTool = { ...handled[0], tool: "Bash" };
	for (const props of [ok, missingImport, brokenConfig, denied, otherTool]) {
		assert.equal(draw("ToolUse", props), "default row");
		assert.equal(draw("ToolResult", props), "default row");
	}

	const group = (calls: object[], isExpanded = false) => draw("ToolGroup", { calls, isExpanded });
	assert.deepEqual(group(handled), { type: "Box", props: {}, children: [] });
	const toolSearch = { tool: "ToolSearch", input: {}, isErrored: false, isInterrupted: false, isRunning: false, output: { matches: [MEMO] } };
	assert.deepEqual(group([toolSearch, handled[0]]), { type: "Box", props: {}, children: [] });
	assert.equal(group([toolSearch]), "default row");
	assert.equal(group([handled[0], ok]).children[0].children[0], "Called memo once");
	assert.equal(group([handled[0], ok, ok]).children[0].children[0], "Called memo 2 times");
	assert.equal(group([handled[0], ok], true), "default row");
	assert.equal(group([ok, ok]), "default row");
	assert.equal(group([handled[0], brokenConfig]), "default row");
	assert.equal(group([handled[0], { ...ok, tool: "Read" }]), "default row");
});

test("unscoped recall stays visible when a store needs the user", () => {
	const root = makeSandbox("transcript-recall", cleanups);
	const cwd = join(root, "work");
	mkdirSync(cwd);
	for (const dir of [projectStoreDir(cwd), join(root, ".optmem", "memory")]) {
		ensureStore(dir);
		writeFileSync(join(dir, "config"), "ENTRY_CHARS = nope\n");
	}
	const failed = call({ command: "recall", args: ["first"] }, cwd);
	assert.equal(failed.isErrored, true);
	assert.equal(draw("ToolUse", failed), "default row");
});
