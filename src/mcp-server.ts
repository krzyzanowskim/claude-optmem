import { runMemoTool } from "./store.ts";

const TOOL = {
	name: "memo",
	description: `OptMem permanent memory with two stores: project (default, this project only) and global (user preferences / cross-project facts only). Small memory snapshots are injected at session start; stores marked deferred in your Memory instructions must be loaded with wake (following pagination until "You are awake."). Re-wake after compaction or when session context asks. Only run nap compressions when auto-compress is off or a hook message asks.

Commands, with CLI arguments split into the args array (no shell quoting; a note/summary text is ONE array element):
- wake [part] [T] — re-read the memory in the chosen scope.
- note "<one line>" — record one memory, within the byte limit in your Memory instructions. If the result asks for a compression and auto-compress is off, compress it before your next action: read the block it prints, then nap with your one-line summary.
- nap — show the next pending compression. nap <lo-hi> "<one-line summary>" — submit one within the byte limit it prints (e.g. args ["0-15", "…"]).
- recall <regex> — exact regex search over live memories (JavaScript regex, case-insensitive); both stores if scope is omitted, or one store's.
- search <words> — ranked keyword search (BM25) over live memories; both stores if scope is omitted. Use it when you don't know exact wording.
- supersede <id> "<one line>" — replace outdated memory #id with a new line in the same store.
- delete <id> — permanently erase memory #id in that store (e.g. a secret or private detail).
- zoom <lo-hi> — open a tree node into its two halves (e.g. "0-15"), down to raw memories.
- forget <lo-hi> — drop a bad summary; the next nap rebuilds it.
- config [NAME=VALUE …] — show or change sizes (e.g. WAKE_LINES=300).
- import <file> — bulk-load lines of "YYYY-MM-DD <text>" (bootstrap only; the path is relative to the working directory).`,
	inputSchema: {
		type: "object",
		properties: {
			command: {
				type: "string",
				enum: ["wake", "note", "nap", "recall", "search", "supersede", "delete", "zoom", "forget", "config", "import"],
				description: "memo subcommand",
			},
			scope: {
				type: "string",
				enum: ["project", "global"],
				description:
					"Store to use: 'project' (default) for project facts, 'global' for user preferences and cross-project facts. Pass explicitly for notes; must match the store of an id for delete/supersede/nap/forget.",
			},
			args: {
				type: "array",
				items: { type: "string" },
				description: "Arguments for the subcommand, already split — no shell quoting.",
			},
		},
		required: ["command"],
	},
};

function send(msg: Record<string, unknown>): void {
	process.stdout.write(JSON.stringify(msg) + "\n");
}

function handle(msg: any): void {
	if (!msg || typeof msg !== "object") return;
	if (msg.method === undefined || typeof msg.id === "undefined") return;
	const { id, method, params } = msg;
	try {
		switch (method) {
			case "initialize":
				send({
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: params?.protocolVersion || "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: "optmem", version: "0.1.0" },
					},
				});
				return;
			case "ping":
				send({ jsonrpc: "2.0", id, result: {} });
				return;
			case "tools/list":
				send({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
				return;
			case "tools/call": {
				if (params?.name !== "memo") {
					send({
						jsonrpc: "2.0",
						id,
						result: { content: [{ type: "text", text: `Unknown tool: ${params?.name}` }], isError: true },
					});
					return;
				}
				const reply = runMemoTool(params.arguments ?? {}, process.env.CLAUDE_PROJECT_DIR || process.cwd());
				const text = reply.agentHandles ? `${reply.text}\n(The user does not see this error. Handle it yourself.)` : reply.text;
				send({
					jsonrpc: "2.0",
					id,
					result: { content: [{ type: "text", text }], isError: reply.isError },
				});
				return;
			}
			default:
				send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
		}
	} catch (err) {
		send({ jsonrpc: "2.0", id, error: { code: -32603, message: (err as Error).message } });
	}
}

function processLine(line: string): void {
	const trimmed = line.trim();
	if (!trimmed) return;
	try {
		handle(JSON.parse(trimmed));
	} catch (err) {
		send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: (err as Error).message } });
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	let idx = buffer.indexOf("\n");
	while (idx >= 0) {
		processLine(buffer.slice(0, idx));
		buffer = buffer.slice(idx + 1);
		idx = buffer.indexOf("\n");
	}
});
process.stdin.on("end", () => {
	if (buffer) processLine(buffer);
});
