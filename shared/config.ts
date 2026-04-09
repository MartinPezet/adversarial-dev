import type { HarnessConfig } from "./types.ts";

export const DEFAULT_CONFIG: Omit<HarnessConfig, "userPrompt" | "appDir"> = {
  maxSprints: 10,
  maxRetriesPerSprint: 3,
  passThreshold: 7,
};

export const CLAUDE_MODEL = "claude-sonnet-4-6";
export const CLAUDE_NEGOTIATION_MODEL = "claude-haiku-4-5";
export const CODEX_MODEL = "gpt-5.4";

export const GENERATOR_MAX_TURNS = 50;
export const EVALUATOR_MAX_TURNS = 25;
export const PLANNER_MAX_TURNS = 10;
export const NEGOTIATION_MAX_TURNS = 10;

/** @deprecated Use role-specific MAX_TURNS constants instead */
export const CLAUDE_MAX_TURNS = GENERATOR_MAX_TURNS;
export const CODEX_NETWORK_ACCESS = true;

export const COPILOT_MODEL = "gpt-4o";
export const COPILOT_GENERATOR_MAX_TURNS = 50;
export const COPILOT_EVALUATOR_MAX_TURNS = 25;
export const COPILOT_PLANNER_MAX_TURNS = 10;
export const COPILOT_NEGOTIATION_MAX_TURNS = 10;
