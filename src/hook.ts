import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runMemo, stats } from "../memo.ts";
import {
	ensureStore,
	inStore,
	isHeadlessSession,
	isMain,
	lastTranscriptUuid,
	makeSlots,
	readTranscriptEntries,
	resolveBackgroundConfig,
	savePluginOptionsFromEnv,
	sessionContextBlock,
	wakeAll,
	type Slot,
} from "./store.ts";
import { getSessionState, loadWorkerState, stateDir, updateSessionState } from "./worker-state.ts";
import type { WorkerInput } from "./worker.ts";

export interface HookDeps {
	spawnWorker?: (args: WorkerInput) => void;
}

export interface SessionStartInput {
	session_id?: string;
	cwd?: string;
	transcript_path?: string;
	source?: string;
}

export interface StopInput {
	session_id?: string;
	transcript_path?: string;
	cwd?: string;
	stop_hook_active?: boolean;
}

interface NapCandidate {
	dir: string;
	scope: string;
	range: string;
	text: string;
}

function projectCwdOf(inputCwd?: string): string {
	return process.env.CLAUDE_PROJECT_DIR || inputCwd || process.cwd();
}

function findNapCandidate(ready: { scope: string; dir: string }[], offers: Record<string, string> = {}, forceHandoff = false): NapCandidate | null {
	try {
		const cfg = resolveBackgroundConfig();
		const st = loadWorkerState(stateDir());
		for (const s of ready) {
			const nb = st.naps[s.dir];
			const stalled = !!(nb && nb.failures > 0);
			if (!forceHandoff && cfg.autoNap && !stalled) continue;
			const res = inStore(s.dir, () => runMemo(["nap"]));
			if (res.code !== 0 || res.output.startsWith("Nothing left")) continue;
			const m = res.output.match(/Compress memories #(\d+-\d+) into/);
			const range = m ? m[1] : "pending";
			if (offers[s.dir] === range) continue;
			return {
				dir: s.dir,
				scope: s.scope,
				range,
				text: `OptMem: a compression is due (${s.scope} memory). Submit it with memo scope: "${s.scope}".\n\n${res.output}`,
			};
		}
	} catch {}
	return null;
}

export function spawnDetachedWorker(args: WorkerInput): void {
	const workerPath = join(fileURLToPath(new URL(".", import.meta.url)), "worker.ts");
	const child = spawn(
		process.execPath,
		[
			workerPath,
			args.sessionId || "",
			args.transcriptPath || "",
			args.cwd,
			...(args.compressOnly ? ["--compress-only"] : []),
		],
		{ detached: true, stdio: "ignore", env: process.env },
	);
	child.on("error", () => {});
	child.unref();
}

export function handleSessionStart(input: SessionStartInput, deps: HookDeps = {}): Record<string, unknown> {
	if (process.env.CLAUDE_OPTMEM_WORKER) return {};
	try {
		savePluginOptionsFromEnv(process.env);
	} catch {}

	const projectCwd = projectCwdOf(input.cwd);
	const spawnWorker = deps.spawnWorker ?? spawnDetachedWorker;
	const slots = makeSlots(projectCwd);
	const ready: Slot[] = [];
	const storeErrors: string[] = [];
	for (const s of slots) {
		try {
			ensureStore(s.dir);
			s.wake = wakeAll(s.dir);
			ready.push(s);
		} catch (err) {
			storeErrors.push(`${s.scope}: ${(err as Error).message}`);
		}
	}

	const refusedDirs = ready.filter((slot) => slot.wake?.refused).map((slot) => slot.dir);
	let updateMarker = false;
	let nextMarker: string | null = null;
	if (input.session_id) {
		if (input.transcript_path && existsSync(input.transcript_path)) {
			try {
				nextMarker = lastTranscriptUuid(readTranscriptEntries(input.transcript_path));
				updateMarker = true;
			} catch {
				updateMarker = false;
			}
		} else if (input.source !== "resume") {
			nextMarker = null;
			updateMarker = true;
		}
	}
	const headless = isHeadlessSession();
	const candidatePre = findNapCandidate(ready, {}, headless);
	const nextOffers: Record<string, string> = candidatePre ? { [candidatePre.dir]: candidatePre.range } : {};
	let stateError: string | undefined;

	try {
		updateSessionState(input.session_id, (s) => {
			s.offers = nextOffers;
			s.wakeRefused = refusedDirs;
			if (updateMarker) s.marker = nextMarker;
		}, stateDir());
	} catch (err) {
		stateError = (err as Error).message;
	}
	const candidate = stateError ? (candidatePre ?? findNapCandidate(ready, {}, true)) : candidatePre;

	const cfg = resolveBackgroundConfig();
	const parts: string[] = [];
	if (storeErrors.length) {
		parts.push(`OptMem warning: some memory stores could not be read and are omitted below: ${storeErrors.join("; ")}`);
	}
	if (stateError) {
		parts.push(`OptMem warning: background state directory unavailable (${stateError}); submit any compression offered below.`);
	}
	if (ready.length) parts.push(sessionContextBlock(ready));
	if (candidate) parts.push(candidate.text);

	if (cfg.autoNap && !headless) {
		try {
			if (ready.some((s) => inStore(s.dir, stats).pending > 0)) {
				spawnWorker({ sessionId: input.session_id, transcriptPath: input.transcript_path, cwd: projectCwd, compressOnly: true });
			}
		} catch {}
	}

	const sysMessages: string[] = [];
	if (storeErrors.length) sysMessages.push(`OptMem: memory store unavailable (${storeErrors.join("; ")})`);
	if (stateError) sysMessages.push(`OptMem state directory unavailable (${stateError}); background state tracking disabled until writable — handoff offered.`);
	return buildSessionOut(fitContextBytes(parts, candidate?.scope), sysMessages);
}

export function handleStop(input: StopInput, deps: HookDeps = {}): Record<string, unknown> {
	if (process.env.CLAUDE_OPTMEM_WORKER || isHeadlessSession()) return {};
	const cwd = projectCwdOf(input.cwd);
	const cfg = resolveBackgroundConfig();
	if (!cfg.autoNote && !cfg.autoNap) return {};
	const spawnWorker = deps.spawnWorker ?? spawnDetachedWorker;
	spawnWorker({ sessionId: input.session_id, transcriptPath: input.transcript_path, cwd });
	return {};
}

export function handleUserPromptSubmit(input: { cwd?: string; session_id?: string }): Record<string, unknown> {
	if (process.env.CLAUDE_OPTMEM_WORKER) return {};
	const projectCwd = projectCwdOf(input.cwd);
	const slots = makeSlots(projectCwd);
	const parts: string[] = [];
	const recoveredParts: string[] = [];

	try {
		const sessionSnap = getSessionState(input.session_id, stateDir());
		const flagged = sessionSnap.wakeRefused ?? [];
		let stillRefused: string[] = flagged;
		if (flagged.length) {
			const recovered: Slot[] = [];
			stillRefused = [];
			for (const dir of flagged) {
				const slot = slots.find((s) => s.dir === dir);
				if (!slot) {
					stillRefused.push(dir);
					continue;
				}
				try {
					const w = wakeAll(dir);
					if (w.refused) stillRefused.push(dir);
					else recovered.push({ ...slot, wake: w });
				} catch {
					stillRefused.push(dir);
				}
			}
			if (recovered.length) recoveredParts.push(`OptMem: refreshed memory snapshot after compression:\n\n${sessionContextBlock(recovered)}`);
		}

		const candidate = findNapCandidate(slots.filter((s) => existsSync(s.dir)), sessionSnap.offers, isHeadlessSession());
		let claim = false;
		let handoffScope: string | undefined;
		if (flagged.length || candidate) {
			claim = updateSessionState(input.session_id, (s) => {
				s.wakeRefused = stillRefused;
				if (!candidate) return false;
				const take = s.offers[candidate.dir] !== candidate.range;
				if (take) s.offers[candidate.dir] = candidate.range;
				return take;
			}, stateDir());
		}
		if (claim && candidate) {
			handoffScope = candidate.scope;
			parts.push(...recoveredParts, candidate.text);
		} else parts.push(...recoveredParts);
		const fitted = fitContextBytes(parts, handoffScope);
		return fitted.length
			? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: fitted.join("\n\n") } }
			: {};
	} catch {
		return {};
	}
}

