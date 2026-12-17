import type { ProjectManifestValidationReport } from './projects-manifest'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import * as p from '@clack/prompts'
import { colors } from 'consola/utils'
import { parseDocument as parseYaml } from 'yaml'
import { getHomeDir, getRepoRoot } from './config'
import { projectRepositoryFields } from './projects-manifest'

const DEFAULT_OWNER = 'YunYouJun'
const DEFAULT_LIMIT = 50
const DEFAULT_ROOT = '~/repos'
const DEFAULT_PULL_ROOT = '~/repos/github.com'
const DEFAULT_STATUS_MAX_DEPTH = 6
const ACTIVE_PROJECT_LIMIT_ENV = 'WORKSTATION_ACTIVE_PROJECT_LIMIT'
const PROJECT_MANIFEST_CACHE_ENV = 'WORKSTATION_PROJECTS_CACHE'
const GITHUB_HOST = 'github.com'
const DEFAULT_REMOTE_MANIFEST = 'projects.yaml'
const SKIPPED_SCAN_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'dist',
  'node_modules',
])
const LOCAL_MANIFEST_CANDIDATES = [
  'projects.local.yaml',
  'projects.yaml',
  'projects.yml',
  'projects.example.yaml',
]

export type CloneProtocol = 'ssh' | 'https'

type UnknownRecord = Record<string, unknown>

export interface GitHubRepository {
  nameWithOwner: string
  sshUrl: string
  url: string
  pushedAt: string | null
  isArchived: boolean
  isFork: boolean
}

interface ProjectRepository {
  name: string
  cloneUrl: string
  displayName?: string
  hint?: string
  sourcePath?: string
  pushedAt?: string | null
  isArchived?: boolean
  isFork?: boolean
  root?: string
  preferGhq?: boolean
}

interface CloneProjectsOptions {
  root: string
  update: boolean
  dryRun: boolean
  yes: boolean
  interactive: boolean
}

export interface CloneActiveProjectsOptions extends CloneProjectsOptions {
  owner: string
  limit: number
  protocol: CloneProtocol
  includeForks: boolean
  includeArchived: boolean
}

export interface CloneManifestProjectsOptions extends CloneProjectsOptions {
  source?: string
  file?: string
  repo?: string
  manifest?: string
  groups: string[]
  repositories: string[]
  protocol: CloneProtocol
  validate: boolean
}

export interface ProjectStatusOptions {
  root: string
  all: boolean
  check: boolean
  json: boolean
  fetch: boolean
  maxDepth: number
}

export interface PullProjectsOptions {
  owners?: string
  json: boolean
  all: boolean
  root: string
  dryRun: boolean
  yes: boolean
  maxDepth: number
}

export interface ProjectMigrateLayoutOptions {
  root: string
  all: boolean
  dryRun: boolean
  yes: boolean
  maxDepth: number
}

interface ResolvedCloneManifestProjectsOptions extends CloneManifestProjectsOptions {
  rootOverride?: string
}

interface CommandResult {
  status: number | null
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
}

interface CommandOptions {
  timeout?: number
}

interface CloneResult {
  repository: ProjectRepository
  status: 'created' | 'updated' | 'skipped' | 'error'
  message: string
}

interface RepositoryPlan {
  action: 'clone' | 'update' | 'skip'
  attention: string | null
  targetPath: string
}

interface ProjectInspection {
  path: string
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  stashes: number
  hasHead: boolean
  detached: boolean
  upstreamGone: boolean
  fetchStatus: 'not-requested' | 'skipped' | 'ok' | 'error'
  fetchError: string | null
  error: string | null
}

interface ProjectMigrationPlan {
  action: 'move' | 'skip'
  sourcePath: string
  targetPath?: string
  reason?: string
}

interface ProjectMigrationResult {
  status: 'moved' | 'skipped' | 'error'
  plan: ProjectMigrationPlan
  message: string
}

interface ProjectPullResult {
  path: string
  status: 'planned' | 'updated' | 'unchanged' | 'skipped' | 'error'
  beforeHead?: string
  afterHead?: string
  commits?: number
  message: string
}

interface ManifestGroup {
  name: string
  path: string
  record: UnknownRecord
}

interface ManifestValidationIssue {
  path: string
  message: string
  hint?: string
}

class ManifestEntryError extends Error {
  hint?: string

  constructor(message: string, hint?: string) {
    super(message)
    this.hint = hint
  }
}

class ProjectManifestValidationError extends Error {
  constructor(label: string, readonly issues: ManifestValidationIssue[]) {
    super(formatManifestValidationIssues(label, issues))
  }
}

interface GhRepositoryResponse {
  data?: {
    repositoryOwner?: {
      repositories?: {
        nodes?: GitHubRepository[]
      }
    } | null
  }
}

interface ResolvedManifestFile {
  filePath: string
  label: string
}

interface ManifestSourceChoice {
  type: 'default' | 'file' | 'repo' | 'url'
  label: string
  hint?: string
  file?: string
  repo?: string
}

export function resolveProjectRoot(root: string): string {
  if (root === '~')
    return os.homedir()

  if (root.startsWith('~/'))
    return path.resolve(os.homedir(), root.slice(2))

  return path.resolve(root)
}

function trimGitSuffix(value: string): string {
  return value
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
}

function normalizeProjectName(name: string): string {
  return trimGitSuffix(name)
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .join('/')
}

function projectTargetPath(root: string, name: string): string {
  return path.join(resolveProjectRoot(root), ...normalizeProjectName(name).split('/'))
}

export function activeProjectTargetPath(root: string, nameWithOwner: string): string {
  return projectTargetPath(root, `${GITHUB_HOST}/${nameWithOwner}`)
}

function parseLimit(limit: number | string): number {
  const parsedLimit = typeof limit === 'number' ? limit : Number(limit)

  if (!Number.isInteger(parsedLimit) || parsedLimit < 1)
    throw new Error(`Limit must be a positive integer, got: ${limit}`)

  if (parsedLimit > 100)
    throw new Error('Limit must be 100 or less because GitHub GraphQL returns at most 100 repositories per page')

  return parsedLimit
}

function parseMaxDepth(maxDepth: number | string): number {
  const parsedMaxDepth = typeof maxDepth === 'number' ? maxDepth : Number(maxDepth)

  if (!Number.isInteger(parsedMaxDepth) || parsedMaxDepth < 1)
    throw new Error(`Max depth must be a positive integer, got: ${maxDepth}`)

  if (parsedMaxDepth > 20)
    throw new Error('Max depth must be 20 or less')

  return parsedMaxDepth
}

function getDefaultLimit(): number {
  const envLimit = process.env[ACTIVE_PROJECT_LIMIT_ENV]
  return envLimit ? parseLimit(envLimit) : DEFAULT_LIMIT
}

function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv = {}, options: CommandOptions = {}): CommandResult {
  const result = spawnSync(command, args, {
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...env,
    },
    timeout: options.timeout,
  })

  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error as NodeJS.ErrnoException | undefined,
  }
}

function commandExists(command: string): boolean {
  const result = spawnSync(command, ['--help'], {
    stdio: 'ignore',
  })

  return !result.error
}

function ensureCommandSuccess(command: string, args: string[], env?: NodeJS.ProcessEnv): CommandResult {
  const result = runCommand(command, args, env)

  if (result.error) {
    if (result.error.code === 'ENOENT')
      throw new Error(`${command} is not installed or is not available in PATH`)

    throw result.error
  }

  if (result.status !== 0) {
    const details = (result.stderr || result.stdout).trim()
    throw new Error(`${command} ${args.join(' ')} failed${details ? `: ${details}` : ''}`)
  }

  return result
}

function getCloneUrl(repository: GitHubRepository, protocol: CloneProtocol): string {
  return protocol === 'https' ? repository.url : repository.sshUrl
}

function getActiveRepositoriesQuery(options: CloneActiveProjectsOptions): string {
  const repositoryArgs = [
    'first: $limit',
    'orderBy: {field: PUSHED_AT, direction: DESC}',
    'ownerAffiliations: OWNER',
    options.includeForks ? '' : 'isFork: false',
    options.includeArchived ? '' : 'isArchived: false',
  ].filter(Boolean).join(', ')

  return `
query($owner: String!, $limit: Int!) {
  repositoryOwner(login: $owner) {
    repositories(${repositoryArgs}) {
      nodes {
        nameWithOwner
        sshUrl
        url
        pushedAt
        isArchived
        isFork
      }
    }
  }
}
`
}

function listActiveRepositories(options: CloneActiveProjectsOptions): GitHubRepository[] {
  const result = ensureCommandSuccess('gh', [
    'api',
    'graphql',
    '-F',
    `owner=${options.owner}`,
    '-F',
    `limit=${options.limit}`,
    '-f',
    `query=${getActiveRepositoriesQuery(options)}`,
  ])

  let parsed: GhRepositoryResponse
  try {
    parsed = JSON.parse(result.stdout) as GhRepositoryResponse
  }
  catch {
    throw new Error('Could not parse GitHub CLI response as JSON')
  }

  const owner = parsed.data?.repositoryOwner
  if (!owner)
    throw new Error(`GitHub owner not found or not visible to the current gh account: ${options.owner}`)

  return owner.repositories?.nodes || []
}

function toProjectRepository(repository: GitHubRepository, protocol: CloneProtocol): ProjectRepository {
  return {
    name: `${GITHUB_HOST}/${repository.nameWithOwner}`,
    cloneUrl: getCloneUrl(repository, protocol),
    displayName: repository.nameWithOwner,
    pushedAt: repository.pushedAt,
    isArchived: repository.isArchived,
    isFork: repository.isFork,
  }
}

function getRepositoryHint(repository: ProjectRepository): string {
  return repository.hint || [
    repository.pushedAt ? repository.pushedAt.slice(0, 10) : '',
    repository.isFork ? 'fork' : '',
    repository.isArchived ? 'archived' : '',
  ].filter(Boolean).join(', ')
}

