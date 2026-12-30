import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

const cleanups: string[] = [];

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

function startServer() {
	const home = mkdtempSync(join(tmpdir(), "optmem-mcp-home-"));
	const cwd = join(home, "repo");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	cleanups.push(home);
	const serverPath = new URL("../src/mcp-server.ts", import.meta.url).pathname;
	const child = spawn(process.execPath, [serverPath], {
		cwd,
		env: cleanEnv({ ...process.env, HOME: home, MEMORY_DIR: "", CLAUDE_PROJECT_DIR: cwd }),
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr!.setEncoding("utf8");
	child.stderr!.on("data", (d) => (stderr += d));
	let buffer = "";
	const pending = new Map<number, (msg: any) => void>();
	child.stdout!.setEncoding("utf8");
	child.stdout!.on("data", (chunk) => {
		buffer += chunk;
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			if (line.trim()) {
				const msg = JSON.parse(line);
				if (msg.id !== undefined && pending.has(msg.id)) {
					pending.get(msg.id)!(msg);
					pending.delete(msg.id);
				}
			}
			nl = buffer.indexOf("\n");
		}
	});
	let nextId = 1;
	function call(method: string, params?: unknown, id?: number): Promise<any> {
		const reqId = id ?? nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}: ${stderr}`)), 5000);
			pending.set(reqId, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, ...(params !== undefined ? { params } : {}) }) + "\n");
		});
	}
	function notify(method: string, params?: unknown) {
		child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
	}
	return {
		call,
		notify,
		close: () => new Promise<void>((resolve) => {
			if (child.exitCode !== null || child.signalCode !== null) return resolve();
			child.once("exit", () => resolve());
			child.kill();
		}),
		stderr: () => stderr,
	};
}

test("MCP stdio server lists memo tool and handles project/global notes and dual recall", async () => {
	const s = startServer();
	try {
		const init = await s.call("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "test", version: "1" },
		});
		assert.equal(init.result.protocolVersion, "2025-06-18");
		assert.equal(init.result.serverInfo.name, "optmem");
		s.notify("notifications/initialized");

		const ping = await s.call("ping");
		assert.deepEqual(ping.result, {});

		const list = await s.call("tools/list");
		assert.equal(list.result.tools.length, 1);
		const tool = list.result.tools[0];
		assert.equal(tool.name, "memo");
		assert.ok(tool.inputSchema.properties.command);
		assert.ok(tool.inputSchema.properties.scope);
		assert.ok(tool.inputSchema.properties.args);

		const n1 = await s.call("tools/call", { name: "memo", arguments: { command: "note", scope: "project", args: ["Build uses turbo"] } });
		assert.equal(n1.result.isError, false);
		assert.match(n1.result.content[0].text, /Saved as #\d+\./);

		const n2 = await s.call("tools/call", { name: "memo", arguments: { command: "note", scope: "global", args: ["User speaks Polish"] } });
		assert.equal(n2.result.isError, false);

		const r = await s.call("tools/call", { name: "memo", arguments: { command: "recall", args: ["turbo|Polish"] } });
		assert.equal(r.result.isError, false);
		assert.match(r.result.content[0].text, /Build uses turbo/);
		assert.match(r.result.content[0].text, /User speaks Polish/);

		const bad = await s.call("tools/call", { name: "nope", arguments: {} });
		assert.equal(bad.result.isError, true);

		const unknown = await s.call("resources/list");
		assert.equal(unknown.error.code, -32601);
	} finally {
		await s.close();
	}
});

test("MCP server uses CLAUDE_PROJECT_DIR for project scope even when process cwd is subdir", async () => {
	const home = mkdtempSync(join(tmpdir(), "optmem-mcp-home-"));
	const rootRepo = join(home, "repo");
	const sub = join(rootRepo, "sub");
	mkdirSync(sub, { recursive: true });
	cleanups.push(home);
	const serverPath = new URL("../src/mcp-server.ts", import.meta.url).pathname;
	const child = spawn(process.execPath, [serverPath], {
		cwd: sub,
		env: cleanEnv({ ...process.env, HOME: home, CLAUDE_PROJECT_DIR: rootRepo }),
		stdio: ["pipe", "pipe", "pipe"],
	});
	const responses: any[] = [];
	let buf = "";
	child.stdout!.setEncoding("utf8");
	child.stdout!.on("data", (d) => {
		buf += d;
		let i = buf.indexOf("\n");
		while (i >= 0) {
			if (buf.slice(0, i).trim()) responses.push(JSON.parse(buf.slice(0, i)));
			buf = buf.slice(i + 1);
			i = buf.indexOf("\n");
		}
	});
	const send = (obj: unknown) => child.stdin!.write(JSON.stringify(obj) + "\n");
	send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
	send({ jsonrpc: "2.0", method: "notifications/initialized" });
	send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memo", arguments: { command: "note", scope: "project", args: ["Root project scoped fact"] } } });
	for (let i = 0; i < 50 && !responses.some((r) => r.id === 2); i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	child.kill();
	const reply = responses.find((r) => r.id === 2);
	assert.ok(reply && !reply.result.isError, JSON.stringify(responses));

	const { projectStoreDir, inStore } = await import("../src/store.ts");
	const { runMemo } = await import("../memo.ts");
	const savedHome = process.env.HOME;
	process.env.HOME = home;
	try {
		const rootDir = projectStoreDir(rootRepo);
		const subDir = projectStoreDir(sub);
		assert.notEqual(rootDir, subDir);
		assert.match(inStore(rootDir, () => runMemo(["recall", "Root project"])).output, /Root project scoped fact/);
		assert.doesNotMatch(inStore(subDir, () => runMemo(["recall", "Root project"])).output, /Root project scoped fact/);
	} finally {
		process.env.HOME = savedHome;
	}
});

test(".mcp.json points to an existing MCP server script", () => {
	const cfg = JSON.parse(readFileSync(new URL("../.mcp.json", import.meta.url), "utf8"));
	const pluginRoot = new URL("..", import.meta.url).pathname;
	const servers = Object.values(cfg.mcpServers) as { command: string; args: string[] }[];
	assert.ok(servers.length >= 1);
	for (const s of servers) {
		assert.equal(s.command, "node");
		const scriptArg = s.args.find((a) => a.endsWith(".ts"));
		assert.ok(scriptArg, JSON.stringify(s.args));
		const resolved = scriptArg.replace("${CLAUDE_PLUGIN_ROOT}", pluginRoot);
		assert.ok(existsSync(resolved), `MCP script missing: ${resolved}`);
	}
});

function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	for (const k of Object.keys(env)) if (k.startsWith("CLAUDE_PLUGIN_OPTION")) delete env[k];
	return env;
}
