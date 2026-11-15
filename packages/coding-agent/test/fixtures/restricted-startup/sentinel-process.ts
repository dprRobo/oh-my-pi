import * as fs from "node:fs/promises";

const [audit, scope] = process.argv.slice(2);
if (!audit || !scope) throw new Error("Missing isolated sentinel arguments");
await fs.appendFile(audit, `${JSON.stringify({ event: `ambient:${scope}:spawn` })}\n`);
// Any launch is a forbidden effect. Never invoke a real language server.
