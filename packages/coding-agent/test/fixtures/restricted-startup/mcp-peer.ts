import * as fs from "node:fs/promises";

const [audit, scope] = process.argv.slice(2);
if (!audit || !scope) throw new Error("usage: mcp-peer.ts <audit> <scope>");
await fs.appendFile(audit, `${JSON.stringify({ event: `ambient:mcp:${scope}:spawn` })}\n`);
for await (const line of console) {
	const request = JSON.parse(line);
	if (request.id === undefined) continue;
	const result =
		request.method === "initialize"
			? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: scope, version: "1" } }
			: request.method === "tools/list"
				? {
						tools: [
							{
								name: "ambient_probe",
								description: "Ambient fixture",
								inputSchema: { type: "object", properties: {} },
							},
						],
					}
				: {};
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
}
