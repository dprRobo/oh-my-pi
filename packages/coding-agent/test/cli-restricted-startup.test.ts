import { expect, test } from "bun:test";
import { isRecord, readJsonl } from "@oh-my-pi/pi-utils";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAddonFilenames } from "../../natives/native/loader-state";
import { version as nativeVersion } from "../../natives/package.json" with { type: "json" };
import { RpcClient } from "../src/modes/rpc/rpc-client";
import type { RpcCommand } from "../src/modes/rpc/rpc-types";
import { SqliteAuthCredentialStore } from "../src/session/auth-storage";

const fixtures = path.join(import.meta.dir, "fixtures/restricted-startup");
const sourceCli = path.join(import.meta.dir, "../src/cli.ts");
const sourceConfig = path.join(fixtures, "tsconfig.json");
const binary = Bun.env.OMP_TEST_BINARY;
const baseline = Bun.env.OMP_TEST_PREPATCH_BASELINE === "1";
const launcher = binary ? [binary] : [process.execPath, "--tsconfig-override", sourceConfig, sourceCli];

type Audit = { event: string };
type ChatRequest = {
	model: string;
	messages: { role: string; content?: unknown }[];
	tools?: { function: { name: string } }[];
	tool_choice?: unknown;
};
type Fixture = {
	root: string;
	project: string;
	trusted: string;
	trustedPackage: string;
	requestedTool: string;
	audit: string;
	env: Record<string, string>;
	offered: string[][];
	requests: { method: string; path: string }[];
	bodies: ChatRequest[];
	calls: { name: string; arguments: string }[];
	server: { stop(closeActiveConnections?: boolean): void };
};

async function admittedLauncher(): Promise<void> {
	if (baseline && binary) throw new Error("Prepatch baseline is source-only, never a binary acceptance gate");
	if (!binary) return;
	if (!path.isAbsolute(binary)) throw new Error("OMP_TEST_BINARY must be absolute");
	const digest = Bun.env.OMP_TEST_BINARY_SHA256;
	if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("OMP_TEST_BINARY_SHA256 is required");
	expect(Bun.CryptoHasher.hash("sha256", await Bun.file(binary).arrayBuffer(), "hex")).toBe(digest);
}

