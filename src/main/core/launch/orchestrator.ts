import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import type { InstanceSettings } from '@shared/instance'
import type { JavaCandidate } from '@shared/java'
import type { LaunchExitReport, LaunchPlan, LaunchState, LaunchStatus } from '@shared/launch'
import { CoreError } from '../errors'
import { nodeFsPort, nodeProcessPort, type FsPort, type ProcessPort } from '../ports'
import { findInstance, type ScannedInstance } from '../instance/scan'
import {
  defaultInstanceSettings,
  readInstanceSettings,
} from '../instance/settings'
import { resolveVersion } from '../version/load'
import { resolveLibraries } from '../version/classpath'
import type { ResolvedVersion } from '../version/types'
import { detectJava, JavaDetectionCache } from '../java/detect'
import { chooseJava, requiredJavaMajor } from '../java/select'
import { probeJavaExecutable } from '../java/probe'
import {
  buildLaunchPlan,
  type AuthlibInjection,
  type LaunchAccount,
  type LaunchPlanCore,
} from './args'
import {
  allocateGameLogFile,
  updateLaunchLastExit,
  writeLaunchArtifacts,
} from './artifacts'
import { extractNatives, planNatives } from './natives'
import { applyGameFullscreen, applyGameLanguage } from './options'
import { assertPathBudget } from '../../kernel/paths'
import {
  startLaunchProcess,
  type LaunchExit,
  type LaunchProcessHandle,
} from './process'
import {
  autoMaxMemoryMb,
  detectWindowsCodePage,
  logEncodingForCodePage,
} from './settings'

export interface OrchestratorLogger {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

export interface LaunchRequestInput {
  instanceId: string
  accountId?: string | null
  server?: { host: string; port: number } | null
  /** Folder name under `<gameDir>/saves` to open directly (1.20+). */
  world?: string | null
  dryRun?: boolean
  /** Persisted launcher language setting; null means follow the game. */
  gameLanguage?: string | null
}

/**
 * Validates a quick-play world request: the name must be one folder segment and
 * the world must exist below `<gameDir>/saves`. Returns null when none was asked
 * for. Pure apart from the injected `fs`, which keeps it unit-testable.
 */
export function resolveQuickPlayWorld(
  fs: FsPort,
  gameDir: string,
  world: string | null | undefined,
): string | null {
  const requested = typeof world === 'string' ? world.trim() : ''
  if (requested.length === 0) return null
  if (
    requested === '.' ||
    requested === '..' ||
    requested.includes('/') ||
    requested.includes('\\') ||
    requested.includes('\0')
  ) {
    throw new CoreError('LAUNCH.WORLD_UNSAFE', {
      message: `unsafe world name: ${requested}`,
      details: { world: requested },
    })
  }
  const worldDir = path.join(gameDir, 'saves', requested)
  if (!fs.stat(worldDir)?.isDirectory()) {
    throw new CoreError('LAUNCH.WORLD_NOT_FOUND', {
      message: `world not found: ${worldDir}`,
      details: { world: requested, worldDir },
    })
  }
  return requested
}

export function commandLineMatchesGameDir(
  commandLine: string,
  gameDir: string,
): boolean {
  const normalized = gameDir
    .replace(/[\\/]+$/, '')
    .replaceAll('\\', '/')
    .toLowerCase()
  if (!normalized) return false
  const command = commandLine.replaceAll('\\', '/').toLowerCase()
  return command.includes(normalized)
}

/** A real write+delete probe; EPERM/EBUSY must be detected before planning natives. */
export function probeWritableDirectory(fs: FsPort, dir: string): boolean {
  const probe = path.join(dir, `.mcl-write-test-${process.pid}-${randomUUID()}`)
  try {
    fs.writeTextAtomic(probe, 'ok')
    fs.remove(probe)
    return true
  } catch {
    try {
      fs.remove(probe)
    } catch {
      // best effort cleanup only
    }
    return false
  }
}

export function fallbackNativesDirectory(
  dataRoot: string,
  dirName: string,
  sequence: number,
): string {
  const safe = dirName.replace(/[^A-Za-z0-9._-]+/g, '_') || 'instance'
  return path.join(dataRoot, 'tmp', 'natives', `${safe}-${sequence}`)
}

export function rewriteNativesPath(
  argv: string[],
  previous: string,
  next: string,
): string[] {
  return argv.map((value) => value.split(previous).join(next))
}

export interface LaunchOrchestratorOptions {
  dataRoot: string
  mcRoot: string
  appVersion: string
  fs?: FsPort
  ports?: ProcessPort
  now?: () => number
  logger?: OrchestratorLogger
  resolveAccount?: (accountId: string | null) => Promise<LaunchAccount | null>
  resolveAuthlib?: (
    instance: ScannedInstance,
    account: LaunchAccount,
  ) => Promise<AuthlibInjection | null>
  javaCache?: JavaDetectionCache
  totalMemoryBytes?: number
  platform?: NodeJS.Platform
  arch?: string
  /** Executable dir used for bundled runtime discovery. */
  exeDir?: string
  /**
   * Fired once the game process exists. The shell uses it to get out of the
   * way (minimize the launcher) and to pull the game window to the front — a
   * freshly spawned window otherwise stays behind the launcher and the game
   * looks like it never started.
   */
  onGameStarted?: (event: { instanceId: string; pid: number | null }) => void
}

export interface PreparedLaunch {
  instance: ScannedInstance
  resolved: ResolvedVersion
  account: LaunchAccount
  settings: InstanceSettings
  java: JavaCandidate
  codePage: number
  plan: LaunchPlanCore
  publicPlan: LaunchPlan
  logFile: string
}

interface SessionRecord {
  instanceId: string
  handle: LaunchProcessHandle
  plan: LaunchPlanCore
  status: LaunchStatus
}

const IDLE_STATE: LaunchState = 'idle'

/**
 * Only a real crash may surface the crash panel. Normal exits, launch anomalies
 * and launcher-requested kills all end in `exited`; the exit report keeps the
 * richer classification (normal/suspect/killed).
 */
/**
 * Version name substituted for `${version_name}`.
 *
 * Forge builds its `-DignoreList` entry for the client jar from this value, so
 * it must name the jar that is actually on the classpath. For an isolated
 * profile that jar belongs to the BASE version (modpack-3 -> 1.20.1.jar);
 * passing the instance id left the real jar un-ignored, and ModLauncher then
 * loaded it as a second module exporting net.minecraft.* — the
 * "Modules <a> and minecraft export package ..." crash on 1.20.1 Forge packs.
 */
function clientJarVersionName(resolved: ResolvedVersion): string {
  const jar = resolved.clientJar
  if (!jar) return resolved.id
  return path.basename(jar, '.jar') || resolved.id
}

export function launchStateForClassification(
  classification: LaunchExit['classification'],
): LaunchState {
  return classification === 'crashed' ? 'crashed' : 'exited'
}

export function reportReadyForClassification(
  classification: LaunchExit['classification'],
): boolean {
  return classification === 'crashed'
}

/**
 * Orchestrates the launch chain without Electron: instance → version merge →
 * Java selection → plan → dry-run artifacts → natives → process → log stream.
 * The module adapter only forwards IPC/events.
 */
export class LaunchOrchestrator extends EventEmitter {
  private readonly fs: FsPort
  private readonly ports: ProcessPort
  private readonly now: () => number
  private readonly logger: OrchestratorLogger
  private readonly javaCache: JavaDetectionCache
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly pendingStarts = new Set<string>()
  private launchSequence = 0
  private readonly statusByInstance = new Map<string, LaunchStatus>()
  private readonly reportByInstance = new Map<string, LaunchExitReport>()
  private codePage: number | null = null
  private accountResolver: LaunchOrchestratorOptions['resolveAccount']

