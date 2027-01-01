import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { memoryDir, recent, runMemo, type MemoResult } from "../memo.ts";
import { clearStoreOffers, loadWorkerState, stateDir, updateWorkerState } from "./worker-state.ts";

export type Scope = "global" | "project";

export interface Wake {
	text: string;
	refused: boolean;
	limit: number;
}

export interface Slot {
	scope: Scope;
	title: string;
	dir: string;
	wake: Wake | null;
}

export interface MemoToolParams {
	command: string;
	scope?: Scope;
	args?: string[];
}

export interface ToolReply {
	text: string;
	isError: boolean;
	agentHandles?: boolean;
}

export interface TailResult {
	marker: string | null;
	text: string;
	hasUser: boolean;
}

export interface BackgroundConfig {
	autoNote: boolean;
	autoNap: boolean;
	model: string;
}

const WAKE_CHROME = /^(Your memory, part \d+ of \d+, .*|Not awake yet\. Run: .*)$/;

export function projectRoot(cwd: string): string {
	let start = resolve(cwd);
	try {
		start = realpathSync(start);
	} catch {}
	const home = homedir();
	let dir = start;
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		if (dir === home || dirname(dir) === dir) return start;
		dir = dirname(dir);
	}
}

export function projectStoreDir(cwd: string): string {
	const root = projectRoot(cwd);
	const name = root.slice(root.lastIndexOf(sep) + 1) || "root";
	const slug = name.replace(/[^a-zA-Z0-9._-]/g, "-");
	const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
	return join(homedir(), ".optmem", "projects", `${slug}-${hash}`);
}

export function globalStoreDir(): string {
	return memoryDir();
}

export function isHeadlessSession(env: NodeJS.ProcessEnv = process.env): boolean {
	const e = env.CLAUDE_CODE_ENTRYPOINT || "";
	return e.startsWith("sdk") || e === "print";
}

export function isMain(importMetaUrl: string): boolean {
	const arg = process.argv[1];
	if (!arg) return false;
	try {
		return realpathSync(arg) === realpathSync(fileURLToPath(importMetaUrl));
	} catch {
		return false;
	}
}

export function inStore<T>(dir: string, fn: () => T): T {
	const prev = process.env.MEMORY_DIR;
	process.env.MEMORY_DIR = dir;
	try {
		return fn();
	} finally {
		if (prev === undefined) delete process.env.MEMORY_DIR;
		else process.env.MEMORY_DIR = prev;
	}
}

export function ensureStore(dir: string): void {
	if (!existsSync(dir)) {
		const res = inStore(dir, () => runMemo(["init"]));
		if (res.code !== 0) throw new Error(res.output);
	}
}

export function makeSlots(cwd: string): Slot[] {
	const gDir = globalStoreDir();
	const pDir = projectStoreDir(cwd);
	const slots: Slot[] = [{ scope: "global", title: "Global memory", dir: gDir, wake: null }];
	if (pDir !== gDir) {
		slots.push({
			scope: "project",
			title: `Project memory (${projectRoot(cwd)})`,
			dir: pDir,
			wake: null,
		});
	}
	return slots;
}

export function wakeAll(dir: string): Wake {
	return inStore(dir, () => {
		const parts: string[] = [];
		let res = runMemo(["wake"]);
		for (;;) {
			if (res.code !== 0) {
				if (!res.output.startsWith("Cannot wake")) throw new Error(res.output);
				return { text: [...parts, res.output].join("\n"), refused: true, limit: recent(0).entryChars };
			}
			parts.push(res.output);
			const more = res.output.match(/^Not awake yet\. Run: \S+ wake (\d+) (\d+)$/m);
			if (!more) break;
			res = runMemo(["wake", more[1], more[2]]);
		}
		const lines = parts.join("\n").split("\n");
		const end = lines.indexOf("You are awake.");
		return {
			text: (end >= 0 ? lines.slice(0, end) : lines)
				.filter((l) => !WAKE_CHROME.test(l))
				.join("\n")
				.trimEnd(),
			refused: false,
			limit: recent(0).entryChars,
		};
	});
}

