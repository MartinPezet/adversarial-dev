import { Codex } from "@openai/codex-sdk";
import {
  CONTRACT_NEGOTIATION_GENERATOR_PROMPT,
  CONTRACT_NEGOTIATION_EVALUATOR_PROMPT,
} from "../shared/prompts.ts";
import { CODEX_MODEL, CODEX_NETWORK_ACCESS } from "../shared/config.ts";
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

  log("HARNESS", "Initializing Codex SDK harness");
  log("HARNESS", `Work directory: ${config.workDir}`);
  log("HARNESS", `Max sprints: ${config.maxSprints} | Max retries: ${config.maxRetriesPerSprint} | Threshold: ${config.passThreshold}/10`);

  await initWorkspace(config.workDir, config.resume);

  let spec = "";
  let totalSprints = 0;
  let startSprint = 1;
  let resumed = false;

  // Saved state for the interrupted sprint (populated during resume)
  let savedStartRetry = 0;
  let savedFeedbackHistory: EvalResult[] = [];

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
      const savedProgress = await readProgress(config.workDir);
      if (savedProgress.status === "complete") {
        log("HARNESS", "Previous run already completed successfully. Nothing to resume.");
        return { success: true, sprints: [], totalDurationMs: 0 };
      }
      spec = await readSpec(config.workDir);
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
            savedFeedbackHistory.push(await readFeedback(config.workDir, savedProgress.currentSprint, i));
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

    await writeProgress(config.workDir, progress);

    const plannerResponse = await runPlanner(config.userPrompt, config.workDir);

    // Planner may have written spec.md via its tools, or returned it as text
    try {
      spec = await readSpec(config.workDir);
    } catch {
      log("HARNESS", "Planner returned spec as text, writing to spec.md");
      await writeSpec(config.workDir, plannerResponse);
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
    await writeProgress(config.workDir, progress);

    let contract: SprintContract;
    if (resumed) {
      try {
        contract = await readContract(config.workDir, sprint);
        log("HARNESS", `Reusing existing contract for sprint ${sprint}`);
      } catch {
        log("HARNESS", "Negotiating sprint contract...");
        contract = await negotiateContract(config.workDir, spec, sprint);
        await writeContract(config.workDir, contract);
        log("HARNESS", `Contract agreed: ${contract.criteria.length} criteria for ${contract.features.length} features`);
      }
    } else {
      log("HARNESS", "Negotiating sprint contract...");
      contract = await negotiateContract(config.workDir, spec, sprint);
      await writeContract(config.workDir, contract);
      log("HARNESS", `Contract agreed: ${contract.criteria.length} criteria for ${contract.features.length} features`);
    }

    // Phase 3-4: Build-Evaluate Loop
    const isFirstResumedSprint = resumed && sprint === startSprint;
    const sprintStartRetry = isFirstResumedSprint ? savedStartRetry : 0;
    let sprintFeedbackHistory: EvalResult[] = isFirstResumedSprint ? [...savedFeedbackHistory] : [];
    let passed = false;
    let attempts = 0;

    for (let retry = sprintStartRetry; retry <= config.maxRetriesPerSprint; retry++) {
      attempts = retry + 1;

      // Build
      progress.status = "building";
      progress.retryCount = retry;
      await writeProgress(config.workDir, progress);

      await runGenerator(config.workDir, spec, contract, sprintFeedbackHistory);

      // Evaluate
      progress.status = "evaluating";
      await writeProgress(config.workDir, progress);

      const evalResult = await runEvaluator(config.workDir, contract, config.passThreshold);
      sprintFeedbackHistory.push(evalResult);
      await writeFeedback(config.workDir, sprint, retry, evalResult);
      await writeSprintAttemptSummary(config.workDir, sprint, attempts, evalResult);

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
      await writeProgress(config.workDir, progress);
      logError("HARNESS", `Harness stopped: sprint ${sprint} could not pass evaluation`);
      break;
    }
  }

  const allPassed = results.every((r) => r.passed);
  progress.status = allPassed ? "complete" : "failed";
  await writeProgress(config.workDir, progress);

  const totalDuration = Date.now() - startTime;
  logDivider();
  log("HARNESS", `Harness ${allPassed ? "COMPLETED" : "FAILED"} in ${(totalDuration / 1000 / 60).toFixed(1)} minutes`);
  log("HARNESS", `Sprints: ${results.filter((r) => r.passed).length}/${results.length} passed`);

  return { success: allPassed, sprints: results, totalDurationMs: totalDuration };
}

async function negotiateContract(
  workDir: string,
  spec: string,
  sprintNumber: number,
): Promise<SprintContract> {
  const codex = new Codex();

  // Generator proposes contract
  const proposalPrompt = `${CONTRACT_NEGOTIATION_GENERATOR_PROMPT}\n\n---\n\n## Product Spec\n\n${spec}\n\n## Sprint Number: ${sprintNumber}\n\nPropose a sprint contract for this sprint.`;

  const proposalThread = codex.startThread({
    workingDirectory: workDir,
    sandboxMode: "danger-full-access",
    networkAccessEnabled: CODEX_NETWORK_ACCESS,
    approvalPolicy: "never",
    model: CODEX_MODEL,
  });

  const proposalTurn = await proposalThread.run(proposalPrompt);
  const proposalText = proposalTurn.finalResponse ?? "";

  // Evaluator reviews contract
  const reviewPrompt = `${CONTRACT_NEGOTIATION_EVALUATOR_PROMPT}\n\n---\n\n## Proposed Sprint Contract\n\n${proposalText}\n\nReview this contract.`;

  const reviewThread = codex.startThread({
    workingDirectory: workDir,
    sandboxMode: "danger-full-access",
    networkAccessEnabled: CODEX_NETWORK_ACCESS,
    approvalPolicy: "never",
    model: CODEX_MODEL,
  });

  const reviewTurn = await reviewThread.run(reviewPrompt);
  const reviewText = reviewTurn.finalResponse ?? "";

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
