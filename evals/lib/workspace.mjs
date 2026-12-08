// A throwaway workspace for one run: the case's fixture repository copied out and made a git checkout with an
// origin remote (the plugin decides whether a folder belongs to the signed-in organization from that remote),
// plus an isolated home directory so nothing of the person running the evals leaks in or out.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, chmodSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const EVALS_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)))
export const REPO_ROOT = resolve(EVALS_DIR, "..")
export const FIXTURES = join(EVALS_DIR, "fixtures", "repos")

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: gitEnv })

export function listFixtures() {
  return existsSync(FIXTURES) ? readdirSync(FIXTURES) : []
}

// `remote` is "owner/name"; the checkout gets origin https://github.com/<remote>.git.
export function makeWorkspace({ fixture, remote, root }) {
  const src = join(FIXTURES, fixture)
  if (!existsSync(src)) throw new Error(`no fixture repository "${fixture}" under evals/fixtures/repos`)
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  cpSync(src, work, { recursive: true })
  git(work, "init", "-q", "-b", "main")
  git(work, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "add", "-A")
  git(work, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture")
  if (remote) git(work, "remote", "add", "origin", `https://github.com/${remote}.git`)
  return work
}

// The directory tree for one run. `home` is HOME and the base of every XDG directory.
export function makeRoot(prefix = "bonez-eval-") {
  const base = process.env.EVAL_TMPDIR || (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir())
  const root = mkdtempSync(join(base, prefix))
  const home = join(root, "home")
  const dirs = {
    root,
    home,
    config: join(home, ".config"),
    data: join(home, ".local", "share"),
    state: join(home, ".local", "state"),
    cache: join(home, ".cache"),
  }
  for (const d of [dirs.home, dirs.config, dirs.data, dirs.state, dirs.cache]) mkdirSync(d, { recursive: true })
  return dirs
}

export function removeRoot(root) {
  if (process.env.EVAL_KEEP === "1") return
  rmSync(root, { recursive: true, force: true })
}

export function writeJson(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : undefined)
  if (mode) chmodSync(path, mode)
}
