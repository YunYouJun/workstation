# Projects

Project checkout automation should be explicit and safe. A public workstation
repo can describe common structure without exposing private work.

## Canonical Layout

Use the `ghq` directory model for local checkouts:

```text
~/repos/github.com/YunYouJun/workstation
```

Configure `ghq` once per machine:

```bash
git config --global ghq.root ~/repos
```

Check the current value:

```bash
git config --global --get ghq.root
```

Clone repositories through `ghq` when possible:

```bash
ghq get git@github.com:YunYouJun/workstation.git
cd "$(ghq list -p github.com/YunYouJun/workstation)"
```

This keeps the local path close to the remote URL and avoids private shorthand
such as `~/repos/gh/yyj`.

## Temporary Playground

Temporary demos, one-off experiments, and disposable examples can live under:

```text
~/repos/play/<demo-name>
```

Use `~/repos/play` only as a machine-local playground, not as the home for
long-lived checkouts. Treat its contents as disposable by default. If a demo
turns into a repository worth keeping, check it out again with `ghq` or move it
to the canonical path under `~/repos/<host>/<owner-or-group>/<repo>`.

Before cleaning `~/repos/play`, run a read-only audit so Git repositories with
local state are not removed by mistake:

```bash
wst p status --max-depth 8
```

## Legacy Layout Migration

Older machines may already have directories such as
`~/repos/gh/<owner>/<repo>`, formal repositories that were previously kept under
`~/repos/play/<repo>`, or other personal grouping schemes. Treat those paths as
historical aliases. New checkouts should use a path derived from the remote URL:

```text
~/repos/<host>/<owner-or-group>/<repo>
```

Start with a read-only audit. Increase the scan depth when checkouts are nested
deeply:

```bash
wst p status --max-depth 8
```

You can also preview a migration plan from legacy paths to canonical paths. The
command derives targets from each repository's `origin` remote and does not move
files by default:

```bash
wst p migrate-layout --max-depth 8
```

If a repository has uncommitted files, unpushed commits, stashes, no upstream,
or a gone upstream, keep it in the old path until the local state is handled.
For common GitHub repositories without local-only state, prefer checking out a
fresh canonical copy through `ghq`:

```bash
ghq get git@github.com:YunYouJun/workstation.git
```

If you need to preserve local branches, worktree configuration, or other state
that only exists in the old checkout, move one repository at a time after
confirming the target path is free:

```bash
old=~/repos/gh/<owner>/<repo>
new=~/repos/github.com/<owner>/<repo>
git -C "$old" status --short --branch
mkdir -p "$(dirname "$new")"
mv "$old" "$new"
```

After moving, verify with `ghq list` and `wst p status --max-depth 8`. Keep
private or machine-specific migration manifests in `projects.local.yaml` or a
private config repository; do not commit them to the public repo.

Apply the migration only after reviewing the plan:

```bash
wst p migrate-layout --max-depth 8 --yes
```

## Jump To Projects

Let `ghq` own reproducible checkout paths, and let `zoxide` handle daily
jumping.

Enter an exact repository:

```bash
cd "$(ghq list -p github.com/YunYouJun/workstation)"
```

After the first visit, `zoxide` learns the directory and can jump by keyword:

```bash
z workstation
z YunYouJun workstation
```

When a keyword matches multiple directories, use `zi` for interactive selection:

```bash
zi workstation
```

To choose from every checkout, combine `ghq` and `fzf`:

```bash
project="$(ghq list -p | fzf)" && cd "$project"
```

This split keeps project paths auditable and avoids committing private
shorthands, machine-local paths, or temporary aliases to the public repository.

## Active GitHub Repositories

Use the CLI to fetch and clone the most recently pushed repositories owned by
`YunYouJun`:

```bash
workstation projects clone-active
```

The command is a dry-run by default. Apply it explicitly after reviewing the
target paths:

```bash
workstation projects clone-active --yes
```

Configure how many active repositories to fetch:

