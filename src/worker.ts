import { spawnSync } from "node:child_process";
import { cleanNapTask, napGuarded, recent, runMemo, type MemoResult } from "../memo.ts";
import {
	collectTail,
	ensureStore,
	fitBytes,
	inStore,
	isMain,
	makeSlots,
	projectRoot,
	readTranscriptEntries,
	resolveBackgroundConfig,
	type BackgroundConfig,
	type Slot,
} from "./store.ts";
import { acquireWorkerRunLock, loadWorkerState, stateDir, updateSessionState, updateWorkerState } from "./worker-state.ts";

const NAPS_PER_IDLE = 32;

const NOTE_SCHEMA = {
	type: "object",
	properties: {
		save: { type: "boolean" },
		scope: { type: "string", enum: ["global", "project"] },
		line: { type: "string" },
	},
	required: ["save", "scope", "line"],
	additionalProperties: false,
};

function backoffMs(failures: number): number {
	return Math.min(60_000 * 2 ** (failures - 1), 30 * 60_000);
}

function callClaude(prompt: string, model: string, jsonSchema?: object): string {
	const bin = process.env.CLAUDE_OPTMEM_CLAUDE_BIN || "claude";
	const args = ["-p", "--safe-mode", "--no-session-persistence", "--model", model, "--tools", ""];
	if (jsonSchema) args.push("--output-format", "json", "--json-schema", JSON.stringify(jsonSchema));
	const envTimeout = Number(process.env.CLAUDE_OPTMEM_MODEL_TIMEOUT_MS);
	const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 120_000;
	const res = spawnSync(bin, args, {
		input: prompt,
		encoding: "utf8",
		timeout: timeoutMs,
		killSignal: "SIGKILL",
		maxBuffer: 16 * 1024 * 1024,
		env: { ...process.env, CLAUDE_OPTMEM_WORKER: "1" },
	});
	if (res.error || res.status !== 0) {
		throw new Error((res.stderr || res.stdout || res.error?.message || `claude exited ${res.status}`).trim().slice(0, 300) || `claude exited ${res.status}`);
	}
	return (res.stdout || "").trim();
}

