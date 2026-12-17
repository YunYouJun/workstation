import type { SyncDirection, SyncMode } from './sync'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import process from 'node:process'
import cac from 'cac'
import { version } from '../package.json'
import { runChezmoi } from './chezmoi'
import { getRepoRoot } from './config'
import { configurationErrorMessage, configurationRequest } from './configuration/protocol'
import { doctor } from './doctor'
import { syncGitRepository } from './git-sync'
import { hostError, hostRequest } from './host-protocol'
import { runInit } from './init'
import { runPrivateCommand } from './private'
import { cloneActiveProjects, cloneManifestProjects, projectMigrateLayout, projectStatus, pullProjects } from './projects'
import { runSkillsAudit } from './skills'
import { runSoftwareWorker, softwareOperationRequest } from './software'
import { diff, status, sync, syncInteractive } from './sync'

function getCliName() {
  const binName = process.argv[1]?.split(/[\\/]/).pop()
  return binName && ['dotfiles', 'workstation', 'wst'].includes(binName) ? binName : 'workstation'
}

const cli = cac(getCliName())

cli.command('host-json', 'Versioned host capabilities and read-only doctor API; reads one JSON request from stdin')
  .action(async () => {
    try {
      if (cli.args.length > 0)
        throw new Error('Invalid host request')
      let text = ''
      let bytes = 0
      process.stdin.setEncoding('utf8')
      for await (const chunk of process.stdin) {
        bytes += Buffer.byteLength(chunk)
        if (bytes > 1024 * 1024)
          throw new Error('Invalid host request')
        text += chunk
      }
      let input: unknown
      try {
        input = JSON.parse(text)
      }
      catch { throw new Error('Invalid host request') }
      const result = hostRequest(input)
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
    }
    catch (error) {
      process.stdout.write(`${JSON.stringify(hostError(error))}\n`)
      process.exitCode = 1
    }
  })

cli.command('software-json', 'Versioned software catalog and confirmed installation API; reads one JSON request from stdin')
  .action(async () => {
    try {
      if (cli.args.length > 0)
        throw new Error('Invalid software request')
      let text = ''
      let bytes = 0
      process.stdin.setEncoding('utf8')
      for await (const chunk of process.stdin) {
        bytes += Buffer.byteLength(chunk)
        if (bytes > 1024 * 1024)
          throw new Error('Invalid software request')
        text += chunk
      }
      const result = await softwareOperationRequest(JSON.parse(text))
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : ''
      const codes: [RegExp, string][] = [
        [/^Invalid software request$/, 'INVALID_REQUEST'],
        [/^Unsupported software protocol version$/, 'UNSUPPORTED_VERSION'],
        [/^Unsupported software operation$/, 'UNSUPPORTED_OPERATION'],
        [/^Software installation requires an explicit confirmed plan$/, 'CONFIRMATION_REQUIRED'],
        [/^Software catalog changed; preview the installation again$/, 'PLAN_STALE'],
        [/^Software installation plan expired; preview the installation again$/, 'PLAN_EXPIRED'],
        [/^Another software (?:installation is already active|operation is updating state; retry shortly)$/, 'INSTALL_BUSY'],
        [/^(?:Software installation (?:plan|run) was not found|Unknown software id)$/, 'NOT_FOUND'],
        [/^(?:Homebrew is unavailable; complete the prerequisite and preview again|Software state is unavailable or invalid|Software worker could not start|Software application (?:could not open|was not detected; refresh the catalog or use its official download page))$/, 'UNAVAILABLE'],
        [/^Software installer processes could not stop; finish or stop them manually before retrying$/, 'INSTALL_BUSY'],
      ]
      const matched = codes.find(([pattern]) => pattern.test(message))
      process.stdout.write(`${JSON.stringify({ ok: false, code: matched?.[1] ?? 'UNAVAILABLE', error: matched ? message : 'Software operation failed. Check the local CLI version, permissions and installation history.' })}\n`)
      process.exitCode = 1
    }
  })

cli.command('software-worker <runId>', 'Internal worker for a previously confirmed software installation')
  .action(async (runId: string) => {
    try {
      await runSoftwareWorker(runId)
    }
    catch { process.exitCode = 1 }
  })

