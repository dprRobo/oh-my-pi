import { expect, test } from "bun:test";
import { $ } from "bun";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const sourceRoot = path.resolve(import.meta.dir, "..");
const updater = path.join(sourceRoot, "scripts/prepare-local-update.ts");
const markerRelative = "packages/coding-agent/test/cli-restricted-startup.test.ts";
const fixtureBun = path.join(import.meta.dir, "fixtures/local-update/fake-bun.ts");
const fixtureGit = path.join(import.meta.dir, "fixtures/local-update/fake-git.ts");
const patch1 =
	"diff --git a/target.txt b/target.txt\n--- a/target.txt\n+++ b/target.txt\n@@ -1 +1 @@\n-before\n+middle\n";
const patch2 =
	"diff --git a/target.txt b/target.txt\n--- a/target.txt\n+++ b/target.txt\n@@ -1 +1 @@\n-middle\n+after\n";

type Fixture = {
	root: string;
	repo: string;
	destination: string;
	audit: string;
	gitAudit: string;
	env: Record<string, string>;
	upstream: string;
	manifest: { patches: { file: string; sha256: string }[] };
};

async function git(fixture: Pick<Fixture, "repo" | "env">, ...args: string[]): Promise<string> {
	return (await $`git ${args}`.cwd(fixture.repo).env(fixture.env).quiet()).text().trim();
}

async function seed(
	options: {
		conflict?: boolean;
		badHash?: boolean;
		failure?: "build" | "marker" | "refused-mode" | "repair-refusals";
		gitFailure?: "cancel" | "dual-error";
	} = {},
): Promise<Fixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-update-orchestration-"));
	const repo = path.join(root, "repo");
	const destination = path.join(root, "new-candidate");
	const audit = path.join(root, "commands.jsonl");
	const gitAudit = path.join(root, "git.jsonl");
	const bin = path.join(root, "bin");
	const env = {
		PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${Bun.env.PATH ?? ""}`,
		HOME: path.join(root, "home"),
		XDG_CONFIG_HOME: path.join(root, "config"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
		OMP_UPDATE_FIXTURE_AUDIT: audit,
		OMP_UPDATE_FIXTURE_FAILURE: options.failure ?? "",
		OMP_UPDATE_FIXTURE_MARKER_SOURCE: path.join(sourceRoot, markerRelative),
		NO_COLOR: "1",
		OMP_UPDATE_FIXTURE_REAL_GIT: Bun.which("git") ?? "",
		OMP_UPDATE_FIXTURE_GIT_AUDIT: gitAudit,
		OMP_UPDATE_FIXTURE_GIT_MODE: options.gitFailure ?? "",
	};
	await Bun.write(audit, "");
	await Bun.write(gitAudit, "");
	if (options.gitFailure) {
		if (!env.OMP_UPDATE_FIXTURE_REAL_GIT) throw new Error("Git prerequisite is missing");
		await Bun.write(path.join(bin, "git"), `#!${process.execPath}\n${await Bun.file(fixtureGit).text()}`);
		await fs.chmod(path.join(bin, "git"), 0o755);
	}
	await Bun.write(path.join(bin, "bun"), `#!${process.execPath}\n${await Bun.file(fixtureBun).text()}`);
	await fs.chmod(path.join(bin, "bun"), 0o755);
	await Bun.write(path.join(repo, "target.txt"), options.conflict ? "upstream-conflict\n" : "before\n");
	await Bun.write(path.join(repo, "scripts/prepare-local-update.ts"), Bun.file(updater));
	await Bun.write(path.join(repo, markerRelative), Bun.file(path.join(sourceRoot, markerRelative)));
	await Bun.write(path.join(repo, ".gitignore"), "node_modules\n.agent\n");
	await fs.symlink(path.join(sourceRoot, "node_modules"), path.join(repo, "node_modules"));
	await git({ repo, env }, "init", "--initial-branch=fixture");
	await git({ repo, env }, "add", ".");
	await git({ repo, env }, "commit", "-m", "synthetic fixture base");
	const upstream = await git({ repo, env }, "rev-parse", "HEAD");
	const patches = [patch1, patch2];
	const manifest = {
		patches: patches.map((patch, index) => ({
			file: `000${index + 1}-fixture.patch`,
			sha256: Bun.CryptoHasher.hash("sha256", patch, "hex"),
		})),
	};
	if (options.badHash) manifest.patches[1]!.sha256 = "0".repeat(64);
	for (const [index, patch] of patches.entries()) {
		await Bun.write(path.join(repo, "scripts/local-patches", manifest.patches[index]!.file), patch);
	}
	await Bun.write(path.join(repo, "scripts/local-patches/series.json"), JSON.stringify(manifest));
	return { root, repo, destination, audit, gitAudit, env, upstream, manifest };
}