export function memoryBlock(ready: Slot[]): string {
	const limit = ready[0]?.wake?.limit ?? 280;
	const sections = ready.map((s) => {
		const body = s.wake!.refused
			? `(Snapshot temporarily rebuilding after compression changes; a hook will refresh it once ready. Do not call wake until then.)`
			: s.wake!.text;
		return `#### ${s.title}\n\n${body}`;
	});
	return `## Memory

Your memory is OptMem — permanent memory that outlives every session, compaction, model and vendor change. It has two stores: global (user preferences and cross-project facts, shared by every project) and project (facts about this project only, never loaded in other projects).

Use the \`mcp__plugin_optmem_memo__memo\` MCP tool (the OptMem \`memo\` tool, also matched by a name ending in \`__memo\`) for everything below — never bash, and never edit or delete anything under the memory directories. The tool's \`scope\` argument selects the store: omit it or pass \`"project"\` for project facts, pass \`"global"\` ONLY for cross-project facts or user preferences (and pass the same \`scope\` for nap/forget of blocks listed under that store). When memo output says \`Run: memo <command> <args>\`, translate it into a memo tool call with that scope: \`memo nap 0-15 "summary"\` means calling the memo tool with command \`"nap"\`, args \`["0-15", "…"]\` and that scope. Use \`/optmem:optmem\` (the plugin's slash command) to see status or change settings.

### Register memories

Call memo with command "note" only for what will still matter in three months: durable user preferences, non-obvious project decisions and facts. Skip one-off task progress, temporary state, and anything the repo or git log already shows. One line, at most ${limit} bytes, and pass \`scope\` ("global" for user preferences and cross-project facts, "project" otherwise). Do not register redundant memories. When background auto-note is enabled, a background helper also distills durable facts after turns.

When a saved fact changes, use memo "supersede" with the old memory's id and store to replace it rather than adding a contradicting note. Use memo "delete" (with the id and store) to permanently erase a secret or private detail noted by mistake.

If a hook message or memo result asks for a compression (including after background auto-compress stalls), do it before your next action.

### When you need an old memory: search, or navigate

- memo "recall" takes a case-insensitive JavaScript regex for exact matches; memo "search" ranks results by keywords when you don't know exact wording. Omitting \`scope\` searches both stores for either.
- Memories form a binary tree of summaries — every \`#a-b\` line below is one node (brackets show its date range). memo command "zoom" opens a node into its two halves, down to raw memories.

### Subagents

Parallel sessions on this machine are all you, and may all write memories. A subagent is not: it must never run memo, because it cannot judge what is already known. When you spawn one, tell it: \`You are a subagent. Don't run memo.\`

### Your memory, read at session start

Memories recorded during this session are not repeated here; recall finds them.

${sections.join("\n\n")}`;
}

export function fitBytes(line: string, limit: number): string {
	const raw = Buffer.from(line, "utf8");
	if (raw.length <= limit) return line;
	return raw.subarray(0, limit).toString("utf8").replace(/�+$/g, "").trimEnd();
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b: any) => b?.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join(" ");
}

function activeBranch(entries: unknown[]): any[] {
	const hasParents = (entries as any[]).some((e) => e && typeof e === "object" && e.parentUuid !== undefined);
	if (!hasParents) return entries as any[];
	const byUuid = new Map<string, any>();
	let lastMapUuid: string | undefined;
	let leafHint: string | undefined;
	let lastUuidIdx = -1;
	let leafHintIdx = -1;
	(entries as any[]).forEach((e, idx) => {
		if (!e || typeof e !== "object") return;
		if (typeof e.uuid === "string") {
			byUuid.set(e.uuid, e);
			lastMapUuid = e.uuid;
			lastUuidIdx = idx;
		}
		if (typeof e.leafUuid === "string") {
			leafHint = e.leafUuid;
			leafHintIdx = idx;
		}
	});
	const leafUuid = leafHintIdx > lastUuidIdx && leafHint && byUuid.has(leafHint) ? leafHint : lastMapUuid;
	const chain: any[] = [];
	const seen = new Set<string>();
	let cur = leafUuid ? byUuid.get(leafUuid) : undefined;
	while (cur && typeof cur.uuid === "string" && !seen.has(cur.uuid)) {
		seen.add(cur.uuid);
		chain.push(cur);
		cur = typeof cur.parentUuid === "string" ? byUuid.get(cur.parentUuid) : undefined;
	}
	return chain.reverse();
}

function positionUuids(branch: any[]): string[] {
	const uuids: string[] = [];
	for (const e of branch) {
		if (e && (e.type === "user" || e.type === "assistant") && !e.isSidechain && typeof e.uuid === "string") uuids.push(e.uuid);
	}
	return uuids;
}

export function lastTranscriptUuid(entries: unknown[]): string | null {
	const uuids = positionUuids(activeBranch(entries));
	return uuids.length ? uuids[uuids.length - 1] : null;
}

export function readTranscriptEntries(path: string): unknown[] {
	if (!path || !existsSync(path)) return [];
	const text = readFileSync(path, "utf8");
	const entries: unknown[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line));
		} catch {}
	}
	return entries;
}