cli.command('configuration', 'Versioned local configuration API; reads one JSON request from stdin')
  .action(() => {
    const log = console.log
    try {
      // Existing workstation helpers log backup paths; protocol stdout contains JSON only.
      console.log = () => {}
      const text = fs.readFileSync(0, 'utf8')
      if (text.length > 1024 * 1024)
        throw new Error('Request exceeds limit')
      const result = configurationRequest(JSON.parse(text))
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
    }
    catch (error) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: configurationErrorMessage(error) })}\n`)
      process.exitCode = 1
    }
    finally { console.log = log }
  })

function parseProjectAction(action: string | undefined) {
  const projectAction = action || 'clone-active'
  if (['clone-active', 'active', 'clone', 'ca'].includes(projectAction))
    return 'clone-active'

  if (['manifest', 'clone-manifest', 'local', 'config', 'connect', 'm'].includes(projectAction))
    return 'manifest'

  if (['status', 'dirty', 'check'].includes(projectAction))
    return 'status'

  if (['pull', 'pull-all', 'update', 'update-all'].includes(projectAction))
    return 'pull'

  if (['migrate-layout', 'migrate', 'layout'].includes(projectAction))
    return 'migrate-layout'

  return undefined
}

function parseListOption(value: unknown): string[] {
  if (Array.isArray(value))
    return value.flatMap(item => parseListOption(item))

  if (typeof value !== 'string')
    return []

  return value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
}

async function runProjectsCommand(action: string | undefined, target: string | undefined, options: any) {
  const projectAction = parseProjectAction(action)
  if (!projectAction) {
    console.error(`Unknown projects action: ${action}`)
    process.exitCode = 1
    return
  }

  if (projectAction === 'manifest') {
    await cloneManifestProjects({
      source: target,
      file: options.file,
      repo: options.repo,
      manifest: options.manifest,
      groups: parseListOption(options.group),
      repositories: parseListOption(options.repository),
      root: options.root,
      protocol: options.https ? 'https' : 'ssh',
      validate: options.validate,
      update: options.update,
      yes: options.yes,
      dryRun: options.dryRun,
      interactive: options.interactive,
    })
    return
  }

  if (projectAction === 'status') {
    await projectStatus({
      root: options.root,
      all: options.all,
      check: options.check,
      json: options.json,
      fetch: options.fetch,
      maxDepth: options.maxDepth === undefined ? undefined : Number(options.maxDepth),
    })
    return
  }

  if (projectAction === 'pull') {
    await pullProjects({
      owners: target,
      json: options.json,
      all: options.all,
      root: options.root,
      yes: options.yes,
      dryRun: options.dryRun,
      maxDepth: options.maxDepth === undefined ? undefined : Number(options.maxDepth),
    })
    return
  }

  if (projectAction === 'migrate-layout') {
    await projectMigrateLayout({
      root: options.root,
      all: options.all,
      yes: options.yes,
      dryRun: options.dryRun,
      maxDepth: options.maxDepth === undefined ? undefined : Number(options.maxDepth),
    })
    return
  }

  await cloneActiveProjects({
    owner: target || 'YunYouJun',
    limit: options.limit === undefined ? undefined : Number(options.limit),
    root: options.root,
    protocol: options.https ? 'https' : 'ssh',
    includeForks: options.includeForks,
    includeArchived: options.includeArchived,
    update: options.update,
    yes: options.yes,
    dryRun: options.dryRun,
    interactive: options.interactive,
  })
}

function registerProjectsCommand(name: string, description: string) {
  cli
    .command(`${name} [action] [target]`, description)
    .option('--limit <number>', 'Number of repositories to fetch (default: 50, max: 100)')
    .option('--root <path>', 'Project root directory (defaults: ~/repos; pull: ~/repos/github.com)')
    .option('--https', 'Use HTTPS clone URLs instead of SSH', { default: false })
    .option('--include-forks', 'Include forked repositories', { default: false })
    .option('--include-archived', 'Include archived repositories', { default: false })
    .option('--file <path>', 'Project manifest YAML file')
    .option('--repo <url>', 'Git repository containing a project manifest')
    .option('--manifest <path>', 'Manifest path inside --repo (default: projects.yaml)')
    .option('-g, --group <names>', 'Comma-separated manifest group names')
    .option('--repository <names>', 'Comma-separated manifest repository target names')
    .option('--validate', 'Validate project manifest and exit without clone preview', { default: false })
    .option('--all', 'Include clean status or unchanged pull results', { default: false })
    .option('--check', 'Exit non-zero when projects status finds repositories needing attention', { default: false })
    .option('--json', 'Print projects status or pull output as JSON', { default: false })
    .option('--fetch', 'Fetch remote refs before projects status inspection', { default: false })
    .option('--max-depth <number>', 'Maximum directory depth for local repository scans (default: 6)')
    .option('--update', 'Update repositories that already exist', { default: false })
    .option('--yes', 'Apply clone/update/pull operations without confirmation', { default: false })
    .option('--dry-run', 'Preview operations without writing or prompting', { default: false })
    .option('-i, --interactive', 'Select repositories interactively', { default: false })
    .example(bin => [
      `  $ ${bin} ${name} pull`,
      `  $ ${bin} ${name} pull --dry-run`,
      `  $ ${bin} ${name} pull --yes`,
      `  $ ${bin} ${name} pull YunYouJun,YunLeFun --json --yes`,
    ].join('\n'))
    .action(async (action: string | undefined, target: string | undefined, options) => {
      await runProjectsCommand(action, target, options)
    })
}

function getArgsAfter(commandName: string, action?: string) {
  const commandIndex = process.argv.indexOf(commandName)
  if (commandIndex === -1)
    return []

  const actionIndex = action ? commandIndex + 1 : commandIndex
  return process.argv.slice(actionIndex + 1)
}

async function runDotfilesAction(action: string | undefined, options: any, commandName?: string) {
  const dotfilesAction = action || 'sync'

  if (dotfilesAction === 'fetch' || dotfilesAction === 'publish') {
    try {
      syncGitRepository(getRepoRoot(), dotfilesAction, options.dryRun || !options.yes)
    }
    catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
    return
  }

  if (dotfilesAction === 'push') {
    await sync({
      direction: 'push',
      mode: 'copy',
      force: options.force,
      dryRun: options.dryRun,
    })
    return
  }

  if (dotfilesAction === 'pull') {
    await sync({
      direction: 'pull',
      mode: options.mode as SyncMode,
      force: options.force,
      dryRun: options.dryRun,
    })
    return
  }

  if (dotfilesAction === 'sync') {
    if (options.interactive) {
      await syncInteractive()
    }
    else {
      await sync({
        direction: options.direction as SyncDirection,
        mode: options.mode as SyncMode,
        force: options.force,
        dryRun: options.dryRun,
      })
    }
    return
  }

  if (dotfilesAction === 'diff') {
    diff()
    return
  }

  if (dotfilesAction === 'status') {
    status()
    return
  }

  if (dotfilesAction === 'doctor') {
    const result = doctor()
    if (result.errors > 0)
      process.exitCode = 1
    return
  }

  if (dotfilesAction === 'chezmoi') {
    runChezmoi(commandName ? getArgsAfter(commandName, dotfilesAction) : getArgsAfter('chezmoi'))
    return
  }

  console.error(`Unknown dotfiles action: ${dotfilesAction}`)
  process.exitCode = 1
}

function registerDotfilesNamespace(name: string, description: string) {
  cli
    .command(`${name} [action] [...args]`, description)
    .option('--yes', 'Apply remote fetch/publish operations (defaults to dry-run)', { default: false })
    .option('--direction <dir>', 'Sync direction: push or pull', { default: 'pull' })
    .option('--mode <mode>', 'Sync mode: link or copy', { default: 'copy' })
    .option('--force', 'Overwrite existing files (with backup)', { default: false })
    .option('--dry-run', 'Preview changes without applying', { default: false })
    .option('-i, --interactive', 'Interactive mode', { default: false })
    .allowUnknownOptions()
    .action(async (action: string | undefined, _args: string[], options) => {
      await runDotfilesAction(action, options, name)
    })
}

registerProjectsCommand('projects', 'Manage project checkouts')
registerProjectsCommand('p', 'Alias for projects')
registerDotfilesNamespace('dotfiles', 'Manage dotfiles')
registerDotfilesNamespace('df', 'Alias for dotfiles')

cli
  .command('skills [action]', 'Audit workstation Agent Skills')
  .option('--project-root <path>', 'Project root containing .agents/skills (defaults to cwd)')
  .option('--codex-home <path>', 'Codex home containing skills (defaults to $CODEX_HOME or ~/.codex)')
  .option('--json', 'Print machine-readable JSON output', { default: false })
  .option('--check', 'Exit non-zero when audit errors are found', { default: false })
  .action((action: string | undefined, options) => {
    const skillsAction = action || 'audit'
    if (skillsAction !== 'audit') {
      console.error(`Unknown skills action: ${skillsAction}`)
      process.exitCode = 1
      return
    }
    runSkillsAudit({
      check: options.check,
      codexHome: options.codexHome,
      json: options.json,
      projectRoot: options.projectRoot,
    })
  })

cli
  .command('private [action]', 'Manage private dotfiles overlay manifests')
  .allowUnknownOptions()
  .action(async (action: string | undefined) => {
    await runPrivateCommand(action, getArgsAfter('private', action))
  })

cli
  .command('init [task]', 'Initialize workstation setup tasks')
  .option('--task <ids>', 'Comma-separated init task ids')
  .option('--all', 'Select all init tasks', { default: false })
  .option('--list', 'List available init tasks', { default: false })
  .option('--git-profile <profile>', 'Git identity profile: host=github.com;name=Your Name;email=you@example.com')
  .option('--yes', 'Apply planned init changes (defaults to dry-run)', { default: false })
  .option('--dry-run', 'Preview init changes without writing', { default: false })
  .option('-i, --interactive', 'Select init tasks and inputs interactively', { default: false })
  .action(async (task: string | undefined, options) => {
    await runInit({
      taskArg: task,
      task: options.task,
      all: options.all,
      list: options.list,
      yes: options.yes,
      dryRun: options.dryRun,
      interactive: options.interactive,
      gitProfile: options.gitProfile,
    })
  })

cli
  .command('push', 'Push dotfiles from home to repo (auto-mask secrets)')
  .option('--force', 'Overwrite existing files (with backup)', { default: false })
  .option('--dry-run', 'Preview changes without applying', { default: false })
  .action(async (options) => {
    await runDotfilesAction('push', options)
  })

cli
  .command('pull', 'Pull dotfiles from repo to home (auto-restore secrets)')
  .option('--mode <mode>', 'Sync mode: link or copy', { default: 'copy' })
  .option('--force', 'Overwrite existing files (with backup)', { default: false })
  .option('--dry-run', 'Preview changes without applying', { default: false })
  .action(async (options) => {
    await runDotfilesAction('pull', options)
  })

cli
  .command('sync', 'Sync dotfiles (specify direction)')
  .option('--direction <dir>', 'Sync direction: push or pull', { default: 'pull' })
  .option('--mode <mode>', 'Sync mode: link or copy', { default: 'copy' })
  .option('--force', 'Overwrite existing files (with backup)', { default: false })
  .option('--dry-run', 'Preview changes without applying', { default: false })
  .option('-i, --interactive', 'Interactive mode', { default: false })
  .action(async (options) => {
    await runDotfilesAction('sync', options)
  })

cli
  .command('diff', 'Show differences between repo and home dotfiles')
  .action(async () => {
    await runDotfilesAction('diff', {})
  })

cli
  .command('status', 'Show sync status of dotfiles')
  .action(async () => {
    await runDotfilesAction('status', {})
  })

cli
  .command('doctor', 'Check dotfiles repo, chezmoi, and local secret readiness')
  .action(async () => {
    await runDotfilesAction('doctor', {})
  })

cli
  .command('chezmoi [...args]', 'Run chezmoi with this repo as source')
  .allowUnknownOptions()
  .action(async () => {
    await runDotfilesAction('chezmoi', {})
  })

cli
  .command('', 'Interactive sync (default)')
  .action(async () => {
    await syncInteractive()
  })

cli.help((sections) => {
  if (!['projects', 'p'].includes(cli.matchedCommand?.name || ''))
    return sections

  const actions = {
    title: 'Actions',
    body: [
      '  pull                    Preview and fast-forward safe local repositories',
      '  clone-active [owner]    Clone or update recently active GitHub repositories',
      '  manifest [source]       Clone or update repositories from a project manifest',
      '  status                  Audit local repositories for machine-local state',
      '  migrate-layout          Preview or apply canonical checkout paths',
    ].join('\n'),
  }
  const optionsIndex = sections.findIndex(section => section.title === 'Options')
  sections.splice(optionsIndex === -1 ? sections.length : optionsIndex, 0, actions)
  return sections
})
cli.version(version)
cli.parse()
