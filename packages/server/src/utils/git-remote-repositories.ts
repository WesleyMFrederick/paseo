import { runGitCommand } from "./run-git-command.js";

export interface GitRemote {
  name: string;
  url: string;
}

/**
 * The fetch remotes configured in `cwd`, in `git remote -v` order. A directory
 * that is missing or not a git checkout has none.
 */
export async function listGitRemotes(cwd: string): Promise<GitRemote[]> {
  // `-C` turns a missing directory into git's exit 128 instead of a spawn error.
  const result = await runGitCommand(["-C", cwd, "remote", "-v"], {
    cwd: process.cwd(),
    acceptExitCodes: [0, 128],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.exitCode !== 0) {
    return [];
  }

  const remotes = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const [, name, url] = line.match(/^(\S+)\t(.+) \(fetch\)$/u) ?? [];
    if (name && url && !remotes.has(name)) {
      remotes.set(name, url);
    }
  }
  return Array.from(remotes, ([name, url]) => ({ name, url }));
}