  constructor(private readonly options: LaunchOrchestratorOptions) {
    super()
    this.fs = options.fs ?? nodeFsPort()
    this.ports = options.ports ?? nodeProcessPort()
    this.now = options.now ?? Date.now
    this.logger = options.logger ?? {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    }
    this.javaCache = options.javaCache ?? new JavaDetectionCache()
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.accountResolver = options.resolveAccount
  }

  /** Wired by the auth module once accounts exist (t11); honest until then. */
  setAccountResolver(
    resolver: LaunchOrchestratorOptions['resolveAccount'],
  ): void {
    this.accountResolver = resolver
  }

  /** Symmetric with setAccountResolver; auth wiring uses this public hook. */
  setAuthlibResolver(
    resolver: LaunchOrchestratorOptions['resolveAuthlib'],
  ): void {
    this.options.resolveAuthlib = resolver
  }

  private async resolveAccount(accountId: string | null): Promise<LaunchAccount> {
    if (!this.accountResolver) {
      throw new CoreError('LAUNCH.ACCOUNT_REQUIRED', {
        message: 'no account resolver configured',
      })
    }
    const account = await this.accountResolver(accountId)
    if (!account) {
      throw new CoreError('LAUNCH.ACCOUNT_REQUIRED', {
        message: `account not found: ${accountId ?? '(none)'}`,
        details: { accountId },
      })
    }
    return account
  }

  private async currentCodePage(): Promise<number> {
    if (this.codePage !== null) return this.codePage
    const detected = await detectWindowsCodePage(this.ports, this.platform)
    this.codePage = detected.codePage
    this.logger.info('code page detected', { ...detected })
    return detected.codePage
  }