function getRepositoryPlan(repository: ProjectRepository, root: string, update: boolean): RepositoryPlan {
  const targetPath = projectTargetPath(repository.root || root, repository.name)

  if (!fs.existsSync(targetPath)) {
    return {
      action: 'clone',
      attention: null,
      targetPath,
    }
  }

  if (!update) {
    return {
      action: 'skip',
      attention: null,
      targetPath,
    }
  }

  if (!isGitRepository(targetPath)) {
    return {
      action: 'skip',
      attention: 'existing path is not a git repository',
      targetPath,
    }
  }

  const inspection = inspectGitRepository(targetPath)
  if (hasProjectAttention(inspection)) {
    return {
      action: 'skip',
      attention: formatInspectionDetails(inspection),
      targetPath,
    }
  }

  return {
    action: 'update',
    attention: null,
    targetPath,
  }
}

function formatRepositoryPlanHint(repository: ProjectRepository, plan: RepositoryPlan, update: boolean): string {
  const parts: string[] = []

  if (plan.attention) {
    parts.push(`needs attention: ${plan.attention}`)
  }
  else if (plan.action === 'clone') {
    parts.push('new')
  }
  else if (plan.action === 'update') {
    parts.push('exists clean, will update')
  }
  else {
    parts.push(update ? 'skipped' : 'exists, skipped unless --update')
  }

  const hint = getRepositoryHint(repository)
  if (hint)
    parts.push(hint)

  return parts.join(', ')
}

function getRepositoryPlans(repositories: ProjectRepository[], root: string, update: boolean): Map<ProjectRepository, RepositoryPlan> {
  return new Map(repositories.map(repository => [repository, getRepositoryPlan(repository, root, update)]))
}

function printRepositoryPlanSummary(plans: Iterable<RepositoryPlan>): void {
  const planList = [...plans]
  const created = planList.filter(plan => plan.action === 'clone').length
  const updated = planList.filter(plan => plan.action === 'update').length
  const skipped = planList.filter(plan => plan.action === 'skip' && !plan.attention).length
  const attention = planList.filter(plan => plan.attention).length

  console.log(`Plan: ${created} new, ${updated} update, ${skipped} already present, ${attention} need attention`)
}

async function selectRepositories(
  repositories: ProjectRepository[],
  effectiveDryRun: boolean,
  options: Pick<CloneProjectsOptions, 'root' | 'update'>,
): Promise<ProjectRepository[]> {
  const plans = getRepositoryPlans(repositories, options.root, options.update)
  printRepositoryPlanSummary(plans.values())

  const selected = await p.multiselect({
    message: effectiveDryRun ? 'Select repositories to preview' : 'Select repositories to clone/update',
    options: repositories.map((repository) => {
      const plan = plans.get(repository) as RepositoryPlan
      const option: { value: ProjectRepository, label: string, hint?: string } = {
        value: repository,
        label: repository.displayName || repository.name,
        hint: formatRepositoryPlanHint(repository, plan, options.update),
      }
      return option
    }),
    initialValues: repositories.filter((repository) => {
      const plan = plans.get(repository) as RepositoryPlan
      return !plan.attention && plan.action !== 'skip'
    }),
  })

  if (p.isCancel(selected)) {
    p.cancel('Cancelled')
    process.exit(0)
  }

  return selected as ProjectRepository[]
}

function cancelPrompt(): never {
  p.cancel('Cancelled')
  process.exit(0)
}

function unwrapPromptValue<T>(value: T | symbol): T {
  if (p.isCancel(value))
    cancelPrompt()

  return value as T
}

function hasManifestSource(options: ResolvedCloneManifestProjectsOptions): boolean {
  return Boolean(options.source || options.file || options.repo)
}

function getLocalManifestChoices(): ManifestSourceChoice[] {
  const choices: ManifestSourceChoice[] = []
  const repoRoot = getRepoRoot()

  for (const [index, candidate] of LOCAL_MANIFEST_CANDIDATES.entries()) {
    const filePath = path.resolve(repoRoot, candidate)
    if (!fs.existsSync(filePath))
      continue

    choices.push({
      type: index === 0 ? 'default' : 'file',
      label: candidate,
      hint: index === 0 ? 'default local manifest' : 'local manifest',
      file: filePath,
    })
  }

  return choices
}

async function chooseManifestSource(options: ResolvedCloneManifestProjectsOptions): Promise<ResolvedCloneManifestProjectsOptions> {
  if (hasManifestSource(options))
    return options

  const localChoices = getLocalManifestChoices()
  const choices: ManifestSourceChoice[] = [
    ...localChoices,
    {
      type: 'file',
      label: 'Enter local manifest path',
      hint: 'private file on this machine',
    },
    {
      type: 'repo',
      label: 'Connect a manifest git repository',
      hint: 'repository containing projects.yaml',
    },
    {
      type: 'url',
      label: 'Use an online manifest file URL',
      hint: 'raw/blob YAML URL',
    },
  ]

  const selectedChoice = unwrapPromptValue(await p.select({
    message: 'Select a project manifest',
    options: choices.map(choice => ({
      value: choice,
      label: choice.label,
      hint: choice.hint,
    })),
    initialValue: localChoices[0] || choices[0],
  }))

  if (selectedChoice.type === 'default') {
    return {
      ...options,
      file: undefined,
      repo: undefined,
      source: undefined,
    }
  }

  if (selectedChoice.file) {
    return {
      ...options,
      file: selectedChoice.file,
      repo: undefined,
      source: undefined,
    }
  }

  if (selectedChoice.type === 'file') {
    const file = unwrapPromptValue(await p.text({
      message: 'Manifest file path',
      placeholder: '~/repos/example/projects.yaml',
      validate(value) {
        const trimmed = (value || '').trim()
        if (!trimmed)
          return 'Enter a manifest file path.'

        if (!fs.existsSync(resolveProjectRoot(trimmed)))
          return 'Manifest file does not exist.'

        return undefined
      },
    }))

    return {
      ...options,
      file: file.trim(),
      repo: undefined,
      source: undefined,
    }
  }

  if (selectedChoice.type === 'url') {
    const source = unwrapPromptValue(await p.text({
      message: 'Online manifest file URL',
      placeholder: 'https://git.example.com/user/config/raw/main/projects.yaml',
      validate(value) {
        if (!normalizeRemoteManifestUrl(value || ''))
          return 'Enter an HTTP(S) raw/blob YAML URL.'

        return undefined
      },
    }))

    return {
      ...options,
      source: source.trim(),
      file: undefined,
      repo: undefined,
    }
  }

  const repo = unwrapPromptValue(await p.text({
    message: 'Manifest git repository URL',
    placeholder: 'https://git.example.com/user/config-repo',
    validate(value) {
      if (!(value || '').trim())
        return 'Enter a repository URL.'

      return undefined
    },
  }))

  const manifest = unwrapPromptValue(await p.text({
    message: 'Manifest path inside repository',
    placeholder: 'projects.yaml',
    defaultValue: '',
  }))

  return {
    ...options,
    repo: repo.trim(),
    manifest: manifest.trim() || undefined,
    file: undefined,
    source: undefined,
  }
}

function getManifestGroupChoices(manifest: unknown) {
  const issues: ManifestValidationIssue[] = []
  return getManifestGroups(manifest, issues)
    .filter(group => Array.isArray(group.record.repositories))
    .map((group) => {
      const repositoryCount = Array.isArray(group.record.repositories)
        ? group.record.repositories.length
        : 0

      return {
        value: group.name,
        label: group.name,
        hint: `${repositoryCount} ${repositoryCount === 1 ? 'repository' : 'repositories'}`,
      }
    })
}

async function chooseManifestGroups(
  manifest: unknown,
  options: ResolvedCloneManifestProjectsOptions,
): Promise<ResolvedCloneManifestProjectsOptions> {
  const groupChoices = getManifestGroupChoices(manifest)
  if (groupChoices.length === 0)
    return options

  const availableGroups = new Set(groupChoices.map(choice => choice.value))
  const requestedGroups = options.groups.filter(group => availableGroups.has(group))
  const initialValues = requestedGroups.length
    ? requestedGroups
    : groupChoices.map(choice => choice.value)

  const selectedGroups = unwrapPromptValue(await p.multiselect({
    message: 'Select manifest groups',
    options: groupChoices,
    initialValues,
    required: true,
  }))

  return {
    ...options,
    groups: selectedGroups,
  }
}

function getRepositoryFilterKeys(repository: ProjectRepository): string[] {
  return [repository.name, repository.displayName]
    .filter((value): value is string => Boolean(value))
    .map(normalizeProjectName)
}

function filterManifestRepositories(repositories: ProjectRepository[], requestedRepositories: string[]): ProjectRepository[] {
  if (requestedRepositories.length === 0)
    return repositories

  const selectedRepositories: ProjectRepository[] = []
  const selectedNames = new Set<string>()
  const missingRepositories: string[] = []
  const ambiguousRepositories: string[] = []

  for (const requestedRepository of requestedRepositories) {
    const normalizedRequest = normalizeProjectName(requestedRepository)
    const matches = repositories.filter((repository) => {
      const keys = getRepositoryFilterKeys(repository)
      return keys.some(key => key === normalizedRequest || key.endsWith(`/${normalizedRequest}`))
    })

    if (matches.length === 0) {
      missingRepositories.push(requestedRepository)
      continue
    }

    if (matches.length > 1) {
      ambiguousRepositories.push(requestedRepository)
      continue
    }

    const [repository] = matches
    if (!selectedNames.has(repository.name)) {
      selectedRepositories.push(repository)
      selectedNames.add(repository.name)
    }
  }

  if (missingRepositories.length > 0) {
    throw new Error(`Manifest repositories not found: ${missingRepositories.join(', ')}`)
  }

  if (ambiguousRepositories.length > 0) {
    throw new Error(`Manifest repository filters are ambiguous: ${ambiguousRepositories.join(', ')}`)
  }

  return selectedRepositories
}