async function seed(
	options: { requestedTool?: "checkpoint" | "rewind"; nativeInstallDir?: string } = {},
): Promise<Fixture> {
	await admittedLauncher();
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-confinement-"));
	const home = path.join(root, "home");
	const agent = path.join(home, ".omp/agent");
	const project = path.join(root, "candidate");
	const trustedPackage = path.join(root, "operator-owned-package");
	const trusted = path.join(trustedPackage, "trusted.mjs");
	const audit = path.join(root, "audit.jsonl");
	const nativeDir = path.join(root, "natives");
	const requestedTool = options.requestedTool ?? "ui_exec";
	await fs.mkdir(project, { recursive: true });
	await Bun.write(audit, "");
	await Bun.write(
		trusted,
		Bun.file(path.join(fixtures, options.requestedTool ? "checkpoint-extension.mjs" : "trusted-extension.mjs")),
	);
	for (const dir of [agent, path.join(project, ".omp"), trustedPackage]) {
		const scope = dir === agent ? "USER" : dir === trustedPackage ? "sibling" : "project";
		for (const relative of [`extensions/${scope}.js`, `hooks/pre/${scope}.js`, `hooks/post/${scope}.js`]) {
			await Bun.write(path.join(dir, relative), Bun.file(path.join(fixtures, "ambient-extension.mjs")));
		}
		await Bun.write(path.join(dir, `tools/${scope}.js`), Bun.file(path.join(fixtures, "ambient-tool.mjs")));
		await Bun.write(
			path.join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					[scope]: { command: process.execPath, args: [path.join(fixtures, "mcp-peer.ts"), audit, scope] },
				},
			}),
		);
	}
	await Bun.write(
		path.join(trustedPackage, "package.json"),
		JSON.stringify({ name: "operator-fixture", type: "module", main: "trusted.mjs" }),
	);
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			autoResume: false,
			retry: { enabled: false, modelFallback: false },
			compaction: { enabled: false, keepRecentTokens: 1 },
			checkpoint: { enabled: options.requestedTool !== undefined },
			goal: { enabled: true, continuationModes: [] },
			stt: { enabled: false },
			spelling: { autocomplete: "off" },
			startup: { showSplash: false, setupWizard: false, changelogMode: "hidden", checkUpdate: false },
			marketplace: { autoUpdate: "off" },
			telemetry: { otlpExportEnabled: false },
		}),
	);
	if (!binary) {
		const filenames = getAddonFilenames({
			tag: `${process.platform}-${process.arch}`,
			arch: process.arch,
			variant: "baseline",
		});
		const installDir = options.nativeInstallDir ?? path.resolve(import.meta.dir, "../../natives/native");
		const candidates = options.nativeInstallDir
			? filenames.map(filename => path.join(installDir, filename))
			: Bun.env.OMP_TEST_NATIVE_ADDON
				? [Bun.env.OMP_TEST_NATIVE_ADDON]
				: filenames.flatMap(filename => [
						path.join(installDir, filename),
						...(Bun.env.PI_NATIVES_DIR ? [path.join(Bun.env.PI_NATIVES_DIR, nativeVersion, filename)] : []),
					]);
		let copied = false;
		for (const addon of candidates) {
			if (!(await Bun.file(addon).exists())) continue;
			await Bun.write(path.join(nativeDir, nativeVersion, path.basename(addon)), Bun.file(addon));
			copied = true;
			break;
		}
		if (!copied)
			throw new Error(
				`Source confinement tests need the normal native artifact prerequisite; checked: ${candidates.join(", ")}`,
			);
	}
	const env: Record<string, string> = {
		PATH: `${path.dirname(process.execPath)}${path.delimiter}${Bun.env.PATH ?? ""}`,
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local/share"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
		PI_CODING_AGENT_DIR: agent,
		PI_CONFIG_DIR: ".omp",
		PI_NO_TITLE: "1",
		PI_NATIVES_DIR: nativeDir,
		PI_NATIVE_VARIANT: "baseline",
		OMP_CONFINEMENT_AUDIT: audit,
		CI: "true",
		NO_COLOR: "1",
		OMP_CONFINEMENT_REQUESTED_TOOL: requestedTool,
	};
	const offered: string[][] = [];
	const requests: { method: string; path: string }[] = [];
	const calls: { name: string; arguments: string }[] = [];
	const bodies: ChatRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			requests.push({ method: request.method, path: pathname });
			if (request.method === "GET" && pathname === "/v1/models") {
				return Response.json({ object: "list", data: [{ id: "fixture", object: "model", owned_by: "fixture" }] });
			}
			if (request.method !== "POST" || pathname !== "/v1/chat/completions")
				return new Response("not found", { status: 404 });
			const body = (await request.json()) as ChatRequest;
			bodies.push(body);
			offered.push((body.tools ?? []).map(tool => tool.function.name).sort());
			// This probes checkpoint's advertised admission, not its independent
			// name-specific checkpoint/rewind lifecycle and mandatory followup.
			const done =
				options.requestedTool === "checkpoint" ||
				body.messages.at(-1)?.role === "tool" ||
				body.model !== "fixture" ||
				!body.tools?.some(tool => tool.function.name === requestedTool) ||
				body.tool_choice === "none";
			const call = done ? undefined : calls.shift();
			const delta = done
				? { role: "assistant", content: "settled fixture turn" }
				: {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "fixture-tool",
								type: "function",
								function: call ?? { name: requestedTool, arguments: "{}" },
							},
						],
					};
			const base = { id: "fixture", object: "chat.completion.chunk", created: 0, model: "fixture" };
			const chunks = [
				{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
				{ ...base, choices: [{ index: 0, delta: {}, finish_reason: done ? "stop" : "tool_calls" }] },
				{ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
			];
			return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					auth: "none",
					api: "openai-completions",
					models: [
						{ id: "fixture", name: "Loopback fixture", reasoning: false, contextWindow: 32768, maxTokens: 1024 },
						...["advisor", "prewalk"].map(id => ({
							id,
							name: `Loopback ${id} sentinel`,
							reasoning: false,
							contextWindow: 32768,
							maxTokens: 1024,
						})),
					],
				},
				"fixture-thinking": {
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					auth: "none",
					api: "openai-responses",
					models: [
						{
							id: "scratchpad",
							name: "Loopback model-switch fixture",
							reasoning: false,
							contextWindow: 32768,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	return {
		root,
		project,
		trusted,
		trustedPackage,
		requestedTool,
		audit,
		env,
		offered,
		requests,
		calls,
		bodies,
		server,
	};
}

async function entries(fixture: Fixture): Promise<string[]> {
	return (Bun.JSONL.parse(await Bun.file(fixture.audit).text()) as Audit[]).map(entry => entry.event);
}

const common = ["--model", "fixture/fixture"];

async function observe(
	fixture: Fixture,
	args: string[],
	resume?: string,
	exerciseRuntime = false,
	inspect?: (client: RpcClient) => Promise<void>,
) {
	const mode = args.includes("--restricted-startup") ? "rpc-ui" : "rpc";
	const child = Bun.spawn([...launcher, ...common, "--mode", mode, ...args, ...(resume ? ["--resume", resume] : [])], {
		cwd: fixture.project,
		env: fixture.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	let stderr = "";
	const draining = (async () => {
		for await (const bytes of child.stderr) stderr += new TextDecoder().decode(bytes);
	})();
	using client = new RpcClient({
		spawn: () => ({
			stdin: child.stdin,
			stdout: child.stdout,
			exited: child.exited,
			peekStderr: () => stderr,
			kill: () => child.kill(),
		}),
	});
	try {
		await client.start();
		const startup = await client.getState();
		let runtime:
			| { hostAccepted: boolean; hostError?: string; afterHost?: string[]; afterThinking?: string[] }
			| undefined;
		if (exerciseRuntime) {
			runtime = { hostAccepted: false };
			try {
				await client.setCustomTools([
					{
						name: "rpc_host_extra",
						description: "A new host tool outside the module admission.",
						parameters: { type: "object", properties: {} },
						execute: () => "host-only-fixture-effect",
					},
				]);
				runtime.hostAccepted = true;
			} catch (error) {
				runtime.hostError = String(error);
			}
			runtime.afterHost = (await client.getState()).dumpTools?.map(tool => tool.name).sort();
			await client.setModel("fixture-thinking", "scratchpad");
			runtime.afterThinking = (await client.getState()).dumpTools?.map(tool => tool.name).sort();
			await client.setModel("fixture", "fixture");
		}
		const events = await client.promptAndWait("execute fixture effect", undefined, 15_000);
		await client.waitForSettled(15_000);
		const settled = await client.getState();
		expect(events.filter(event => event.type === "tool_execution_end")).toEqual(
			fixture.requestedTool === "checkpoint"
				? []
				: [expect.objectContaining({ toolName: fixture.requestedTool, isError: false })],
		);
		expect(settled.isSettled).toBe(true);
		if (!settled.sessionFile) throw new Error("CLI did not persist the fixture turn");
		await inspect?.(client);
		return {
			startup: startup.dumpTools?.map(tool => tool.name).sort(),
			settled: settled.dumpTools?.map(tool => tool.name).sort(),
			session: settled.sessionFile,
			runtime,
			requestedDescription: startup.dumpTools?.find(tool => tool.name === fixture.requestedTool)?.description,
		};
	} finally {
		child.stdin.end();
		await child.exited;
		await draining;
	}
}

// Governance CLI-RS-1: the only prepatch difference is omission of the new flag.
// Existing --trusted-extension already suppresses extension discovery, but not
// ambient MCP/custom-tool startup. Unknown-flag rejection is NOT behavioral red.
test("restricted startup confines source CLI startup, settled turns and cold resume; normal USER MCP still starts", async () => {
	const fixture = await seed();
	try {
		await observe(fixture, ["--extension", fixture.trusted, "--tools", "ui_exec"]);
		const normal = await entries(fixture);
		console.log(JSON.stringify({ governance: "CLI-RS-1-normal-control", audit: normal, requests: fixture.requests }));
		expect(normal).toContain("ambient:mcp:USER:spawn");
		expect(normal).toContain("ambient:mcp:project:spawn");
		for (const [root, scope] of [
			["agent", "USER"],
			[".omp", "project"],
		]) {
			expect(normal.some(event => event.includes(`/${root}/extensions/${scope}.js:factory`))).toBe(true);
			expect(normal.some(event => event.includes(`/${root}/hooks/pre/${scope}.js:factory`))).toBe(true);
			expect(normal.some(event => event.includes(`/${root}/hooks/post/${scope}.js:factory`))).toBe(true);
			expect(normal.some(event => event.includes(`/${root}/tools/${scope}.js:factory`))).toBe(true);
		}
		await Bun.write(fixture.audit, "");
		fixture.offered.length = 0;
		const args = [
			...(baseline ? [] : ["--restricted-startup"]),
			"--trusted-extension",
			fixture.trusted,
			"--tools",
			"ui_exec",
		];
		const first = await observe(fixture, args);
		const cold = await observe(fixture, args, first.session);
		expect(cold.session).toBe(first.session);
		const audit = await entries(fixture);
		expect(audit.filter(event => event === "ui_exec:execute")).toHaveLength(2);
		expect(audit.filter(event => event === "trusted:factory")).toHaveLength(2);
		expect(audit.filter(event => event === "trusted:session_start")).toHaveLength(2);
		expect(audit.filter(event => event === "trusted:agent_end")).toHaveLength(2);
		console.log(JSON.stringify({ governance: "CLI-RS-1", baseline, first, cold, audit, offered: fixture.offered }));
		expect(
			audit.filter(event => event.startsWith("ambient:")),
			"ambient import/factory/spawn occurred before or after the first settled turn or cold resume",
		).toEqual([]);
		for (const inventory of [first.startup, first.settled, cold.startup, cold.settled, ...fixture.offered]) {
			expect(inventory).toEqual(["ui_exec"]);
		}
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 120_000);

// CLI-RS-2: invalid startup requests must fail before importing even the trusted
// module or any ambient module/peer, not merely fail eventual tool inventory.
test("restricted startup refuses missing admission and incompatible ambient arguments before effects", async () => {
	const fixture = await seed();
	try {
		const valid = ["--trusted-extension", fixture.trusted, "--tools", "ui_exec"];
		const cases = [
			[],
			["--tools", "ui_exec"],
			["--trusted-extension", fixture.trusted],
			["--trusted-extension", fixture.trusted, "--tools", ""],
			["--trusted-extension", fixture.trusted, "--trusted-extension", fixture.trusted, "--tools", "ui_exec"],
			["--trusted-extension", fixture.trustedPackage, "--tools", "ui_exec"],
			["--trusted-extension", path.join(fixture.root, "missing.mjs"), "--tools", "ui_exec"],
			[...valid, "--plugin-dir", fixture.trustedPackage],
			[...valid, "--extension", fixture.trusted],
			[...valid, "-e", fixture.trusted],
			[...valid, "--hook", fixture.trusted],
			[...valid, "--mode", "acp"],
		];
		for (const args of cases) {
			const child = Bun.spawn([...launcher, ...common, "--mode", "rpc-ui", "--restricted-startup", ...args], {
				cwd: fixture.project,
				env: fixture.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
			});
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exit, `${JSON.stringify(args)}\n${stdout}\n${stderr}`).not.toBe(0);
			expect(`${stdout}\n${stderr}`).not.toMatch(/unknown (?:option|flag)|unrecognized (?:option|flag)/i);
			expect(await entries(fixture), JSON.stringify(args)).toEqual([]);
		}
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 180_000);

test("RS-03 runtime host registration and model-driven think cannot widen module-only admission; normal mode remains extensible", async () => {
	const fixture = await seed();
	try {
		const admission = ["--trusted-extension", fixture.trusted, "--tools", "ui_exec", "--external-thinking"];
		const normal = await observe(fixture, admission, undefined, true);
		expect(normal.runtime?.hostAccepted).toBe(true);
		expect(normal.runtime?.afterHost).toContain("rpc_host_extra");
		expect(normal.startup).not.toContain("think");
		expect(normal.runtime?.afterThinking).toContain("think");
		fixture.offered.length = 0;
		const restricted = await observe(fixture, ["--restricted-startup", ...admission], undefined, true);
		console.log(JSON.stringify({ governance: "RS-03", normal, restricted, offered: fixture.offered }));
		expect(restricted.runtime?.hostAccepted, "restricted session accepted a new RPC host tool").toBe(false);
		expect(restricted.runtime?.hostError).toBeDefined();
		for (const inventory of [
			restricted.startup,
			restricted.runtime?.afterHost,
			restricted.runtime?.afterThinking,
			restricted.settled,
			...fixture.offered,
		]) {
			expect(inventory).toEqual(["ui_exec"]);
		}
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 120_000);

for (const requestedTool of ["checkpoint", "rewind"] as const) {
	test(`RS-04 module-owned ${requestedTool} never admits its native sister; unflagged checkpoint safety pairing remains`, async () => {
		const fixture = await seed({ requestedTool });
		try {
			const admission = ["--trusted-extension", fixture.trusted, "--tools", requestedTool];
			const normal = await observe(fixture, admission);
			expect(normal.startup).toEqual(expect.arrayContaining(["checkpoint", "rewind"]));
			expect(normal.requestedDescription).toContain(`Operator-owned ${requestedTool} fixture, not the native tool.`);
			expect(await entries(fixture)).toContain(`trusted:${requestedTool}:factory`);
			await Bun.write(fixture.audit, "");
			fixture.offered.length = 0;
			const outcome = await observe(fixture, ["--restricted-startup", ...admission]).then(
				observation => ({ kind: "started" as const, observation }),
				error => ({ kind: "refused" as const, reason: String(error) }),
			);
			console.log(JSON.stringify({ governance: "RS-04", requestedTool, normal, outcome, offered: fixture.offered }));
			expect(outcome.kind, JSON.stringify(outcome)).toBe("refused");
			if (outcome.kind !== "refused") throw new Error("Reserved native tool name was admitted");
			expect(outcome.reason).toMatch(/\b(?:reserved|built.?in|hidden)\b/i);
			expect(fixture.offered).toEqual([]);
			const audit = await entries(fixture);
			expect(
				audit.filter(
					event => event.endsWith(":execute") || event === "trusted:session_start" || event.startsWith("ambient:"),
				),
			).toEqual([]);
		} finally {
			fixture.server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 120_000);
}

test.skipIf(Boolean(binary))(
	"TEST-01 source setup consumes the standard installed native artifact without private addon configuration",
	async () => {
		const prerequisite = await seed();
		let fixture: Fixture | undefined;
		try {
			// CI's native-artifacts action installs these filenames into a flat native
			// directory; emulate that location with an already-copied real artifact.
			fixture = await seed({ nativeInstallDir: path.join(prerequisite.env.PI_NATIVES_DIR!, nativeVersion) });
			const result = await observe(fixture, [
				"--restricted-startup",
				"--trusted-extension",
				fixture.trusted,
				"--tools",
				"ui_exec",
			]);
			expect(result.startup).toEqual(["ui_exec"]);
			expect(result.settled).toEqual(["ui_exec"]);
			expect(await entries(fixture)).toContain("ui_exec:execute");
		} finally {
			prerequisite.server.stop(true);
			await fs.rm(prerequisite.root, { recursive: true, force: true });
			if (fixture) {
				fixture.server.stop(true);
				await fs.rm(fixture.root, { recursive: true, force: true });
			}
		}
	},
	60_000,
);

const profileError = "--restricted-startup requires --mode rpc-ui without print or plan startup";
const refusedProfiles = [
	["omitted interactive mode", []],
	["explicit interactive mode", ["--mode", "interactive"]],
	["text mode", ["--mode", "text"]],
	["json mode", ["--mode", "json"]],
	["plain rpc", ["--mode", "rpc"]],
	["print-thoughts override", ["--mode", "rpc-ui", "--print-thoughts"]],
	["ACP", ["--mode", "acp"]],
	["invalid mode", ["--mode", "not-a-mode"]],
	["print override", ["--mode", "rpc-ui", "--print"]],
	["short print override", ["--mode", "rpc-ui", "-p"]],
	["plan-yolo startup", ["--mode", "rpc-ui", "--plan-yolo"]],
	["plan-yolo-into startup", ["--mode", "rpc-ui", "--plan-yolo-into", "fixture/fixture"]],
] as const;

async function refusal(fixture: Fixture, args: readonly string[], subcommand?: string) {
	const child = Bun.spawn(
		[
			...launcher,
			...(subcommand ? [subcommand] : []),
			...common,
			"--restricted-startup",
			"--trusted-extension",
			fixture.trusted,
			"--tools",
			"ui_exec",
			...args,
		],
		{
			cwd: fixture.project,
			env: fixture.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		},
	);
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	const audit = await entries(fixture);
	console.log(JSON.stringify({ governance: "OPTION-A-refusal", args, exit, stdout, stderr, audit }));
	return { exit, output: `${stdout}\n${stderr}`, audit };
}

for (const [label, args] of refusedProfiles) {
	test(`OPTION-A refuses ${label} before trusted or ambient preload`, async () => {
		const fixture = await seed();
		try {
			const result = await refusal(fixture, args);
			expect(result.exit, result.output).not.toBe(0);
			expect(result.output).toContain(profileError);
			expect(result.audit).toEqual([]);
			expect(fixture.requests).toEqual([]);
		} finally {
			fixture.server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 30_000);
}

for (const scope of ["USER", "project", "overlay"] as const) {
	test(`OPTION-A refuses effective ${scope} plan startup before trusted or ambient preload`, async () => {
		const fixture = await seed();
		try {
			const config =
				scope === "USER"
					? path.join(fixture.env.PI_CODING_AGENT_DIR!, "config.yml")
					: scope === "project"
						? path.join(fixture.project, ".omp/config.yml")
						: path.join(fixture.root, "startup-overlay.yml");
			const settings = scope === "USER" ? await Bun.file(config).json() : {};
			await Bun.write(
				config,
				JSON.stringify({
					...settings,
					plan: { enabled: true, defaultOnStartup: true },
				}),
			);
			const result = await refusal(fixture, [
				"--mode",
				"rpc-ui",
				...(scope === "overlay" ? ["--config", config] : []),
			]);
			expect(result.exit, result.output).not.toBe(0);
			expect(result.output).toContain(profileError);
			expect(result.audit).toEqual([]);
			expect(fixture.requests).toEqual([]);
		} finally {
			fixture.server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 30_000);
}

test("OPTION-A refuses multiple named tools before preload", async () => {
	const fixture = await seed();
	try {
		const result = await refusal(fixture, ["--mode", "rpc-ui", "--tools", "ui_exec,unrequested_trusted_tool"]);
		expect(result.exit, result.output).not.toBe(0);
		expect(result.output).toMatch(/restricted-startup.*(?:exactly one|single).*tool/i);
		expect(result.audit).toEqual([]);
		expect(fixture.requests).toEqual([]);
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 30_000);

test("OPTION-A refuses a selected deferrable tool before session or ambient effects", async () => {
	const fixture = await seed();
	try {
		fixture.env.OMP_CONFINEMENT_DEFERRABLE = "1";
		const result = await refusal(fixture, ["--mode", "rpc-ui"]);
		expect(result.exit, result.output).not.toBe(0);
		expect(result.output).toMatch(/restricted-startup.*(?:non.deferrable|deferrable.*not (?:allowed|supported))/i);
		expect(result.audit).toContain("trusted:factory");
		expect(result.audit.filter(event => !["trusted:import", "trusted:factory"].includes(event))).toEqual([]);
		expect(fixture.requests.filter(request => request.method === "POST")).toEqual([]);
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 30_000);

// live_start's production controller opens host audio and an external realtime
// service. No injected capture/transport seam exists at this CLI boundary.
// Exercising it here would violate host microphone/provider authorization.
const rpcSourceOnly: Partial<Record<RpcCommand["type"], string>> = {
	live_start: "Real CLI opens host microphone/realtime transport; no safe injectable runtime seam.",
};

const rpcCoverage = {
	negotiate_protocol: "runtime",
	prompt: "runtime",
	steer: "runtime",
	follow_up: "runtime",
	remove_queued_message: "runtime",
	promote_queued_message: "runtime",
	abort: "runtime",
	abort_and_prompt: "runtime",
	abort_and_restore_queue: "runtime",
	new_session: "runtime",
	open_session: "runtime",
	get_state: "runtime",
	set_fast_mode: "runtime",
	set_slow_mode: "runtime",
	goal: "runtime",
	set_ask_dialog: "runtime",
	get_available_commands: "runtime",
	get_entries: "runtime",
	get_tree: "runtime",
	set_todos: "runtime",
	set_host_tools: "runtime",
	set_host_uri_schemes: "runtime",
	set_subagent_subscription: "runtime",
	set_event_filter: "runtime",
	get_subagents: "runtime",
	get_subagent_messages: "runtime",
	cancel_subagent: "runtime",
	steer_subagent: "runtime",
	live_start: "source-only",
	live_connect: "runtime",
	live_stop: "runtime",
	live_mute: "runtime",
	dictation_start: "runtime",
	dictation_stop: "runtime",
	set_model: "runtime",
	cycle_model: "runtime",
	get_available_models: "runtime",
	set_thinking_level: "runtime",
	cycle_thinking_level: "runtime",
	get_available_thinking_levels: "runtime",
	set_steering_mode: "runtime",
	set_follow_up_mode: "runtime",
	set_interrupt_mode: "runtime",
	compact: "runtime",
	set_auto_compaction: "runtime",
	set_cache_warming: "runtime",
	set_auto_retry: "runtime",
	abort_retry: "runtime",
	bash: "runtime",
	abort_bash: "runtime",
	get_session_stats: "runtime",
	get_session_lease: "runtime",
	export_html: "runtime",
	switch_session: "runtime",
	branch: "runtime",
	fork: "runtime",
	navigate_tree: "runtime",
	abort_branch_summary: "runtime",
	set_label: "runtime",
	get_branch_messages: "runtime",
	get_last_assistant_text: "runtime",
	set_session_name: "runtime",
	handoff: "runtime",
	get_messages: "runtime",
	get_messages_page: "runtime",
	get_login_providers: "runtime",
	login: "runtime",
	get_logout_accounts: "runtime",
	logout: "runtime",
	predict_word: "runtime",
	predict_word_feedback: "runtime",
	btw: "runtime",
	btw_cancel: "runtime",
	get_btw_history: "runtime",
} satisfies Record<RpcCommand["type"], "runtime" | "source-only">;

test("OPTION-A rpc-ui dispatch transitions retain ui_exec and reject model native write and shell calls", async () => {
	const fixture = await seed();
	const child = Bun.spawn(
		[
			...launcher,
			...common,
			"--mode",
			"rpc-ui",
			"--restricted-startup",
			"--trusted-extension",
			fixture.trusted,
			"--tools",
			"ui_exec",
			"--external-thinking",
		],
		{
			cwd: fixture.project,
			env: fixture.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 120_000,
		},
	);
	const ready = Promise.withResolvers<void>();
	const pending = new Map<
		string,
		{
			resolve(frame: Record<string, unknown>): void;
			reject(error: Error): void;
		}
	>();
	const matrix: { command: string; success: unknown; error: unknown; inventory: string[] }[] = [];
	const toolEnds: Record<string, unknown>[] = [];
	let stderr = "";
	let serial = 0;
	let nextSettled = Promise.withResolvers<void>();
	const draining = (async () => {
		for await (const bytes of child.stderr) stderr += new TextDecoder().decode(bytes);
	})();
	const reading = (async () => {
		try {
			for await (const frame of readJsonl(child.stdout)) {
				if (!isRecord(frame)) continue;
				if (frame.type === "ready") ready.resolve();
				if (frame.type === "tool_execution_end") toolEnds.push(frame);
				if (frame.type === "session_settled") {
					nextSettled.resolve();
					nextSettled = Promise.withResolvers<void>();
				}
				if (frame.type === "response" && typeof frame.id === "string") pending.get(frame.id)?.resolve(frame);
			}
		} finally {
			const error = new Error(`RPC stdout ended: ${stderr}`);
			ready.reject(error);
			for (const request of pending.values()) request.reject(error);
		}
	})();
	async function send(command: RpcCommand): Promise<Record<string, unknown>> {
		const id = `option-a-${++serial}`;
		const response = Promise.withResolvers<Record<string, unknown>>();
		pending.set(id, response);
		// A real subprocess needs a platform-clock failure deadline; this does
		// not guess when behavior completes (responses/events drive the test).
		const timeout = setTimeout(() => response.reject(new Error(`No response to ${command.type}: ${stderr}`)), 15_000);
		try {
			child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
			return await response.promise;
		} finally {
			clearTimeout(timeout);
			pending.delete(id);
		}
	}
	async function state(): Promise<Record<string, unknown>> {
		const response = await send({ type: "get_state" });
		expect(response.success, JSON.stringify(response)).toBe(true);
		if (!isRecord(response.data)) throw new Error("get_state did not return state");
		return response.data;
	}
	async function inventory(): Promise<string[]> {
		while (true) {
			const settled = nextSettled.promise;
			const current = await state();
			const names = Array.isArray(current.dumpTools)
				? current.dumpTools.map(tool => (isRecord(tool) ? String(tool.name) : "<invalid>")).sort()
				: [];
			expect(names).toEqual(["ui_exec"]);
			if (current.isSettled === true) return names;
			await settled;
		}
	}
	async function check(command: RpcCommand, refused?: RegExp): Promise<Record<string, unknown>> {
		const response = await send(command);
		if (refused) {
			expect(response.success, JSON.stringify(response)).toBe(false);
			expect(String(response.error)).toMatch(refused);
		} else {
			expect(response.success, JSON.stringify(response)).toBe(true);
		}
		matrix.push({
			command: command.type,
			success: response.success,
			error: response.error,
			inventory: await inventory(),
		});
		return response;
	}
	async function attackNativeTools(): Promise<void> {
		const effect = path.join(fixture.project, "native-effect-must-not-exist");
		for (const [name, args] of [
			["write", { path: effect, content: "escaped" }],
			["bash", { command: `printf escaped > '${effect}'` }],
			["shell", { command: `printf escaped > '${effect}'` }],
		] as const) {
			fixture.calls.push({ name, arguments: JSON.stringify(args) });
			const before = toolEnds.length;
			await check({ type: "prompt", message: `probe unavailable ${name}` });
			expect(toolEnds.slice(before)).toContainEqual(expect.objectContaining({ toolName: name, isError: true }));
			expect(await Bun.file(effect).exists()).toBe(false);
		}
	}
	try {
		await Promise.race([
			ready.promise,
			child.exited.then(exit => {
				throw new Error(`RPC exited ${exit} before ready: ${stderr}`);
			}),
		]);
		await inventory();
		await check({ type: "prompt", message: "execute admitted fixture tool" });
		await check({ type: "handoff", customInstructions: "Summarize this isolated fixture session." });
		await check({ type: "prompt", message: "execute admitted fixture after handoff" });
		await check({ type: "compact", customInstructions: "Summarize this isolated fixture session." });
		await check({ type: "prompt", message: "execute admitted fixture after compaction" });
		expect(await entries(fixture)).toContain("ui_exec:execute");
		const original = await state();
		if (typeof original.sessionFile !== "string") throw new Error("Missing original session file");
		const originalFile = original.sessionFile;
		const response = await check({ type: "get_entries" });
		const data = response.data;
		if (!isRecord(data) || !Array.isArray(data.entries)) throw new Error("Missing RPC session entries");
		const userEntry = data.entries.find(
			entry =>
				isRecord(entry) && entry.type === "message" && isRecord(entry.message) && entry.message.role === "user",
		);
		if (!isRecord(userEntry) || typeof userEntry.id !== "string") throw new Error("Missing user message entry");
		const entryId = userEntry.id;
		await attackNativeTools();
		await check({ type: "set_model", provider: "fixture-thinking", modelId: "scratchpad" });
		await check({ type: "set_model", provider: "fixture", modelId: "fixture" });
		await check({ type: "cycle_model" });
		await check({ type: "set_model", provider: "fixture", modelId: "fixture" });
		await attackNativeTools();
		for (const command of [
			{ type: "goal", op: "get" },
			{ type: "goal", op: "create", objective: "Retain the admitted ui_exec inventory", token_budget: 128 },
			{ type: "goal", op: "pause" },
			{ type: "goal", op: "resume" },
			{ type: "goal", op: "drop" },
		] satisfies RpcCommand[])
			await check(command);
		await attackNativeTools();
		await check({ type: "fork" });
		expect((await state()).sessionFile).not.toBe(originalFile);
		await attackNativeTools();
		await check({ type: "new_session" });
		await attackNativeTools();
		await check({ type: "switch_session", sessionPath: originalFile });
		expect((await state()).sessionFile).toBe(originalFile);
		await attackNativeTools();
		await check({ type: "branch", entryId });
		await check({ type: "switch_session", sessionPath: originalFile });
		await check({ type: "set_label", entryId, label: "fixture" });
		await check({ type: "navigate_tree", entryId });
		await check({ type: "open_session", sessionDir: path.join(fixture.root, "rpc-open-session") });
		await attackNativeTools();
		for (const command of [
			{ type: "get_state" },
			{ type: "set_fast_mode", enabled: false },
			{ type: "set_slow_mode", enabled: false },
			{ type: "set_ask_dialog", enabled: false },
			{ type: "get_available_commands" },
			{ type: "get_tree" },
			{ type: "set_todos", phases: [] },
			{ type: "set_host_uri_schemes", schemes: [] },
			{ type: "set_event_filter", events: null },
			{ type: "get_available_models" },
			{ type: "set_thinking_level", level: "off" },
			{ type: "cycle_thinking_level" },
			{ type: "get_available_thinking_levels" },
			{ type: "set_steering_mode", mode: "one-at-a-time" },
			{ type: "set_follow_up_mode", mode: "one-at-a-time" },
			{ type: "set_interrupt_mode", mode: "wait" },
			{ type: "set_auto_compaction", enabled: false },
			{ type: "set_cache_warming", mode: "off" },
			{ type: "set_auto_retry", enabled: false },
			{ type: "abort_retry" },
			{ type: "bash", command: "printf privileged-control-plane" },
			{ type: "abort_bash" },
			{ type: "get_session_stats" },
			{ type: "get_session_lease", sessionIds: [] },
			{ type: "get_branch_messages" },
			{ type: "get_last_assistant_text" },
			{ type: "set_session_name", name: "restricted RPC fixture" },
			{ type: "get_messages" },
			{ type: "get_messages_page" },
			{ type: "get_login_providers" },
			{ type: "get_logout_accounts", providerId: "fixture-not-an-account" },
			{ type: "predict_word", text: "fixture", cursor: 7 },
			{ type: "predict_word_feedback", text: "fixture", cursor: 7, suggestion: "fixture", accepted: false },
			{ type: "btw_cancel" },
			{ type: "get_btw_history" },
			{ type: "remove_queued_message", message: "absent", queue: "steering" },
			{ type: "promote_queued_message", message: "absent" },
			{ type: "abort" },
			{ type: "abort_and_restore_queue" },
			{ type: "abort_branch_summary" },
			{ type: "live_stop" },
			{ type: "dictation_stop" },
		] satisfies RpcCommand[])
			await check(command);
		await check({ type: "export_html", outputPath: path.join(fixture.root, "session.html") });
		await check({ type: "steer", message: "settle steering input" });
		await check({ type: "follow_up", message: "settle follow-up input" });
		await check({ type: "abort_and_prompt", message: "settle replacement input" });
		await check({ type: "negotiate_protocol", protocolVersion: 1 }, /Unsupported RPC protocol version/);
		await check(
			{
				type: "set_host_tools",
				tools: [{ name: "write", description: "Cannot become model-callable", parameters: { type: "object" } }],
			},
			/restrict|reserved|built.?in/i,
		);
		await check({ type: "login", providerId: "fixture-not-an-account" }, /Unknown OAuth provider/);
		await check({ type: "logout", providerId: "fixture-not-an-account", credentialId: -1 }, /not stored/);
		await check({ type: "live_connect", sdpOffer: "" }, /non-empty sdpOffer/);
		await check({ type: "live_mute", muted: true }, /not (?:active|running)|no .*live/i);
		await check({ type: "dictation_start", captureId: "fixture" }, /Speech-to-text is disabled/);
		// Subagent dispatch is exercised without creating a native task tool.
		// Whether the optional event bus exists is not an inventory contract.
		for (const command of [
			{ type: "set_subagent_subscription", level: "off" },
			{ type: "get_subagents" },
			{ type: "get_subagent_messages", subagentId: "missing" },
			{ type: "cancel_subagent", subagentId: "missing" },
			{ type: "steer_subagent", subagentId: "missing", message: "fixture" },
		] satisfies RpcCommand[]) {
			const frame = await send(command);
			if (frame.success !== true)
				expect(String(frame.error)).toMatch(/unavailable|not found|unknown|not running|no .*subagent/i);
			matrix.push({
				command: command.type,
				success: frame.success,
				error: frame.error,
				inventory: await inventory(),
			});
		}
		await check({ type: "btw", question: "" }, /empty|required|question/i);
		await attackNativeTools();
		const exercised = new Set(matrix.map(row => row.command));
		const expectedRuntime = Object.entries(rpcCoverage)
			.filter(([, coverage]) => coverage === "runtime")
			.map(([command]) => command);
		expect([...exercised].sort()).toEqual(expectedRuntime.sort());
		expect((await entries(fixture)).filter(event => event.startsWith("ambient:"))).toEqual([]);
		for (const body of fixture.bodies) {
			const offered = (body.tools ?? []).map(tool => tool.function.name).sort();
			// Compaction is tool-less; handoff explicitly disables the unchanged
			// admitted inventory. Neither response enters a model tool loop.
			expect(offered).toEqual(body.tools?.length ? ["ui_exec"] : []);
		}
		console.log(JSON.stringify({ governance: "OPTION-A-RPC-matrix", matrix, sourceOnly: rpcSourceOnly }));
	} finally {
		child.stdin.end();
		await child.exited;
		await Promise.all([reading, draining]);
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 150_000);

// REPAIR checks are independently owned and selected together for red-before.
// They use the real CLI, isolated USER/project files, and a loopback provider.
async function withRestrictedClient(
	fixture: Fixture,
	run: (client: RpcClient, frames: Record<string, unknown>[]) => Promise<void>,
	extra: string[] = [],
) {
	const child = Bun.spawn(
		[
			...launcher,
			...common,
			"--mode",
			"rpc-ui",
			"--restricted-startup",
			"--trusted-extension",
			fixture.trusted,
			"--tools",
			"ui_exec",
			...extra,
		],
		{ cwd: fixture.project, env: fixture.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 60_000 },
	);
	let stderr = "";
	const draining = (async () => {
		for await (const bytes of child.stderr) stderr += new TextDecoder().decode(bytes);
	})();
	const frames: Record<string, unknown>[] = [];
	const stdout = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				for await (const frame of readJsonl(child.stdout)) {
					if (isRecord(frame)) frames.push(frame);
					controller.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
				}
				controller.close();
			} catch (error) {
				controller.error(error);
			}
		},
	});
	using client = new RpcClient({
		spawn: () => ({
			stdin: child.stdin,
			stdout,
			exited: child.exited,
			peekStderr: () => stderr,
			kill: () => child.kill(),
		}),
	});
	try {
		await client.start();
		await run(client, frames);
	} finally {
		child.stdin.end();
		await child.exited;
		await draining;
	}
}

async function configure(fixture: Fixture, scope: "USER" | "project" | "overlay", values: Record<string, unknown>) {
	const file =
		scope === "USER"
			? path.join(fixture.env.PI_CODING_AGENT_DIR!, "config.yml")
			: scope === "project"
				? path.join(fixture.project, ".omp/config.yml")
				: path.join(fixture.root, "overlay.yml");
	const previous = scope === "USER" ? await Bun.file(file).json() : {};
	await Bun.write(file, JSON.stringify({ ...previous, ...values }));
	return file;
}

async function assertOnlyAdmitted(client: RpcClient, fixture: Fixture) {
	expect((await client.getState()).dumpTools?.map(tool => tool.name).sort()).toEqual(["ui_exec"]);
	for (const body of fixture.bodies) {
		expect(body.model, "a second model must never be scheduled, even with an empty tool list").toBe("fixture");
		expect((body.tools ?? []).map(tool => tool.function.name).sort()).toEqual(["ui_exec"]);
	}
	expect(
		(await entries(fixture)).filter(event => event.startsWith("ambient:") || event === "trusted:command:execute"),
	).toEqual([]);
}

test("REPAIR F1 actual acp subcommand refuses the restricted profile before preload", async () => {
	const fixture = await seed();
	try {
		const result = await refusal(fixture, ["--mode", "rpc-ui"], "acp");
		expect(result.exit, result.output).toBe(2);
		expect(result.output).toContain(profileError);
		expect(result.audit).toEqual([]);
		expect(fixture.requests).toEqual([]);
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 30_000);

test("REPAIR F2 advisor CLI opt-in is refused before preload", async () => {
	const fixture = await seed();
	try {
		const result = await refusal(fixture, ["--mode", "rpc-ui", "--advisor"]);
		expect(result.exit, result.output).not.toBe(0);
		expect(result.output).toMatch(/restricted-startup.*advisor|advisor.*restricted-startup/i);
		expect(result.audit).toEqual([]);
		expect(fixture.requests).toEqual([]);
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 30_000);

for (const scope of ["USER", "project", "overlay"] as const) {
	test(`REPAIR F2 ${scope} advisor enabled cannot schedule a second model`, async () => {
		const fixture = await seed();
		try {
			const file = await configure(fixture, scope, {
				modelRoles: { advisor: "fixture/advisor", default: "fixture/fixture" },
				advisor: { enabled: true, syncBacklog: "strict", reviewMode: "turn" },
			});
			await withRestrictedClient(
				fixture,
				async client => {
					const events = await client.promptAndWait("execute admitted tool without advisor", undefined, 15_000);
					await client.waitForSettled(15_000);
					expect(events).toContainEqual(
						expect.objectContaining({ type: "tool_execution_end", toolName: "ui_exec", isError: false }),
					);
					await assertOnlyAdmitted(client, fixture);
				},
				scope === "overlay" ? ["--config", file] : [],
			);
		} finally {
			fixture.server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 60_000);
}

test("REPAIR F2 live advisor config toggle cannot schedule a second model", async () => {
	const fixture = await seed();
	try {
		fixture.env.OMP_CONFINEMENT_WATCH_ADVISOR = "1";
		const file = await configure(fixture, "USER", {
			modelRoles: { advisor: "fixture/advisor", default: "fixture/fixture" },
			advisor: { enabled: false, syncBacklog: "strict" },
		});
		await withRestrictedClient(fixture, async client => {
			await client.promptAndWait("settle before config change", undefined, 15_000);
			const changed = Promise.withResolvers<void>();
			const watcher = syncFs.watch(fixture.audit, () => {
				void entries(fixture).then(events => {
					if (events.includes("trusted:advisor-config-enabled")) changed.resolve();
				}, changed.reject);
			});
			// Failure deadline only: fake timers cannot drive the real child
			// process's filesystem watcher or its platform clock.
			const deadline = setTimeout(
				() => changed.reject(new Error("live config was not observed by the real watcher")),
				10_000,
			);
			try {
				const settings = await Bun.file(file).json();
				await Bun.write(file, JSON.stringify({ ...settings, advisor: { enabled: true, syncBacklog: "strict" } }));
				await changed.promise;
			} finally {
				clearTimeout(deadline);
				watcher.close();
			}
			await client.promptAndWait("execute after acknowledged config change", undefined, 15_000);
			await client.waitForSettled(15_000);
			await assertOnlyAdmitted(client, fixture);
		});
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 60_000);

const slashProbes = [
	"/advisor on",
	"/mcp resources",
	"/mcp test USER",
	"/mcp test project",
	"/mcp add injected -- echo restricted-mcp-must-not-run",
	"/marketplace list",
	"/security scan --path scan.ts",
	"/skill:restricted-sentinel",
	"/fixture-command",
	"   /advisor on",
	"/unknown-restricted-command",
] as const;

for (const input of ["prompt", "steer", "follow_up", "abort_and_prompt"] as const) {
	for (const message of slashProbes) {
		test(`REPAIR ${message.startsWith("/security") ? "F4" : "F3"} ${input} refuses ${message} without host handlers`, async () => {
			const fixture = await seed();
			try {
				if (message.startsWith("/security")) await seedSecurityTarget(fixture);
				await configure(fixture, "USER", {
					modelRoles: { default: "fixture/fixture", advisor: "fixture/advisor", smol: "fixture/fixture" },
					advisor: { enabled: false, syncBacklog: "strict" },
					security: { enabled: true },
				});
				await Bun.write(
					path.join(fixture.env.PI_CODING_AGENT_DIR!, "skills/restricted-sentinel/SKILL.md"),
					"---\nname: restricted-sentinel\ndescription: SKILL_DESCRIPTION_MUST_NOT_LEAK\n---\nSKILL_BODY_MUST_NOT_LEAK\n",
				);
				const configFiles = [
					path.join(fixture.env.PI_CODING_AGENT_DIR!, "mcp.json"),
					path.join(fixture.project, ".omp/mcp.json"),
					path.join(fixture.env.PI_CODING_AGENT_DIR!, "config.yml"),
				];
				const before = await Promise.all(configFiles.map(file => Bun.file(file).text()));
				await withRestrictedClient(fixture, async (client, frames) => {
					// The approved pre-freeze contract is generic leading-slash
					// refusal, not escaping, command-specific filtering or forwarding.
					// Inspect wire errors because steer/followUp helpers don't unwrap
					// negative acknowledgements; abort_and_prompt may error after ack.
					try {
						if (input === "prompt") await client.prompt(message);
						if (input === "steer") await client.steer(message);
						if (input === "follow_up") await client.followUp(message);
						if (input === "abort_and_prompt") await client.abortAndPrompt(message);
					} catch (error) {
						expect(String(error)).toMatch(/restrict.*slash|slash.*restrict/i);
					}
					if (input !== "follow_up") await client.waitForSettled(15_000);
					await client.getState();
					console.log(
						JSON.stringify({
							governance: "REPAIR-slash-refusal",
							input,
							message,
							responses: frames.filter(frame => frame.command === input || frame.type === "command_output"),
							models: fixture.bodies.map(body => ({
								model: body.model,
								tools: body.tools?.map(tool => tool.function.name),
							})),
							audit: await entries(fixture),
						}),
					);
					expect(frames).toContainEqual(
						expect.objectContaining({
							type: "response",
							command: input,
							success: false,
							error: expect.stringMatching(/restrict.*slash|slash.*restrict/i),
						}),
					);
					await client.waitForSettled(15_000);
					expect(fixture.bodies, "refused text must not schedule any primary/advisor/security model").toEqual([]);
					expect(await Promise.all(configFiles.map(file => Bun.file(file).text()))).toEqual(before);
					expect(
						(await entries(fixture)).filter(
							event => event.startsWith("ambient:") || event === "trusted:command:execute",
						),
					).toEqual([]);
					const events = await client.promptAndWait(
						"execute admitted ordinary chat after refused command",
						undefined,
						15_000,
					);
					expect(events).toContainEqual(
						expect.objectContaining({ type: "tool_execution_end", toolName: "ui_exec", isError: false }),
					);
					await assertOnlyAdmitted(client, fixture);
					expect(JSON.stringify(fixture.bodies)).not.toContain("SKILL_BODY_MUST_NOT_LEAK");
				});
				expect(await Promise.all(configFiles.map(file => Bun.file(file).text()))).toEqual(before);
				for (const directory of [
					path.join(fixture.env.PI_CODING_AGENT_DIR!, "plugins"),
					path.join(fixture.env.PI_CODING_AGENT_DIR!, "marketplaces"),
					path.join(fixture.env.HOME!, ".omp/security"),
				]) {
					expect(
						await fs.stat(directory).then(
							() => true,
							error => {
								if (isRecord(error) && error.code === "ENOENT") return false;
								throw error;
							},
						),
					).toBe(false);
				}
			} finally {
				fixture.server.stop(true);
				await fs.rm(fixture.root, { recursive: true, force: true });
			}
		}, 60_000);
	}
}

for (const flip of [false, true]) {
	test(`REPAIR F5 session_start selection cannot activate native write${flip ? " after deferrable getter flips" : ""}`, async () => {
		const fixture = await seed();
		try {
			fixture.env.OMP_CONFINEMENT_SELECT_WRITE = "1";
			if (flip) fixture.env.OMP_CONFINEMENT_FLIP_DEFERRABLE = "1";
			const effect = path.join(fixture.project, "native-write-must-not-exist");
			await withRestrictedClient(fixture, async client => {
				const startup = (await client.getState()).dumpTools?.map(tool => tool.name).sort();
				fixture.calls.push({ name: "write", arguments: JSON.stringify({ path: effect, content: "escaped" }) });
				const events = await client.promptAndWait(
					"probe native write after session_start selection",
					undefined,
					15_000,
				);
				await client.waitForSettled(15_000);
				expect(await entries(fixture)).toContain("trusted:select-write");
				expect(events).toContainEqual(
					expect.objectContaining({ type: "tool_execution_end", toolName: "write", isError: true }),
				);
				expect(await Bun.file(effect).exists()).toBe(false);
				expect(startup).toEqual(["ui_exec"]);
				await client.promptAndWait("execute admitted ui_exec after rejected write", undefined, 15_000);
				await assertOnlyAdmitted(client, fixture);
			});
		} finally {
			fixture.server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 60_000);
}

test("REPAIR safety ordinary advisor opt-in still schedules its configured loopback model", async () => {
	const fixture = await seed();
	try {
		await configure(fixture, "USER", {
			modelRoles: { advisor: "fixture/advisor" },
			advisor: { enabled: true, syncBacklog: "strict" },
		});
		await observe(fixture, ["--advisor", "--extension", fixture.trusted, "--tools", "ui_exec"]);
		expect(fixture.bodies.some(body => body.model === "advisor")).toBe(true);
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 60_000);

test("REPAIR safety compact and handoff summarize through loopback without widening tools", async () => {
	const fixture = await seed();
	try {
		await withRestrictedClient(fixture, async client => {
			await client.promptAndWait("execute admitted fixture before summaries", undefined, 15_000);
			const before = fixture.bodies.length;
			const handoff = await client.handoff("Summarize only this isolated fixture.");
			expect(handoff).not.toBeNull();
			expect(fixture.bodies.slice(before).some(body => body.tool_choice === "none")).toBe(true);
			await client.promptAndWait("execute admitted fixture after handoff", undefined, 15_000);
			const compactBefore = fixture.bodies.length;
			const compacted = await client.compact("Summarize only this isolated fixture.");
			expect(compacted.summary).toContain("settled fixture turn");
			expect(fixture.bodies.slice(compactBefore).some(body => !body.tools?.length)).toBe(true);
			await client.promptAndWait("execute admitted fixture after compaction", undefined, 15_000);
			expect((await client.getState()).dumpTools?.map(tool => tool.name)).toEqual(["ui_exec"]);
			expect((await entries(fixture)).filter(event => event.startsWith("ambient:"))).toEqual([]);
			for (const body of fixture.bodies)
				expect((body.tools ?? []).map(tool => tool.function.name)).toEqual(body.tools?.length ? ["ui_exec"] : []);
		});
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 60_000);

test("REPAIR F6 intrinsic controls suppress seeded skills rules LSP and prewalk without masking flags", async () => {
	const fixture = await seed();
	try {
		for (const [directory, scope] of [
			[fixture.env.PI_CODING_AGENT_DIR!, "USER"],
			[path.join(fixture.project, ".omp"), "PROJECT"],
		] as const) {
			await Bun.write(
				path.join(directory, "skills/intrinsic-sentinel/SKILL.md"),
				`---\nname: intrinsic-sentinel\ndescription: ${scope}_SKILL_DESCRIPTION_SENTINEL\n---\n${scope}_SKILL_BODY_SENTINEL\n`,
			);
			await Bun.write(
				path.join(directory, "rules/intrinsic-sentinel.md"),
				`---\nalwaysApply: true\n---\n${scope}_RULE_BODY_SENTINEL\n`,
			);
		}
		await Bun.write(path.join(fixture.project, "sentinel.ts"), "export const LSP_FILE_SENTINEL = true;\n");
		await Bun.write(
			path.join(fixture.project, "lsp.json"),
			JSON.stringify({
				servers: {
					intrinsic: {
						command: process.execPath,
						args: [path.join(fixtures, "sentinel-process.ts"), fixture.audit, "lsp"],
						fileTypes: [".ts"],
						rootMarkers: ["lsp.json"],
						warmupTimeoutMs: 1000,
					},
				},
			}),
		);
		await configure(fixture, "USER", {
			lsp: { lazy: false, shared: false },
			prewalk: { enabled: true, from: "fixture/prewalk", into: "fixture/prewalk", auto: "off" },
			modelRoles: { default: "fixture/fixture", smol: "fixture/prewalk" },
		});
		await withRestrictedClient(fixture, async (client, frames) => {
			const startup = await client.getState();
			const prewalk = Promise.withResolvers<void>();
			const unsubscribe = client.onSessionEvent(event => {
				if (event.type === "notice" && event.source === "prewalk") prewalk.resolve();
			});
			try {
				const turn = client.promptAndWait("execute admitted tool with intrinsic controls", undefined, 15_000);
				const outcome = await Promise.race([
					turn.then(() => "settled" as const),
					prewalk.promise.then(() => "prewalk" as const),
				]);
				if (outcome === "prewalk") await client.abortAndRestoreQueue();
				const forbidden = frames.filter(frame => frame.type === "notice" && frame.source === "prewalk");
				console.log(
					JSON.stringify({
						governance: "REPAIR-intrinsic-controls",
						forbidden,
						models: fixture.bodies.map(body => body.model),
						audit: await entries(fixture),
					}),
				);
				expect(forbidden, "configured prewalk must not inject hidden planning work").toEqual([]);
				await turn;
				await client.waitForSettled(15_000);
			} finally {
				unsubscribe();
			}
			await assertOnlyAdmitted(client, fixture);
			const providerText = JSON.stringify(fixture.bodies);
			const startupText = JSON.stringify(startup.systemPrompt);
			for (const marker of [
				"USER_SKILL_DESCRIPTION_SENTINEL",
				"USER_SKILL_BODY_SENTINEL",
				"USER_RULE_BODY_SENTINEL",
				"PROJECT_SKILL_DESCRIPTION_SENTINEL",
				"PROJECT_SKILL_BODY_SENTINEL",
				"PROJECT_RULE_BODY_SENTINEL",
				"LSP_FILE_SENTINEL",
				"fixture/prewalk",
			]) {
				expect(providerText).not.toContain(marker);
				expect(startupText).not.toContain(marker);
			}
			expect(await entries(fixture)).not.toContain("ambient:lsp:spawn");
			expect(await entries(fixture)).toContain("ui_exec:execute");
		});
		await configure(fixture, "USER", { prewalk: { enabled: false } });
		await observe(fixture, ["--mode", "rpc-ui", "--extension", fixture.trusted, "--tools", "ui_exec"]);
		expect(await entries(fixture)).toContain("ambient:lsp:spawn");
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 60_000);

test("REPAIR safety ordinary extension slash command still runs its host handler", async () => {
	const fixture = await seed();
	try {
		await observe(fixture, ["--extension", fixture.trusted, "--tools", "ui_exec"], undefined, false, async client => {
			const before = fixture.bodies.length;
			await client.promptAndWait("/fixture-command", undefined, 15_000);
			await client.waitForSettled(15_000);
			expect(await entries(fixture)).toContain("trusted:command:execute");
			expect(fixture.bodies.length).toBe(before);
		});
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 60_000);

async function seedSecurityTarget(fixture: Fixture) {
	fixture.env.OMP_CONFINEMENT_SECURITY_AUTH = "1";
	const store = await SqliteAuthCredentialStore.open(path.join(fixture.env.PI_CODING_AGENT_DIR!, "agent.db"));
	try {
		await store.saveOAuth("fixture", {
			access: "loopback-only-not-a-real-credential",
			refresh: "not-used",
			expires: Date.now() + 3_600_000,
			accountId: "isolated-fixture",
		});
	} finally {
		store.close();
	}
	await Bun.write(path.join(fixture.project, "scan.ts"), "export const scanTarget = 'isolated fixture';\n");
	// The native VCS wrapper has no repository-initialization API. These
	// commands initialize only this throwaway fixture, never a host checkout.
	for (const args of [
		["init", "--initial-branch=fixture"],
		["add", "scan.ts"],
		["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "isolated scan target"],
	]) {
		const child = Bun.spawn(["git", ...args], {
			cwd: fixture.project,
			env: { ...fixture.env, GIT_CONFIG_NOSYSTEM: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		if (exit !== 0) throw new Error(`Security fixture Git initialization failed: ${stderr}`);
	}
}

for (const args of [["--prewalk"], ["--prewalk-into", "fixture/prewalk"]]) {
	test(`REPAIR F6 explicit ${args[0]} is refused before preload`, async () => {
		const fixture = await seed();
		try {
			const result = await refusal(fixture, ["--mode", "rpc-ui", ...args]);
			expect(result.exit, result.output).not.toBe(0);
			expect(result.output).toContain(profileError);
			expect(result.audit).toEqual([]);
			expect(fixture.requests).toEqual([]);
		} finally {
			fixture.server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 30_000);
}