function buildSessionOut(parts: string[], messages: string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	const additionalContext = parts.join("\n\n").trim();
	if (additionalContext) out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext };
	if (messages.length) out.systemMessage = messages.join(" ");
	return out;
}

function compactNapHint(scope: string): string {
	return `OptMem: a compression is due (${scope} memory). Run memo command "nap" with args [] and scope "${scope}" to read the task, then submit it with memo command "nap" and scope "${scope}".`;
}

function fitContextBytes(parts: string[], handoffScope?: string): string[] {
	const maxBytes = 8000;
	let out = parts;
	if (handoffScope && Buffer.byteLength(out.join("\n\n"), "utf8") > maxBytes) {
		out = parts.slice(0, -1).concat(compactNapHint(handoffScope));
	}
	return out;
}

if (isMain(import.meta.url)) {
	const mode = process.argv[2];
	let out: Record<string, unknown> = {};
	try {
		const raw = readFileSync(0, "utf8");
		const input = raw.trim() ? JSON.parse(raw) : {};
		if (mode === "session-start") out = handleSessionStart(input);
		else if (mode === "stop") out = handleStop(input);
		else if (mode === "user-prompt-submit") out = handleUserPromptSubmit(input);
	} catch (err) {
		if (mode === "session-start") {
			out.systemMessage = `OptMem session-start hook error: ${(err as Error).message}`;
		}
	}
	process.stdout.write(JSON.stringify(out));
}
