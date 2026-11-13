import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const skillDescription = "FROZEN_SKILL_DESCRIPTION_FOR_STARTUP_TEST";
const foregroundPrompt = "FOREGROUND_REQUEST_FOR_STARTUP_TEST";

describe("CLI skill-description compression startup opt-out", () => {
	test.each([true, false])(
		"preserves catalog/read access; compression opt-out is %s",
		async disabled => {
			using tempDir = TempDir.createSync("@omp-skill-compression-startup-");
			const requests: Array<Record<string, unknown>> = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					const body = (await request.json()) as Record<string, unknown>;
					requests.push(body);
					const messages = body.messages as Array<{ content?: string | Array<{ text?: string }> }> | undefined;
					const content = JSON.stringify(messages ?? []);
					const text = content.includes(foregroundPrompt) ? "Foreground completed." : "Compressed description.";
					return new Response(
						`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
						{ headers: { "Content-Type": "text/event-stream" } },
					);
				},
			});
			let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
			try {
				const home = tempDir.join("home");
				const agentDir = path.join(home, ".omp", "agent");
				await fs.mkdir(path.join(agentDir, "skills", "frozen-skill"), { recursive: true });
				await Bun.write(
					path.join(agentDir, "skills", "frozen-skill", "SKILL.md"),
					`---\nname: frozen-skill\ndescription: ${skillDescription}\n---\n\n# Frozen skill\n`,
				);
				await Bun.write(
					path.join(agentDir, "models.yml"),
					JSON.stringify({
						providers: {
							gateway: {
								baseUrl: `${server.url.origin}/v1`,
								api: "openai-completions",
								auth: "none",
								models: [
									{
										id: "startup-test",
										name: "Startup Test",
										reasoning: false,
										input: ["text"],
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
										contextWindow: 32768,
										maxTokens: 1024,
									},
								],
							},
						},
					}),
				);
				const executable = process.env.OMP_TEST_BINARY;
				const command = executable ? [executable] : [process.execPath, cliEntry];
				proc = Bun.spawn(
					[
						...command,
						"--no-title",
						"--no-lsp",
						"--no-extensions",
						"--no-session",
						"--tools",
						"read",
						...(disabled ? ["--no-skill-description-compression"] : []),
						"--provider",
						"gateway",
						"--model",
						"startup-test",
						"-p",
						foregroundPrompt,
					],
					{
						cwd: tempDir.path(),
						env: {
							PATH: process.env.PATH,
							HOME: home,
							USERPROFILE: home,
							TMPDIR: process.env.TMPDIR,
							NO_COLOR: "1",
							...(process.env.OMP_TEST_NATIVE_DIR ? { PI_NATIVES_DIR: process.env.OMP_TEST_NATIVE_DIR } : {}),
						},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [exitCode, stdout, stderr] = await Promise.all([
					proc.exited,
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
				]);
				expect(exitCode, stderr).toBe(0);
				expect(stdout).toContain("Foreground completed.");
				const foregroundIndex = requests.findIndex(body =>
					JSON.stringify(body.messages).includes(foregroundPrompt),
				);
				expect(foregroundIndex).toBeGreaterThanOrEqual(0);
				const auxiliaryBeforeForeground = requests
					.slice(0, foregroundIndex)
					.filter(body => !JSON.stringify(body.messages).includes(foregroundPrompt) && !Array.isArray(body.tools));
				if (disabled) expect(auxiliaryBeforeForeground).toHaveLength(0);
				else {
					expect(auxiliaryBeforeForeground.length).toBeGreaterThan(0);
					expect(JSON.stringify(auxiliaryBeforeForeground[0]?.messages)).toContain(skillDescription);
				}
				expect(JSON.stringify(requests[foregroundIndex]?.messages)).toContain(skillDescription);
			} finally {
				if (proc && proc.exitCode === null) {
					proc.kill();
					await proc.exited;
				}
				server.stop(true);
			}
		},
		60_000,
	);
});