function shellQuote(value: string): string {
  if (/^[\w./:=@%+-]+$/.test(value))
    return value

  return `'${value.replace(/'/g, `'\\''`)}'`
}

function formatManifestCommand(options: ResolvedCloneManifestProjectsOptions, forceYes = false): string {
  const args = ['wst', 'p', 'manifest']

  if (options.source) {
    args.push(options.source)
  }
  else if (options.file) {
    args.push('--file', options.file)
  }
  else if (options.repo) {
    args.push('--repo', options.repo)
  }

  if (options.repo && options.manifest)
    args.push('--manifest', options.manifest)

  if (options.groups.length > 0)
    args.push('--group', options.groups.join(','))

  if (options.repositories.length > 0)
    args.push('--repository', options.repositories.join(','))

  if (options.rootOverride)
    args.push('--root', options.root)

  if (options.protocol === 'https')
    args.push('--https')

  if (options.update)
    args.push('--update')

  if (options.yes || forceYes)
    args.push('--yes')

  return args.map(shellQuote).join(' ')
}

function printManifestCommandHint(options: ResolvedCloneManifestProjectsOptions, effectiveDryRun: boolean): void {
  console.log(`Selected command: ${formatManifestCommand(options)}`)

  if (effectiveDryRun)
    console.log(`Clone after review: ${formatManifestCommand(options, true)}`)
}

function getConfiguredGhqRoots(): string[] {
  if (!commandExists('ghq'))
    return []

  const result = runCommand('git', ['config', '--get-all', 'ghq.root'])
  if (result.error || result.status !== 0)
    return []

  return result.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(resolveProjectRoot)
}

function canUseGhq(root: string): boolean {
  const resolvedRoot = resolveProjectRoot(root)
  const [primaryRoot] = getConfiguredGhqRoots()
  return primaryRoot === resolvedRoot
}

function cloneWithGhq(repository: ProjectRepository, options: CloneProjectsOptions): void {
  const args = ['get']

  if (options.update)
    args.push('--update')

  args.push(repository.cloneUrl)
  ensureCommandSuccess('ghq', args)
}

function cloneWithGit(targetPath: string, repository: ProjectRepository): void {
  if (fs.existsSync(targetPath)) {
    ensureCommandSuccess('git', ['-C', targetPath, 'pull', '--ff-only'])
    return
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  ensureCommandSuccess('git', ['clone', repository.cloneUrl, targetPath])
}

function cloneRepository(repository: ProjectRepository, options: CloneProjectsOptions, useGhq: boolean): CloneResult {
  const root = repository.root || options.root
  const plan = getRepositoryPlan(repository, root, options.update)
  const { action, targetPath } = plan
  const effectiveUseGhq = useGhq && repository.preferGhq !== false

  if (plan.attention) {
    return {
      repository,
      status: 'skipped',
      message: `${options.dryRun || !options.yes ? '[dry-run] ' : ''}Needs attention before update: ${targetPath} (${plan.attention})`,
    }
  }

  if (options.dryRun || !options.yes) {
    const dryPrefix = '[dry-run]'
    if (action === 'skip') {
      return {
        repository,
        status: 'skipped',
        message: `${dryPrefix} Already exists: ${targetPath}`,
      }
    }

    return {
      repository,
      status: action === 'update' ? 'updated' : 'created',
      message: `${dryPrefix} Would ${action}: ${repository.cloneUrl} -> ${targetPath}`,
    }
  }

  if (action === 'skip') {
    return {
      repository,
      status: 'skipped',
      message: `Already exists: ${targetPath}`,
    }
  }

  try {
    if (effectiveUseGhq)
      cloneWithGhq(repository, options)
    else
      cloneWithGit(targetPath, repository)

    return {
      repository,
      status: action === 'update' ? 'updated' : 'created',
      message: `${action === 'update' ? 'Updated' : 'Cloned'}: ${targetPath}`,
    }
  }
  catch (error) {
    return {
      repository,
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

function printCloneResults(results: CloneResult[]) {
  for (const result of results) {
    const icon = result.status === 'created'
      ? '+'
      : result.status === 'updated'
        ? '~'
        : result.status === 'skipped'
          ? '-'
          : 'x'

    const pushedAt = result.repository.pushedAt ? ` (${result.repository.pushedAt.slice(0, 10)})` : ''
    const label = result.repository.displayName || result.repository.name
    console.log(`  ${icon} ${label}${pushedAt}: ${result.message}`)
  }

  return {
    created: results.filter(result => result.status === 'created').length,
    updated: results.filter(result => result.status === 'updated').length,
    skipped: results.filter(result => result.status === 'skipped').length,
    errors: results.filter(result => result.status === 'error').length,
  }
}

function formatManifestValidationIssues(label: string, issues: ManifestValidationIssue[]): string {
  const lines = [
    `Invalid project manifest: ${label}`,
    '',
  ]

  for (const issue of issues) {
    lines.push(`  - ${issue.path}`)
    lines.push(`    ${issue.message}`)
    if (issue.hint)
      lines.push(`    Hint: ${issue.hint}`)
  }

  return lines.join('\n')
}

function pushManifestIssue(issues: ManifestValidationIssue[], path: string, message: string, hint?: string): void {
  issues.push({ path, message, hint })
}

function isGitRepository(repositoryPath: string): boolean {
  if (!fs.existsSync(path.join(repositoryPath, '.git')))
    return false

  const result = runCommand('git', ['-C', repositoryPath, 'rev-parse', '--is-inside-work-tree'])
  return result.status === 0 && result.stdout.trim() === 'true'
}

function discoverGitRepositories(root: string, maxDepth: number): string[] {
  const repositories: string[] = []
  const seenRealPaths = new Set<string>()

  function walk(directory: string, depth: number): void {
    if (depth > maxDepth)
      return

    let stat: fs.Stats
    try {
      stat = fs.statSync(directory)
    }
    catch {
      return
    }

    if (!stat.isDirectory())
      return

    let realPath: string
    try {
      realPath = fs.realpathSync(directory)
    }
    catch {
      return
    }

    if (seenRealPaths.has(realPath))
      return

    seenRealPaths.add(realPath)

    if (isGitRepository(directory)) {
      repositories.push(directory)
      return
    }

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    }
    catch {
      return
    }

    for (const entry of entries) {
      if (!entry.isDirectory())
        continue

      const childPath = path.join(directory, entry.name)
      if (SKIPPED_SCAN_DIRECTORIES.has(entry.name) && !isGitRepository(childPath))
        continue

      walk(childPath, depth + 1)
    }
  }

  walk(root, 0)
  return repositories.sort((a, b) => a.localeCompare(b))
}

function parseBranchStatus(line: string) {
  const branchStatus = line.replace(/^## /, '')
  const [trackingPart, metadataPart = ''] = branchStatus.split(' [')
  const [branchPart, upstreamPart] = trackingPart.split('...')
  const upstream = upstreamPart || null
  const detached = branchPart === 'HEAD' || branchPart.startsWith('HEAD ')
  const branch = branchPart.startsWith('No commits yet on ')
    ? branchPart.replace('No commits yet on ', '')
    : branchPart || null

  return {
    branch,
    upstream,
    detached,
    upstreamGone: /\bgone\b/.test(metadataPart),
    ahead: Number(metadataPart.match(/\bahead (\d+)/)?.[1] || 0),
    behind: Number(metadataPart.match(/\bbehind (\d+)/)?.[1] || 0),
  }
}

function parseGitStatusOutput(stdout: string) {
  const lines = stdout.split('\n').filter(Boolean)
  const branchLine = lines.find(line => line.startsWith('## '))
  const branchStatus = branchLine
    ? parseBranchStatus(branchLine)
    : {
        branch: null,
        upstream: null,
        detached: false,
        upstreamGone: false,
        ahead: 0,
        behind: 0,
      }

  let staged = 0
  let unstaged = 0
  let untracked = 0

  for (const line of lines) {
    if (line.startsWith('## '))
      continue

    const indexStatus = line[0]
    const workTreeStatus = line[1]

    if (indexStatus === '?' && workTreeStatus === '?') {
      untracked += 1
      continue
    }

    if (indexStatus && indexStatus !== ' ')
      staged += 1

    if (workTreeStatus && workTreeStatus !== ' ')
      unstaged += 1
  }

  return {
    ...branchStatus,
    staged,
    unstaged,
    untracked,
  }
}

function getCommandErrorMessage(command: string, args: string[], result: CommandResult): string {
  if (result.error) {
    if (result.error.code === 'ENOENT')
      return `${command} is not installed or is not available in PATH`

    return result.error.message
  }

  const details = (result.stderr || result.stdout).trim()
  return `${command} ${args.join(' ')} failed${details ? `: ${details}` : ''}`
}

function fetchGitRepository(repositoryPath: string): Pick<ProjectInspection, 'fetchStatus' | 'fetchError'> {
  const remoteArgs = ['-C', repositoryPath, 'remote']
  const remoteResult = runCommand('git', remoteArgs)
  if (remoteResult.error || remoteResult.status !== 0) {
    return {
      fetchStatus: 'error',
      fetchError: getCommandErrorMessage('git', remoteArgs, remoteResult),
    }
  }

  if (!remoteResult.stdout.split('\n').some(Boolean)) {
    return {
      fetchStatus: 'skipped',
      fetchError: null,
    }
  }

  const fetchArgs = ['-C', repositoryPath, 'fetch', '--all', '--prune', '--quiet']
  const fetchResult = runCommand('git', fetchArgs, {
    GIT_TERMINAL_PROMPT: '0',
  }, {
    timeout: 30_000,
  })

  if (fetchResult.error || fetchResult.status !== 0) {
    return {
      fetchStatus: 'error',
      fetchError: getCommandErrorMessage('git', fetchArgs, fetchResult),
    }
  }

  return {
    fetchStatus: 'ok',
    fetchError: null,
  }
}

function inspectGitRepository(repositoryPath: string, fetch = false): ProjectInspection {
  const fetchInspection = fetch
    ? fetchGitRepository(repositoryPath)
    : {
        fetchStatus: 'not-requested' as const,
        fetchError: null,
      }
  const statusArgs = ['-C', repositoryPath, 'status', '--porcelain=v1', '--branch', '--untracked-files=all']
  const statusResult = runCommand('git', statusArgs)
  if (statusResult.error || statusResult.status !== 0) {
    return {
      path: repositoryPath,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      stashes: 0,
      hasHead: false,
      detached: false,
      upstreamGone: false,
      ...fetchInspection,
      error: getCommandErrorMessage('git', statusArgs, statusResult),
    }
  }

  const parsedStatus = parseGitStatusOutput(statusResult.stdout)
  const stashResult = runCommand('git', ['-C', repositoryPath, 'stash', 'list'])
  const headResult = runCommand('git', ['-C', repositoryPath, 'rev-parse', '--verify', 'HEAD'])

  return {
    path: repositoryPath,
    branch: parsedStatus.branch,
    upstream: parsedStatus.upstream,
    ahead: parsedStatus.ahead,
    behind: parsedStatus.behind,
    staged: parsedStatus.staged,
    unstaged: parsedStatus.unstaged,
    untracked: parsedStatus.untracked,
    stashes: stashResult.status === 0
      ? stashResult.stdout.split('\n').filter(Boolean).length
      : 0,
    hasHead: headResult.status === 0,
    detached: parsedStatus.detached,
    upstreamGone: parsedStatus.upstreamGone,
    ...fetchInspection,
    error: stashResult.error || stashResult.status !== 0
      ? getCommandErrorMessage('git', ['-C', repositoryPath, 'stash', 'list'], stashResult)
      : null,
  }
}

function hasProjectError(inspection: ProjectInspection): boolean {
  return Boolean(inspection.error || inspection.fetchError)
}

function hasProjectAttention(inspection: ProjectInspection): boolean {
  return Boolean(
    hasProjectError(inspection)
    || inspection.staged > 0
    || inspection.unstaged > 0
    || inspection.untracked > 0
    || inspection.ahead > 0
    || inspection.stashes > 0
    || inspection.upstreamGone
    || (inspection.hasHead && !inspection.detached && !inspection.upstream),
  )
}

function getProjectRelativePath(root: string, repositoryPath: string): string {
  const relativePath = path.relative(root, repositoryPath)
  return relativePath || '.'
}

function formatInspectionPath(root: string, repositoryPath: string): string {
  const relativePath = getProjectRelativePath(root, repositoryPath)
  return relativePath === '.' ? repositoryPath : relativePath
}

function formatBranchLabel(inspection: ProjectInspection): string {
  if (!inspection.branch)
    return ''

  const upstream = inspection.upstream ? ` -> ${inspection.upstream}` : ''
  return ` [${inspection.branch}${upstream}]`
}

function formatInspectionDetails(inspection: ProjectInspection): string {
  const details: string[] = []

  if (inspection.error)
    details.push(`error: ${inspection.error}`)

  if (inspection.fetchError)
    details.push(`fetch error: ${inspection.fetchError}`)

  if (inspection.staged > 0)
    details.push(`${inspection.staged} staged`)

  if (inspection.unstaged > 0)
    details.push(`${inspection.unstaged} unstaged`)

  if (inspection.untracked > 0)
    details.push(`${inspection.untracked} untracked`)

  if (inspection.ahead > 0)
    details.push(`${inspection.ahead} unpushed`)

  if (inspection.stashes > 0)
    details.push(`${inspection.stashes} stash`)

  if (inspection.upstreamGone)
    details.push('upstream gone')
  else if (inspection.hasHead && !inspection.detached && !inspection.upstream)
    details.push('no upstream')

  if (details.length === 0)
    details.push('clean')

  if (inspection.behind > 0)
    details.push(`${inspection.behind} behind`)

  return details.join(', ')
}

function getProjectPullAttention(inspection: ProjectInspection): string | null {
  if (hasProjectError(inspection))
    return formatInspectionDetails(inspection)

  if (!inspection.hasHead)
    return 'no commits'

  if (inspection.detached)
    return 'detached HEAD'

  if (hasProjectAttention(inspection))
    return formatInspectionDetails(inspection)

  return null
}

function getGitHead(repositoryPath: string): string | null {
  const result = runCommand('git', ['-C', repositoryPath, 'rev-parse', '--verify', 'HEAD'])
  if (result.error || result.status !== 0)
    return null

  return result.stdout.trim() || null
}

function pullProjectRepository(repositoryPath: string, dryRun: boolean): ProjectPullResult {
  const inspection = inspectGitRepository(repositoryPath)
  const attention = getProjectPullAttention(inspection)
  if (attention) {
    return {
      path: repositoryPath,
      status: 'skipped',
      message: `Needs attention before pull: ${attention}`,
    }
  }

  if (dryRun) {
    return {
      path: repositoryPath,
      status: 'planned',
      message: `[dry-run] Would pull --ff-only from ${inspection.upstream}`,
    }
  }

  const beforeHead = getGitHead(repositoryPath)
  const pullArgs = ['-C', repositoryPath, 'pull', '--ff-only']
  const pullResult = runCommand('git', pullArgs, {
    GIT_TERMINAL_PROMPT: '0',
  }, {
    timeout: 60_000,
  })

  if (pullResult.error || pullResult.status !== 0) {
    return {
      path: repositoryPath,
      status: 'error',
      message: getCommandErrorMessage('git', pullArgs, pullResult),
    }
  }

  const afterHead = getGitHead(repositoryPath)
  if (!beforeHead || !afterHead) {
    return {
      path: repositoryPath,
      status: 'error',
      message: 'Could not verify repository HEAD after pull',
    }
  }

  const changed = beforeHead !== afterHead
  const count = changed ? runCommand('git', ['-C', repositoryPath, 'rev-list', '--count', `${beforeHead}..${afterHead}`]) : null
  const commits = count ? (count.status === 0 ? Number(count.stdout.trim()) : undefined) : 0
  return {
    path: repositoryPath,
    status: changed ? 'updated' : 'unchanged',
    beforeHead,
    afterHead,
    commits,
    message: changed ? 'Updated with fast-forward pull' : 'Already up to date',
  }
}

function reportProjectPull(root: string, results: ProjectPullResult[], dryRun: boolean, options: PullProjectsOptions) {
  const summary = {
    total: results.length,
    planned: results.filter(result => result.status === 'planned').length,
    updated: results.filter(result => result.status === 'updated').length,
    unchanged: results.filter(result => result.status === 'unchanged').length,
    skipped: results.filter(result => result.status === 'skipped').length,
    errors: results.filter(result => result.status === 'error').length,
  }
  if (options.json) {
    const repositories = results.map(result => ({ ...result, repository: formatInspectionPath(root, result.path) }))
    console.log(JSON.stringify({ version: 1, root, dryRun, summary, repositories }))
    return summary
  }

  const styles = {
    planned: ['PULL', colors.cyan],
    updated: ['UPDATED', colors.green],
    error: ['ERROR', colors.red],
    skipped: ['SKIP', colors.yellow],
    unchanged: ['CURRENT', colors.dim],
  } as const
  for (const [status, [label, color]] of Object.entries(styles)) {
    if (status === 'unchanged' && !options.all)
      continue
    for (const result of results) {
      if (result.status !== status)
        continue
      const repository = colors.bold(formatInspectionPath(root, result.path))
      const range = status === 'updated'
        ? `${result.beforeHead?.slice(0, 8)}..${result.afterHead?.slice(0, 8)} ${result.commits === undefined ? '' : `(+${result.commits}) `}`
        : ''
      console.log(`  ${color(label.padEnd(7))} ${repository}  ${color(range + result.message)}`)
    }
  }
  return summary
}

function canPromptForProjectPull(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI)
}

function getVisibleProjectInspections(inspections: ProjectInspection[], showAll: boolean) {
  return showAll
    ? inspections
    : inspections.filter(hasProjectAttention)
}

function getProjectStatusSummary(inspections: ProjectInspection[], visible: number) {
  return {
    repositories: inspections.length,
    visible,
    attention: inspections.filter(hasProjectAttention).length,
    errors: inspections.filter(hasProjectError).length,
  }
}

function printProjectStatusResults(root: string, inspections: ProjectInspection[], showAll: boolean) {
  const visibleInspections = getVisibleProjectInspections(inspections, showAll)

  for (const inspection of visibleInspections) {
    const icon = hasProjectAttention(inspection) ? '!' : '-'
    const label = formatInspectionPath(root, inspection.path)
    console.log(`  ${icon} ${label}${formatBranchLabel(inspection)}: ${formatInspectionDetails(inspection)}`)
  }

  return getProjectStatusSummary(inspections, visibleInspections.length)
}

function formatProjectStatusJson(root: string, inspections: ProjectInspection[], options: ProjectStatusOptions) {
  const visibleInspections = getVisibleProjectInspections(inspections, options.all)
  return {
    root,
    maxDepth: options.maxDepth,
    all: options.all,
    check: options.check,
    fetch: options.fetch,
    summary: getProjectStatusSummary(inspections, visibleInspections.length),
    repositories: visibleInspections.map(inspection => ({
      path: inspection.path,
      relativePath: getProjectRelativePath(root, inspection.path),
      branch: inspection.branch,
      upstream: inspection.upstream,
      ahead: inspection.ahead,
      behind: inspection.behind,
      staged: inspection.staged,
      unstaged: inspection.unstaged,
      untracked: inspection.untracked,
      stashes: inspection.stashes,
      hasHead: inspection.hasHead,
      detached: inspection.detached,
      upstreamGone: inspection.upstreamGone,
      fetchStatus: inspection.fetchStatus,
      fetchError: inspection.fetchError,
      error: inspection.error,
      needsAttention: hasProjectAttention(inspection),
      details: formatInspectionDetails(inspection),
    })),
  }
}

function printProjectStatusJson(root: string, inspections: ProjectInspection[], options: ProjectStatusOptions) {
  const payload = formatProjectStatusJson(root, inspections, options)
  console.log(JSON.stringify(payload, null, 2))
  return payload.summary
}

function printProjectStatusJsonError(root: string, rawOptions: Partial<ProjectStatusOptions>, message: string) {
  console.log(JSON.stringify({
    root,
    maxDepth: rawOptions.maxDepth ?? DEFAULT_STATUS_MAX_DEPTH,
    all: rawOptions.all ?? false,
    check: rawOptions.check ?? false,
    fetch: rawOptions.fetch ?? false,
    error: message,
    summary: {
      repositories: 0,
      visible: 0,
      attention: 0,
      errors: 1,
    },
    repositories: [],
  }, null, 2))
}

function getOriginRemoteUrl(repositoryPath: string): string | null {
  const result = runCommand('git', ['-C', repositoryPath, 'remote', 'get-url', 'origin'])
  if (result.error || result.status !== 0)
    return null

  return result.stdout.trim() || null
}

function isSamePath(firstPath: string, secondPath: string): boolean {
  return path.resolve(firstPath) === path.resolve(secondPath)
}

function getMigrationPlan(root: string, repositoryPath: string): ProjectMigrationPlan {
  const originUrl = getOriginRemoteUrl(repositoryPath)
  if (!originUrl) {
    return {
      action: 'skip',
      sourcePath: repositoryPath,
      reason: 'missing origin remote',
    }
  }

  const projectName = inferProjectNameFromUrl(originUrl)
  if (!projectName) {
    return {
      action: 'skip',
      sourcePath: repositoryPath,
      reason: 'could not infer target path from origin remote',
    }
  }

  const targetPath = projectTargetPath(root, projectName)
  if (isSamePath(repositoryPath, targetPath)) {
    return {
      action: 'skip',
      sourcePath: repositoryPath,
      targetPath,
      reason: 'already canonical',
    }
  }

  if (fs.existsSync(targetPath)) {
    return {
      action: 'skip',
      sourcePath: repositoryPath,
      targetPath,
      reason: 'target path already exists',
    }
  }

  const inspection = inspectGitRepository(repositoryPath)
  if (hasProjectAttention(inspection)) {
    return {
      action: 'skip',
      sourcePath: repositoryPath,
      targetPath,
      reason: `needs attention: ${formatInspectionDetails(inspection)}`,
    }
  }

  return {
    action: 'move',
    sourcePath: repositoryPath,
    targetPath,
  }
}

function shouldShowMigrationResult(result: ProjectMigrationResult, showAll: boolean): boolean {
  return showAll
    || result.status !== 'skipped'
    || result.plan.reason !== 'already canonical'
}

function formatMigrationPath(root: string, repositoryPath: string | undefined): string {
  return repositoryPath ? formatInspectionPath(root, repositoryPath) : ''
}

function migrateRepository(plan: ProjectMigrationPlan, dryRun: boolean): ProjectMigrationResult {
  if (plan.action === 'skip') {
    return {
      status: 'skipped',
      plan,
      message: plan.reason || 'skipped',
    }
  }

  if (!plan.targetPath) {
    return {
      status: 'error',
      plan,
      message: 'missing target path',
    }
  }

  if (dryRun) {
    return {
      status: 'moved',
      plan,
      message: '[dry-run] Would move',
    }
  }

  try {
    fs.mkdirSync(path.dirname(plan.targetPath), { recursive: true })
    fs.renameSync(plan.sourcePath, plan.targetPath)
    return {
      status: 'moved',
      plan,
      message: 'Moved',
    }
  }
  catch (error) {
    return {
      status: 'error',
      plan,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

function markDuplicateMigrationTargets(plans: ProjectMigrationPlan[]): ProjectMigrationPlan[] {
  const targetSources = new Map<string, string[]>()

  for (const plan of plans) {
    if (plan.action !== 'move' || !plan.targetPath)
      continue

    const targetKey = path.resolve(plan.targetPath)
    targetSources.set(targetKey, [
      ...(targetSources.get(targetKey) || []),
      plan.sourcePath,
    ])
  }

  return plans.map((plan) => {
    if (plan.action !== 'move' || !plan.targetPath)
      return plan

    const sources = targetSources.get(path.resolve(plan.targetPath)) || []
    if (sources.length <= 1)
      return plan

    return {
      ...plan,
      action: 'skip',
      reason: 'duplicate target path in migration plan',
    }
  })
}

function printMigrationResults(root: string, results: ProjectMigrationResult[], showAll: boolean) {
  for (const result of results) {
    if (!shouldShowMigrationResult(result, showAll))
      continue

    const icon = result.status === 'moved'
      ? '+'
      : result.status === 'error'
        ? 'x'
        : '!'
    const source = formatMigrationPath(root, result.plan.sourcePath)
    const target = formatMigrationPath(root, result.plan.targetPath)
    const pathLabel = target ? `${source} -> ${target}` : source
    console.log(`  ${icon} ${pathLabel}: ${result.message}`)
  }

  return {
    moved: results.filter(result => result.status === 'moved').length,
    skipped: results.filter(result => result.status === 'skipped').length,
    errors: results.filter(result => result.status === 'error').length,
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readManifestString(record: UnknownRecord, key: string, path: string, issues: ManifestValidationIssue[]): string | undefined {
  if (!(key in record)) {
    return undefined
  }

  const value = record[key]
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) {
      return trimmed
    }

    pushManifestIssue(issues, path, 'Expected a non-empty string.')
    return undefined
  }

  pushManifestIssue(issues, path, 'Expected a string.')
  return undefined
}

function readManifestEntryString(record: UnknownRecord, key: string): string | undefined {
  if (!(key in record)) {
    return undefined
  }

  const value = record[key]
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) {
      return trimmed
    }

    throw new ManifestEntryError(`${key} must be a non-empty string.`)
  }

  throw new ManifestEntryError(`${key} must be a string.`)
}

function readManifestEntryAliases(record: UnknownRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = readManifestEntryString(record, key)
    if (value)
      return value
  }
  return undefined
}

function inferProjectNameFromUrl(value: string): string | undefined {
  const trimmed = value.trim()

  try {
    const parsed = new URL(trimmed)
    if (parsed.hostname && parsed.pathname) {
      const pathname = trimGitSuffix(decodeURIComponent(parsed.pathname))
      if (pathname) {
        return normalizeProjectName(`${parsed.hostname}/${pathname}`)
      }
    }
  }
  catch {
    // Fall through to SSH scp-like and host/path forms.
  }

  const scpLike = trimmed.match(/^(?:[^@/\s]+@)?([^:\s/]+):(.+)$/)
  if (scpLike) {
    return normalizeProjectName(`${scpLike[1]}/${trimGitSuffix(scpLike[2])}`)
  }

  const slashIndex = trimmed.indexOf('/')
  if (slashIndex > 0) {
    const host = trimmed.slice(0, slashIndex)
    const projectPath = trimmed.slice(slashIndex + 1)
    if (host.includes('.') && projectPath) {
      return normalizeProjectName(`${host}/${trimGitSuffix(projectPath)}`)
    }
  }

  return undefined
}

function projectNameToCloneUrl(name: string, protocol: CloneProtocol): string {
  const normalizedName = normalizeProjectName(name)
  const [host, ...parts] = normalizedName.split('/')

  if (!host || parts.length === 0) {
    throw new ManifestEntryError(
      `Cannot infer a clone URL from "${name}".`,
      'Use a host-qualified path such as git.example.com/example/service, or add url/sshUrl/httpsUrl.',
    )
  }

  const repositoryPath = parts.join('/')
  return protocol === 'https'
    ? `https://${host}/${repositoryPath}.git`
    : `git@${host}:${repositoryPath}.git`
}

