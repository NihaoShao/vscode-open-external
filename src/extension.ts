import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const ROOT_COMMAND = 'openExternal.openRoot';
const HERE_COMMAND = 'openExternal.openHere';
const LEGACY_ROOT_COMMAND = 'openExternalCmd.openRoot';
const LEGACY_HERE_COMMAND = 'openExternalCmd.openHere';
const WINDOWS_CMD_EXE = 'C:\\Windows\\System32\\cmd.exe';
const WINDOWS_POWERSHELL_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

let output: vscode.OutputChannel | undefined;

interface TerminalConfiguration {
  executable: string;
  args: string[];
  environment?: Record<string, string | null>;
  label: string;
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Open External');
  context.subscriptions.push(output);

  const openRoot = async (): Promise<void> => {
    const target = vscode.workspace.workspaceFolders?.[0]?.uri ?? (await resolveFromActiveEditor());
    if (!target) {
      void vscode.window.showWarningMessage(
        'Open External：没有可用的项目根目录。请先用“打开文件夹”打开一个项目。'
      );
      return;
    }
    await openExternalTerminal(target, '项目根目录');
  };

  const openHere = async (uri?: vscode.Uri): Promise<void> => {
    const target = await resolveTargetDirectory(uri);
    if (!target) {
      void vscode.window.showWarningMessage(
        'Open External：无法确定目录。请先选中文件/文件夹，或打开一个工作区。'
      );
      return;
    }
    await openExternalTerminal(target, '当前路径');
  };

  for (const command of [ROOT_COMMAND, LEGACY_ROOT_COMMAND]) {
    context.subscriptions.push(vscode.commands.registerCommand(command, openRoot));
  }
  for (const command of [HERE_COMMAND, LEGACY_HERE_COMMAND]) {
    context.subscriptions.push(vscode.commands.registerCommand(command, openHere));
  }
}

export function deactivate(): void {
  output?.dispose();
  output = undefined;
}

async function openExternalTerminal(directory: vscode.Uri, source: string): Promise<void> {
  if (directory.scheme === 'file') {
    await openLocalTerminal(directory.fsPath, source);
    return;
  }

  const distro = getWslDistro(directory);
  if (distro) {
    await openWslTerminal(distro, directory, source);
    return;
  }

  void vscode.window.showWarningMessage(
    `Open External：暂不支持该类型的路径（${directory.scheme}://${directory.authority}），目前仅支持本地和 WSL。`
  );
}

/** Remote-WSL 的 URI 形如 vscode-remote://wsl+Ubuntu/home/user/project，authority 中携带发行版名。 */
function getWslDistro(uri: vscode.Uri): string | undefined {
  if (uri.scheme !== 'vscode-remote') {
    return undefined;
  }
  const match = /^wsl\+(.+)$/i.exec(uri.authority);
  return match ? decodeURIComponent(match[1]) : undefined;
}

async function openWslTerminal(distro: string, directory: vscode.Uri, source: string): Promise<void> {
  const linuxPath = directory.path || '/';
  const terminal: TerminalConfiguration = {
    executable: resolveWslExecutable(),
    args: ['-d', distro, '--cd', linuxPath],
    label: `WSL: ${distro}`,
  };
  log(`触发打开外部终端（${source}，${terminal.label}，扩展运行于${isRunningInWsl() ? ' WSL' : '本机'}）: ${linuxPath}`);

  if (process.platform !== 'win32' && !isRunningInWsl()) {
    void vscode.window.showWarningMessage('Open External：扩展当前运行在非 WSL 的 Linux 环境中，无法打开 Windows 终端。');
    return;
  }

  try {
    const stat = await vscode.workspace.fs.stat(directory);
    if (!(stat.type & vscode.FileType.Directory)) {
      throw new Error('not a directory');
    }
  } catch {
    void vscode.window.showErrorMessage(`Open External：目录不存在：${linuxPath}`);
    return;
  }

  try {
    // wsl.exe 的工作目录必须是 Windows 路径，真正的 Linux 目录通过 --cd 传入。
    await launchExternalTerminal(undefined, terminal);
    log(`已启动外部终端（${terminal.label}）: ${linuxPath}`);
    void vscode.window.setStatusBarMessage(`$(terminal) 已打开外部终端（${terminal.label}）：${linuxPath}`, 3000);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`启动失败: ${message}`);
    void vscode.window.showErrorMessage(`Open External 启动失败：${message}`);
  }
}

