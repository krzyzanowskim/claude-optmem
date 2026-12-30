import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, rmSync } from "node:fs";import { join } from "node:path";
import { afterEach, test } from "node:test";
import { collectTail as collectTailTest, saveSettings } from "../src/store.ts";
import { runOptmemCommand } from "../src/optmem-cli.ts";
import { makeSandbox } from "./helpers.ts";

const cleanups: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
	Object.assign(process.env, savedEnv);
});

function mcpRoundTrip(requests: unknown[], extraEnv: NodeJS.ProcessEnv = {}): Promise<any[]> {
	makeSandbox("mcpframe", cleanups);
	const serverPath = new URL("../src/mcp-server.ts", import.meta.url).pathname;
	const child = spawn(process.execPath, [serverPath], {
		env: { ...process.env, ...extraEnv },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let buf = "";
	const responses: any[] = [];
	child.stdout!.setEncoding("utf8");
	child.stdout!.on("data", (d) => {
		buf += d;
		let i = buf.indexOf("\n");
		while (i >= 0) {
			const line = buf.slice(0, i).trim();
			buf = buf.slice(i + 1);
			if (line) responses.push(JSON.parse(line));
			i = buf.indexOf("\n");
		}
	});
	const expectedIds = requests.map((r: any) => r?.id).filter((id) => id !== undefined);
	child.stdin!.write(requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error("MCP timeout; responses so far: " + JSON.stringify(responses)));
		}, 8_000);
		const iv = setInterval(() => {
			if (expectedIds.every((id) => responses.some((r) => r.id === id))) {
				clearInterval(iv);
				clearTimeout(timer);
				child.kill();
				resolve(responses);
			}
		}, 10);
	});
}

test("MCP stdio answers note and search containing U+2028 and U+2029 without splitting frames", async () => {
	const reqs = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memo", arguments: { command: "note", scope: "project", args: ["line sep\u2028inside"] } } },
		{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memo", arguments: { command: "note", scope: "project", args: ["para sep\u2029inside"] } } },
		{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memo", arguments: { command: "search", args: ["sep\u2028inside"] } } },
		{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memo", arguments: { command: "note", args: ["line1\nline2"] } } },
	];
	const responses = await mcpRoundTrip(reqs);
	const byId = new Map(responses.map((r) => [r.id, r]));
	for (const id of [2, 3, 4]) {
		assert.ok(byId.has(id), `response for id ${id} present, got ${JSON.stringify(responses)}`);
		assert.equal(byId.get(id).error, undefined, `no parse error for id ${id}`);
	}
	assert.equal(byId.get(2).result.isError, false);
	assert.match(byId.get(2).result.content[0].text, /Saved as #/);
	assert.equal(byId.get(3).result.isError, false);
	assert.equal(byId.get(5).result.isError, true, "real newline in note still rejected by memo");
	assert.ok(responses.every((r) => r.id !== null), "no id:null parse error responses");
});

test("MCP tools/call returns isError true when memo subcommand fails", async () => {
	const reqs = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "memo", arguments: { command: "bogus-cmd", args: [] } } },
	];
	const responses = await mcpRoundTrip(reqs);
	const r = responses.find((m) => m.id === 9);
	assert.ok(r);
	assert.equal(r.result.isError, true, "failed memo command marked isError true over MCP");
});

test("settings autonap on and model succeed even when state directory is read-only", () => {
	const root = makeSandbox("readonlyset", cleanups);
	saveSettings({ autoNote: false, autoNap: false });
	const sDir = process.env.CLAUDE_OPTMEM_STATE_DIR!;
	mkdirSync(sDir, { recursive: true });
	chmodSync(sDir, 0o500);
	try {
		const spawned: unknown[] = [];
		const a = runOptmemCommand("autonap on", root, { spawnWorker: (w) => spawned.push(w) });
		assert.equal(a.code, 0, a.output);
		const m = runOptmemCommand("model sonnet", root, { spawnWorker: (w) => spawned.push(w) });
		assert.equal(m.code, 0, m.output);
		const n = runOptmemCommand("autonote on", root, { spawnWorker: (w) => spawned.push(w) });
		assert.equal(n.code, 0, n.output);
	} finally {
		chmodSync(sDir, 0o700);
	}
});

test("status warns when state directory cannot be created under read-only parent", () => {
	const root = makeSandbox("roparent", cleanups);
	const parent = join(root, "ro-parent");
	mkdirSync(parent, { recursive: true });
	chmodSync(parent, 0o500);
	try {
		process.env.CLAUDE_OPTMEM_STATE_DIR = join(parent, "sub-state");
		const status = runOptmemCommand("status", root).output;
		assert.match(status, /state directory not writable|state directory cannot be created/i);
	} finally {
		chmodSync(parent, 0o700);
	}
});

test("task-notification user entries are not distilled as user prompts", () => {
	makeSandbox("tasknotif", cleanups);
	const out = collectTailTest([
		{ type: "user", uuid: "u0", message: { role: "user", content: "anchor" } },
		{ type: "user", uuid: "u1", message: { role: "user", content: "<task-notification>Background build finished with token SECRET_NOT_USER</task-notification>" } },
	], "u0");
	assert.equal(out.hasUser, false);
	assert.equal(out.text, "");
});

