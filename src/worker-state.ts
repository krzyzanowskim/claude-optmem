import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface NapBackoff {
	failures: number;
	retryAt: number;
	lastError?: string;
}

export interface WorkerState {
	autoNoted: string[];
	noteFailures: number;
	noteRetryAt: number;
	noteError?: string;
	naps: Record<string, NapBackoff>;
}

export interface SessionState {
	marker?: string | null;
	offers: Record<string, string>;
	wakeRefused?: string[];
}

const STATE_LOCK_TTL_MS = 60_000;

export function stateDir(): string {
	return process.env.CLAUDE_OPTMEM_STATE_DIR || join(homedir(), ".optmem", ".claude-state");
}

export function withStateLock<T>(fn: () => T, dir = stateDir(), timeoutMs = 10_000): T {
	mkdirSync(dir, { recursive: true });
	const p = join(dir, "state.lock");
	const start = Date.now();
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			mkdirSync(p);
			break;
		} catch (e: any) {
			if (e?.code !== "EEXIST") throw e;
		}
		try {
			if (Date.now() - statSync(p).mtimeMs > STATE_LOCK_TTL_MS) rmdirSync(p);
		} catch {}
		if (Date.now() - start > timeoutMs) throw new Error("OptMem state lock timeout");
		Atomics.wait(wait, 0, 0, 5);
	}
	try {
		return fn();
	} finally {
		try {
			rmdirSync(p);
		} catch {}
	}
}

export function acquireWorkerRunLock(dir = stateDir(), ttlMs = 180_000): { release: () => void; touch: () => void } | null {
	mkdirSync(dir, { recursive: true });
	const p = join(dir, "worker.run.lock");
	const handle = {
		touch: () => {
			try {
				utimesSync(p, new Date(), new Date());
			} catch {}
		},
		release: () => {
			try {
				rmdirSync(p);
			} catch {}
		},
	};
	try {
		mkdirSync(p);
		return handle;
	} catch (e: any) {
		if (e?.code !== "EEXIST") throw e;
	}
	try {
		if (Date.now() - statSync(p).mtimeMs > ttlMs) {
			rmdirSync(p);
			mkdirSync(p);
			return handle;
		}
	} catch {}
	return null;
}

function writeJsonAtomic(file: string, value: unknown): void {
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	writeFileSync(tmp, JSON.stringify(value));
	renameSync(tmp, file);
}

export function loadWorkerState(dir = stateDir()): WorkerState {
	const base: WorkerState = { autoNoted: [], noteFailures: 0, noteRetryAt: 0, naps: {} };
	try {
		const raw = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
		if (!raw || typeof raw !== "object") return base;
		const naps: Record<string, NapBackoff> = {};
		if (raw.naps && typeof raw.naps === "object") {
			for (const k of Object.keys(raw.naps)) {
				const b = raw.naps[k];
				if (b && typeof b === "object" && Number.isFinite(b.failures) && Number.isFinite(b.retryAt)) {
					naps[k] = { failures: b.failures, retryAt: b.retryAt, ...(typeof b.lastError === "string" ? { lastError: b.lastError } : {}) };
				}
			}
		}
		return {
			autoNoted: Array.isArray(raw.autoNoted) ? raw.autoNoted.filter((x: unknown) => typeof x === "string").slice(-20) : [],
			noteFailures: Number.isFinite(raw.noteFailures) ? raw.noteFailures : 0,
			noteRetryAt: Number.isFinite(raw.noteRetryAt) ? raw.noteRetryAt : 0,
			...(typeof raw.noteError === "string" ? { noteError: raw.noteError } : {}),
			naps,
		};
	} catch {
		return base;
	}
}

export function updateWorkerState(fn: (state: WorkerState) => void, dir = stateDir(), timeoutMs = 10_000): void {
	withStateLock(() => {
		const state = loadWorkerState(dir);
		fn(state);
		state.autoNoted = state.autoNoted.slice(-20);
		mkdirSync(dir, { recursive: true });
		writeJsonAtomic(join(dir, "state.json"), state);
	}, dir, timeoutMs);
}

function sessionsDir(dir: string): string {
	return join(dir, "sessions");
}

function sessionFile(sessionId: string | undefined, dir: string): string {
	const hash = createHash("sha256").update(sessionId || "default").digest("hex").slice(0, 32);
	return join(sessionsDir(dir), `${hash}.json`);
}

function readSessionFile(file: string): SessionState {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		const offers: Record<string, string> = {};
		if (raw && typeof raw === "object" && raw.offers && typeof raw.offers === "object") {
			for (const k of Object.keys(raw.offers)) if (typeof raw.offers[k] === "string") offers[k] = raw.offers[k];
		}
		const s: SessionState = { offers };
		if (raw && Object.hasOwn(raw, "marker")) s.marker = typeof raw.marker === "string" ? raw.marker : null;
		if (raw && Array.isArray(raw.wakeRefused)) s.wakeRefused = raw.wakeRefused.filter((x: unknown) => typeof x === "string");
		return s;
	} catch {
		return { offers: {} };
	}
}

function pruneSessionFiles(dir: string): void {
	try {
		const stamp = join(dir, "sessions.pruned");
		if (existsSync(stamp) && Date.now() - statSync(stamp).mtimeMs < 3_600_000) return;
		writeFileSync(stamp, "");
		const cutoff = Date.now() - 30 * 24 * 3_600_000;
		for (const f of readdirSync(sessionsDir(dir))) {
			if (!f.endsWith(".json")) continue;
			const p = join(sessionsDir(dir), f);
			if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
		}
	} catch {}
}

export function updateSessionState<T>(sessionId: string | undefined, fn: (s: SessionState) => T, dir = stateDir(), timeoutMs = 2_000): T {
	return withStateLock(() => {
		const file = sessionFile(sessionId, dir);
		const s = readSessionFile(file);
		const out = fn(s);
		mkdirSync(sessionsDir(dir), { recursive: true });
		writeJsonAtomic(file, s);
		pruneSessionFiles(dir);
		return out;
	}, dir, timeoutMs);
}

export function clearStoreOffers(storeKey: string, dir = stateDir()): void {
	try {
		withStateLock(() => {
			let files: string[] = [];
			try {
				files = readdirSync(sessionsDir(dir)).filter((f) => f.endsWith(".json"));
			} catch {
				return;
			}
			for (const f of files) {
				const file = join(sessionsDir(dir), f);
				const s = readSessionFile(file);
				if (storeKey in s.offers) {
					delete s.offers[storeKey];
					writeJsonAtomic(file, s);
				}
			}
		}, dir);
	} catch {}
}

export function getSessionState(sessionId: string | undefined, dir = stateDir()): SessionState {
	return readSessionFile(sessionFile(sessionId, dir));
}
