import { resolve } from "path";
import { readFile } from "fs/promises";
import { runHarness } from "./harness.ts";
import { DEFAULT_CONFIG } from "../shared/config.ts";
import { log, logError, logDivider } from "../shared/logger.ts";
import type { HarnessConfig } from "../shared/types.ts";

const rawArgs = process.argv.slice(2);
const resumeIdx = rawArgs.findIndex((a) => a === "--resume" || a === "-r");
const resume = resumeIdx !== -1;
if (resume) rawArgs.splice(resumeIdx, 1);

let userPrompt: string | undefined;

const arg = rawArgs[0];
if (arg === "--file" || arg === "-f") {
  const filePath = rawArgs[1];
  if (!filePath) {
    console.error("Error: --file requires a path argument");
    process.exit(1);
  }
  userPrompt = await readFile(resolve(filePath), "utf-8");
} else {
  userPrompt = arg;
}

if (!userPrompt && !resume) {
  console.error("Usage: bun run copilot-harness/index.ts <prompt>");
  console.error(
    "       bun run copilot-harness/index.ts --file <path-to-prompt.md>",
  );
  console.error("       bun run copilot-harness/index.ts --resume");
  console.error(
    'Example: bun run copilot-harness/index.ts "Build a task manager with REST API and dashboard"',
  );
  console.error("");
  console.error("Requires: GITHUB_TOKEN env var with access to GitHub Models");
  process.exit(1);
}

const config: HarnessConfig = {
  ...DEFAULT_CONFIG,
  userPrompt: userPrompt ?? "",
  appDir: process.env.WORKSPACE_DIRECTORY
    ? resolve(process.env.WORKSPACE_DIRECTORY)
    : resolve("workspace/copilot/app"),
  resume,
};

logDivider();
log("HARNESS", "ADVERSARIAL DEV - Copilot (GitHub Models) Harness");
log("HARNESS", resume ? "Resuming previous run" : `Prompt: "${userPrompt}"`);
logDivider();

try {
  const result = await runHarness(config);

  logDivider();
  if (result.success) {
    log("HARNESS", "All sprints completed successfully!");
  } else {
    logError("HARNESS", "Harness completed with failures.");
  }

  log(
    "HARNESS",
    `Total time: ${(result.totalDurationMs / 1000 / 60).toFixed(1)} minutes`,
  );
  log(
    "HARNESS",
    `Sprints passed: ${result.sprints.filter((s) => s.passed).length}/${result.sprints.length}`,
  );

  for (const sprint of result.sprints) {
    const status = sprint.passed
      ? "\x1b[32mPASS\x1b[0m"
      : "\x1b[31mFAIL\x1b[0m";
    log(
      "HARNESS",
      `  Sprint ${sprint.sprintNumber}: [${status}] (${sprint.attempts} attempts)`,
    );
  }

  process.exit(result.success ? 0 : 1);
} catch (error) {
  logError(
    "HARNESS",
    `Fatal error: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