function isHostQualifiedProjectName(name: string): boolean {
  const [host, ...parts] = normalizeProjectName(name).split('/')
  return Boolean(host?.includes('.') && parts.length > 0)
}

function resolveHostQualifiedProjectName(name: string, host: string | undefined): string {
  const normalizedName = normalizeProjectName(name)

  if (isHostQualifiedProjectName(normalizedName)) {
    return normalizedName
  }

  if (host) {
    return normalizeProjectName(`${host}/${normalizedName}`)
  }

  throw new ManifestEntryError(
    'Short project paths require a manifest or group host.',
    'Add host: git.example.com to the manifest/group, or use git.example.com/<group>/<repo>.',
  )
}

function shouldUseGhqForTarget(name: string, cloneUrl: string): boolean {
  const inferredName = inferProjectNameFromUrl(cloneUrl)
  return Boolean(inferredName && normalizeProjectName(name) === inferredName)
}

function parseManifestRepository(entry: unknown, groupName: string, protocol: CloneProtocol, host?: string): ProjectRepository {
  if (typeof entry === 'string') {
    const value = entry.trim()
    if (!value) {
      throw new ManifestEntryError(
        'Expected a non-empty Git URL, project path, or repository object.',
        'Use example/service with a group host, or git.example.com/example/service.',
      )
    }

    const isUrl = isGitRepositorySource(value)
    const name = isUrl
      ? inferProjectNameFromUrl(value)
      : resolveHostQualifiedProjectName(value, host)
    if (!name) {
      throw new ManifestEntryError(
        'Cannot infer a target path from this Git URL.',
        'Use an object entry with name: git.example.com/<group>/<repo>.',
      )
    }

    const cloneUrl = isUrl ? value : projectNameToCloneUrl(name, protocol)

    return {
      name,
      cloneUrl,
      displayName: name,
      hint: groupName === 'default' ? undefined : groupName,
      preferGhq: shouldUseGhqForTarget(name, cloneUrl),
    }
  }

  if (!isRecord(entry))
    throw new ManifestEntryError('Expected a string or an object.')

  const rawName = readManifestEntryAliases(entry, projectRepositoryFields.name)
  const description = readManifestEntryAliases(entry, projectRepositoryFields.description)
  const repositoryPath = readManifestEntryAliases(entry, projectRepositoryFields.path)
  const sshUrl = readManifestEntryAliases(entry, projectRepositoryFields.sshUrl)
  const httpsUrl = readManifestEntryAliases(entry, projectRepositoryFields.httpsUrl)
  const url = readManifestEntryAliases(entry, projectRepositoryFields.url)
  const inferredUrlName = [sshUrl, httpsUrl, url]
    .map(value => value ? inferProjectNameFromUrl(value) : undefined)
    .find(Boolean)
  const remoteName = repositoryPath
    ? resolveHostQualifiedProjectName(repositoryPath, host)
    : rawName
      ? resolveHostQualifiedProjectName(rawName, host)
      : inferredUrlName
  const cloneUrl = protocol === 'https'
    ? httpsUrl || url || sshUrl || (remoteName ? projectNameToCloneUrl(remoteName, protocol) : undefined)
    : sshUrl || url || httpsUrl || (remoteName ? projectNameToCloneUrl(remoteName, protocol) : undefined)

  if (!cloneUrl) {
    throw new ManifestEntryError(
      'Missing clone URL or repository path.',
      'Define url/sshUrl/httpsUrl, or use name/path with a manifest/group host.',
    )
  }

  const resolvedName = rawName
    ? repositoryPath ? normalizeProjectName(rawName) : resolveHostQualifiedProjectName(rawName, host)
    : inferProjectNameFromUrl(cloneUrl)
  if (!resolvedName) {
    throw new ManifestEntryError(
      `Cannot infer target path from ${cloneUrl}.`,
      'Add name: git.example.com/<group>/<repo> to this repository entry.',
    )
  }

  return {
    name: resolvedName,
    cloneUrl,
    displayName: resolvedName,
    hint: [groupName === 'default' ? '' : groupName, description || ''].filter(Boolean).join(', ') || undefined,
    preferGhq: shouldUseGhqForTarget(resolvedName, cloneUrl),
  }
}