  private async selectJava(
    resolved: ResolvedVersion,
    settings: InstanceSettings,
  ): Promise<{ java: JavaCandidate; requiredMajor: number | null; warnings: string[] }> {
    const forcedPath =
      settings.java.mode === 'path' && typeof settings.java.value === 'string'
        ? settings.java.value
        : null
    const forcedMajor =
      settings.java.mode === 'major' && typeof settings.java.value === 'number'
        ? settings.java.value
        : null

    const detection = await detectJava({
      fs: this.fs,
      ports: this.ports,
      platform: this.platform,
      arch: this.arch,
      env: process.env,
      dataRoot: this.options.dataRoot,
      mcRoot: this.options.mcRoot,
      exeDir: this.options.exeDir ?? path.dirname(process.execPath),
      appDataDir: process.env.APPDATA ?? null,
      extraPaths: forcedPath ? [forcedPath] : [],
      instancePaths: forcedPath ? [forcedPath] : [],
      cache: this.javaCache,
      now: this.now,
      force: false,
    })

    const candidates = [...detection.candidates]

    if (forcedPath && !candidates.some((candidate) => candidate.path.toLowerCase() === forcedPath.toLowerCase())) {
      const probe = await probeJavaExecutable(this.ports, forcedPath, {
        timeoutMs: 8_000,
      })
      if (!probe.ok) {
        throw new CoreError('JAVA.INVALID', {
          message: `forced Java is not usable: ${probe.reason}`,
          hint: '这个 Java 路径不可用，请重新选择',
          details: { path: forcedPath },
        })
      }
      candidates.push({
        path: forcedPath,
        home: probe.home ?? path.dirname(path.dirname(forcedPath)),
        source: 'instance',
        version: probe.version,
        vendor: probe.vendor,
        arch: probe.arch,
        bits: probe.bits,
        probedAt: this.now(),
      })
    }

    const requiredMajor = requiredJavaMajor(
      resolved.json.javaVersion?.majorVersion ?? null,
      resolved.mcVersion,
    )

    const choice = chooseJava({
      candidates,
      requiredMajor,
      forcedPath,
      forcedMajor,
    })

    this.logger.info('java selected', {
      path: choice.candidate.path,
      version: choice.candidate.version.raw,
      requiredMajor,
      forcedPath,
      forcedMajor,
    })

    return { java: choice.candidate, requiredMajor, warnings: choice.warnings }
  }

  /** Enabled `.jar` mods in this instance; drives the automatic heap size. */
  private countEnabledMods(versionDir: string): number {
    try {
      return this.fs
        .readDir(path.join(versionDir, 'mods'))
        .filter((name) => name.toLowerCase().endsWith('.jar')).length
    } catch {
      return 0
    }
  }

  private buildPaths(resolved: ResolvedVersion, settings: InstanceSettings) {
    const versionDir = resolved.dir
    const gameDir = settings.isolation === 'isolated' ? versionDir : this.options.mcRoot
    return {
      mcRoot: this.options.mcRoot,
      versionDir,
      gameDir,
      assetsDir: path.join(this.options.mcRoot, 'assets'),
      librariesDir: path.join(this.options.mcRoot, 'libraries'),
      nativesDir: path.join(versionDir, `${resolved.dirName}-natives`),
      clientJar: resolved.clientJar,
    }
  }

