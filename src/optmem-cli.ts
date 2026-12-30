import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { pretty, runMemo, stats } from "../memo.ts";
import {
	ensureStore,
	inStore,
	isMain,
	loadSettingsError,
	makeSlots,
	resolveBackgroundConfig,
	runMemoTool,
	saveSettings,
} from "./store.ts";
import { loadWorkerState, stateDir, updateWorkerState } from "./worker-state.ts";
import { spawnDetachedWorker } from "./hook.ts";
import type { WorkerInput } from "./worker.ts";

export interface OptmemDeps {
	spawnWorker?: (input: WorkerInput) => void;
}

export function runOptmemCommand(
	raw: string,
	cwd = process.cwd(),
	deps: OptmemDeps = {},
): { code: number; output: string } {
	const input = raw.trim();
	const sp = input.indexOf(" ");
	const sub = (sp < 0 ? input : input.slice(0, sp)).toLowerCase();
	const arg = sp < 0 ? "" : input.slice(sp + 1).trim();
	const cfg = resolveBackgroundConfig();

	try {
		switch (sub) {
			case "":
			case "status": {
				const slots = makeSlots(cwd);
				const wState = loadWorkerState(stateDir());
				const lines: string[] = [];
				for (const s of slots) {
					try {
						ensureStore(s.dir);
						const st = inStore(s.dir, stats);
						lines.push(
							`${s.scope}: ${pretty(s.dir)} — ${st.memories} ${st.memories === 1 ? "memory" : "memories"}${st.pending ? `, ${st.pending} compression${st.pending === 1 ? "" : "s"} pending` : ""}`,
						);
						const nb = wState.naps[s.dir];
						if (nb && nb.failures > 0 && st.pending > 0) {
							if (Date.now() < nb.retryAt) {
								lines.push(`  ${s.scope} auto-compress backing off until ${new Date(nb.retryAt).toISOString()}: ${nb.lastError ?? "failed"}`);
							} else {
								lines.push(`  ${s.scope} last compression error: ${nb.lastError ?? "failed"}`);
							}
						}
					} catch (err) {
						lines.push(`${s.scope}: unavailable (${(err as Error).message})`);
					}
				}
				{
					const sd = stateDir();
					let anc = sd;
					while (!existsSync(anc) && dirname(anc) !== anc) anc = dirname(anc);
					try {
						accessSync(anc, constants.W_OK);
						if (existsSync(sd)) accessSync(sd, constants.W_OK);
					} catch {
						lines.push(`state directory not writable: ${pretty(sd)}`);
					}
				}
				const setErr = loadSettingsError();
				if (setErr) lines.push(`settings file error: ${setErr}`);
				lines.push(`auto-note ${cfg.autoNote ? "on" : "off"} · auto-compress ${cfg.autoNap ? "on" : "off"} · model: ${cfg.model}`);
				if (wState.noteFailures > 0) {
					if (Date.now() < wState.noteRetryAt) {
						lines.push(`  auto-note backing off until ${new Date(wState.noteRetryAt).toISOString()}: ${wState.noteError ?? "failed"}`);
					} else {
						lines.push(`  last note error: ${wState.noteError ?? "failed"}`);
					}
				}
				if (wState.autoNoted.length) lines.push("Auto-noted recently:", ...wState.autoNoted.slice(-10).map((l) => `  ${l}`));
				lines.push("Counts read from disk. To refresh memory in this conversation, ask me to run memo wake.");
				return { code: 0, output: lines.join("\n") };
			}
			case "recall": {
				if (!arg) return { code: 1, output: "Usage: /optmem:optmem recall <regex>" };
				const r = runMemoTool({ command: "recall", args: [arg] }, cwd);
				return { code: r.isError ? 1 : 0, output: r.text };
			}
			case "config": {
				const words = arg.split(/\s+/).filter(Boolean);
				const which = words[0]?.toLowerCase();
				const scope = which === "global" || which === "project" ? (words.shift(), which) : "project";
				const slots = makeSlots(cwd);
				const slot = slots.find((s) => s.scope === scope) ?? slots[0];
				ensureStore(slot.dir);
				const res = inStore(slot.dir, () => runMemo(["config", ...words]));
				return { code: res.code, output: `OptMem sizes (${slot.scope}):\n${res.output}` };
			}
			case "autonote":
			case "autonap": {
				const current = sub === "autonote" ? cfg.autoNote : cfg.autoNap;
				let v: boolean;
				if (arg === "on") v = true;
				else if (arg === "off") v = false;
				else if (arg === "") v = !current;
				else return { code: 1, output: `Usage: /optmem:optmem ${sub} on|off` };
				saveSettings(sub === "autonote" ? { autoNote: v } : { autoNap: v });
				if (sub === "autonote") {
					if (v) {
						try {
							updateWorkerState((st) => {
								st.noteFailures = 0;
								st.noteRetryAt = 0;
								st.noteError = undefined;
							}, stateDir());
						} catch {}
					}
					return { code: 0, output: `OptMem: auto-note ${v ? "on" : "off"}.` };
				}
				if (v) {
					try {
						updateWorkerState((st) => {
							st.naps = {};
						}, stateDir());
					} catch {}
					const pending = makeSlots(cwd).some((s) => {
						try {
							ensureStore(s.dir);
							return inStore(s.dir, stats).pending > 0;
						} catch {
							return false;
						}
					});
					if (pending) (deps.spawnWorker ?? spawnDetachedWorker)({ cwd, compressOnly: true });
				}
				return { code: 0, output: `OptMem: auto-compress ${v ? "on" : "off"}.` };
			}
			case "model": {
				if (!arg || arg === "default") {
					saveSettings({ model: undefined });
				} else {
					if (/\s/.test(arg)) return { code: 1, output: "Usage: /optmem:optmem model <model-alias-or-id>|default" };
					saveSettings({ model: arg });
				}
				try {
					updateWorkerState((st) => {
						st.noteFailures = 0;
						st.noteRetryAt = 0;
						st.noteError = undefined;
						st.naps = {};
					}, stateDir());
				} catch {}
				return arg && arg !== "default"
					? { code: 0, output: `OptMem: background jobs use model ${arg}.` }
					: { code: 0, output: `OptMem: background jobs use the default model (${resolveBackgroundConfig().model}).` };
			}
			default:
				return {
					code: 1,
					output: "Usage: /optmem:optmem [status|recall <regex>|config [global|project] [NAME=VALUE …]|autonote [on|off]|autonap [on|off]|model <name|default>]",
				};
		}
	} catch (err) {
		return { code: 1, output: `OptMem: ${(err as Error).message}` };
	}
}

if (isMain(import.meta.url)) {
	const argv = process.argv.slice(2);
	const pdArg = argv.find((a) => a.startsWith("--project-cwd="));
	const rest = argv.filter((a) => !a.startsWith("--project-cwd="));
	const raw = rest.length ? rest.join(" ") : readFileSync(0, "utf8");
	const res = runOptmemCommand(raw, pdArg ? pdArg.slice("--project-cwd=".length) : process.cwd());
	process.stdout.write(res.output + "\n");
	process.exitCode = res.code;
}