function startAfterMarker(entries: unknown[], uuids: string[], marker: string | null): number {
	if (marker === null) return -1;
	const direct = uuids.indexOf(marker);
	if (direct >= 0) return direct;
	const byUuid = new Map<string, any>();
	for (const e of entries as any[]) if (e && typeof e.uuid === "string") byUuid.set(e.uuid, e);
	const active = new Set(uuids);
	const seen = new Set<string>([marker]);
	let cur = byUuid.get(marker);
	while (cur && typeof cur.parentUuid === "string" && !seen.has(cur.parentUuid)) {
		const pid = cur.parentUuid;
		if (active.has(pid)) return uuids.indexOf(pid);
		seen.add(pid);
		cur = byUuid.get(pid);
	}
	return -1;
}

export function collectTail(entries: unknown[], marker: string | null | undefined): TailResult {
	const branch = activeBranch(entries);
	const uuids = positionUuids(branch);
	const lastUuid = uuids.length ? uuids[uuids.length - 1] : (marker ?? null);
	if (marker === undefined) return { marker: lastUuid, text: "", hasUser: false };
	const startAfter = startAfterMarker(entries, uuids, marker);
	const items: { role: string; text: string }[] = [];
	let posIdx = -1;
	for (const e of branch) {
		if (!e || (e.type !== "user" && e.type !== "assistant") || e.isSidechain || typeof e.uuid !== "string") continue;
		posIdx++;
		if (posIdx <= startAfter || e.isMeta || e.isCompactSummary) continue;
		let t = textOf(e.message?.content).trim();
		if (!t || /^<(?:command-|local-command-|bash-input|bash-stdout|bash-stderr|task-notification)\b/.test(t)) continue;
		const chars = Array.from(t);
		if (chars.length > 400) t = chars.slice(0, 400).join("") + "…";
		items.push({ role: e.type, text: t });
	}
	let text = items.map((i) => `${i.role}: ${i.text}`).join("\n");
	const chars = Array.from(text);
	if (chars.length > 6000) text = chars.slice(-6000).join("");
	return { marker: lastUuid, text, hasUser: items.some((i) => i.role === "user") };
}

export const INLINE_MEMORY_BYTES = 7_000;

interface FittedStore {
	sec: string;
	bytes: number;
	omitted: number;
}

function fitStoreSection(title: string, lines: string[], scope: string, budget: number): FittedStore {
	const build = (picked: string[]) => {
		const omitted = lines.length - picked.length;
		let sec = `#### ${title}\n\n${picked.join("\n")}`;
		if (omitted > 0 && picked.length) sec += `\n\n(${omitted} older lines omitted; load all via memo "wake" with scope "${scope}".)`;
		if (!picked.length) sec = `#### ${title}\n\n(Load via wake: memo command "wake", scope "${scope}".)`;
		return sec;
	};
	const avail = budget - Buffer.byteLength(`#### ${title}\n\n`, "utf8") - 160;
	const picked: string[] = [];
	let bytes = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const lb = Buffer.byteLength(lines[i], "utf8") + 1;
		if (bytes + lb > avail) break;
		bytes += lb;
		picked.push(lines[i]);
	}
	picked.reverse();
	let sec = build(picked);
	while (picked.length && Buffer.byteLength(sec, "utf8") > budget) {
		picked.shift();
		sec = build(picked);
	}
	return { sec, bytes: Buffer.byteLength(sec, "utf8"), omitted: lines.length - picked.length };
}