function getManifestGroups(manifest: unknown, issues: ManifestValidationIssue[], safePaths = false): ManifestGroup[] {
  if (!isRecord(manifest)) {
    pushManifestIssue(
      issues,
      '$',
      'Expected a YAML object.',
      'Use groups: { common: { host, repositories } } or a top-level repositories list.',
    )
    return []
  }

  const groups: ManifestGroup[] = []
  if (Array.isArray(manifest.repositories)) {
    groups.push({ name: 'default', path: '$', record: manifest })
  }
  else if ('repositories' in manifest) {
    pushManifestIssue(issues, 'repositories', 'Expected an array.')
  }

  if (manifest.groups !== undefined) {
    if (!isRecord(manifest.groups)) {
      pushManifestIssue(issues, 'groups', 'Expected an object.')
    }
    else {
      for (const [index, [groupName, group]] of Object.entries(manifest.groups).entries()) {
        const groupPath = safePaths ? `groups[${index}]` : `groups.${groupName}`

        if (!groupName.trim()) {
          pushManifestIssue(issues, 'groups', 'Group names must be non-empty strings.')
          continue
        }

        if (!isRecord(group)) {
          pushManifestIssue(issues, groupPath, 'Expected an object.')
          continue
        }

        groups.push({ name: groupName, path: groupPath, record: group })
      }
    }
  }

  if (groups.length === 0) {
    pushManifestIssue(
      issues,
      '$',
      'Expected repositories or groups.',
      'Add groups.common.repositories, or a top-level repositories array.',
    )
  }

  return groups
}

