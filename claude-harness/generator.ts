import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { GENERATOR_SYSTEM_PROMPT } from "../shared/prompts.ts";
import { CLAUDE_MODEL, GENERATOR_MAX_TURNS } from "../shared/config.ts";
import { log, logError } from "../shared/logger.ts";
import type { SprintContract, EvalResult } from "../shared/types.ts";

export async function runGenerator(
  appDir: string,
  contract: SprintContract,
  previousFeedback?: EvalResult[],
  resumeSession?: string,
): Promise<{ response: string; sessionId?: string }> {
  const sprint = contract.sprintNumber;
  const attempt = previousFeedback?.length ? `retry ${previousFeedback.length}` : "initial";
  log("GENERATOR", `Sprint ${sprint} (${attempt}) - Building: ${contract.features.join(", ")}`);

  let prompt = `IMPORTANT: Your working directory is ${appDir}. All code MUST be created inside ${appDir}. Do NOT create files outside of ${appDir}.\n\nRead the product spec from \`.agents/harness/spec.md\` before starting.\n\n## Sprint Contract\n\n${JSON.stringify(contract, null, 2)}`;

  if (previousFeedback && previousFeedback.length > 0) {
    prompt += `\n\n## Attempt History (MUST ADDRESS ALL ISSUES)\n`;
    for (const [i, result] of previousFeedback.entries()) {
      prompt += `\n### Attempt ${i + 1} — FAILED\n**Summary:** ${result.overallSummary}\n`;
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

  const options: Options = {
    cwd: appDir,
    systemPrompt: GENERATOR_SYSTEM_PROMPT,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    tools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
    model: CLAUDE_MODEL,
    maxTurns: GENERATOR_MAX_TURNS,
    persistSession: true,
    ...(resumeSession ? { resume: resumeSession } : {}),
  };

  let fullResponse = "";
  let sessionId: string | undefined;

  for await (const msg of query({ prompt, options })) {
    if (msg.type === "assistant") {
      const message = msg as { message: { content: Array<{ type: string; text?: string; name?: string }> } };
      for (const block of message.message.content) {
        if (block.type === "text" && block.text) {
          fullResponse += block.text;
        } else if (block.type === "tool_use" && block.name) {
          log("GENERATOR", `  Tool: ${block.name}`);
        }
      }
    } else if (msg.type === "result") {
      const result = msg as { session_id?: string };
      sessionId = result.session_id;
      log("GENERATOR", `Sprint ${sprint} build complete (session: ${sessionId?.slice(0, 8)}...)`);
    }
  }

  if (!fullResponse) {
    log("GENERATOR", `Sprint ${sprint} completed (agent used tools only, no text output)`);
  }

  return { response: fullResponse, sessionId };
}
