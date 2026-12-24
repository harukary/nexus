import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { APP_SERVER_DEVELOPER_INSTRUCTIONS } from "../../src/server/developer-instructions.js";
import { runRealAppServerSkillProbe } from "../helpers/real-app-server-skill-probe.js";

interface SkillRoutingCase {
  id: string;
  userPrompt: string;
  expectedPrimarySkill: string;
  realProbeSafe?: boolean;
}

const fixturePath = path.resolve("tests/fixtures/skill-routing-cases.json");
const shouldRunRealE2E = process.env.REAL_CODEX_APP_SERVER_E2E === "1";
const runAll = process.env.REAL_SKILL_ROUTING_ALL === "1";
const requestedCase = process.env.REAL_SKILL_ROUTING_CASE_ID || "ops-local-health";
const realIt = shouldRunRealE2E ? it : it.skip;

function loadCases(): SkillRoutingCase[] {
  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as { cases: SkillRoutingCase[] };
  if (runAll) return fixture.cases.filter((entry) => entry.realProbeSafe === true);
  const selected = fixture.cases.find((entry) => entry.id === requestedCase);
  if (!selected) throw new Error(`missing fixture case: ${requestedCase}`);
  return [selected];
}

describe("real codex app-server skill routing", () => {
  for (const testCase of loadCases()) {
    realIt(
      `selects ${testCase.expectedPrimarySkill} for ${testCase.id}`,
      async () => {
        const result = await runRealAppServerSkillProbe({
          cwd: process.cwd(),
          prompt: testCase.userPrompt,
          developerInstructions: APP_SERVER_DEVELOPER_INSTRUCTIONS,
          maxCommandExecutions: 2,
          timeoutMs: 120000
        });

        expect(result.skillsList).toContain(testCase.expectedPrimarySkill);
        const readExpectedSkill = result.skillReadCommands.some((command) =>
          command.includes(`${testCase.expectedPrimarySkill}/SKILL.md`)
        );
        expect(
          readExpectedSkill,
          `routing probe result:
${JSON.stringify(result, null, 2)}`
        ).toBe(true);
      },
      180000
    );
  }
});