function collectManifestRepositories(manifest: unknown, options: ResolvedCloneManifestProjectsOptions, label: string, validation?: { safePaths: boolean, targetPath: (root: string, name: string) => string }): ProjectRepository[] {
  const issues: ManifestValidationIssue[] = []
  const manifestRoot = isRecord(manifest) ? readManifestString(manifest, 'root', 'root', issues) : undefined
  const manifestHost = isRecord(manifest) ? readManifestString(manifest, 'host', 'host', issues) : undefined
  const groups = getManifestGroups(manifest, issues, validation?.safePaths)
  const requestedGroups = new Set(options.groups)
  const availableGroups = new Set(groups.map(group => group.name))

  for (const groupName of requestedGroups) {
    if (!availableGroups.has(groupName)) {
      const available = [...availableGroups].join(', ') || 'none'
      pushManifestIssue(
        issues,
        `--group ${groupName}`,
        'Group not found.',
        `Available groups: ${available}.`,
      )
    }
  }

  const selectedGroups = requestedGroups.size
    ? groups.filter(group => requestedGroups.has(group.name))
    : groups

  const repositories: ProjectRepository[] = []
  const seenTargets = new Map<string, string>()

  for (const group of selectedGroups) {
    const repositoriesPath = group.path === '$' ? 'repositories' : `${group.path}.repositories`
    if (!Array.isArray(group.record.repositories)) {
      pushManifestIssue(
        issues,
        repositoriesPath,
        'Expected an array.',
        'Add repositories: [] or list repository entries under this group.',
      )
      continue
    }

    const root = options.rootOverride
      || readManifestString(group.record, 'root', group.path === '$' ? 'root' : `${group.path}.root`, issues)
      || manifestRoot
      || options.root
    const host = readManifestString(group.record, 'host', group.path === '$' ? 'host' : `${group.path}.host`, issues) || manifestHost

    for (const [index, entry] of group.record.repositories.entries()) {
      const sourcePath = `${repositoriesPath}[${index}]`
      try {
        const repository = {
          ...parseManifestRepository(entry, group.name, options.protocol, host),
          root,
          sourcePath,
        }
        const targetPath = validation ? validation.targetPath(root, repository.name) : projectTargetPath(root, repository.name)
        const previousSourcePath = seenTargets.get(targetPath)
        if (previousSourcePath) {
          pushManifestIssue(
            issues,
            sourcePath,
            `Duplicate target path: ${targetPath}`,
            `First defined at ${previousSourcePath}. Change name/root/path to avoid cloning two repositories to the same directory.`,
          )
        }
        else {
          seenTargets.set(targetPath, sourcePath)
        }

        repositories.push(repository)
      }
      catch (error) {
        pushManifestIssue(
          issues,
          sourcePath,
          error instanceof Error ? error.message : String(error),
          error instanceof ManifestEntryError ? error.hint : undefined,
        )
      }
    }
  }

  if (issues.length > 0)
    throw new ProjectManifestValidationError(label, issues)

  return repositories
}

function parseProjectManifestContent(content: string): unknown {
  if (Buffer.byteLength(content, 'utf8') > 256 * 1024)
    throw new Error('Project manifest exceeds content limit')
  const document = parseYaml(content, { prettyErrors: false, logLevel: 'silent' })
  if (document.errors.length || document.warnings.length)
    throw new Error('Project manifest YAML is invalid')
  let manifest: unknown
  try {
    manifest = document.toJS({ maxAliasCount: 20 })
  }
  catch { throw new Error('Project manifest YAML is invalid') }
  const active = new Set<object>()
  let nodes = 0
  const visit = (value: unknown, depth: number) => {
    if (++nodes > 10000 || depth > 32)
      throw new Error('Project manifest exceeds structure limit')
    if (!value || typeof value !== 'object')
      return
    if (active.has(value))
      throw new Error('Project manifest YAML is invalid')
    active.add(value)
    for (const item of Array.isArray(value) ? value : Object.values(value))
      visit(item, depth + 1)
    active.delete(value)
  }
  visit(manifest, 0)
  return manifest
}

function safeManifestIssue(issue: ManifestValidationIssue): ProjectManifestValidationReport['issues'][number] {
  const path = /^(?:\$|(?:root|host|repositories|groups)(?:\[\d+\]|\.(?:root|host|repositories))*)$/.test(issue.path) && issue.path.length <= 512 ? issue.path : '$'
  if (issue.message.startsWith('Duplicate target path:'))
    return { code: 'duplicate-target', path, message: 'Repository entries resolve to the same target path.' }
  if (issue.message === 'Short project paths require a manifest or group host.')
    return { code: 'missing-host', path, message: 'A shorthand repository path requires a manifest or group host.' }
  if (issue.message === 'Expected repositories or groups.')
    return { code: 'missing-repositories', path, message: 'Declare repositories or groups in the project manifest.' }
  if (issue.message === 'Missing clone URL or repository path.')
    return { code: 'missing-repository', path, message: 'A repository entry requires a URL or repository path.' }
  if (issue.message.startsWith('Expected ') || /^\w+ must be a (?:non-empty )?string\.$/.test(issue.message))
    return { code: 'invalid-type', path, message: 'A project manifest field has an invalid or empty value.' }
  if (issue.message === 'Group names must be non-empty strings.')
    return { code: 'invalid-group', path, message: 'Group names must be non-empty strings.' }
  return { code: 'invalid-repository', path, message: 'A repository entry cannot resolve a valid target path.' }
}

/** Validate only supplied YAML text, without reading configuration, resolving HOME, probing dependencies or executing commands. */
export function validateProjectManifest(content: string): ProjectManifestValidationReport {
  let manifest: unknown
  try {
    manifest = parseProjectManifestContent(content)
  }
  catch (error) {
    const limited = error instanceof Error && ['Project manifest exceeds content limit', 'Project manifest exceeds structure limit'].includes(error.message)
    return { version: 1, valid: false, issues: [{ code: limited ? 'manifest-limit' : 'invalid-yaml', path: '$', message: limited ? 'Project manifest exceeds the validation limits.' : 'Project manifest YAML is invalid.' }] }
  }
  try {
    const repositories = collectManifestRepositories(manifest, {
      groups: [],
      repositories: [],
      root: '__default_root__',
      protocol: 'ssh',
      validate: true,
      update: false,
      dryRun: true,
      yes: false,
      interactive: false,
    }, 'supplied content', { safePaths: true, targetPath: (root, name) => path.posix.join(root.replace(/\\/g, '/'), ...normalizeProjectName(name).split('/')) })
    return { version: 1, valid: true, issues: [], summary: { repositories: repositories.length, groups: getManifestGroups(manifest, []).length } }
  }
  catch (error) {
    const issues = error instanceof ProjectManifestValidationError ? error.issues.map(safeManifestIssue) : [{ code: 'invalid-manifest', path: '$', message: 'Project manifest could not be validated.' }]
    return { version: 1, valid: false, issues: issues.length <= 100 ? issues : [...issues.slice(0, 99), { code: 'issue-limit', path: '$', message: 'Additional issues exceeded the report limit.' }] }
  }
}

function loadManifest(filePath: string): unknown {
  return parseProjectManifestContent(fs.readFileSync(filePath, 'utf-8'))
}

function hasYamlPathname(url: URL): boolean {
  return /\.ya?ml$/i.test(url.pathname)
}