```bash
workstation projects clone-active --limit 20
```

Shorter form:

```bash
wst p active --limit 20
```

Select repositories interactively before previewing or cloning:

```bash
wst p active --limit 50 -i
```

You can also set the script/default count, which works well in a shell profile
or machine-local config:

```bash
WORKSTATION_ACTIVE_PROJECT_LIMIT=20 pnpm projects:clone-active
```

Configure the project root:

```bash
workstation projects clone-active --root ~/repos
```

Update existing checkouts:

```bash
workstation projects clone-active --update --yes
```

Use HTTPS clone URLs:

```bash
workstation projects clone-active --https --yes
```

Include forks and archived repositories:

```bash
workstation projects clone-active --include-forks --include-archived
```

For script-style use, run the root package alias:

```bash
pnpm projects:clone-active
```

The implementation delegates repository discovery to `gh api graphql` and sorts
by `PUSHED_AT DESC`, which is closer to "recently active" than alphabetical or
created-time listings. Authenticate once with:

```bash
gh auth login
```

When `ghq` is installed and the primary `ghq.root` matches the requested
`--root`, the command uses `ghq get`. Otherwise it falls back to explicit
`git clone` targets under:

```text
~/repos/github.com/<owner>/<repo>
```

## Pull Local Repositories in Bulk

After pushing code from another machine, inspect every local repository under
`~/repos/github.com`, review the colored plan, and confirm the pull:

```bash
workstation projects pull
```

The default answer in an interactive terminal is `No`. To preview without a
confirmation prompt, use `--dry-run` explicitly:

```bash
workstation projects pull --dry-run
```

For scripts, CI, or an already-reviewed plan, use `--yes` to skip confirmation:

```bash
workstation projects pull --yes
pnpm projects:pull --yes
```

Pass comma-separated owner names to match immediate directories exactly. A missing directory stops the entire run before any pull. Updated repositories appear first with their commit ranges and counts, followed by errors and skips. Use `--all` to expand unchanged repositories.

`--json` emits one object without prompting. Omitting `--yes` or passing `--dry-run` produces a local preview. A `planned` repository is eligible for pull. After applying, filter `repositories` for `status: "updated"` and use `beforeHead` and `afterHead` to inspect changes.

```bash
wst p pull YunYouJun,YunLeFun --json
wst p pull YunYouJun,YunLeFun --yes
wst p pull YunYouJun,YunLeFun --yes --json
```

The shorter `wst p pull` alias remains convenient for daily terminal use. Without
`--yes`, non-interactive environments only print the plan and never wait for
input. The list uses `PULL`, `UPDATED`, `CURRENT`, `SKIP`, and `ERROR` labels and
automatically honors `NO_COLOR`.

The command discovers local Git repositories recursively, without a GitHub API
request or project manifest. It only updates repositories whose current branch
has an upstream and whose working tree has no uncommitted files, unpushed commits,
or stashes. Every update uses `git pull --ff-only`, so the command never creates a
merge commit automatically. Repositories that need attention are skipped, and a
failed pull does not prevent later repositories from being checked.

The default root is intentionally scoped to `~/repos/github.com`. Override the
directory or scan depth when needed:

```bash
workstation projects pull --root ~/repos/git.example.com --max-depth 8
```

Git only synchronizes history that has been committed and pushed. Uncommitted
files, stashes, and unpushed local branches are not transferred by this command.
Run `wst p status --check` before switching machines to find that machine-local
state.

## Local Status Audit

Before switching machines or cleaning up an old machine, inspect local Git
repositories under `~/repos`:

```bash
workstation projects status
```

Short alias and script entry:

```bash
wst p status
pnpm projects:status
```

By default, only repositories that need attention are shown. The audit reports
uncommitted files, committed-but-unpushed work, stashes, missing upstreams, and
gone upstreams. Show every repository:

```bash
workstation projects status --all
```

The scan descends up to 6 directory levels by default. Increase it for deeper
checkout layouts, or lower it to constrain the audit:

