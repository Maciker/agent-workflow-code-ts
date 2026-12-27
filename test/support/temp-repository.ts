import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runTool, type ToolResult } from "./tool-runner.js";

const created: string[] = [];

export type FileSet = Record<string, string | null>;

export type TempRepository = {
  dir: string;
  git(...args: string[]): string;
  write(files: FileSet): void;
  commit(message: string, files?: FileSet): string;
  head(): string;
  read(relativePath: string): string;
  readJson<T = Record<string, unknown>>(relativePath: string): T;
  tool(script: string, args?: string[], env?: Record<string, string>): ToolResult;
};

/** A throwaway git repository whose first commit contains `files`. A `null` value deletes the file. */
export function createRepository(files: FileSet): TempRepository {
  const dir = mkdtempSync(path.join(tmpdir(), "review-gate-"));
  created.push(dir);

  const repository: TempRepository = {
    dir,
    git: (...args) =>
      execFileSync("git", ["-c", "user.email=gate@example.test", "-c", "user.name=gate", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    write: (entries) => {
      for (const [relativePath, content] of Object.entries(entries)) {
        const target = path.join(dir, relativePath);
        if (content === null) {
          rmSync(target, { force: true });
          continue;
        }
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
    },
    commit: (message, entries = {}) => {
      repository.write(entries);
      repository.git("add", "-A");
      repository.git("commit", "-q", "--allow-empty", "-m", message);
      return repository.head();
    },
    head: () => repository.git("rev-parse", "HEAD"),
    read: (relativePath) => readFileSync(path.join(dir, relativePath), "utf8"),
    readJson: (relativePath) => JSON.parse(repository.read(relativePath)),
    tool: (script, args = [], env = {}) => runTool(script, args, { cwd: dir, env }),
  };

  repository.git("init", "-q", "-b", "main");
  repository.commit("base", { ".gitignore": ".ai/workspace/\n.quality/\n", ...files });
  return repository;
}

export function removeRepositories(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}
