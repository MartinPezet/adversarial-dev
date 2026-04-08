import { Codex } from "@openai/codex-sdk";
import { GENERATOR_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { CODEX_MODEL, CODEX_NETWORK_ACCESS } from "../shared/config.ts";
import { log, logError } from "../shared/logger.ts";
import type { SprintContract, EvalResult } from "../shared/types.ts";

export async function runGenerator(
  appDir: string,
  spec: string,
  contract: SprintContract,
  previousFeedback?: EvalResult[],
): Promise<{ response: string }> {
  const sprint = contract.sprintNumber;
  const attempt = previousFeedback?.length ? `retry ${previousFeedback.length}` : "initial";
  log("GENERATOR", `Sprint ${sprint} (${attempt}) - Building: ${contract.features.join(", ")}`);

  let taskPrompt = `## Product Spec\n\n${spec}\n\n## Sprint Contract\n\n${JSON.stringify(contract, null, 2)}`;

  if (previousFeedback && previousFeedback.length > 0) {
    taskPrompt += `\n\n## Attempt History (MUST ADDRESS ALL ISSUES)\n`;
    for (const [i, result] of previousFeedback.entries()) {
      const scores = Object.entries(result.scores).map(([k, v]) => `${k}: ${v}/10`).join(", ");
      taskPrompt += `\n### Attempt ${i + 1} — FAILED\n**Summary:** ${result.overallSummary}\n**Scores:** ${scores}\n`;
    }
    taskPrompt += `\nAll ${previousFeedback.length} previous attempt(s) failed. Address every issue listed above.`;
  } else {
    taskPrompt += `\n\nImplement the features listed in this sprint contract. Work in the current working directory.`;
  }

  const fullPrompt = `${GENERATOR_SYSTEM_PROMPT}\n\n---\n\n${taskPrompt}`;

  const codex = new Codex();
  const thread = codex.startThread({
    workingDirectory: appDir,
    sandboxMode: "danger-full-access",
    networkAccessEnabled: CODEX_NETWORK_ACCESS,
    approvalPolicy: "never",
    model: CODEX_MODEL,
  });

  // Use streaming for generator to get visibility into long builds
  const { events } = await thread.runStreamed(fullPrompt);

  let fullResponse = "";

  for await (const event of events) {
    if (event.type === "item.completed") {
      const item = event.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        fullResponse += item.text;
      } else if (item.type === "command_execution" && typeof item.command === "string") {
        log("GENERATOR", `  Command: ${item.command}`);
      }
    } else if (event.type === "turn.completed") {
      const turnEvent = event as { usage?: { input_tokens?: number; output_tokens?: number } };
      const usage = turnEvent.usage;
      if (usage) {
        log("GENERATOR", `  Tokens: ${usage.input_tokens ?? 0} in / ${usage.output_tokens ?? 0} out`);
      }
      log("GENERATOR", `Sprint ${sprint} build complete`);
      break; // Critical: break on turn.completed to prevent 90s timeout
    } else if (event.type === "error") {
      const errorEvent = event as { message?: string };
      logError("GENERATOR", `Stream error: ${errorEvent.message ?? "unknown"}`);
    }
  }

  if (!fullResponse) {
    log("GENERATOR", `Sprint ${sprint} completed (no text output - agent used tools only)`);
  }

  return { response: fullResponse };
}
