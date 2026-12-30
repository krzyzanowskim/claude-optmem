#!/usr/bin/env node
import { appendFileSync, existsSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";

const input = readFileSync(0, "utf8");
const isNote = process.argv.includes("--json-schema");

if (process.env.FAKE_CLAUDE_LOG) {
	appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args: process.argv.slice(2), input, note: isNote, workerEnv: process.env.CLAUDE_OPTMEM_WORKER }) + "\n");
}
if (process.env.FAKE_CLAUDE_GATE_STARTED && process.env.FAKE_CLAUDE_GATE_RELEASE && !isNote) {
	writeFileSync(process.env.FAKE_CLAUDE_GATE_STARTED, "1");
	const t0 = Date.now();
	while (!existsSync(process.env.FAKE_CLAUDE_GATE_RELEASE) && Date.now() - t0 < 30_000) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	}
}
if (process.env.FAKE_CLAUDE_DELAY) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_CLAUDE_DELAY));
}
if (process.env.FAKE_FAIL_FLAG_FILE && existsSync(process.env.FAKE_FAIL_FLAG_FILE)) {
	console.error("model fail (flag)");
	process.exit(1);
}
if (process.env.FAKE_CLAUDE_MODE === "fail" || (process.env.FAKE_FAIL_MATCH && input.includes(process.env.FAKE_FAIL_MATCH))) {
	console.error("model error");
	process.exit(1);
}
if (process.env.FAKE_CLAUDE_STDOUT_FAIL) {
	console.log(process.env.FAKE_CLAUDE_STDOUT_FAIL);
	process.exit(1);
}

if (isNote) {
	let out = process.env.FAKE_CLAUDE_NOTE_JSON || process.env.FAKE_CLAUDE_NOTE || '{"save":false,"scope":"project","line":""}';
	if (process.env.FAKE_CLAUDE_COUNTER_FILE) {
		let n = 0;
		try { n = Number(readFileSync(process.env.FAKE_CLAUDE_COUNTER_FILE, "utf8")) || 0; } catch {}
		n += 1;
		writeFileSync(process.env.FAKE_CLAUDE_COUNTER_FILE, String(n));
		out = JSON.stringify({ save: true, scope: "project", line: "noted fact number " + n });
	}
	console.log(JSON.stringify({ structured_output: JSON.parse(out) }));
} else {
	if (process.env.FAKE_CLAUDE_MUTATE_ONCE_JSON && process.env.FAKE_CLAUDE_MUTATE_FLAG) {
		let doMut = false;
		try { const fd = openSync(process.env.FAKE_CLAUDE_MUTATE_FLAG, "wx"); closeSync(fd); doMut = true; } catch {}
		if (doMut) {
			const prevM = process.env.MEMORY_DIR;
			if (process.env.FAKE_CLAUDE_MUTATE_DIR) process.env.MEMORY_DIR = process.env.FAKE_CLAUDE_MUTATE_DIR;
			const { runMemo: rm2 } = await import(new URL("../../memo.ts", import.meta.url).href);
			rm2(JSON.parse(process.env.FAKE_CLAUDE_MUTATE_ONCE_JSON));
			if (prevM === undefined) delete process.env.MEMORY_DIR; else process.env.MEMORY_DIR = prevM;
		}
	}
	if (process.env.FAKE_CLAUDE_ADD_NOTE_DIR) {
		const flagFile = process.env.FAKE_CLAUDE_ADD_NOTE_FLAG;
		let claimed = false;
		try {
			const fd = openSync(flagFile, "wx");
			closeSync(fd);
			claimed = true;
		} catch {}
		if (claimed) {
			const prev = process.env.MEMORY_DIR;
			process.env.MEMORY_DIR = process.env.FAKE_CLAUDE_ADD_NOTE_DIR;
			const { runMemo } = await import(new URL("../../memo.ts", import.meta.url).href);
			runMemo(["note", "brand new unrelated note added while compressing"]);
			if (prev === undefined) delete process.env.MEMORY_DIR;
			else process.env.MEMORY_DIR = prev;
		}
	}
	if (process.env.FAKE_CLAUDE_EMIT_NUL === "1") {
		console.log("Clean\u0000 summary\u0007 without junk.");
	} else if (process.env.FAKE_CLAUDE_NAP_NUMBERED === "1" && process.env.FAKE_CLAUDE_NAP_COUNTER) {
		let n = 0;
		try { n = Number(readFileSync(process.env.FAKE_CLAUDE_NAP_COUNTER, "utf8")) || 0; } catch {}
		n++;
		writeFileSync(process.env.FAKE_CLAUDE_NAP_COUNTER, String(n));
		console.log("summary call " + n);
	} else if (process.env.FAKE_CLAUDE_NAP_REPLY !== undefined) {
		console.log(process.env.FAKE_CLAUDE_NAP_REPLY);
	} else {
		const m = input.match(/SECRET\w*/);
		console.log(m ? "compressed summary " + m[0] : "summary text for block");
	}
}
