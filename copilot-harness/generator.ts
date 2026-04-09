import { GENERATOR_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { COPILOT_MODEL, COPILOT_GENERATOR_MAX_TURNS } from "../shared/config.ts";
import { log } from "../shared/logger.ts";
import type { SprintContract, EvalResult } from "../shared/types.ts";
import { runAgent } from "./agent.ts";

export async function runGenerator(
  appDir: string,
  spec: string,
  contract: SprintContract,
  previousFeedback?: EvalResult[],
): Promise<{ response: string }> {
  const sprint = contract.sprintNumber;
  const attempt = previousFeedback?.length ? `retry ${previousFeedback.length}` : "initial";
  log("GENERATOR", `Sprint ${sprint} (${attempt}) - Building: ${contract.features.join(", ")}`);

  let prompt = `## Product Spec\n\n${spec}\n\n## Sprint Contract\n\n${JSON.stringify(contract, null, 2)}`;

  if (previousFeedback && previousFeedback.length > 0) {
    prompt += `\n\n## Attempt History (MUST ADDRESS ALL ISSUES)\n`;
    for (const [i, result] of previousFeedback.entries()) {
      const scores = Object.entries(result.scores).map(([k, v]) => `${k}: ${v}/10`).join(", ");
      prompt += `\n### Attempt ${i + 1} — FAILED\n**Summary:** ${result.overallSummary}\n**Scores:** ${scores}\n`;
      const failed = result.feedback.filter((f) => f.score < 7);
      if (failed.length > 0) {
        prompt += `**Failed criteria:**\n`;
        for (const item of failed) {
          prompt += `- **${item.criterion}** (${item.score}/10): ${item.details}\n`;
        }
      }
    }
    prompt += `\nAll ${previousFeedback.length} previous attempt(s) failed. Address every issue listed above.`;
  } else {
    prompt += `\n\nImplement the features listed in this sprint contract. Work in the current working directory.`;
  }

  const response = await runAgent(prompt, {
    appDir,
    systemPrompt: GENERATOR_SYSTEM_PROMPT,
    model: COPILOT_MODEL,
    maxTurns: COPILOT_GENERATOR_MAX_TURNS,
    label: "GENERATOR",
  });

  if (!response) {
    log("GENERATOR", `Sprint ${sprint} completed (no text output - agent used tools only)`);
  }

  log("GENERATOR", `Sprint ${sprint} build complete`);
  return { response };
}
