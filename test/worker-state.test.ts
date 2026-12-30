import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
	loadWorkerState,
	updateWorkerState,
	withStateLock,
} from "../src/worker-state.ts";
import { getMarker, setMarker } from "./helpers.ts";

const cleanups: string[] = [];

afterEach(() => {
	while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

function dir(): string {
	const d = mkdtempSync(join(tmpdir(), "optmem-wstate-"));
	cleanups.push(d);
	return join(d, "state");
}

test("per-session markers survive state updates and special session ids", () => {
	const d = dir();
	setMarker("sess-a", "m-a", d);
	updateWorkerState((s) => {
		s.noteFailures = 2;
	}, d);
	setMarker("sess-b", "m-b", d);
	updateWorkerState((s) => {
		s.autoNoted.push("[project] #1 noted");
	}, d);

	assert.deepEqual(getMarker("sess-a", d), { found: true, marker: "m-a" });
	assert.deepEqual(getMarker("sess-b", d), { found: true, marker: "m-b" });
	assert.equal(loadWorkerState(d).noteFailures, 2);
	assert.deepEqual(loadWorkerState(d).autoNoted, ["[project] #1 noted"]);

	setMarker("null-marker-session", null, d);
	assert.deepEqual(getMarker("null-marker-session", d), { found: true, marker: null });
	assert.deepEqual(getMarker("missing-session", d), { found: false, marker: null });

	setMarker("__proto__", "proto-safe", d);
	setMarker("../../outside", "traversal-safe", d);
	assert.deepEqual(getMarker("__proto__", d), { found: true, marker: "proto-safe" });
	assert.deepEqual(getMarker("../../outside", d), { found: true, marker: "traversal-safe" });
});

function runChild(code: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const c = spawn(process.execPath, ["--input-type=module", "-e", code, ...args]);
		let err = "";
		c.stderr.on("data", (x) => (err += x));
		c.on("close", (codeNum) => (codeNum === 0 ? resolve() : reject(new Error(err))));
	});
}

test("withStateLock and updateWorkerState serialize concurrent processes without lost updates", async () => {
	const d = dir();
	const stateModule = new URL("../src/worker-state.ts", import.meta.url).pathname;
	const lockCode = `
import { withStateLock } from ${JSON.stringify(stateModule)};
import { appendFileSync } from "node:fs";
const dir = process.argv[1], log = process.argv[2];
for (let i = 0; i < 4; i++) {
  withStateLock(() => {
    appendFileSync(log, "B\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    appendFileSync(log, "E\\n");
  }, dir);
}
`;
	const bumpCode = `
import { updateWorkerState } from ${JSON.stringify(stateModule)};
const dir = process.argv[1];
for (let i = 0; i < 20; i++) updateWorkerState((s) => { s.noteFailures += 1; }, dir);
`;
	const log = join(d, "events.log");
	mkdirSync(d, { recursive: true });
	await Promise.all(
		Array.from({ length: 4 }, () =>
			Promise.all([
				runChild(lockCode, [d, log]),
				runChild(bumpCode, [d]),
			]),
		),
	);
	const events = readFileSync(log, "utf8").trim().split("\n");
	let cur = 0;
	let peak = 0;
	for (const e of events) {
		if (e === "B") {
			cur += 1;
			if (cur > peak) peak = cur;
		} else if (e === "E") {
			cur -= 1;
		} else {
			assert.fail("unexpected log event " + e);
		}
	}
	assert.equal(peak, 1, "no two processes inside critical section at once");
	assert.equal(cur, 0);
	assert.equal(loadWorkerState(d).noteFailures, 80, "80 concurrent increments never lost");
});

test("withStateLock reclaims a crashed holder lock older than 60s", () => {
	const d = dir();
	const lockPath = join(d, "state.lock");
	mkdirSync(lockPath, { recursive: true });
	const old = new Date(Date.now() - 120_000);
	utimesSync(lockPath, old, old);
	withStateLock(() => {}, d);
	assert.equal(existsSync(lockPath), false);
});

test("withStateLock timeout throws and never runs unlocked or removes another holder lock", () => {
	const d = dir();
	const lockPath = join(d, "state.lock");
	mkdirSync(lockPath, { recursive: true });
	let ran = false;
	assert.throws(() => withStateLock(() => { ran = true; }, d, 60), /lock/);
	assert.equal(ran, false, "fn must not run unlocked on timeout");
	assert.ok(existsSync(lockPath), "other holder lock still present");
});