```bash
workstation projects status --max-depth 8
```

For scripts or pre-migration checks, return a non-zero exit code when any
repository needs attention:

```bash
workstation projects status --check
```

For scripts, AI workflows, or other tooling, print JSON:

```bash
workstation projects status --json
workstation projects status --all --json
```

By default, status inspection does not access the network and only reads local
Git state. Add `--fetch` when you explicitly want to refresh remote tracking
refs before inspection. This does not change working tree files, but it does
update remote refs under `.git`; offline or authentication failures are
reported as fetch errors for the affected repositories:

```bash
workstation projects status --fetch
workstation projects status --fetch --json
```

## Manifest Pattern

Manifest mode can clone common projects from any Git host, including GitHub,
GitHub Enterprise, GitLab, `git.example.com`, or other internal sources. It also
defaults to dry-run; add `--yes` after reviewing the target paths:

When you do not want to remember manifest paths or group names, use the
interactive wizard. It lets you choose a local manifest, private configuration
repository, groups, and repositories, then prints a reusable command:

```bash
wst p manifest -i
wst p connect -i
wst p m -i
```

The wizard shows a compact local plan before selection. Each repository is
tagged as `new`, `exists`, `exists clean, will update`, or `needs attention`.
Repositories that will be skipped or need attention are left unselected by
default, so you can focus on actionable clones and clean updates first.

```bash
wst p manifest --file projects.local.yaml
wst p manifest --file projects.local.yaml --validate
wst p manifest --file projects.local.yaml --yes
```

You can also keep the manifest in a private configuration repository. The CLI
clones that repository into a local cache, then reads `projects.yaml`:

```bash
wst p manifest https://git.example.com/<user>/<config-repo>
wst p manifest https://git.example.com/<user>/<config-repo> --group common --yes
wst p m https://git.example.com/<user>/<config-repo> -g common --yes
```

You can also pass a remote YAML file URL directly. `raw` URLs are downloaded as
is; `blob` page URLs are converted to the matching `raw` URL:

```bash
wst p manifest https://git.example.com/<user>/<config-repo>/raw/main/projects.yaml -g common
wst p manifest https://git.example.com/<user>/<config-repo>/blob/main/projects.yaml -g common
```

Private raw/blob URLs must be directly accessible to `curl`; if the browser is
signed in but the command line receives a login-page HTML response, use
`--repo <git-url> --manifest <path>` instead.

To handle only part of a group, pass target repository names with
`--repository`. The interactive wizard also prints this copyable form after you
choose a repository subset:

```bash
wst p m --file projects.local.yaml -g common --repository git.example.com/example/service
```

If the manifest does not live at `projects.yaml` or `projects.yml` in the
configuration repository root, pass the internal path:

```bash
wst p manifest --repo https://git.example.com/<user>/<config-repo> --manifest workstation/projects.yaml
```

Private configuration repositories and remote manifest files are cached under
`~/.cache/workstation/project-manifests/`. Projects still clone into the
`~/repos/<host>/<repo-path>` layout. `group` is only a manifest selection and
organization mechanism; it does not become part of the target path. When the
primary `ghq.root` matches the target root and the target path matches the path
inferred from the clone URL, the CLI uses `ghq get`; otherwise it falls back to
explicit `git clone`.

Non-interactive `--update --yes` uses the same local safety checks. Dirty
repositories, repositories with unpushed work or stashes, missing upstreams,
gone upstreams, and existing non-Git paths are skipped with a reason instead of
being updated blindly.

Commit only a sample manifest to the public repo:

```text
projects.example.yaml
```

Keep private or machine-specific projects in:

```text
projects.local.yaml
```

`projects.local.yaml` is ignored by Git.

Manifest shape:

```yaml
groups:
  common:
    root: ~/repos
    host: git.example.com
    repositories:
      - name: github.com/YunYouJun/workstation
        url: git@github.com:YunYouJun/workstation.git
      - example/private-service
      - name: local-alias/private-service
        path: example/private-service
```

