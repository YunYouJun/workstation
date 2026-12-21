---
name: workstation-projects
description: "Manage workstation project checkouts and local Git audits via wst/workstation CLI: active GitHub clones, bulk ff-only pulls, status checks, ghq layout, and projects.example.yaml."
---

# Workstation Projects

Use the `wst` / `workstation` CLI as the source of truth for checkout, bulk pull, and audit behavior.

## References

- `docs/guide/projects.md` / `docs/en/guide/projects.md` — policy and command examples
- `packages/cli/src/projects.ts` — exact CLI behavior
- `projects.example.yaml` — manifest shape

## Workflow

1. Check prerequisites: `gh auth status` and `git config --global --get ghq.root` (set `git config --global ghq.root ~/repos` if missing).
2. Preview first (dry-run by default):
   - Active GitHub repos: `pnpm projects:clone-active [owner] --limit 50` (inside this repo) or `wst p active [owner] --limit 50` (`-i` to pick a subset).
   - Bulk safe `ff-only` pull: `wst p pull [owner1,owner2] --json` (skips dirty, unpushed, stashed, detached, or missing-upstream repos).
3. Apply writes only when explicitly requested or after preview approval, passing `--yes` (add `--update` for active GitHub updates):
   - `wst p active [owner] --limit 50 --yes`
   - `wst p pull [owner1,owner2] --yes --json` (check exit code and top-level `error`, summarize `summary`, list only `status === "updated"`, and inspect `git log --oneline <beforeHead>..<afterHead>` when asked).
4. Audit local checkouts read-only: `wst p status` (`--check` to fail on issues, `--all` to include clean repos, `--max-depth <n>` to adjust depth from default 6).

## Guardrails

- Use the CLI (`wst` / `workstation`, legacy alias `dotfiles`) instead of ad hoc clone/audit scripts.
- Default writes to dry-run and require confirmation or `--yes`; keep `status` read-only.
- Prefer `gh` and `ghq` layout under `~/repos/github.com/<owner>/<repo>`.
- Keep private or machine-specific repository names out of public files and docs; on `gh`/`git` failure, report the failing command and next command for the user.