function resolveWslExecutable(): string {
  const candidate = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'wsl.exe')
    : undefined;
  return candidate && fs.existsSync(candidate) ? candidate : 'wsl.exe';
}

/** WSL 中 Windows C 盘的挂载目录（默认 /mnt/c，读取 /etc/wsl.conf 的 automount root）。 */
function resolveWslWindowsDrive(): string | undefined {
  let root = '/mnt/';
  try {
    const conf = fs.readFileSync('/etc/wsl.conf', 'utf8');
    const match = /^\s*root\s*=\s*(\S+)\s*$/m.exec(conf);
    if (match) {
      root = match[1].replace(/^["']|["']$/g, '');
    }
  } catch {
    // 没有 wsl.conf 时使用默认挂载点。
  }
  const drive = path.posix.join(root, 'c');
  return fs.existsSync(drive) ? drive : undefined;
}

function isRunningInWsl(): boolean {
  if (process.platform !== 'linux') {
    return false;
  }
  if (process.env.WSL_DISTRO_NAME) {
    return true;
  }
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

async function openLocalTerminal(directory: string, source: string): Promise<void> {
  if (process.platform !== 'win32') {
    void vscode.window.showWarningMessage('Open External：目前仅支持 Windows 本地和 Remote - WSL。');
    return;
  }
  const cwd = path.normalize(directory);
  const terminal = resolveTerminalConfiguration();
  log(`触发打开外部终端（${source}，${terminal.label}）: ${cwd}`);

  if (!fs.existsSync(cwd)) {
    void vscode.window.showErrorMessage(`Open External：目录不存在：${cwd}`);
    return;
  }

  try {
    // 使用 Start-Process 创建独立可见窗口，避免 VS Code 托管窗口影响 Ctrl+C。
    await launchExternalTerminal(cwd, terminal);
    log(`已启动外部终端（${terminal.label}）: ${cwd}`);
    void vscode.window.setStatusBarMessage(`$(terminal) 已打开外部终端（${terminal.label}）：${cwd}`, 3000);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`启动失败: ${message}`);
    void vscode.window.showErrorMessage(`Open External 启动失败：${message}`);
  }
}

function resolveTerminalConfiguration(): TerminalConfiguration {
  const extensionConfig = vscode.workspace.getConfiguration('openExternal');
  const configuredShell = extensionConfig.get<string>('shell')?.trim();

  // 留空或 auto 表示跟随 VS Code；填写值则允许用户明确覆盖 VS Code 的默认终端。
  if (configuredShell && configuredShell.toLowerCase() !== 'auto') {
    return {
      executable: resolveShellReference(configuredShell, true) ?? configuredShell,
      args: normalizeArguments(extensionConfig.get<unknown>('shellArgs')),
      label: configuredShell,
    };
  }

  return resolveVsCodeTerminalConfiguration() ?? {
    executable: resolveCommandProcessor(),
    args: [],
    label: 'cmd',
  };
}

function resolveVsCodeTerminalConfiguration(): TerminalConfiguration | undefined {
  const terminalConfig = vscode.workspace.getConfiguration('terminal.integrated');
  const profileNameValue = terminalConfig.get<unknown>('defaultProfile.windows');
  const profileName = typeof profileNameValue === 'string' ? profileNameValue.trim() : undefined;
  const profiles = asRecord(terminalConfig.get<unknown>('profiles.windows'));
  const profile = profileName ? profiles?.[profileName] : undefined;
  const profileRecord = asRecord(profile);

  const profilePath = resolveProfilePath(profileRecord?.path ?? profile);
  const profileSource = typeof profileRecord?.source === 'string' ? profileRecord.source : undefined;
  const sourceExecutable = profileSource
    ? resolveShellReference(profileSource, false)
    : undefined;
  const detectedExecutable = resolveShellReference(vscode.env.shell, false);
  const namedExecutable = profileName
    ? resolveShellReference(profileName, false)
    : undefined;
  const executable = profilePath ?? sourceExecutable ?? detectedExecutable ?? namedExecutable;

  if (!executable) {
    return undefined;
  }

  const args = normalizeArguments(profileRecord?.args).map(resolveVsCodeVariables);
  const environment = normalizeEnvironment(profileRecord?.env);
  return {
    executable,
    args,
    environment,
    label: profileName || getExecutableLabel(executable),
  };
}

function resolveProfilePath(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return resolveShellReference(resolveVsCodeVariables(value), true);
  }

  if (!Array.isArray(value)) {
    return undefined;
  }

  const candidates = value
    .filter((candidate): candidate is string => typeof candidate === 'string')
    .map(resolveVsCodeVariables)
    .filter((candidate) => candidate.length > 0);
  if (candidates.length === 0) {
    return undefined;
  }

  const existingCandidate = candidates.find((candidate) => fs.existsSync(candidate));
  return resolveShellReference(existingCandidate ?? candidates[0], true);
}

/**
 * 通过 PowerShell Start-Process 打开独立窗口。
 * cwd 为 Windows 路径；传 undefined 时使用 Windows 用户目录（WSL 模式下真正目录由 wsl.exe --cd 指定）。
 */
async function launchExternalTerminal(cwd: string | undefined, terminal: TerminalConfiguration): Promise<void> {
  const workingDirectory = cwd === undefined ? '$env:USERPROFILE' : `'${escapePowerShellSingleQuoted(cwd)}'`;
  const escapedExecutable = escapePowerShellSingleQuoted(terminal.executable);
  const argumentList = terminal.args.length > 0
    ? ` -ArgumentList @(${terminal.args.map((arg) => `'${escapePowerShellSingleQuoted(arg)}'`).join(', ')})`
    : '';
  const environmentSetup = Object.entries(terminal.environment ?? {})
    .map(([key, value]) => {
      const escapedKey = escapePowerShellSingleQuoted(key);
      const escapedValue = value === null
        ? '$null'
        : `'${escapePowerShellSingleQuoted(value)}'`;
      return `[Environment]::SetEnvironmentVariable('${escapedKey}', ${escapedValue}, 'Process');`;
    })
    .join(' ');

  const ps = [
    environmentSetup,
    `$p = Start-Process -FilePath '${escapedExecutable}' -WorkingDirectory ${workingDirectory}${argumentList} -WindowStyle Normal -PassThru;`,
    `if (-not $p) { throw 'Start-Process returned null' };`,
    `Write-Output $p.Id`,
  ].filter(Boolean).join(' ');

  const launcher = resolvePowerShellLauncher();
  let result: { stdout: string; stderr: string };
  try {
    result = await execFileAsync(
      launcher,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', ps],
      {
        // 在 WSL 内运行时，用 Windows 盘符目录启动 powershell.exe，避免 UNC 当前目录告警。
        cwd: process.platform === 'win32' ? undefined : resolveWslWindowsDrive(),
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      }
    );
  } catch (error) {
    if (process.platform !== 'win32' && (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(
        `在 WSL 中找不到 ${launcher}。请确认 WSL 互操作已启用（/etc/wsl.conf 中 [interop] enabled=true），` +
        '或将扩展切换到本机运行（remote.extensionKind 设为 ["ui"]）。'
      );
    }
    throw error;
  }
  const { stdout, stderr } = result;

  const pid = (stdout || '').trim();
  if (!pid) {
    throw new Error(stderr?.trim() || 'Start-Process 未返回进程 ID');
  }
  log(`terminal=${terminal.executable} pid=${pid}`);
}

function resolvePowerShellLauncher(): string {
  if (process.platform !== 'win32') {
    // 扩展作为 workspace 扩展运行在 WSL 内：借助 WSL 互操作调用 Windows 的 powershell.exe。
    const drive = resolveWslWindowsDrive();
    const candidate = drive
      ? path.posix.join(drive, 'Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : undefined;
    return candidate && fs.existsSync(candidate) ? candidate : 'powershell.exe';
  }

  const windowsPowerShell = resolveWindowsPowerShell();
  if (fs.existsSync(windowsPowerShell)) {
    return windowsPowerShell;
  }
  return resolvePowerShell7Executable();
}

function resolveShellReference(value: string | undefined, allowUnknownCommand: boolean): string | undefined {
  if (!value) {
    return undefined;
  }

  const resolved = resolveVsCodeVariables(value).trim().replace(/^"(.*)"$/s, '$1');
  if (!resolved) {
    return undefined;
  }

  const normalized = resolved.toLowerCase();
  const hasDirectory = path.isAbsolute(resolved) || resolved.includes('\\') || resolved.includes('/');
  if (hasDirectory) {
    return resolved;
  }

  if (normalized === 'cmd' || normalized === 'cmd.exe') {
    return resolveCommandProcessor();
  }
  if (
    normalized === 'powershell' ||
    normalized === 'powershell.exe' ||
    normalized === 'windows powershell'
  ) {
    return resolveWindowsPowerShell();
  }
  if (
    normalized === 'pwsh' ||
    normalized === 'pwsh.exe' ||
    normalized === 'powershell 7' ||
    normalized === 'powershell7' ||
    normalized.startsWith('powershell 7 ')
  ) {
    return resolvePowerShell7Executable();
  }
  if (normalized === 'git bash' || normalized === 'gitbash') {
    return resolveGitBashExecutable();
  }
  if (normalized === 'bash') {
    return 'bash.exe';
  }
  if (normalized === 'wsl') {
    return 'wsl.exe';
  }
  if (normalized === 'nu' || normalized === 'nushell') {
    return 'nu.exe';
  }

  if (allowUnknownCommand || isPathLike(resolved)) {
    return resolved;
  }
  return undefined;
}

function resolveCommandProcessor(): string {
  return process.env.ComSpec || WINDOWS_CMD_EXE;
}

function resolveWindowsPowerShell(): string {
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : WINDOWS_POWERSHELL_EXE;
}

function resolvePowerShell7Executable(): string {
  const candidates = [
    process.env.ProgramW6432
      ? path.join(process.env.ProgramW6432, 'PowerShell', '7', 'pwsh.exe')
      : undefined,
    process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe')
      : undefined,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'PowerShell', '7', 'pwsh.exe')
      : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? 'pwsh.exe';
}

function resolveGitBashExecutable(): string {
  const candidates = [
    process.env.ProgramW6432
      ? path.join(process.env.ProgramW6432, 'Git', 'bin', 'bash.exe')
      : undefined,
    process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe')
      : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? 'bash.exe';
}

function normalizeArguments(value: unknown): string[] {
  if (typeof value === 'string') {
    return value ? [value] : [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((argument): argument is string => typeof argument === 'string');
}

function normalizeEnvironment(value: unknown): Record<string, string | null> | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }

  const environment: Record<string, string | null> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry === null || typeof entry === 'string') {
      environment[key] = entry === null ? null : resolveVsCodeVariables(entry);
    }
  }
  return Object.keys(environment).length > 0 ? environment : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function resolveVsCodeVariables(value: string): string {
  return value
    .replace(/\$\{env:([^}]+)\}/gi, (_match, name: string) => findEnvironmentValue(name) ?? '')
    .replace(/\$\{userHome\}/g, os.homedir())
    .replace(/\$\{workspaceFolder\}/g, resolveWorkspaceRoot() ?? '');
}

function findEnvironmentValue(name: string): string | undefined {
  const directValue = process.env[name];
  if (directValue !== undefined) {
    return directValue;
  }

  const entry = Object.entries(process.env).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

function isPathLike(value: string): boolean {
  return path.isAbsolute(value) || value.includes('\\') || value.includes('/') || /\.(?:exe|cmd|bat|com)$/i.test(value);
}

function getExecutableLabel(executable: string): string {
  return path.win32.basename(executable).replace(/\.(?:exe|cmd|bat|com)$/i, '');
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function log(message: string): void {
  const line = `[${new Date().toLocaleTimeString()}] ${message}`;
  output?.appendLine(line);
  console.log(`[openExternal] ${message}`);
}

/** 仅用于 ${workspaceFolder} 变量替换：本地工作区返回 Windows 路径。 */
function resolveWorkspaceRoot(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
}

function isSupportedUri(uri: vscode.Uri | undefined): uri is vscode.Uri {
  return uri?.scheme === 'file' || uri?.scheme === 'vscode-remote';
}

async function resolveFromActiveEditor(): Promise<vscode.Uri | undefined> {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (!isSupportedUri(active)) {
    return undefined;
  }
  return resolveDirectoryFromUri(active);
}

async function resolveTargetDirectory(uri?: vscode.Uri): Promise<vscode.Uri | undefined> {
  if (isSupportedUri(uri)) {
    return resolveDirectoryFromUri(uri);
  }

  const fromEditor = await resolveFromActiveEditor();
  if (fromEditor) {
    return fromEditor;
  }

  return vscode.workspace.workspaceFolders?.[0]?.uri;
}

async function resolveDirectoryFromUri(uri: vscode.Uri): Promise<vscode.Uri> {
  const parent = uri.with({ path: path.posix.dirname(uri.path) });
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return stat.type & vscode.FileType.Directory ? uri : parent;
  } catch {
    return parent;
  }
}