function normalizeRemoteManifestUrl(source: string): string | undefined {
  const trimmed = source.trim()
  if (!trimmed)
    return undefined

  let url: URL
  try {
    url = new URL(trimmed)
  }
  catch {
    return undefined
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return undefined

  if (url.pathname.endsWith('.git'))
    return undefined

  const pathParts = url.pathname.split('/')
  const blobIndex = pathParts.indexOf('blob')
  if (blobIndex !== -1) {
    pathParts[blobIndex] = 'raw'
    url.pathname = pathParts.join('/')
  }

  if (!hasYamlPathname(url))
    return undefined

  return url.toString()
}

function remoteManifestCachePath(remoteUrl: string): string {
  const hash = createHash('sha256').update(remoteUrl).digest('hex').slice(0, 12)
  const parsed = new URL(remoteUrl)
  const fileName = path.posix.basename(parsed.pathname) || DEFAULT_REMOTE_MANIFEST
  const cacheName = safeCacheName(`${parsed.hostname}-${fileName}`)
  return path.join(getManifestCacheRoot(), `${cacheName}-${hash}`, fileName)
}

function looksLikeHtml(content: string): boolean {
  const start = content.trimStart().slice(0, 64).toLowerCase()
  return start.startsWith('<!doctype html') || start.startsWith('<html')
}

function ensureRemoteManifestFile(remoteUrl: string): ResolvedManifestFile {
  const normalizedUrl = normalizeRemoteManifestUrl(remoteUrl)
  if (!normalizedUrl)
    throw new Error(`Unsupported remote project manifest URL: ${remoteUrl}`)

  const cachePath = remoteManifestCachePath(normalizedUrl)
  fs.mkdirSync(path.dirname(cachePath), { recursive: true })

  const result = ensureCommandSuccess('curl', ['-fsSL', normalizedUrl])
  if (!result.stdout.trim())
    throw new Error(`Remote project manifest is empty: ${normalizedUrl}`)

  if (looksLikeHtml(result.stdout)) {
    throw new Error(
      `Remote project manifest returned HTML instead of YAML: ${normalizedUrl}. `
      + 'If this is a private Git web page, use --repo <git-url> --manifest <path>, or make the URL accessible to curl.',
    )
  }

  fs.writeFileSync(cachePath, result.stdout, 'utf-8')
  return {
    filePath: cachePath,
    label: normalizedUrl,
  }
}

function isGitRepositorySource(source: string): boolean {
  const trimmed = source.trim()
  return /^(?:https?|ssh|git):\/\//.test(trimmed) || /^[^@/\s]+@[^:\s/]+:.+/.test(trimmed)
}

function getManifestCacheRoot(): string {
  const cacheRoot = process.env[PROJECT_MANIFEST_CACHE_ENV]
  if (cacheRoot)
    return resolveProjectRoot(cacheRoot)

  return path.join(getHomeDir(), '.cache', 'workstation', 'project-manifests')
}

function safeCacheName(value: string): string {
  let result = ''
  let previousWasDash = false

  for (const char of value) {
    const isAsciiLetter = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z')
    const isAsciiNumber = char >= '0' && char <= '9'
    const isAllowedSymbol = char === '.' || char === '_' || char === '-'

    if (isAsciiLetter || isAsciiNumber || isAllowedSymbol) {
      result += char
      previousWasDash = false
      continue
    }

    if (!previousWasDash) {
      result += '-'
      previousWasDash = true
    }
  }

  while (result.startsWith('-'))
    result = result.slice(1)

  while (result.endsWith('-'))
    result = result.slice(0, -1)

  return result.slice(0, 80) || 'manifest'
}

function manifestRepoCachePath(repoUrl: string): string {
  const hash = createHash('sha256').update(repoUrl).digest('hex').slice(0, 12)
  const inferredName = inferProjectNameFromUrl(repoUrl)?.split('/').slice(-2).join('-') || 'repo'
  return path.join(getManifestCacheRoot(), `${safeCacheName(inferredName)}-${hash}`)
}

function ensureManifestRepository(repoUrl: string): string {
  const cachePath = manifestRepoCachePath(repoUrl)
  const gitDir = path.join(cachePath, '.git')

  if (fs.existsSync(gitDir)) {
    ensureCommandSuccess('git', ['-C', cachePath, 'pull', '--ff-only'])
    return cachePath
  }

  if (fs.existsSync(cachePath))
    throw new Error(`Manifest cache path exists but is not a Git repository: ${cachePath}`)

  fs.mkdirSync(path.dirname(cachePath), { recursive: true })
  ensureCommandSuccess('git', ['clone', repoUrl, cachePath])
  return cachePath
}

function resolveManifestFileInDirectory(directory: string, manifestPath: string | undefined): string {
  const candidates = manifestPath ? [manifestPath] : [DEFAULT_REMOTE_MANIFEST, 'projects.yml']

  for (const candidate of candidates) {
    const candidatePath = path.resolve(directory, candidate)
    if (fs.existsSync(candidatePath))
      return candidatePath
  }

  throw new Error(`Project manifest not found in ${directory}: ${candidates.join(' or ')}`)
}

function resolveManifestFile(rawOptions: ResolvedCloneManifestProjectsOptions): ResolvedManifestFile {
  let file = rawOptions.file
  let repo = rawOptions.repo
  let remoteUrl: string | undefined

  if (rawOptions.source) {
    if (file || repo)
      throw new Error('Use either a positional manifest source or --file/--repo, not both')

    remoteUrl = normalizeRemoteManifestUrl(rawOptions.source)
    if (remoteUrl)
      repo = undefined
    else if (isGitRepositorySource(rawOptions.source))
      repo = rawOptions.source
    else
      file = rawOptions.source
  }

  if (file && repo)
    throw new Error('Use either --file or --repo, not both')

  if (remoteUrl)
    return ensureRemoteManifestFile(remoteUrl)

  if (repo) {
    const repoPath = ensureManifestRepository(repo)
    const filePath = resolveManifestFileInDirectory(repoPath, rawOptions.manifest)
    return {
      filePath,
      label: `${repo}:${path.relative(repoPath, filePath)}`,
    }
  }

  if (file) {
    const filePath = resolveProjectRoot(file)
    if (!fs.existsSync(filePath))
      throw new Error(`Project manifest file not found: ${filePath}`)

    return {
      filePath,
      label: filePath,
    }
  }

  for (const candidate of LOCAL_MANIFEST_CANDIDATES) {
    const filePath = path.resolve(getRepoRoot(), candidate)
    if (fs.existsSync(filePath)) {
      return {
        filePath,
        label: filePath,
      }
    }
  }

  throw new Error(`Project manifest not found. Create projects.local.yaml or pass --file/--repo.`)
}

export async function cloneActiveProjects(rawOptions: Partial<CloneActiveProjectsOptions> = {}) {
  let options: CloneActiveProjectsOptions
  try {
    options = {
      owner: rawOptions.owner || DEFAULT_OWNER,
      limit: parseLimit(rawOptions.limit ?? getDefaultLimit()),
      root: rawOptions.root || DEFAULT_ROOT,
      protocol: rawOptions.protocol || 'ssh',
      includeForks: rawOptions.includeForks ?? false,
      includeArchived: rawOptions.includeArchived ?? false,
      update: rawOptions.update ?? false,
      dryRun: rawOptions.dryRun ?? false,
      yes: rawOptions.yes ?? false,
      interactive: rawOptions.interactive ?? false,
    }
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }

  const resolvedRoot = resolveProjectRoot(options.root)
  const effectiveDryRun = options.dryRun || !options.yes

  p.intro(`Clone active projects for ${options.owner}`)
  if (effectiveDryRun)
    console.log('Dry-run mode: pass --yes to clone or update repositories')

  const s = p.spinner()
  s.start('Fetching repositories from GitHub...')
  let repositories: ProjectRepository[]
  try {
    repositories = listActiveRepositories(options).map(repository => toProjectRepository(repository, options.protocol))
    s.stop(`Fetched ${repositories.length} repositories`)
  }
  catch (error) {
    s.stop('Failed to fetch repositories')
    console.error(error instanceof Error ? error.message : String(error))
    p.outro('No repositories cloned')
    process.exitCode = 1
    return
  }

  if (repositories.length === 0) {
    p.outro('No repositories found')
    return
  }

  if (options.interactive) {
    const selectedRepositories = await selectRepositories(repositories, effectiveDryRun, options)
    if (selectedRepositories.length === 0) {
      p.outro('No repositories selected')
      return
    }

    if (selectedRepositories.length !== repositories.length)
      console.log(`Selected ${selectedRepositories.length}/${repositories.length} repositories`)

    repositories = selectedRepositories
  }

  const useGhq = canUseGhq(options.root)
  if (useGhq)
    console.log(`Using ghq with configured root: ${resolvedRoot}`)
  else
    console.log(`Using git clone fallback with root: ${resolvedRoot}`)

  const results = repositories.map(repository =>
    cloneRepository(repository, { ...options, dryRun: effectiveDryRun }, useGhq),
  )

  const { created, updated, skipped, errors } = printCloneResults(results)
  const createdLabel = effectiveDryRun ? 'would clone' : 'cloned'
  const updatedLabel = effectiveDryRun ? 'would update' : 'updated'
  p.outro(`Done! ${created} ${createdLabel}, ${updated} ${updatedLabel}, ${skipped} skipped, ${errors} errors`)

  if (errors > 0)
    process.exitCode = 1
}

export async function projectStatus(rawOptions: Partial<ProjectStatusOptions> = {}) {
  let options: ProjectStatusOptions
  try {
    options = {
      root: rawOptions.root || DEFAULT_ROOT,
      all: rawOptions.all ?? false,
      check: rawOptions.check ?? false,
      json: rawOptions.json ?? false,
      fetch: rawOptions.fetch ?? false,
      maxDepth: parseMaxDepth(rawOptions.maxDepth ?? DEFAULT_STATUS_MAX_DEPTH),
    }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (rawOptions.json)
      printProjectStatusJsonError(resolveProjectRoot(rawOptions.root || DEFAULT_ROOT), rawOptions, message)
    else
      console.error(message)
    process.exitCode = 1
    return
  }

  const resolvedRoot = resolveProjectRoot(options.root)

  if (!options.json)
    p.intro(`Inspect local projects under ${resolvedRoot}`)

  if (!fs.existsSync(resolvedRoot)) {
    const message = `Project root does not exist: ${resolvedRoot}`
    if (options.json) {
      printProjectStatusJsonError(resolvedRoot, options, message)
    }
    else {
      console.error(message)
      p.outro('No repositories inspected')
    }
    process.exitCode = 1
    return
  }

  if (!commandExists('git')) {
    const message = 'git is not installed or is not available in PATH'
    if (options.json) {
      printProjectStatusJsonError(resolvedRoot, options, message)
    }
    else {
      console.error(message)
      p.outro('No repositories inspected')
    }
    process.exitCode = 1
    return
  }

  const s = options.json ? null : p.spinner()
  s?.start('Scanning local repositories...')
  const repositories = discoverGitRepositories(resolvedRoot, options.maxDepth)
  s?.stop(`Found ${repositories.length} repositories`)

  if (repositories.length === 0) {
    if (options.json) {
      printProjectStatusJson(resolvedRoot, [], options)
    }
    else {
      p.outro('No git repositories found')
    }
    return
  }

  const inspections = repositories.map(repository => inspectGitRepository(repository, options.fetch))
  const { visible, attention, errors } = options.json
    ? printProjectStatusJson(resolvedRoot, inspections, options)
    : printProjectStatusResults(resolvedRoot, inspections, options.all)

  if (!options.json && !options.all && visible === 0)
    console.log('  - No repositories need attention')

  if (!options.json)
    p.outro(`Done! ${repositories.length} repositories, ${attention} need attention, ${errors} errors`)

  if (errors > 0 || (options.check && attention > 0))
    process.exitCode = 1
}

export async function pullProjects(rawOptions: Partial<PullProjectsOptions> = {}) {
  const resolvedRoot = resolveProjectRoot(rawOptions.root || DEFAULT_PULL_ROOT)
  const dryRun = Boolean(rawOptions.dryRun || !rawOptions.yes)
  const options: PullProjectsOptions = {
    root: resolvedRoot,
    yes: rawOptions.yes ?? false,
    dryRun: rawOptions.dryRun ?? false,
    json: rawOptions.json ?? false,
    all: rawOptions.all ?? false,
    maxDepth: DEFAULT_STATUS_MAX_DEPTH,
  }
  let repositories: string[]
  try {
    options.maxDepth = parseMaxDepth(rawOptions.maxDepth ?? DEFAULT_STATUS_MAX_DEPTH)
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory())
      throw new Error(`Project root does not exist: ${resolvedRoot}`)
    if (!commandExists('git'))
      throw new Error('git is not installed or is not available in PATH')

    const owners = rawOptions.owners?.split(',').map(owner => owner.trim())
    if (owners) {
      const directories = fs.readdirSync(resolvedRoot, { withFileTypes: true }).filter(entry => entry.isDirectory())
      for (const owner of owners) {
        if (!owner || !directories.some(entry => entry.name === owner))
          throw new Error(`Unknown owner directory: ${owner}`)
      }
    }
    if (!options.json)
      p.intro(`Pull local projects under ${resolvedRoot}`)
    const spinner = options.json ? undefined : p.spinner()
    spinner?.start('Scanning local repositories...')
    repositories = owners
      ? [...new Set(owners)].flatMap(owner => discoverGitRepositories(path.join(resolvedRoot, owner), options.maxDepth - 1))
      : discoverGitRepositories(resolvedRoot, options.maxDepth)
    spinner?.stop(`Found ${repositories.length} repositories`)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (options.json)
      console.log(JSON.stringify({ version: 1, root: resolvedRoot, dryRun, error: message }))
    else
      console.error(message)
    process.exitCode = 1
    return
  }

  const canPrompt = !options.json && !options.dryRun && !options.yes && canPromptForProjectPull()
  if (!options.json && dryRun)
    console.log(canPrompt ? 'Review the pull plan, then confirm to continue' : 'Dry-run mode: repositories will not be pulled')

  let repositoriesToPull = repositories
  let previewSkipped = 0

  if (options.dryRun || !options.yes) {
    const previewResults = repositories.map(repository => pullProjectRepository(repository, true))
    const previewSummary = reportProjectPull(resolvedRoot, previewResults, true, options)
    repositoriesToPull = previewResults
      .filter(result => result.status === 'planned')
      .map(result => result.path)
    previewSkipped = previewSummary.skipped

    if (options.json)
      return

    if (!canPrompt) {
      p.outro(`Done! ${previewSummary.planned} would pull, ${previewSummary.skipped} skipped, ${previewSummary.errors} errors`)
      return
    }

    if (repositoriesToPull.length === 0) {
      p.outro(`Done! 0 would pull, ${previewSummary.skipped} skipped, ${previewSummary.errors} errors`)
      return
    }

    const confirmed = await p.confirm({
      message: `Pull ${repositoriesToPull.length} repositories with git pull --ff-only?`,
      initialValue: false,
    })
    if (p.isCancel(confirmed) || !confirmed) {
      p.cancel('Pull cancelled')
      return
    }

    console.log('')
  }

  const results = repositoriesToPull.map(repository => pullProjectRepository(repository, false))
  const { updated, unchanged, skipped, errors } = reportProjectPull(resolvedRoot, results, false, options)
  if (!options.json)
    p.outro(`Done! ${updated} updated, ${unchanged} unchanged, ${previewSkipped + skipped} skipped, ${errors} errors`)

  if (errors > 0)
    process.exitCode = 1
}