  private async prepare(
    input: LaunchRequestInput,
    mode: 'plan' | 'start',
  ): Promise<PreparedLaunch> {
    const instance = findInstance(this.fs, this.options.mcRoot, input.instanceId)
    if (!instance) {
      throw new CoreError('INSTANCE.NOT_FOUND', {
        message: `instance not found: ${input.instanceId}`,
        details: { instanceId: input.instanceId },
      })
    }

    this.emitStage(instance.id, 'precheck', `instance ${instance.dirName}`)
    const resolved = resolveVersion(this.fs, this.options.mcRoot, instance.dirName)
    const read = readInstanceSettings(this.fs, resolved.dir)
    const settings =
      read.settings ??
      defaultInstanceSettings({
        dirName: resolved.dirName,
        id: instance.id,
        mcVersion: resolved.mcVersion,
        loader: resolved.loader,
      })

    const account = await this.resolveAccount(input.accountId ?? null)

    this.emitStage(instance.id, 'java', null)
    const javaSelection = await this.selectJava(resolved, settings)

    const codePage = await this.currentCodePage()
    const autoMemory = autoMaxMemoryMb(
      this.options.totalMemoryBytes ?? os.totalmem(),
      this.countEnabledMods(resolved.dir),
    )
    const memory =
      settings.memoryMode === 'custom' ? settings.memory : { minMb: 1024, maxMb: autoMemory }
    const window = settings.window

    const authlib = this.options.resolveAuthlib
      ? await this.options.resolveAuthlib(instance, account)
      : null

    const paths = this.buildPaths(resolved, settings)
    assertPathBudget(paths.nativesDir, 'natives 目录')
    const quickPlayWorld = resolveQuickPlayWorld(this.fs, paths.gameDir, input.world)

    // Where mods may unpack their native libraries. Two constraints:
    //
    // 1. ASCII only — the data root can sit under `D:\DSH-工作文件\...` and GPU
    //    drivers / LWJGL's extraction chain choke on such paths.
    // 2. NOT %TEMP% when possible — some security products watch it and deny a
    //    JVM writing DLLs there even though the launcher can create the same
    //    file (measured 2026-10-25: `AccessDeniedException` on
    //    `%LOCALAPPDATA%\Temp\mc-launcher-game\...\PhysX_64.dll`, while
    //    PowerShell copied a DLL into that very directory fine).
    //
    // Candidates are tried in order; the first one this process can write wins.
    const asciiTempBase =
      process.env.LOCALAPPDATA && /^[\x20-\x7e]+$/.test(process.env.LOCALAPPDATA)
        ? path.join(process.env.LOCALAPPDATA, 'Temp')
        : null
    const mcParent = path.resolve(path.dirname(resolved.dir), '..', '..')
    const tempCandidates = [
      process.env.MCL_GAME_TMPDIR,
      path.join(mcParent, '.mc-launcher-tmp'),
      asciiTempBase ? path.join(asciiTempBase, 'mc-launcher-game') : null,
      path.join(this.options.dataRoot, 'tmp', 'game'),
    ].filter((entry): entry is string => Boolean(entry))

    let gameTempDir = tempCandidates[tempCandidates.length - 1] as string
    for (const candidate of tempCandidates) {
      try {
        this.fs.mkdirp(candidate)
        const probe = path.join(candidate, `.probe-${process.pid}`)
        this.fs.writeBytes(probe, Buffer.from('ok'))
        this.fs.remove(probe)
        gameTempDir = candidate
        break
      } catch (error) {
        this.options.logger?.warn?.('game temp dir candidate unusable', {
          dir: candidate,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    this.options.logger?.info?.('game temp dir selected', { dir: gameTempDir })
    const sessionId = randomUUID()
    const logFile = allocateGameLogFile(
      this.fs,
      this.options.dataRoot,
      resolved.dirName,
      this.now,
    )
    assertPathBudget(logFile, '游戏日志')

    this.emitStage(instance.id, 'args', null)
    const plan = buildLaunchPlan({
      version: resolved.json,
      // Forge's -DignoreList names the client jar through ${version_name}. With
      // version isolation the game jar belongs to the BASE version
      // (versions/1.20.1/1.20.1.jar), so passing the instance id (modpack-3)
      // left the real jar un-ignored: ModLauncher then loaded it as a second
      // module exporting net.minecraft.*, which is the
      // "Modules <a> and minecraft export package ..." crash on 1.20.1 Forge
      // packs that bundle Sinytra Connector.
      versionName: clientJarVersionName(resolved),
      mcVersion: resolved.mcVersion,
      account,
      paths,
      settings: {
        javaPath: javaSelection.java.path,
        javaMajor: javaSelection.java.version.major,
        minMemoryMb: memory.minMb,
        maxMemoryMb: memory.maxMb,
        width: window.width,
        height: window.height,
        fullscreen: window.fullscreen,
        extraJvmArgs: settings.jvmArgs,
        server: input.server ?? settings.autoJoin,
        quickPlayWorld,
        authlib,
        codePage,
        launcherName: 'mc-launcher',
        launcherVersion: this.options.appVersion,
      },
      platform: this.platform,
      arch: this.arch,
      dryRun: mode === 'plan' && Boolean(input.dryRun),
      sessionId,
      now: this.now,
      env: process.env,
      exists: (target) => this.fs.exists(target),
      tempDir: gameTempDir,
    })

    plan.warnings.push(...javaSelection.warnings)
    for (const warning of resolved.warnings) {
      if (!plan.warnings.includes(warning)) plan.warnings.push(warning)
    }

    const publicPlan: LaunchPlan = {
      sessionId: plan.sessionId,
      dryRun: plan.dryRun,
      versionId: resolved.id,
      mcVersion: resolved.mcVersion,
      javaPath: plan.javaPath,
      javaMajor: plan.javaMajor,
      cwd: plan.cwd,
      argv: plan.argv,
      env: plan.env,
      classpath: plan.classpath,
      nativesDir: plan.nativesDir,
      logFile,
      warnings: plan.warnings,
    }

    if (mode === 'start' || plan.dryRun) {
      writeLaunchArtifacts({
        dataRoot: this.options.dataRoot,
        plan,
        account,
        mainClass: resolved.json.mainClass ?? null,
        instanceId: instance.id,
        versionName: resolved.id,
        loader: resolved.loader,
        javaVersion: javaSelection.java.version.raw,
        memory,
        codePage,
        dryRun: plan.dryRun,
        fs: this.fs,
        now: this.now,
        secrets: [account.accessToken],
      })
    }

    this.logger.info('launch plan prepared', {
      instanceId: instance.id,
      versionId: resolved.id,
      mcVersion: resolved.mcVersion,
      loader: resolved.loader,
      chain: resolved.chainIds,
      java: javaSelection.java.path,
      javaMajor: javaSelection.java.version.major,
      memory,
      argv: plan.argv.length,
      warnings: plan.warnings.length,
      dryRun: plan.dryRun,
    })

    return {
      instance,
      resolved,
      account,
      settings,
      java: javaSelection.java,
      codePage,
      plan,
      publicPlan,
      logFile,
    }
  }

  async plan(input: LaunchRequestInput): Promise<LaunchPlan> {
    const prepared = await this.prepare(input, 'plan')
    return prepared.publicPlan
  }

  private setNativesDirectory(
    prepared: PreparedLaunch,
    nextDir: string,
    warning?: string,
  ): void {
    const previous = prepared.plan.nativesDir
    if (nextDir === previous) return
    prepared.plan.nativesDir = nextDir
    prepared.publicPlan.nativesDir = nextDir
    const replace = (value: string): string => value.split(previous).join(nextDir)
    prepared.plan.argv = rewriteNativesPath(prepared.plan.argv, previous, nextDir)
    prepared.publicPlan.argv = rewriteNativesPath(prepared.publicPlan.argv, previous, nextDir)
    prepared.plan.env = Object.fromEntries(
      Object.entries(prepared.plan.env).map(([key, value]) => [key, replace(value)]),
    )
    prepared.publicPlan.env = Object.fromEntries(
      Object.entries(prepared.publicPlan.env).map(([key, value]) => [key, replace(value)]),
    )
    if (warning) {
      prepared.plan.warnings.push(warning)
      prepared.publicPlan.warnings.push(warning)
    }
  }

  private ensureWritableNativesDirectory(prepared: PreparedLaunch): void {
    const checks = [prepared.instance.dir, prepared.plan.cwd]
    const writable = [...new Set(checks)].every((dir) => probeWritableDirectory(this.fs, dir))
    if (writable) return
    const sequence = ++this.launchSequence
    const fallback = fallbackNativesDirectory(
      this.options.dataRoot,
      prepared.resolved.dirName,
      sequence,
    )
    const warning =
      `实例目录不可写，游戏仍可启动，但模组安装/存档备份等功能会失败；` +
      `建议把启动器加入杀毒软件信任。natives 已改到 ${fallback}。`
    this.setNativesDirectory(prepared, fallback, warning)
    this.logger.warn('instance directory is not writable; using temp natives', {
      instanceId: prepared.instance.id,
      gameDir: prepared.plan.cwd,
      instanceDir: prepared.instance.dir,
      nativesDir: fallback,
    })
  }

  private async findRunningGameProcess(
    gameDir: string,
  ): Promise<{ pid: number | null; commandLine: string } | null> {
    if (!gameDir.trim()) return null
    let stdout = ''
    try {
      if (this.platform === 'win32') {
        const wmic = await this.ports.exec(
          'wmic',
          [
            'process',
            'where',
            "name='java.exe' or name='javaw.exe'",
            'get',
            'ProcessId,CommandLine',
            '/format:list',
          ],
          { timeoutMs: 3_000 },
        )
        stdout = wmic.code === 0 ? wmic.stdout : ''
        if (!stdout.includes('CommandLine=')) {
          const powershell = await this.ports.exec(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              "Get-CimInstance Win32_Process -Filter \"Name='java.exe' OR Name='javaw.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
            ],
            { timeoutMs: 3_000 },
          )
          stdout = powershell.code === 0 ? powershell.stdout : ''
        }
      } else {
        const ps = await this.ports.exec('ps', ['-eo', 'pid=,args='], { timeoutMs: 3_000 })
        stdout = ps.code === 0 ? ps.stdout : ''
      }
    } catch (error) {
      this.logger.warn('could not inspect running Java processes', {
        message: error instanceof Error ? error.message : String(error),
      })
      return null
    }
    if (!stdout.trim()) return null
    const parsed: Array<{ pid: number | null; commandLine: string }> = []
    const trimmed = stdout.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const json = JSON.parse(trimmed) as
          | { ProcessId?: unknown; CommandLine?: unknown }
          | Array<{ ProcessId?: unknown; CommandLine?: unknown }>
        for (const entry of Array.isArray(json) ? json : [json]) {
          if (typeof entry.CommandLine === 'string') {
            parsed.push({
              pid: typeof entry.ProcessId === 'number' ? entry.ProcessId : null,
              commandLine: entry.CommandLine,
            })
          }
        }
      } catch {
        return null
      }
    } else if (this.platform === 'win32') {
      for (const block of stdout.split(/\r?\n\r?\n/)) {
        const commandLine = /^CommandLine=(.*)$/im.exec(block)?.[1]
        const pid = /^ProcessId=(\d+)$/im.exec(block)?.[1]
        if (commandLine) {
          parsed.push({ pid: pid ? Number(pid) : null, commandLine })
        }
      }
    } else {
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line)
        if (match) parsed.push({ pid: Number(match[1]), commandLine: match[2] })
      }
    }
    return (
      parsed.find((entry) => commandLineMatchesGameDir(entry.commandLine, gameDir)) ?? null
    )
  }

