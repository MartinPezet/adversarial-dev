import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import {
  CONTRACT_NEGOTIATION_GENERATOR_PROMPT,
  CONTRACT_NEGOTIATION_EVALUATOR_PROMPT,
} from "../shared/prompts.ts";
import { CLAUDE_NEGOTIATION_MODEL, NEGOTIATION_MAX_TURNS } from "../shared/config.ts";
import { log, logError, logDivider } from "../shared/logger.ts";
import {
  initWorkspace,
  writeSpec,
  readSpec,
  writeContract,
  readContract,
  writeFeedback,
  readFeedback,
  writeSprintAttemptSummary,
  writeGeneratorSession,
  readGeneratorSession,
  writeProgress,
  readProgress,
} from "../shared/files.ts";
import type {
  HarnessConfig,
  SprintContract,
  EvalResult,
  HarnessProgress,
  HarnessResult,
  SprintResult,
} from "../shared/types.ts";

import { runPlanner } from "./planner.ts";
import { runGenerator } from "./generator.ts";
import { runEvaluator } from "./evaluator.ts";

export async function runHarness(config: HarnessConfig): Promise<HarnessResult> {
  const startTime = Date.now();
  const results: SprintResult[] = [];

  log("HARNESS", "Initializing Claude Agent SDK harness");
  log("HARNESS", `Work directory: ${config.appDir}`);
  log("HARNESS", `Max sprints: ${config.maxSprints} | Max retries: ${config.maxRetriesPerSprint} | Threshold: ${config.passThreshold}/10`);

  await initWorkspace(config.appDir, config.resume);

  let spec = "";
  let totalSprints = 0;
  let startSprint = 1;
  let resumed = false;

  // Saved state for the interrupted sprint (populated during resume)
  let savedStartRetry = 0;
  let savedFeedbackHistory: EvalResult[] = [];
  let savedResumeSessionId: string | undefined;

  const progress: HarnessProgress = {
    status: "planning",
    currentSprint: 0,
    totalSprints: 0,
    completedSprints: 0,
    retryCount: 0,
  };

  // Attempt to resume from saved state
  if (config.resume) {
    try {
      const savedProgress = await readProgress(config.appDir);
      if (savedProgress.status === "complete") {
        log("HARNESS", "Previous run already completed successfully. Nothing to resume.");
        return { success: true, sprints: [], totalDurationMs: 0 };
      }
      spec = await readSpec(config.appDir);
      startSprint = savedProgress.completedSprints + 1;
      totalSprints = savedProgress.totalSprints;
      Object.assign(progress, savedProgress);
      for (let i = 1; i < startSprint; i++) {
        results.push({ sprintNumber: i, passed: true, attempts: 0 });
      }

      // Restore retry position and prior feedback for the interrupted sprint
      if (savedProgress.status === "building" || savedProgress.status === "evaluating") {
        savedStartRetry = savedProgress.retryCount;
        for (let i = 0; i < savedStartRetry; i++) {
          try {
            savedFeedbackHistory.push(await readFeedback(config.appDir, savedProgress.currentSprint, i));
          } catch {}
        }
        // If the build itself was interrupted, try to resume the generator session
        if (savedProgress.status === "building") {
          try {
            savedResumeSessionId = await readGeneratorSession(config.appDir, savedProgress.currentSprint, savedProgress.retryCount);
            log("HARNESS", `Found generator session to resume: ${savedResumeSessionId.slice(0, 8)}...`);
          } catch {}
        }
      }

      log("HARNESS", `Resuming at sprint ${startSprint}/${totalSprints} (${savedProgress.completedSprints} previously completed)`);
      if (savedStartRetry > 0) {
        log("HARNESS", `Resuming sprint at retry ${savedStartRetry} with ${savedFeedbackHistory.length} prior attempt(s) loaded`);
      }
      resumed = true;
    } catch {
      log("HARNESS", "No valid saved state found, starting fresh");
    }
  }

  if (!resumed) {
    // Phase 1: Planning
    logDivider();
    log("HARNESS", "PHASE 1: PLANNING");
    logDivider();

    await writeProgress(config.appDir, progress);

    const plannerResponse = await runPlanner(config.userPrompt, config.appDir);

    // Planner may have written spec.md via Write tool, or returned it as text
    try {
      spec = await readSpec(config.appDir);
    } catch {
      log("HARNESS", "Planner returned spec as text, writing to spec.md");
      await writeSpec(config.appDir, plannerResponse);
      spec = plannerResponse;
    }

    // Parse sprint count from spec - look for "Sprint N" patterns
    const sprintNumbers = Array.from(spec.matchAll(/sprint\s+(\d+)/gi))
      .map((m) => parseInt(m[1]!, 10))
      .filter((n) => n > 0 && n <= config.maxSprints);
    totalSprints = sprintNumbers.length > 0
      ? Math.min(Math.max(...sprintNumbers), config.maxSprints)
      : 3; // Default to 3 if no sprint numbers found

    progress.totalSprints = totalSprints;
    log("HARNESS", `Planner produced ${totalSprints} sprints`);
  }

  // Phase 2-4: Sprint Loop
  for (let sprint = startSprint; sprint <= totalSprints; sprint++) {
    logDivider();
    log("HARNESS", `SPRINT ${sprint}/${totalSprints}`);
    logDivider();

    // Phase 2: Contract Negotiation
    progress.status = "negotiating";
    progress.currentSprint = sprint;
    progress.retryCount = 0;
    await writeProgress(config.appDir, progress);

    let contract: SprintContract;
    if (resumed) {
      try {
        contract = await readContract(config.appDir, sprint);
        log("HARNESS", `Reusing existing contract for sprint ${sprint}`);
      } catch {
        log("HARNESS", "Negotiating sprint contract...");
        contract = await negotiateContract(config.appDir, spec, sprint);
        await writeContract(config.appDir, contract);
        log("HARNESS", `Contract agreed: ${contract.criteria.length} criteria for ${contract.features.length} features`);
      }
    } else {
      log("HARNESS", "Negotiating sprint contract...");
      contract = await negotiateContract(config.appDir, spec, sprint);
      await writeContract(config.appDir, contract);
      log("HARNESS", `Contract agreed: ${contract.criteria.length} criteria for ${contract.features.length} features`);
    }

    // Phase 3-4: Build-Evaluate Loop
    const isFirstResumedSprint = resumed && sprint === startSprint;
    const sprintStartRetry = isFirstResumedSprint ? savedStartRetry : 0;
    let sprintFeedbackHistory: EvalResult[] = isFirstResumedSprint ? [...savedFeedbackHistory] : [];
    let sprintResumeSessionId = isFirstResumedSprint ? savedResumeSessionId : undefined;
    let passed = false;
    let attempts = 0;

    for (let retry = sprintStartRetry; retry <= config.maxRetriesPerSprint; retry++) {
      attempts = retry + 1;

      // Build
      progress.status = "building";
      progress.retryCount = retry;
      await writeProgress(config.appDir, progress);

      const { sessionId } = await runGenerator(config.appDir, contract, sprintFeedbackHistory, sprintResumeSessionId);
      sprintResumeSessionId = undefined; // only used on first attempt after resume
      if (sessionId) await writeGeneratorSession(config.appDir, sprint, retry, sessionId);

      // Evaluate
      progress.status = "evaluating";
      await writeProgress(config.appDir, progress);

      const evalResult = await runEvaluator(config.appDir, contract, config.passThreshold);
      sprintFeedbackHistory.push(evalResult);
      await writeFeedback(config.appDir, sprint, retry, evalResult);
      await writeSprintAttemptSummary(config.appDir, sprint, attempts, evalResult);

      if (evalResult.passed) {
        passed = true;
        log("HARNESS", `Sprint ${sprint} PASSED on attempt ${attempts}`);
        break;
      }

      if (retry < config.maxRetriesPerSprint) {
        log("HARNESS", `Sprint ${sprint} failed attempt ${attempts}, retrying...`);
      } else {
        logError("HARNESS", `Sprint ${sprint} FAILED after ${attempts} attempts`);
      }
    }

    results.push({
      sprintNumber: sprint,
      passed,
      attempts,
      evalResult: sprintFeedbackHistory.at(-1),
    });

    if (passed) {
      progress.completedSprints++;
    } else {
      progress.status = "failed";
      await writeProgress(config.appDir, progress);
      logError("HARNESS", `Harness stopped: sprint ${sprint} could not pass evaluation`);
      break;
    }
  }

  // Final status
  const allPassed = results.every((r) => r.passed);
  progress.status = allPassed ? "complete" : "failed";
  await writeProgress(config.appDir, progress);

  const totalDuration = Date.now() - startTime;
  logDivider();
  log("HARNESS", `Harness ${allPassed ? "COMPLETED" : "FAILED"} in ${(totalDuration / 1000 / 60).toFixed(1)} minutes`);
  log("HARNESS", `Sprints: ${results.filter((r) => r.passed).length}/${results.length} passed`);

  return { success: allPassed, sprints: results, totalDurationMs: totalDuration };
}