async function run(fixture: Fixture, dryRun = false) {
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(fixture.repo, "scripts/prepare-local-update.ts"),
			"--upstream",
			fixture.upstream,
			"--destination",
			fixture.destination,
			...(dryRun ? ["--dry-run"] : []),
		],
		{
			cwd: fixture.repo,
			env: fixture.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 120_000,
		},
	);
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exit, output: `${stdout}\n${stderr}` };
}

// UPD-1..5 govern update orchestration. Fake recipe/marker processes do not
// establish real confinement or authorize compiling/activating an OMP runtime.
test("UPD-1 rejects a later patch hash mismatch before destination or recipe side effects", async () => {
	const fixture = await seed({ badHash: true });
	try {
		const result = await run(fixture, true);
		expect(result.exit, result.output).not.toBe(0);
		expect(result.output).toMatch(/hash|sha256|digest/i);
		expect(await Bun.file(path.join(fixture.destination, "target.txt")).exists()).toBe(false);
		expect(await fs.readdir(fixture.root)).not.toContain("new-candidate");
		expect(await Bun.file(fixture.audit).text()).toBe("");
		expect((await git(fixture, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
	} finally {
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
});

test("UPD-2 exact patch conflict fails closed without building or ready receipt", async () => {
	const fixture = await seed({ conflict: true });
	try {
		const result = await run(fixture);
		expect(result.exit, result.output).not.toBe(0);
		expect(result.output).toMatch(/patch|apply|conflict/i);
		expect(await Bun.file(fixture.audit).text()).toBe("");
		expect(await Bun.file(path.join(fixture.destination, ".agent/local-update-receipt.json")).exists()).toBe(false);
		expect(await Bun.file(path.join(fixture.repo, "target.txt")).text()).toBe("upstream-conflict\n");
	} finally {
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
});

test("UPD-3 dry-run checks the entire ordered series then removes its temporary worktree without building", async () => {
	const fixture = await seed();
	try {
		const result = await run(fixture, true);
		expect(result.exit, result.output).toBe(0);
		expect(result.output).toContain("0001-fixture.patch");
		expect(result.output).toContain("0002-fixture.patch");
		expect(result.output).toMatch(/build/i);
		expect(result.output).toMatch(/verif|marker|cli-restricted-startup/i);
		expect(result.output).not.toMatch(/ready["']?\s*:\s*true|candidate (?:is )?ready/i);
		expect(await Bun.file(fixture.audit).text()).toBe("");
		expect(await fs.readdir(fixture.root)).not.toContain("new-candidate");
		expect((await git(fixture, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
		expect(await Bun.file(path.join(fixture.repo, "target.txt")).text()).toBe("before\n");
	} finally {
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
});

for (const failure of ["build", "marker"] as const) {
	test(`UPD-4 ${failure} failure cannot produce a ready receipt or touch selected runtime`, async () => {
		const fixture = await seed({ failure });
		try {
			const sentinel = path.join(fixture.env.HOME!, ".local/bin/omp");
			await Bun.write(sentinel, "SELECTED_RUNTIME_MUST_NOT_CHANGE");
			const result = await run(fixture);
			expect(result.exit, result.output).not.toBe(0);
			expect(await Bun.file(path.join(fixture.destination, "target.txt")).text()).toBe("after\n");
			expect(await git({ repo: fixture.destination, env: fixture.env }, "rev-parse", "HEAD")).toBe(fixture.upstream);
			expect(await Bun.file(path.join(fixture.destination, ".agent/local-update-receipt.json")).exists()).toBe(
				false,
			);
			expect(await Bun.file(sentinel).text()).toBe("SELECTED_RUNTIME_MUST_NOT_CHANGE");
			const commands = Bun.JSONL.parse(await Bun.file(fixture.audit).text()) as {
				args: string[];
				binary?: string;
				sha256?: string;
			}[];
			expect(commands.map(command => command.args)).toEqual([
				["install", "--frozen-lockfile", "--ignore-scripts"],
				["run", "build:native"],
				["--cwd=packages/coding-agent", "run", "build"],
				...(failure === "marker" ? [["test", path.join(fixture.repo, markerRelative)]] : []),
			]);
			if (failure === "marker") {
				expect(commands.at(-1)?.binary).toBe(path.join(fixture.destination, "packages/coding-agent/dist/omp"));
				expect(commands.at(-1)?.sha256).toBe(
					Bun.CryptoHasher.hash("sha256", await Bun.file(commands.at(-1)!.binary!).arrayBuffer(), "hex"),
				);
			}
		} finally {
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	});
}

test("UPD-5 only successful bound marker verification emits a hash-bound candidate receipt", async () => {
	const fixture = await seed();
	try {
		const result = await run(fixture);
		expect(result.exit, result.output).toBe(0);
		const receipt = await Bun.file(path.join(fixture.destination, ".agent/local-update-receipt.json")).json();
		const binary = path.join(fixture.destination, "packages/coding-agent/dist/omp");
		expect(receipt).toMatchObject({
			upstream: fixture.upstream,
			manifestSha256: Bun.CryptoHasher.hash(
				"sha256",
				await Bun.file(path.join(fixture.repo, "scripts/local-patches/series.json")).arrayBuffer(),
				"hex",
			),
			patches: fixture.manifest.patches,
			binary: { path: binary, sha256: Bun.CryptoHasher.hash("sha256", await Bun.file(binary).arrayBuffer(), "hex") },
			verification: {
				path: path.join(fixture.repo, markerRelative),
				passed: true,
				sha256: Bun.CryptoHasher.hash(
					"sha256",
					await Bun.file(path.join(fixture.repo, markerRelative)).arrayBuffer(),
					"hex",
				),
			},
		});
	} finally {
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
});

test("UPD-A a candidate which starts refused plain RPC fails the real refusal verifier and receives no receipt", async () => {
	const fixture = await seed({ failure: "refused-mode" });
	try {
		const sentinel = path.join(fixture.env.HOME!, ".local/bin/omp");
		await Bun.write(sentinel, "SELECTED_RUNTIME_MUST_NOT_CHANGE");
		const result = await run(fixture);
		expect(result.exit, result.output).not.toBe(0);
		expect(result.output).toContain("OPTION-A refuses plain rpc before trusted or ambient preload");
		expect(result.output).toMatch(/Expected: not 0/);
		expect(await Bun.file(path.join(fixture.destination, ".agent/local-update-receipt.json")).exists()).toBe(false);
		expect(await Bun.file(sentinel).text()).toBe("SELECTED_RUNTIME_MUST_NOT_CHANGE");
		const commands = Bun.JSONL.parse(await Bun.file(fixture.audit).text()) as {
			args: string[];
			binary?: string;
			sha256?: string;
		}[];
		expect(commands.at(-1)?.args).toEqual(["test", path.join(fixture.repo, markerRelative)]);
		expect(commands.at(-1)?.binary).toBe(path.join(fixture.destination, "packages/coding-agent/dist/omp"));
		expect(commands.at(-1)?.sha256).toBe(
			Bun.CryptoHasher.hash("sha256", await Bun.file(commands.at(-1)!.binary!).arrayBuffer(), "hex"),
		);
	} finally {
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 150_000);

type GitAudit = { event: string; pid?: number; cwd?: string; childAlive?: boolean };

test.skipIf(process.platform === "win32")(
	"UPD-6 SIGTERM settles the active Git child before removing the dry-run worktree",
	async () => {
		const fixture = await seed({ gitFailure: "cancel" });
		const ready = Promise.withResolvers<GitAudit>();
		const watcher = syncFs.watch(fixture.gitAudit, () => {
			void Bun.file(fixture.gitAudit)
				.text()
				.then(text => {
					const blocked = (Bun.JSONL.parse(text) as GitAudit[]).find(event => event.event === "apply-blocked");
					if (blocked) ready.resolve(blocked);
				}, ready.reject);
		});
		const child = Bun.spawn(
			[
				process.execPath,
				path.join(fixture.repo, "scripts/prepare-local-update.ts"),
				"--upstream",
				fixture.upstream,
				"--destination",
				fixture.destination,
				"--dry-run",
			],
			{
				cwd: fixture.repo,
				env: fixture.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 20_000,
			},
		);
		let out = "";
		let err = "";
		const stdout = (async () => {
			for await (const bytes of child.stdout) out += new TextDecoder().decode(bytes);
		})();
		const stderr = (async () => {
			for await (const bytes of child.stderr) err += new TextDecoder().decode(bytes);
		})();
		let blocked: GitAudit | undefined;
		try {
			blocked = await Promise.race([
				ready.promise,
				child.exited.then(exit => {
					throw new Error(`Updater exited ${exit} before reaching the apply cancellation boundary`);
				}),
			]);
			if (!blocked?.pid || !blocked.cwd)
				throw new Error("Git fixture never reached the real dry-run apply boundary");
			child.kill("SIGTERM");
			const exit = await child.exited;
			const events = Bun.JSONL.parse(await Bun.file(fixture.gitAudit).text()) as GitAudit[];
			const temporaryDirs = (await fs.readdir(fixture.root)).filter(name => name.startsWith(".omp-update-check-"));
			const worktrees = await git(fixture, "worktree", "list", "--porcelain");
			console.log(
				JSON.stringify({ governance: "UPD-6", exit, events, temporaryDirs, worktrees, output: `${out}\n${err}` }),
			);
			expect(exit).not.toBe(0);
			expect(events.some(event => event.event === "blocked-child-stopped")).toBe(true);
			expect(events.findIndex(event => event.event === "blocked-child-stopped")).toBeLessThan(
				events.findIndex(event => event.event === "worktree-removal-attempt"),
			);
			expect(events.find(event => event.event === "worktree-removal-attempt")?.childAlive).toBe(false);
			expect(temporaryDirs).toEqual([]);
			expect(worktrees.match(/^worktree /gm)).toHaveLength(1);
			expect(await fs.readdir(fixture.root)).not.toContain("new-candidate");
			expect(await Bun.file(fixture.audit).text()).toBe("");
		} finally {
			watcher.close();
			// Baseline leaves the blocked wrapper alive; test cleanup must not count as
			// updater cleanup. Observations/assertions above happen before this rescue.
			if (blocked?.pid) {
				try {
					process.kill(blocked.pid, "SIGKILL");
				} catch {}
			}
			child.kill();
			await child.exited;
			await Promise.all([stdout, stderr]);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	},
	30_000,
);

test("UPD-7 dry-run retains replay and cleanup errors and attempts remaining independent directory cleanup", async () => {
	const fixture = await seed({ gitFailure: "dual-error" });
	try {
		const result = await run(fixture, true);
		const events = Bun.JSONL.parse(await Bun.file(fixture.gitAudit).text()) as GitAudit[];
		const temporaryDirs = (await fs.readdir(fixture.root)).filter(name => name.startsWith(".omp-update-check-"));
		console.log(JSON.stringify({ governance: "UPD-7", ...result, events, temporaryDirs }));
		expect(result.exit).not.toBe(0);
		expect(events.map(event => event.event)).toEqual(["replay-failed", "worktree-removal-attempt"]);
		expect(result.output).toContain("FIXTURE_PRIMARY_REPLAY_FAILURE");
		expect(result.output).toContain("FIXTURE_CLEANUP_REMOVE_FAILURE");
		expect(temporaryDirs).toEqual([]);
		expect(await fs.readdir(fixture.root)).not.toContain("new-candidate");
		expect(await Bun.file(fixture.audit).text()).toBe("");
	} finally {
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
});

test("REPAIR UPD canonical unfiltered verifier rejects ACP and advisor refusal regressions without a ready receipt", async () => {
	const fixture = await seed({ failure: "repair-refusals" });
	try {
		const sentinel = path.join(fixture.env.HOME!, ".local/bin/omp");
		await Bun.write(sentinel, "SELECTED_RUNTIME_MUST_NOT_CHANGE");
		const result = await run(fixture);
		expect(result.exit, result.output).not.toBe(0);
		expect(result.output).toContain("REPAIR F1 actual acp subcommand refuses the restricted profile before preload");
		expect(result.output).toContain("REPAIR F2 advisor CLI opt-in is refused before preload");
		expect(result.output).toMatch(/Expected: not 0/);
		expect(await Bun.file(path.join(fixture.destination, ".agent/local-update-receipt.json")).exists()).toBe(false);
		expect(await Bun.file(sentinel).text()).toBe("SELECTED_RUNTIME_MUST_NOT_CHANGE");
		const commands = Bun.JSONL.parse(await Bun.file(fixture.audit).text()) as {
			args: string[];
			binary?: string;
			sha256?: string;
		}[];
		expect(commands.at(-1)?.args).toEqual(["test", path.join(fixture.repo, markerRelative)]);
		expect(commands.at(-1)?.binary).toBe(path.join(fixture.destination, "packages/coding-agent/dist/omp"));
		expect(commands.at(-1)?.sha256).toBe(
			Bun.CryptoHasher.hash("sha256", await Bun.file(commands.at(-1)!.binary!).arrayBuffer(), "hex"),
		);
	} finally {
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 150_000);
