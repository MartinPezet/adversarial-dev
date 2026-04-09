import OpenAI from "openai";
import { execSync } from "child_process";
import { mkdirSync } from "fs";
import { resolve, dirname, join } from "path";
import { log, logError } from "../shared/logger.ts";

// ---------------------------------------------------------------------------
// Tool definitions (OpenAI function-calling schema)
// ---------------------------------------------------------------------------

const TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the full contents of a file. Path is relative to the working directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to working directory" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write content to a file, creating it and any parent directories if needed.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to working directory" },
          content: { type: "string", description: "Content to write" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace the first occurrence of old_string with new_string in a file. Fails if old_string is not found.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to working directory" },
          old_string: { type: "string", description: "Exact string to replace (must exist in file)" },
          new_string: { type: "string", description: "Replacement string" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_bash",
      description: "Run a bash shell command in the working directory. Use for git, package managers, starting/killing servers, running tests, etc.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute" },
          timeout_ms: { type: "number", description: "Timeout in milliseconds (default: 30000)" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob_files",
      description: "Find files matching a glob pattern. Returns matching paths relative to the search directory.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern e.g. '**/*.ts' or 'src/**/*.tsx'" },
          dir: { type: "string", description: "Directory to search in (relative to working dir, default: working dir)" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep_content",
      description: "Search file contents for a regex pattern. Returns matching lines with file and line number.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex pattern to search for" },
          path: { type: "string", description: "Directory or file to search in (relative to working dir, default: working dir)" },
          glob: { type: "string", description: "Glob filter for file types e.g. '*.ts'" },
        },
        required: ["pattern"],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  appDir: string,
): Promise<string> {
  switch (name) {
    case "read_file": {
      const filePath = resolve(appDir, args.path as string);
      try {
        return await Bun.file(filePath).text();
      } catch {
        return `Error: could not read "${args.path}"`;
      }
    }

    case "write_file": {
      const filePath = resolve(appDir, args.path as string);
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        await Bun.write(filePath, args.content as string);
        return `Written: ${args.path}`;
      } catch (err) {
        return `Error writing "${args.path}": ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    case "edit_file": {
      const filePath = resolve(appDir, args.path as string);
      try {
        const original = await Bun.file(filePath).text();
        const oldStr = args.old_string as string;
        if (!original.includes(oldStr)) {
          return `Error: old_string not found in "${args.path}"`;
        }
        const updated = original.replace(oldStr, args.new_string as string);
        await Bun.write(filePath, updated);
        return `Edited: ${args.path}`;
      } catch (err) {
        return `Error editing "${args.path}": ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    case "run_bash": {
      const timeout = (args.timeout_ms as number | undefined) ?? 30_000;
      try {
        const output = execSync(args.command as string, {
          cwd: appDir,
          encoding: "utf-8",
          timeout,
          stdio: ["pipe", "pipe", "pipe"],
        });
        return output || "(no output)";
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const out = [e.stdout, e.stderr].filter(Boolean).join("\n");
        return `Exit non-zero:\n${out || e.message || "unknown error"}`;
      }
    }

    case "glob_files": {
      const searchDir = args.dir ? resolve(appDir, args.dir as string) : appDir;
      try {
        const g = new Bun.Glob(args.pattern as string);
        const matches: string[] = [];
        for await (const file of g.scan({ cwd: searchDir })) {
          matches.push(file);
        }
        return matches.length > 0 ? matches.join("\n") : "(no matches)";
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    case "grep_content": {
      const searchPath = args.path ? resolve(appDir, args.path as string) : appDir;
      const globPattern = (args.glob as string | undefined) ?? "**/*";
      const regex = new RegExp(args.pattern as string);
      const results: string[] = [];
      try {
        const g = new Bun.Glob(globPattern);
        for await (const file of g.scan({ cwd: searchPath })) {
          const filePath = join(searchPath, file);
          try {
            const content = await Bun.file(filePath).text();
            const lines = content.split("\n");
            for (let i = 0; i < lines.length; i++) {
              if (regex.test(lines[i]!)) {
                results.push(`${file}:${i + 1}:${lines[i]}`);
                if (results.length >= 500) break;
              }
            }
          } catch {
            // skip unreadable files (binary etc.)
          }
          if (results.length >= 500) break;
        }
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      return results.length > 0 ? results.join("\n") : "(no matches)";
    }

    default:
      return `Unknown tool: ${name}`;
  }
}

// ---------------------------------------------------------------------------
// Agent loop
// ---------------------------------------------------------------------------

export interface AgentOptions {
  appDir: string;
  systemPrompt: string;
  model: string;
  maxTurns: number;
  label: string;
}

function makeClient(): OpenAI {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN environment variable is required for the Copilot harness");
  return new OpenAI({
    baseURL: "https://models.inference.ai.azure.com",
    apiKey: token,
  });
}

export async function runAgent(prompt: string, opts: AgentOptions): Promise<string> {
  const client = makeClient();

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: opts.systemPrompt },
    { role: "user", content: prompt },
  ];

  let finalResponse = "";
  let turns = 0;

  while (turns < opts.maxTurns) {
    turns++;

    const response = await client.chat.completions.create({
      model: opts.model,
      messages,
      tools: TOOLS,
      tool_choice: "auto",
    });

    const choice = response.choices[0];
    if (!choice) break;

    const message = choice.message;
    // Push assistant message (tool_calls or text)
    messages.push(message as OpenAI.Chat.Completions.ChatCompletionMessageParam);

    if (message.content) {
      finalResponse = message.content;
    }

    if (!message.tool_calls || message.tool_calls.length === 0) {
      break;
    }

    // Execute all requested tool calls and feed results back
    const toolResults: OpenAI.Chat.Completions.ChatCompletionToolMessageParam[] = [];
    for (const toolCall of message.tool_calls) {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }
      log(opts.label, `  Tool: ${toolCall.function.name}`);
      const result = await executeTool(toolCall.function.name, args, opts.appDir);
      toolResults.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: result,
      });
    }

    messages.push(...toolResults);
  }

  if (turns >= opts.maxTurns) {
    logError(opts.label, `Reached max turns (${opts.maxTurns})`);
  }

  return finalResponse;
}
