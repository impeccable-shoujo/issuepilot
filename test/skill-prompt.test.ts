import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

const skillsDir = fileURLToPath(new URL("../skill", import.meta.url));

describe("issue-assistant skill", () => {
	const { skills, diagnostics } = loadSkillsFromDir({ dir: skillsDir, source: "issuepilot" });

	it("loads without diagnostics and is discoverable by name", () => {
		expect(diagnostics).toEqual([]);
		const skill = skills.find((s) => s.name === "issue-assistant");
		expect(skill).toBeDefined();
		expect(skill?.description).toContain("issue");
		expect(skill?.disableModelInvocation).toBe(false);
	});

	it("keeps the prompt contract: interview, template, no-fabrication, confirm-then-submit, handoff", () => {
		const skill = skills.find((s) => s.name === "issue-assistant");
		const body = skill ? readFile(skill.filePath) : "";
		expect(body).toContain("Reproduction steps");
		expect(body).toContain("Expected behavior");
		expect(body).toContain("Actual behavior");
		expect(body).toContain("never fabricate");
		expect(body).toContain("confirm: true");
		expect(body).toContain("create_issue");
		expect(body).toContain("@issuepilot");
	});
});

function readFile(path: string): string {
	return readFileSync(path, "utf-8");
}
