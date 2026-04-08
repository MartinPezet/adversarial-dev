import { mkdir, readFile, writeFile, access, readdir, unlink } from "fs/promises";
import { join } from "path";
import { execSync } from "child_process";
import type { SprintContract, EvalResult, HarnessProgress } from "./types.ts";

export const HARNESS_DIR = join(".agents", "harness");

export function harnessPath(appDir: string): string {
  return join(appDir, HARNESS_DIR);
}

export async function initWorkspace(appDir: string, resume = false): Promise<void> {
  const hDir = harnessPath(appDir);
  await mkdir(join(hDir, "contracts"), { recursive: true });
  await mkdir(join(hDir, "feedback"), { recursive: true });

  if (!resume) {
    // Clean stale artifacts from previous runs
    try { await unlink(join(hDir, "spec.md")); } catch {}
    try { await unlink(join(hDir, "progress.json")); } catch {}
    for (const dir of ["contracts", "feedback"]) {
      try {
        const files = await readdir(join(hDir, dir));
        for (const f of files) {
          await unlink(join(hDir, dir, f));
        }
      } catch {}
    }
  }

  // Initialize appDir as a git repo so agent commits stay isolated
  const gitDir = join(appDir, ".git");
  try {
    await access(gitDir);
  } catch {
    try {
      execSync("git init && git commit --allow-empty -m \"Initial commit\"", {
        cwd: appDir,
        stdio: "ignore",
      });
    } catch (err) {
      console.warn(`Warning: failed to initialize git in ${appDir}: ${err}`);
    }
  }
}

export async function writeSpec(appDir: string, spec: string): Promise<void> {
  await writeFile(join(harnessPath(appDir), "spec.md"), spec, "utf-8");
}

export async function readSpec(appDir: string): Promise<string> {
  return readFile(join(harnessPath(appDir), "spec.md"), "utf-8");
}

export async function writeContract(appDir: string, contract: SprintContract): Promise<void> {
  const path = join(harnessPath(appDir), "contracts", `sprint-${contract.sprintNumber}.json`);
  await writeFile(path, JSON.stringify(contract, null, 2), "utf-8");
}

export async function readContract(appDir: string, sprintNumber: number): Promise<SprintContract> {
  const path = join(harnessPath(appDir), "contracts", `sprint-${sprintNumber}.json`);
  const raw = await readFile(path, "utf-8");
  try {
    return JSON.parse(raw) as SprintContract;
  } catch {
    throw new Error(`Invalid JSON in contract file: ${path}`);
  }
}

export async function writeFeedback(
  appDir: string,
  sprintNumber: number,
  round: number,
  result: EvalResult,
): Promise<void> {
  const path = join(harnessPath(appDir), "feedback", `sprint-${sprintNumber}-round-${round}.json`);
  await writeFile(path, JSON.stringify(result, null, 2), "utf-8");
}

export async function readFeedback(
  appDir: string,
  sprintNumber: number,
  round: number,
): Promise<EvalResult> {
  const path = join(harnessPath(appDir), "feedback", `sprint-${sprintNumber}-round-${round}.json`);
  const raw = await readFile(path, "utf-8");
  try {
    return JSON.parse(raw) as EvalResult;
  } catch {
    throw new Error(`Invalid JSON in feedback file: ${path}`);
  }
}

export async function writeSprintAttemptSummary(
  appDir: string,
  sprintNumber: number,
  attemptNumber: number,
  result: EvalResult,
): Promise<void> {
  const path = join(harnessPath(appDir), "feedback", `sprint-${sprintNumber}-attempts.md`);
  const status = result.passed ? "PASSED" : "FAILED";
  const timestamp = new Date().toISOString();
  const scores = Object.entries(result.scores)
    .map(([k, v]) => `${k}: ${v}/10`)
    .join(", ");
  const entry = `\n## Attempt ${attemptNumber} (${status}) — ${timestamp}\n**Summary:** ${result.overallSummary}\n**Scores:** ${scores}\n`;
  try {
    const existing = await readFile(path, "utf-8");
    await writeFile(path, existing + entry, "utf-8");
  } catch {
    await writeFile(path, `# Sprint ${sprintNumber} — Attempt Log\n` + entry, "utf-8");
  }
}

export async function writeGeneratorSession(
  appDir: string,
  sprintNumber: number,
  retry: number,
  sessionId: string,
): Promise<void> {
  const path = join(harnessPath(appDir), "feedback", `sprint-${sprintNumber}-retry-${retry}-session.json`);
  await writeFile(path, JSON.stringify({ sessionId }, null, 2), "utf-8");
}

export async function readGeneratorSession(
  appDir: string,
  sprintNumber: number,
  retry: number,
): Promise<string> {
  const path = join(harnessPath(appDir), "feedback", `sprint-${sprintNumber}-retry-${retry}-session.json`);
  const raw = await readFile(path, "utf-8");
  const { sessionId } = JSON.parse(raw) as { sessionId: string };
  return sessionId;
}

export async function writeProgress(appDir: string, progress: HarnessProgress): Promise<void> {
  await writeFile(join(harnessPath(appDir), "progress.json"), JSON.stringify(progress, null, 2), "utf-8");
}

export async function readProgress(appDir: string): Promise<HarnessProgress> {
  const path = join(harnessPath(appDir), "progress.json");
  const raw = await readFile(path, "utf-8");
  try {
    return JSON.parse(raw) as HarnessProgress;
  } catch {
    throw new Error(`Invalid JSON in progress file: ${path}`);
  }
}
