import { spawnSync } from "node:child_process";
import path from "node:path";

const repositoryRoot = process.cwd();

export type ToolResult = { status: number | null; stdout: string; stderr: string };

/**
 * Runs a repository tool by its absolute path so that it can be pointed at any working
 * directory. Tools resolve their own siblings, so the target does not need a copy of `tools/`.
 */
export function runTool(script: string, args: string[] = [], options: { cwd?: string; env?: Record<string, string> } = {}): ToolResult {
  const result = spawnSync(process.execPath, [path.join(repositoryRoot, script), ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function jsonOutput<T = Record<string, unknown>>(result: ToolResult): T {
  return JSON.parse(result.stdout) as T;
}