  private instanceAlreadyRunning(
    instanceId: string,
    extra: Record<string, unknown> = {},
  ): CoreError {
    return new CoreError('INSTANCE_ALREADY_RUNNING', {
      message: `instance already running: ${instanceId}`,
      userMessage: '这个实例已经在运行，请先关闭游戏',
      hint: '请先关闭正在运行的游戏窗口，或等待其退出后再启动。',
      details: { instanceId, ...extra },
    })
  }

  async start(input: LaunchRequestInput): Promise<{ sessionId: string }> {
    if (
      this.pendingStarts.has(input.instanceId) ||
      [...this.sessions.values()].some((session) => session.instanceId === input.instanceId)
    ) {
      throw this.instanceAlreadyRunning(input.instanceId)
    }
    this.pendingStarts.add(input.instanceId)
    try {
      return await this.startInternal(input)
    } finally {
      this.pendingStarts.delete(input.instanceId)
    }
  }

  private async startInternal(input: LaunchRequestInput): Promise<{ sessionId: string }> {
    if ([...this.sessions.values()].some((session) => session.instanceId === input.instanceId)) {
      throw this.instanceAlreadyRunning(input.instanceId)
    }
    const prepared = await this.prepare(input, 'start')

    if ([...this.sessions.values()].some((session) => session.instanceId === prepared.instance.id)) {
      throw this.instanceAlreadyRunning(prepared.instance.id)
    }

    const external = await this.findRunningGameProcess(prepared.plan.cwd)
    if (external) {
      this.logger.warn('blocked duplicate launch: game process already uses this gameDir', {
        instanceId: prepared.instance.id,
        gameDir: prepared.plan.cwd,
        pid: external.pid,
      })
      throw this.instanceAlreadyRunning(prepared.instance.id, {
        gameDir: prepared.plan.cwd,
        pid: external.pid,
      })
    }

    this.ensureWritableNativesDirectory(prepared)

    // Apply the language setting to the real gameDir from the launch plan
    // (isolated version dir or shared mcRoot), before spawning Java.
    try {
      const language = input.gameLanguage === undefined ? 'zh_cn' : input.gameLanguage
      const result = applyGameLanguage(this.fs, prepared.plan.cwd, language)
      if (result.changed) {
        this.logger.info('game language applied', {
          instanceId: prepared.instance.id,
          language: result.language,
          path: result.path,
        })
      }
    } catch (error) {
      this.logger.warn('game language write failed; launching unchanged', {
        instanceId: prepared.instance.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }

    // options.txt beats --width/--height, so an in-game F11 would keep a
    // LWJGL2 instance stuck on the fullscreen path that crashes here. Make the
    // launcher's window setting authoritative before every launch.
    try {
      const fullscreen = Boolean(prepared.settings.window?.fullscreen)
      const result = applyGameFullscreen(this.fs, prepared.plan.cwd, fullscreen)
      if (result.changed) {
        this.logger.info('game fullscreen aligned', {
          instanceId: prepared.instance.id,
          previous: result.previous,
          fullscreen: result.fullscreen,
          path: result.path,
        })
      }
    } catch (error) {
      this.logger.warn('game fullscreen write failed; launching unchanged', {
        instanceId: prepared.instance.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }

    if (!this.fs.exists(prepared.plan.javaPath)) {
      throw new CoreError('PROCESS.SPAWN_FAILED', {
        message: `java executable not found: ${prepared.plan.javaPath}`,
        userMessage: '找不到选定的 Java，请重新选择',
        details: { javaPath: prepared.plan.javaPath },
      })
    }

    if (!prepared.resolved.clientJarExists) {
      throw new CoreError('VERSION.NO_CLIENT_JAR', {
        message: `client jar missing: ${prepared.resolved.clientJar ?? '(unknown)'}`,
        userMessage: '启动前检查发现客户端 jar 缺失，需要修复实例',
        details: { clientJar: prepared.resolved.clientJar },
      })
    }

    const libraries = resolveLibraries(prepared.resolved.json, {
      librariesDir: path.join(this.options.mcRoot, 'libraries'),
      clientJar: prepared.resolved.clientJar,
      platform: this.platform,
      arch: this.arch,
      exists: (target) => this.fs.exists(target),
    })
    if (libraries.missing.length > 0) {
      // Log the actual names: "file missing" without saying which one is useless
      // when a 200-mod pack is involved.
      this.options.logger?.warn?.('launch pre-check found missing libraries', {
        count: libraries.missing.length,
        missing: libraries.missing.slice(0, 40),
      })
      throw new CoreError('LAUNCH.PLAN_INVALID', {
        message: `missing files before launch: ${libraries.missing.length}`,
        userMessage: `启动前检查发现 ${libraries.missing.length} 个文件缺失，请先修复实例`,
        details: { missing: libraries.missing.slice(0, 50) },
      })
    }

    // Windows picks the GPU per executable. A runtime this launcher extracted has
    // no preference recorded, so a hybrid-graphics laptop sends it to the iGPU and
    // old LWJGL builds then fail with "No OpenGL context found". PCL avoids this
    // by writing the same per-exe preference; we do it before spawning.
    if (this.platform === 'win32') {
      try {
        await this.ports.exec(
          'reg.exe',
          [
            'add',
            'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences',
            '/v',
            prepared.plan.javaPath,
            '/t',
            'REG_SZ',
            '/d',
            'GpuPreference=2;',
            '/f',
          ],
          { timeoutMs: 5000 },
        )
      } catch (error) {
        this.options.logger?.warn?.('gpu preference could not be recorded', {
          java: prepared.plan.javaPath,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    const nativePlan = planNatives(prepared.resolved.json, {
      mcRoot: this.options.mcRoot,
      nativesDir: prepared.plan.nativesDir,
      platform: this.platform,
      arch: this.arch,
      exists: (target) => this.fs.exists(target),
      clientJar: prepared.resolved.clientJar,
    })
    this.emitStage(prepared.instance.id, 'spawn', 'extracting natives')
    if (nativePlan.sources.length > 0) {
      let result: ReturnType<typeof extractNatives>
      try {
        result = extractNatives(nativePlan, { fs: this.fs, now: this.now })
      } catch (error) {
        if (error instanceof CoreError) throw error
        const causeCode =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null
        throw new CoreError('LAUNCH.NATIVES_BUSY', {
          message: `failed to prepare natives: ${error instanceof Error ? error.message : String(error)}`,
          hint: 'natives 目录可能仍被上次的游戏进程占用，请先关闭游戏后重试。',
          details: { causeCode, error: error instanceof Error ? error.message : String(error) },
          cause: error,
        })
      }
      if (result.fallback || result.nativesDir !== prepared.plan.nativesDir) {
        const previous = prepared.plan.nativesDir
        this.setNativesDirectory(
          prepared,
          result.nativesDir,
          `natives 目录被占用，已改用 ${result.nativesDir}；请先关闭正在运行的游戏。`,
        )
        this.logger.warn('natives directory busy; using fallback directory', {
          instanceId: prepared.instance.id,
          previous,
          fallback: result.nativesDir,
        })
      }
      this.logger.info('natives ready', {
        jars: result.jars,
        extracted: result.extracted,
        cacheHit: result.cacheHit,
        fallback: result.fallback,
        nativesDir: prepared.plan.nativesDir,
      })
    } else {
      this.fs.mkdirp(prepared.plan.nativesDir)
      this.logger.info('natives ready', {
        jars: 0,
        extracted: 0,
        cacheHit: false,
        fallback: false,
        nativesDir: prepared.plan.nativesDir,
      })
    }

    const handle = startLaunchProcess({
      sessionId: prepared.publicPlan.sessionId,
      instanceId: prepared.instance.id,
      javaPath: prepared.plan.javaPath,
      argv: prepared.plan.argv,
      cwd: prepared.plan.cwd,
      env: prepared.plan.env,
      logFile: prepared.logFile,
      encoding: logEncodingForCodePage(prepared.codePage),
      fs: this.fs,
      ports: this.ports,
      now: this.now,
      headerLines: [
        `# instance ${prepared.instance.id} (${prepared.resolved.dirName})`,
        `# version ${prepared.resolved.id}`,
        `# javaMajor ${prepared.java.version.major}`,
      ],
    })

    const startedAt = this.now()
    const running: LaunchStatus = {
      instanceId: prepared.instance.id,
      state: 'running',
      sessionId: handle.sessionId,
      startedAt,
      exitCode: null,
      durationMs: null,
      reportReady: false,
      menuReady: false,
    }
    this.sessions.set(handle.sessionId, {
      instanceId: prepared.instance.id,
      handle,
      plan: prepared.plan,
      status: running,
    })
    this.statusByInstance.set(prepared.instance.id, running)
    this.emitStatus(running)
    this.emitStage(prepared.instance.id, 'spawn', `pid ${handle.pid ?? 'unknown'}`)

    handle.onMenu(() => {
      const current = this.statusByInstance.get(prepared.instance.id)
      if (
        !current ||
        current.state !== 'running' ||
        current.sessionId !== handle.sessionId ||
        current.menuReady
      ) {
        return
      }
      const ready: LaunchStatus = { ...current, menuReady: true }
      this.statusByInstance.set(prepared.instance.id, ready)
      this.emitStatus(ready)
      this.logger.info('game main menu reached', {
        instanceId: prepared.instance.id,
        sessionId: handle.sessionId,
      })
    })

    handle.onLine((line) => {
      this.emit('output', { sessionId: handle.sessionId, line: line.text, stream: line.stream })
    })

    void handle
      .waitForExit()
      .then((exit) => this.handleExit(prepared.instance.id, handle, exit))
      .catch((error: unknown) => {
        const code = error instanceof CoreError ? error.code : 'PROCESS.SPAWN_FAILED'
        this.logger.error('launch process failed', {
          instanceId: prepared.instance.id,
          code,
          message: error instanceof Error ? error.message : String(error),
        })
        const status: LaunchStatus = {
          instanceId: prepared.instance.id,
          state: 'crashed',
          sessionId: handle.sessionId,
          startedAt,
          exitCode: null,
          durationMs: 0,
          reportReady: true,
          menuReady: false,
        }
        this.statusByInstance.set(prepared.instance.id, status)
        this.sessions.delete(handle.sessionId)
        this.emitStatus(status)
      })

    this.logger.info('game process started', {
      instanceId: prepared.instance.id,
      sessionId: handle.sessionId,
      pid: handle.pid,
      java: prepared.plan.javaPath,
      logFile: prepared.logFile,
    })

    try {
      this.options.onGameStarted?.({ instanceId: prepared.instance.id, pid: handle.pid ?? null })
    } catch (error) {
      // Bringing the window forward is cosmetic; never fail a launch over it.
      this.logger.warn('game started hook failed', {
        message: error instanceof Error ? error.message : String(error),
      })
    }

    return { sessionId: handle.sessionId }
  }

  private handleExit(
    instanceId: string,
    handle: LaunchProcessHandle,
    exit: LaunchExit,
  ): void {
    updateLaunchLastExit(
      this.options.dataRoot,
      {
        exitCode: exit.exitCode,
        signal: exit.signal,
        durationMs: exit.durationMs,
        classification: exit.classification,
        crashHints: exit.crashHints,
        logFile: exit.logFile,
        sawMenu: exit.sawMenu,
      },
      this.fs,
    )

    const status: LaunchStatus = {
      instanceId,
      state: launchStateForClassification(exit.classification),
      sessionId: handle.sessionId,
      startedAt: exit.startedAt,
      exitCode: exit.exitCode,
      durationMs: exit.durationMs,
      reportReady: reportReadyForClassification(exit.classification),
      menuReady: exit.sawMenu,
    }
    this.statusByInstance.set(instanceId, status)
    this.sessions.delete(handle.sessionId)

    const report: LaunchExitReport = {
      sessionId: exit.sessionId,
      instanceId,
      exitCode: exit.exitCode,
      signal: exit.signal,
      startedAt: exit.startedAt,
      exitedAt: exit.exitedAt,
      durationMs: exit.durationMs,
      classification: exit.classification,
      crashHints: exit.crashHints,
      logFile: exit.logFile,
      lastLines: exit.lastLines,
    }
    this.reportByInstance.set(instanceId, report)

    this.emitStatus(status)
    this.emit('exited', {
      sessionId: exit.sessionId,
      exitCode: exit.exitCode,
      classification: exit.classification,
      durationMs: exit.durationMs,
    })
    this.logger.info('game process exited', {
      instanceId,
      exitCode: exit.exitCode,
      signal: exit.signal,
      durationMs: exit.durationMs,
      classification: exit.classification,
      hints: exit.crashHints.map((hint) => hint.id),
      logFile: exit.logFile,
    })
  }

  async stop(sessionId: string): Promise<{ ok: boolean }> {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false }
    await session.handle.stop()
    return { ok: true }
  }

  status(instanceId: string): LaunchStatus {
    const known = this.statusByInstance.get(instanceId)
    if (known) return { ...known }
    return {
      instanceId,
      state: IDLE_STATE,
      sessionId: null,
      startedAt: null,
      exitCode: null,
      durationMs: null,
      reportReady: false,
    }
  }

  lastReport(instanceId: string): LaunchExitReport | null {
    return this.reportByInstance.get(instanceId) ?? null
  }

  /** Stops every running game; used on application quit. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.handle.stop()))
  }

  hasRunningSessions(): boolean {
    return this.sessions.size > 0
  }

  /** Last-resort synchronous shutdown for `will-quit`, where async cleanup can
   * no longer complete. Uses taskkill /T /F on Windows. */
  stopAllSync(): void {
    for (const session of this.sessions.values()) {
      const pid = session.handle.pid
      if (!pid) continue
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 3_000,
          })
        } else {
          process.kill(pid, 'SIGKILL')
        }
      } catch {
        // Best effort: the process may have exited between the check and kill.
      }
    }
  }

  private emitStatus(status: LaunchStatus): void {
    this.emit('status', { ...status })
  }

  private emitStage(
    instanceId: string,
    stage: 'precheck' | 'java' | 'args' | 'spawn',
    detail: string | null,
  ): void {
    this.emit('stage', { instanceId, stage, detail })
  }
}

export type { LaunchPlanCore }
