/** Fault injection at the external Git boundary; ordinary fixture operations still use real Git. */
import * as fs from "node:fs";

const args = process.argv.slice(2);
const realGit = process.env.OMP_UPDATE_FIXTURE_REAL_GIT;
const audit = process.env.OMP_UPDATE_FIXTURE_GIT_AUDIT;
const mode = process.env.OMP_UPDATE_FIXTURE_GIT_MODE;
if (!realGit || !audit) throw new Error("Missing Git fixture boundary");
const mark = (entry: Record<string, unknown>) => fs.appendFileSync(audit, `${JSON.stringify(entry)}\n`);
if (args.includes("apply") && args.includes("--check")) {
	if (mode === "dual-error") {
		mark({ event: "replay-failed", pid: process.pid });
		process.stderr.write("FIXTURE_PRIMARY_REPLAY_FAILURE\n");
		process.exit(51);
	}
	if (mode === "cancel") {
		for (const signal of ["SIGTERM", "SIGINT"])
			process.on(signal, () => {
				mark({ event: "blocked-child-stopped", pid: process.pid, signal });
				process.exit(143);
			});
		mark({ event: "apply-blocked", pid: process.pid, cwd: process.cwd() });
		await Bun.sleep(30_000);
		throw new Error("Fixture was not cancelled within its bounded lifetime");
	}
}
if (args.includes("worktree") && args.includes("remove")) {
	const events = Bun.JSONL.parse(fs.readFileSync(audit, "utf8")) as { event: string; pid?: number }[];
	const blocked = events.find(event => event.event === "apply-blocked");
	let childAlive = false;
	if (blocked?.pid) {
		try {
			process.kill(blocked.pid, 0);
			childAlive = true;
		} catch {}
	}
	mark({ event: "worktree-removal-attempt", childAlive });
	if (mode === "dual-error") {
		process.stderr.write("FIXTURE_CLEANUP_REMOVE_FAILURE\n");
		process.exit(52);
	}
}
const child = Bun.spawn([realGit, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