function cleanLine(raw: string): string {
	return raw
		.trim()
		.split("\n")[0]
		.replace(/[\x00-\x08\x0b-\x1f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^(?:[-*•]\s+|#\d+(?:-\d+)?\s+(?:\d{4}-\d{2}-\d{2}\s+)?)/, "")
		.replace(/^['"]|['". ]+$/g, "")
		.trim();
}

function knownRecent(dir: string): { lines: string[]; entryChars: number } {
	try {
		ensureStore(dir);
		return inStore(dir, () => recent(8));
	} catch {
		return { lines: [], entryChars: 280 };
	}
}

function distill(conversation: string, model: string, cwd: string): { result: "saved" | "none" | "failed"; notedLine?: string; error?: string } {
	const slots = makeSlots(cwd);
	const gSlot = slots.find((s) => s.scope === "global")!;
	const pSlot = slots.find((s) => s.scope === "project") ?? gSlot;
	try {
		const gKnown = knownRecent(gSlot.dir);
		const pKnown = knownRecent(pSlot.dir);
		const limit = Math.min(gKnown.entryChars, pKnown.entryChars);
		const prompt = [
			"You maintain two permanent memory stores for an AI agent. global holds the user's cross-project preferences and facts that apply everywhere; project holds non-obvious decisions and facts specific to this project.",
			`Save at most ONE memory line that will still matter in three months (at most ${limit} UTF-8 bytes) — skip task progress, trivia, and anything already known below. If nothing qualifies, set save to false and line to "".`,
			`Already known (global):\n${gKnown.lines.join("\n") || "(none)"}`,
			`Already known (project):\n${pKnown.lines.join("\n") || "(none)"}`,
			`Conversation:\n${conversation}`,
		].join("\n\n");
		const raw = callClaude(prompt, model, NOTE_SCHEMA);
		const parsed = JSON.parse(raw);
		let out = parsed?.structured_output;
		if (!out && typeof parsed?.result === "string") {
			try {
				out = JSON.parse(parsed.result);
			} catch {}
		}
		if (!out || typeof out !== "object") return { result: "failed", error: "unrecognized model JSON" };
		if (out.save !== true || typeof out.line !== "string" || !out.line.trim()) return { result: "none" };
		const slot = out.scope === "global" ? gSlot : pSlot;
		const clean = out.line.replace(/[\x00-\x08\x0b-\x1f]/g, " ").replace(/\s+/g, " ").trim();
		const targetLimit = slot.scope === "global" ? gKnown.entryChars : pKnown.entryChars;
		const line = fitBytes(clean, targetLimit);
		if (!line) return { result: "none" };
		const res = inStore(slot.dir, () => runMemo(["note", line]));
		if (res.code !== 0) return { result: "failed", error: res.output };
		const saved = res.output.match(/^Saved as #(\d+)\./);
		if (!saved) return { result: "none" };
		const id = saved[1];
		const tag = slot.scope === "global" ? "[global]" : `[project: ${projectRoot(cwd)}]`;
		return { result: "saved", notedLine: `${tag} #${id}` };
	} catch (err) {
		return { result: "failed", error: (err as Error).message };
	}
}

function compressStore(s: Slot, model: string, touch: () => void): { done: number; failed: boolean; error?: string } {
	let done = 0;
	for (let i = 0; i < NAPS_PER_IDLE; i++) {
		const res: MemoResult = inStore(s.dir, () => runMemo(["nap"]));
		if (res.code !== 0) return { done, failed: true, error: res.output };
		const m = res.output.match(/^Compress memories #(\d+-\d+) into one line of at most (\d+) bytes\./);
		if (!m) {
			if (res.output.includes("Nothing left")) break;
			return { done, failed: true, error: res.output };
		}
		const task = cleanNapTask(res.output);
		let line: string;
		try {
			touch();
			const answer = callClaude(
				`You compress memories for a permanent memory store. Reply with only the one compressed line: no preamble, no quotes.\n\n${task}`,
				model,
			);
			line = cleanLine(answer);
		} catch (err) {
			return { done, failed: true, error: (err as Error).message };
		}
		if (!line) return { done, failed: true, error: "model returned empty summary" };
		const out = inStore(s.dir, () => napGuarded(m[1], fitBytes(line, Number(m[2])), res.output));
		if (out.code !== 0) {
			if (/^(?:Wrong block:|Block content changed since)/.test(out.output)) continue;
			return { done, failed: true, error: out.output };
		}
		done++;
	}
	return { done, failed: false };
}

export interface WorkerInput {
	sessionId?: string;
	transcriptPath?: string;
	cwd: string;
	compressOnly?: boolean;
}

export function runWorker(input: WorkerInput): { noted: number; compressed: number; skipped: boolean } {
	const cfg: BackgroundConfig = resolveBackgroundConfig();
	let noted = 0;
	let compressed = 0;

	try {
		if (!input.compressOnly && cfg.autoNote && input.sessionId && input.transcriptPath && Date.now() >= loadWorkerState(stateDir()).noteRetryAt) {
			const sessionId = input.sessionId;
			const tp = input.transcriptPath;
			const { tail, dispatch } = updateSessionState(sessionId, (s) => {
				const entries = readTranscriptEntries(tp);
				const t = collectTail(entries, Object.hasOwn(s, "marker") ? (s.marker ?? null) : undefined);
				const shouldDispatch = !!(t.text && t.hasUser && t.text.length >= 80);
				if (shouldDispatch || t.text === "") s.marker = t.marker;
				return { tail: t, dispatch: shouldDispatch };
			}, stateDir(), 10_000);
			if (dispatch) {
				const r = distill(tail.text, cfg.model, input.cwd);
				try {
					updateWorkerState((st) => {
						if (r.result === "failed") {
							st.noteFailures += 1;
							st.noteRetryAt = Date.now() + backoffMs(st.noteFailures);
							st.noteError = (r.error ?? "auto-note model call failed").slice(0, 200);
						} else {
							st.noteFailures = 0;
							st.noteRetryAt = 0;
							st.noteError = undefined;
							if (r.result === "saved" && r.notedLine) st.autoNoted.push(r.notedLine);
						}
					}, stateDir());
				} catch {}
				if (r.result === "saved") noted++;
			}
		}
	} catch {}

	let skipped = false;
	if (cfg.autoNap) {
		let runLock: { release: () => void; touch: () => void } | null | undefined;
		try {
			runLock = acquireWorkerRunLock(stateDir());
		} catch {
			runLock = undefined;
		}
		if (runLock === null) {
			skipped = input.compressOnly === true;
		} else {
			const touch = runLock?.touch ?? (() => {});
			try {
				for (const s of makeSlots(input.cwd)) {
					try {
						ensureStore(s.dir);
						const b = loadWorkerState(stateDir()).naps[s.dir];
						if (b && Date.now() < b.retryAt) continue;
						const r = compressStore(s, cfg.model, touch);
						compressed += r.done;
						updateWorkerState((st) => {
							if (r.failed) {
								const failures = (r.done ? 0 : (st.naps[s.dir]?.failures ?? 0)) + 1;
								st.naps[s.dir] = { failures, retryAt: Date.now() + backoffMs(failures), lastError: (r.error ?? "compression failed").slice(0, 200) };
							} else {
								st.naps[s.dir] = { failures: 0, retryAt: 0 };
							}
						}, stateDir());
					} catch {}
				}
			} finally {
				runLock?.release();
			}
		}
	}
	return { noted, compressed, skipped };
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const compressOnly = argv.includes("--compress-only");
	const positional = argv.filter((a) => a !== "--compress-only");
	try {
		runWorker({
			sessionId: positional[0] || undefined,
			transcriptPath: positional[1] || undefined,
			cwd: positional[2] || process.cwd(),
			compressOnly,
		});
	} catch {}
	process.exit(0);
}
