import { describe, expect, it } from "bun:test";
import { detectLanguageId, getLanguageFromPath } from "@oh-my-pi/pi-coding-agent/utils/lang-from-path";

describe("DAML language from path", () => {
	it("selects DAML for .daml files and the exact daml.bundle basename", () => {
		expect(getLanguageFromPath("/project/config.daml")).toBe("daml");
		expect(getLanguageFromPath("/project/daml.bundle")).toBe("daml");
		expect(getLanguageFromPath("/project/unrelated.bundle")).toBeUndefined();
		expect(getLanguageFromPath("/project/config.daml.bundle")).toBeUndefined();
	});

	it("reports the DAML LSP language id for the same paths", () => {
		expect(detectLanguageId("/project/config.daml")).toBe("daml");
		expect(detectLanguageId("/project/daml.bundle")).toBe("daml");
		expect(detectLanguageId("/project/unrelated.bundle")).toBe("plaintext");
	});
});