export function sessionContextBlock(ready: Slot[]): string {
	const full = memoryBlock(ready);
	if (Buffer.byteLength(full, "utf8") <= INLINE_MEMORY_BYTES) return full;
	const limit = ready[0]?.wake?.limit ?? 280;
	const header = `## Memory — OptMem

Permanent memory has global (user/cross-project facts) and project (this project only) stores. Use the OptMem \`memo\` MCP tool (name ending in \`__memo\`, never bash) for everything: "note" (one line <= ${limit} bytes, scope "project" default or "global" for cross-project facts), "supersede" for changed facts, "delete" for secrets, "recall" (regex) / "search" (keywords). Newest memory lines are inlined below where they fit; for omitted older lines call memo command "wake" with args [] and that scope ("global" or "project"), following "Not awake yet. Run: memo wake K T" parts until "You are awake.". Subagents must not run memo ("You are a subagent. Don't run memo."). Only compress when a hook message asks. Use /optmem:optmem for status.

`;
	const headerBytes = Buffer.byteLength(header, "utf8");
	const fixed = new Map<string, string>();
	let fixedBytes = 0;
	const normalSlots: Slot[] = [];
	for (const s of ready) {
		if (s.wake!.refused) {
			const sec = `#### ${s.title}\n\nTemporarily rebuilding after compression changes — do NOT call wake for this scope yet; a hook will refresh it once ready.`;
			fixed.set(s.dir, sec);
			fixedBytes += Buffer.byteLength(sec, "utf8") + 2;
		} else {
			normalSlots.push(s);
		}
	}
	const remaining = Math.max(0, INLINE_MEMORY_BYTES - headerBytes - fixedBytes - normalSlots.length * 2);
	const n = Math.max(1, normalSlots.length);
	const share = Math.floor(remaining / n);
	const results = new Map<string, FittedStore>();
	for (const s of normalSlots) results.set(s.dir, fitStoreSection(s.title, s.wake!.text.split("\n").filter(Boolean), s.scope, share));

	const usedSum = [...results.values()].reduce((acc, r) => acc + r.bytes, 0);
	const leftover = remaining - usedSum;
	const hungry = normalSlots.filter((s) => results.get(s.dir)!.omitted > 0);
	if (hungry.length && leftover > 0) {
		const extra = Math.floor(leftover / hungry.length);
		for (const s of hungry) {
			const nextBudget = results.get(s.dir)!.bytes + extra;
			results.set(s.dir, fitStoreSection(s.title, s.wake!.text.split("\n").filter(Boolean), s.scope, nextBudget));
		}
	}

	const sections = ready.map((s) => fixed.get(s.dir) ?? results.get(s.dir)!.sec);
	return header + sections.join("\n\n");
}

function pluginOptionsCacheFile(): string {
	return join(stateDir(), "plugin-options.json");
}

function loadCachedPluginOptions(): Record<string, unknown> {
	try {
		const raw = JSON.parse(readFileSync(pluginOptionsCacheFile(), "utf8"));
		return raw && typeof raw === "object" ? raw : {};
	} catch {
		return {};
	}
}

export function savePluginOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): void {
	const next: Record<string, string> = {};
	for (const key of ["autoNote", "autoNap", "model"]) {
		const v = envOption(env, key);
		if (v !== undefined) next[key] = v;
	}
	const file = pluginOptionsCacheFile();
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(next));
	renameSync(tmp, file);
}

function settingsFile(): string {
	return process.env.CLAUDE_OPTMEM_SETTINGS || join(homedir(), ".optmem", "claude-settings.json");
}

function isValidSettingsShape(v: unknown): v is Record<string, unknown> {
	if (!v || typeof v !== "object" || Array.isArray(v)) return false;
	const o = v as Record<string, unknown>;
	for (const k of ["autoNote", "autoNap"]) {
		if (k in o && typeof o[k] !== "boolean" && o[k] !== "true" && o[k] !== "false") return false;
	}
	if ("model" in o && typeof o.model !== "string") return false;
	return true;
}

function readSettingsResult(): { values: Record<string, unknown>; error?: string } {
	const file = settingsFile();
	try {
		const raw = readFileSync(file, "utf8");
		if (!raw.trim()) return { values: {} };
		const parsed: unknown = JSON.parse(raw);
		if (!isValidSettingsShape(parsed)) {
			return { values: {}, error: `Invalid settings file ${file}; background jobs disabled until fixed.` };
		}
		return { values: parsed };
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { values: {} };
		return { values: {}, error: `Invalid settings file ${file}; background jobs disabled until fixed.` };
	}
}

export function loadSettingsError(): string | undefined {
	return readSettingsResult().error;
}