async function negotiateContract(
  appDir: string,
  spec: string,
  sprintNumber: number,
): Promise<SprintContract> {
  // Generator proposes contract
  const proposalPrompt = `The product spec is at \`.agents/harness/spec.md\` — read it first.\n\n## Sprint Number: ${sprintNumber}\n\nPropose a sprint contract for this sprint.`;

  const proposalOptions: Options = {
    cwd: appDir,
    systemPrompt: CONTRACT_NEGOTIATION_GENERATOR_PROMPT,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    tools: ["Read"],
    model: CLAUDE_NEGOTIATION_MODEL,
    maxTurns: NEGOTIATION_MAX_TURNS,
    persistSession: false,
  };

  let proposalText = "";
  for await (const msg of query({ prompt: proposalPrompt, options: proposalOptions })) {
    if (msg.type === "assistant") {
      const message = msg as { message: { content: Array<{ type: string; text?: string }> } };
      for (const block of message.message.content) {
        if (block.type === "text" && block.text) {
          proposalText += block.text;
        }
      }
    }
  }

  // Evaluator reviews contract
  const reviewPrompt = `## Proposed Sprint Contract\n\n${proposalText}\n\nReview this contract.`;

  const reviewOptions: Options = {
    cwd: appDir,
    systemPrompt: CONTRACT_NEGOTIATION_EVALUATOR_PROMPT,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    tools: ["Read"],
    model: CLAUDE_NEGOTIATION_MODEL,
    maxTurns: NEGOTIATION_MAX_TURNS,
    persistSession: false,
  };

  let reviewText = "";
  for await (const msg of query({ prompt: reviewPrompt, options: reviewOptions })) {
    if (msg.type === "assistant") {
      const message = msg as { message: { content: Array<{ type: string; text?: string }> } };
      for (const block of message.message.content) {
        if (block.type === "text" && block.text) {
          reviewText += block.text;
        }
      }
    }
  }

  // Parse the final contract (either the proposal if approved, or the revised version)
  const contractSource = reviewText.trim() === "APPROVED" ? proposalText : reviewText;
  return parseContract(contractSource, sprintNumber);
}

function parseContract(text: string, sprintNumber: number): SprintContract {
  // Try multiple extraction strategies
  const candidates: string[] = [];
  const codeBlocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  for (const match of codeBlocks.reverse()) {
    if (match[1]) candidates.push(match[1].trim());
  }
  const braceMatch = text.match(/\{[\s\S]*"criteria"[\s\S]*\}/);
  if (braceMatch) candidates.push(braceMatch[0]);
  candidates.push(text.trim());

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as SprintContract;
      if (parsed.criteria && Array.isArray(parsed.criteria)) {
        parsed.sprintNumber = sprintNumber;
        return parsed;
      }
    } catch {
      // Try next candidate
    }
  }

  {
    logError("HARNESS", "Failed to parse contract JSON, creating default");
    return {
      sprintNumber,
      features: [`Sprint ${sprintNumber} features`],
      criteria: [
        {
          name: "basic_functionality",
          description: "Core features for this sprint are implemented and working",
          threshold: 7,
        },
        {
          name: "code_quality",
          description: "Code is clean, well-structured, and follows best practices",
          threshold: 7,
        },
        {
          name: "error_handling",
          description: "Errors are handled gracefully with appropriate user feedback",
          threshold: 7,
        },
      ],
    };
  }
}