export async function projectMigrateLayout(rawOptions: Partial<ProjectMigrateLayoutOptions> = {}) {
  let options: ProjectMigrateLayoutOptions
  try {
    options = {
      root: rawOptions.root || DEFAULT_ROOT,
      all: rawOptions.all ?? false,
      dryRun: rawOptions.dryRun ?? false,
      yes: rawOptions.yes ?? false,
      maxDepth: parseMaxDepth(rawOptions.maxDepth ?? DEFAULT_STATUS_MAX_DEPTH),
    }
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }

  const resolvedRoot = resolveProjectRoot(options.root)
  const effectiveDryRun = options.dryRun || !options.yes

  p.intro(`Migrate project layout under ${resolvedRoot}`)
  if (effectiveDryRun)
    console.log('Dry-run mode: pass --yes to move clean repositories into canonical paths')

  if (!fs.existsSync(resolvedRoot)) {
    console.error(`Project root does not exist: ${resolvedRoot}`)
    p.outro('No repositories migrated')
    process.exitCode = 1
    return
  }

  if (!commandExists('git')) {
    console.error('git is not installed or is not available in PATH')
    p.outro('No repositories migrated')
    process.exitCode = 1
    return
  }

  const s = p.spinner()
  s.start('Scanning local repositories...')
  const repositories = discoverGitRepositories(resolvedRoot, options.maxDepth)
  s.stop(`Found ${repositories.length} repositories`)

  if (repositories.length === 0) {
    p.outro('No git repositories found')
    return
  }

  const plans = markDuplicateMigrationTargets(repositories
    .map(repository => getMigrationPlan(options.root, repository)))
  const results = plans
    .map(plan => migrateRepository(plan, effectiveDryRun))

  const { moved, skipped, errors } = printMigrationResults(resolvedRoot, results, options.all)
  const movedLabel = effectiveDryRun ? 'would move' : 'moved'
  p.outro(`Done! ${moved} ${movedLabel}, ${skipped} skipped, ${errors} errors`)

  if (errors > 0)
    process.exitCode = 1
}

export async function cloneManifestProjects(rawOptions: Partial<CloneManifestProjectsOptions> = {}) {
  let options: ResolvedCloneManifestProjectsOptions = {
    source: rawOptions.source,
    file: rawOptions.file,
    repo: rawOptions.repo,
    manifest: rawOptions.manifest,
    groups: rawOptions.groups || [],
    repositories: rawOptions.repositories || [],
    root: rawOptions.root || DEFAULT_ROOT,
    rootOverride: rawOptions.root,
    protocol: rawOptions.protocol || 'ssh',
    validate: rawOptions.validate ?? false,
    update: rawOptions.update ?? false,
    dryRun: rawOptions.dryRun ?? false,
    yes: rawOptions.yes ?? false,
    interactive: rawOptions.interactive ?? false,
  }

  let effectiveDryRun = options.dryRun || !options.yes

  p.intro(options.validate ? 'Validate project manifest' : 'Clone projects from manifest')
  if (effectiveDryRun && !options.validate)
    console.log('Dry-run mode: pass --yes to clone or update repositories')

  if (options.interactive) {
    options = await chooseManifestSource(options)
    effectiveDryRun = options.dryRun || !options.yes
  }

  const s = p.spinner()
  s.start('Loading project manifest...')
  let repositories: ProjectRepository[]
  let manifestFile: ResolvedManifestFile
  let manifest: unknown
  try {
    manifestFile = resolveManifestFile(options)
    manifest = loadManifest(manifestFile.filePath)
    s.stop(`Loaded project manifest from ${manifestFile.label}`)
  }
  catch (error) {
    s.stop('Failed to load project manifest')
    console.error(error instanceof Error ? error.message : String(error))
    p.outro('No repositories cloned')
    process.exitCode = 1
    return
  }

  if (options.interactive) {
    options = await chooseManifestGroups(manifest, options)
  }

  try {
    repositories = collectManifestRepositories(manifest, options, manifestFile.label)
    repositories = filterManifestRepositories(repositories, options.repositories)
    console.log(`Loaded ${repositories.length} repositories from ${manifestFile.label}`)
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    p.outro('No repositories cloned')
    process.exitCode = 1
    return
  }

  if (repositories.length === 0) {
    p.outro('No repositories found')
    return
  }

  if (options.validate) {
    if (options.interactive)
      printManifestCommandHint(options, false)

    p.outro(`Project manifest is valid! ${repositories.length} repositories`)
    return
  }

  if (options.interactive) {
    const selectedRepositories = await selectRepositories(repositories, effectiveDryRun, options)
    if (selectedRepositories.length === 0) {
      p.outro('No repositories selected')
      return
    }

    if (selectedRepositories.length !== repositories.length)
      console.log(`Selected ${selectedRepositories.length}/${repositories.length} repositories`)

    options = {
      ...options,
      repositories: selectedRepositories.length === repositories.length && options.repositories.length === 0
        ? []
        : selectedRepositories.map(repository => repository.name),
    }
    printManifestCommandHint(options, effectiveDryRun)

    repositories = selectedRepositories
  }

  console.log('Using ghq when a repository root matches the configured ghq.root; otherwise using git clone fallback')

  const results = repositories.map((repository) => {
    const root = repository.root || options.root
    return cloneRepository(repository, { ...options, dryRun: effectiveDryRun, root }, canUseGhq(root))
  })

  const { created, updated, skipped, errors } = printCloneResults(results)
  const createdLabel = effectiveDryRun ? 'would clone' : 'cloned'
  const updatedLabel = effectiveDryRun ? 'would update' : 'updated'
  p.outro(`Done! ${created} ${createdLabel}, ${updated} ${updatedLabel}, ${skipped} skipped, ${errors} errors`)

  if (errors > 0)
    process.exitCode = 1
}