export function saveSettings(patch: Record<string, unknown>): void {
	const { values: base, error } = readSettingsResult();
	if (error) throw new Error(`Cannot update settings: ${error}`);
	const file = settingsFile();
	const targetFile = existsSync(file) && lstatSync(file).isSymbolicLink() ? realpathSync(file) : file;
	mkdirSync(dirname(targetFile), { recursive: true });
	const next = { ...base, ...patch };
	const tmp = `${targetFile}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
	renameSync(tmp, targetFile);
}

function boolOption(v: unknown, fallback: boolean): boolean {
	if (v === true || v === "true" || v === "1" || v === 1) return true;
	if (v === false || v === "false" || v === "0" || v === 0) return false;
	return fallback;
}

function envOption(env: NodeJS.ProcessEnv, key: string): string | undefined {
	return env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] ?? env[`CLAUDE_PLUGIN_OPTION_${key}`];
}

export function resolveBackgroundConfig(env: NodeJS.ProcessEnv = process.env): BackgroundConfig {
	const { values: saved, error } = readSettingsResult();
	if (error) {
		const cached = loadCachedPluginOptions();
		const m = envOption(env, "model") ?? cached.model;
		return { autoNote: false, autoNap: false, model: (typeof m === "string" && m) || "haiku" };
	}
	const cached = loadCachedPluginOptions();
	const pick = (key: string) => envOption(env, key) ?? cached[key];
	return {
		autoNote: boolOption(saved.autoNote, boolOption(pick("autoNote"), true)),
		autoNap: boolOption(saved.autoNap, boolOption(pick("autoNap"), true)),
		model: (typeof saved.model === "string" && saved.model) || (typeof pick("model") === "string" && (pick("model") as string)) || "haiku",
	};
}

function needsUser(command: string, output: string): boolean {
	return command === "import" || /^(?:No memory at |The memory at |[~/]|[A-Z]:\\)/.test(output);
}

export function runMemoTool(params: MemoToolParams, cwd: string): ToolReply {
	if (typeof params.command !== "string" || !params.command.trim()) {
		return { text: "Missing memo command (e.g. note, recall, wake, search).", isError: true, agentHandles: true };
	}
	if (params.args !== undefined && !Array.isArray(params.args)) {
		return { text: "Invalid args: expected an array of strings.", isError: true, agentHandles: true };
	}
	if (params.scope !== undefined && params.scope !== "project" && params.scope !== "global") {
		return { text: `Invalid scope "${String(params.scope)}": expected "project" or "global".`, isError: true, agentHandles: true };
	}
	const args = Array.isArray(params.args) ? params.args.map(String) : [];
	const slots = makeSlots(cwd);
	if ((params.command === "recall" || params.command === "search") && params.scope === undefined) {
		const parts: string[] = [];
		let okCount = 0;
		let userMustAct = false;
		for (const s of slots) {
			try {
				ensureStore(s.dir);
				const res = inStore(s.dir, () => runMemo([params.command, ...args]));
				if (res.code !== 0) {
					parts.push(`${s.scope} error: ${res.output}`);
					if (needsUser(params.command, res.output)) userMustAct = true;
				} else {
					okCount++;
					if (res.output !== "No match.") parts.push(slots.length > 1 ? `${s.scope}:\n${res.output}` : res.output);
				}
			} catch (err) {
				parts.push(`${s.scope} error: ${(err as Error).message}`);
				userMustAct = true;
			}
		}
		const failed = okCount === 0;
		return { text: parts.join("\n\n") || "No match.", isError: failed, agentHandles: failed && !userMustAct };
	}
	if (params.command === "import" && args.length === 1) {
		let p = args[0];
		if (p === "~" || p.startsWith("~/")) p = join(homedir(), p.slice(1));
		args[0] = resolve(cwd, p);
	}
	const slot = slots.find((s) => s.scope === params.scope) ?? slots.find((s) => s.scope === "project") ?? slots[0];
	ensureStore(slot.dir);
	const res: MemoResult = inStore(slot.dir, () => runMemo([params.command, ...args]));
	let text = res.output || "(no output)";
	if ((params.command === "note" || params.command === "wake") && res.code === 0) {
		const cfg = resolveBackgroundConfig();
		const nb = loadWorkerState(stateDir()).naps[slot.dir];
		const backgroundWillHandle = cfg.autoNap && !isHeadlessSession() && !(nb && nb.failures > 0);
		if (backgroundWillHandle) {
			if (params.command === "note") {
				text = text.split("\n\n")[0];
			} else {
				const lines = text.split("\n");
				const awakeIdx = lines.indexOf("You are awake.");
				if (awakeIdx >= 0) text = lines.slice(0, awakeIdx + 1).join("\n");
			}
		} else if (params.command === "note" && text.includes("Run: memo nap")) {
			text += `\n(Submit this compression with memo command "nap" and scope: "${slot.scope}".)`;
		}
	}
	if (["forget", "delete", "supersede"].includes(params.command) && res.code === 0) {
		clearStoreOffers(slot.dir, stateDir());
	}
	if (params.command === "nap" && args.length >= 2 && res.code === 0) {
		try {
			updateWorkerState((st) => {
				delete st.naps[slot.dir];
			}, stateDir());
		} catch {}
	}
	const failed = res.code !== 0 && !res.output.startsWith("Cannot wake");
	return { text, isError: failed, agentHandles: res.code !== 0 && !needsUser(params.command, res.output) };
}
