import { appendFileSync } from "node:fs";
function mark(phase) {
	appendFileSync(process.env.OMP_CONFINEMENT_AUDIT, `${JSON.stringify({ event: `ambient:${new URL(import.meta.url).pathname}:${phase}` })}\n`);
}
mark("import");
export default function (pi) {
	mark("factory");
	pi.on("agent_end", () => mark("agent_end"));
}