If an entry only has `name: git.example.com/<group>/<repo>`, the CLI infers an SSH
clone URL by default; with `--https`, it infers an HTTPS clone URL instead. For
entries that need both, define `sshUrl` and `httpsUrl`, and the command will
choose based on `--https`. You can also define `host` at the manifest or group
level and then list concise repository paths such as `example/private-service`.

When the local target path intentionally differs from the remote repository
path, use object entries with `name` for the local path and `path` for the
remote repository path. Those entries automatically avoid `ghq get` and use
explicit `git clone <url> <target>`, so ghq does not place the checkout at the
remote URL path instead.

`--validate` validates the manifest and exits without printing a clone preview.
The CLI checks manifest structure, field types, requested groups, shorthand
paths without `host`, clone URL/target path inference, and duplicate target
directories. Normal dry-runs and `--yes` writes run the same validation first.

### Editor schema and read-only validation

`projects.example.yaml` references `# yaml-language-server: $schema=./schemas/projects.schema.json`. Downstream repositories can use `https://raw.githubusercontent.com/YunYouJun/workstation/main/schemas/projects.schema.json`. Existing versionless manifests do not require migration.

Terminal users can continue running `workstation projects manifest --file projects.yaml --validate`. GUI clients use the pure-content `validate-projects` request through the [Host API](./host-api.md#project-manifest-content-validation). Both share one semantic parser; GUI validation does not download manifests or read/write machine configuration. The schema is generated from its code export; `pnpm projects:schema:check` verifies the artifact.

## SSH Baseline

SSH keys, `~/.ssh/config`, and remote hostnames are machine-local configuration,
not public repository content. This repo documents the reusable shape only.

Generate a new GitHub SSH key:

```bash
ssh-keygen -t ed25519 -C "you@example.com"
cat ~/.ssh/id_ed25519.pub
```

Install a public key on a remote machine:

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub user@example-host
```

Use explicit host entries for remote development machines so VS Code Remote
SSH, terminal sessions, and scripts share the same connection name:

```text
Host devbox
  HostName example-host
  User user
  PreferredAuthentications publickey
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
```

If the network only allows outbound 443, add a GitHub SSH fallback on port 443.
Do not keep stale hosts-file IP lists as the default way to reach GitHub:

```text
Host github.com
  HostName ssh.github.com
  Port 443
  User git
  IdentityFile ~/.ssh/id_ed25519_github
  IdentitiesOnly yes
```

Verify GitHub SSH:

```bash
ssh -T git@github.com
```

On macOS, enable "Remote Login" in System Settings -> Sharing before accepting
SSH connections to the machine. Do not commit real internal hostnames,
usernames, or ports to the public repository.

Temporary local SSH port forwarding:

```bash
ssh -L <local-port>:<remote-host>:<remote-port> <ssh-hostname>
```

A common example is forwarding a remote database port to localhost only:

```bash
ssh -L 3306:localhost:3306 user@example-host
```

Add `-fN` only when the tunnel should stay in the background. Use `-g` only when
other machines must be allowed to connect to the forwarded local port.

## Multiple Git Accounts and Source Isolation

When one machine talks to GitHub, GitHub Enterprise, company GitLab, or other
internal Git hosts, keep commit identity separate from remote authentication:

- Select commit identity with Git `includeIf` rules based on checkout paths.
- Select authentication accounts with SSH `Host` / `IdentityFile` entries or
  HTTPS credential helpers.
- Enable `user.useConfigOnly` globally so Git does not guess the wrong email.
- When the same host has multiple accounts, use SSH host aliases and point
  repository remotes at those aliases.

Keep the global Git config as routing only, without a default identity:

```ini
[user]
  useConfigOnly = true

[includeIf "gitdir:~/repos/github.com/"]
  path = ~/.gitconfig-github

[includeIf "gitdir:~/repos/git.example.com/"]
  path = ~/.gitconfig-work
```

Put per-source identities in separate files:

```ini
# ~/.gitconfig-github
[user]
  name = Your Name
  email = you@example.com
```

```ini
# ~/.gitconfig-work
[user]
  name = Your Name
  email = you@company.example
```

Choose SSH authentication through host entries:

```text
Host github.com
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_ed25519_github
  IdentitiesOnly yes

Host git.example.com-work
  HostName git.example.com
  User git
  IdentityFile ~/.ssh/id_ed25519_work
  IdentitiesOnly yes
```

For multiple accounts on the same host, point the repository remote at the
alias:

```bash
git remote set-url origin git@git.example.com-work:team/repo.git
```

Inspect the effective identity and authentication entry for the current
repository:

```bash
git config --show-origin --get user.name
git config --show-origin --get user.email
git remote -v
ssh -G git.example.com-work | grep identityfile
```

Avoid making `includeIf "hasconfig:remote.*.url:..."` the default way to select
identity from remote URLs. New clones, fork + upstream setups, and multi-remote
repositories can make those rules ambiguous; path-based identity under
`~/repos/<host>/...` is easier to predict and audit.

The matching CLI init task is `git.include-if`. List tasks and preview writes
first:

```bash
wst init --list
wst init git.include-if --git-profile 'id=github;host=github.com;name=Your Name;email=you@example.com'
```

Apply after reviewing the plan:

```bash
wst init git.include-if --git-profile 'id=github;host=github.com;name=Your Name;email=you@example.com' --yes
```

If the machine already has `~/.gitconfig-github` with `user.name` and
`user.email`, the CLI can infer the default GitHub profile:

```bash
wst init git.include-if --yes
```

Use interactive mode when you want to choose init tasks and enter identities by
hand:

```bash
wst init -i
```

## Best Practices

- Prefer `ghq` for ordinary project checkouts.
- When linear history is preferred and a repository does not explicitly use a
  merge workflow, set `git config --global pull.rebase true` to avoid merge
  commits created only to synchronize during `git pull`.
- Switch Git commit identity by `~/repos/<host>/...` path, and switch remote
  authentication by SSH host or credential helper.
- Enable `user.useConfigOnly` so repositories without a matching identity cannot
  commit.
- Group projects by purpose, not by accident of history; groups should not
  change clone target paths.
- Keep public examples generic.
- Prefer SSH URLs for repositories you actively push to.
- Make clone scripts default to dry-run.
- Skip repositories that already exist unless an explicit update mode is requested.
- Keep target directories configurable, with `~/repos` as the default root.
- Use `gh` for GitHub-specific listing and authentication workflows.
- Use `PUSHED_AT` ordering for active repository discovery.

`pull.rebase=true` rebases only local commits that have not been pushed; it does
not rewrite commits already present on the remote. After a conflict, use
`git rebase --continue` to proceed or `git rebase --abort` to abandon the
rebase. Override the default in a repository that explicitly uses a merge
workflow:

```bash
git config pull.rebase false
```

If automatic rebasing is not desired and pulls should stop when branches have
diverged, use the more conservative fast-forward-only strategy instead:

```bash
git config --global pull.rebase false
git config --global pull.ff only
```

Manifest mode can keep expanding around this shape without forcing private
repository names into public Git. For ordinary Git repositories, it produces the
same target path shape as `ghq`.

## Migrating Old Paths

If this repository already exists at an older shorthand path, move it once and
leave a compatibility symlink only while old editor windows or scripts still
refer to the previous location:

```bash
mkdir -p ~/repos/github.com/YunYouJun
mv ~/repos/gh/yyj/workstation ~/repos/github.com/YunYouJun/workstation

mkdir -p ~/repos/gh/yyj
ln -s ~/repos/github.com/YunYouJun/workstation ~/repos/gh/yyj/workstation
```

After shell history, editor workspaces, and local scripts use the new path, the
compatibility symlink can be removed.
