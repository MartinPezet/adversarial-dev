import { PLANNER_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { COPILOT_MODEL, COPILOT_PLANNER_MAX_TURNS } from "../shared/config.ts";
import { log, logError } from "../shared/logger.ts";
import { runAgent } from "./agent.ts";

export async function runPlanner(userPrompt: string, appDir: string): Promise<string> {
  log("PLANNER", `Starting planning for: "${userPrompt}"`);

  const prompt = `User Request: ${userPrompt}`;

  const response = await runAgent(prompt, {
    appDir,
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    model: COPILOT_MODEL,
    maxTurns: COPILOT_PLANNER_MAX_TURNS,
    label: "PLANNER",
  });

  if (!response) {
    logError("PLANNER", "Planner produced no output");
    throw new Error("Planner failed to produce output");
  }

  log("PLANNER", "Product specification generated");
  return response;
}
