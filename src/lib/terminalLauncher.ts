import { exec, execFile, spawn } from 'child_process';
import { createConnection } from 'net';
import { promisify } from 'util';
import { writeFile, unlink, rm, rename, readdir, readFile } from 'fs/promises';
import { existsSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import type { AgentType, TerminalTarget } from '../types/index.ts';
import { escapeAppleScriptString, sanitizeBranchName, validateLocalPath } from './security.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export const ARLANDA_APP_PATH = '/Applications/Arlanda.app';
export const ARLANDA_FALLBACK_APP_PATH = '/Users/rasmusalpsten/Drive C/Projects/Arlanda/dist/Arlanda.app';
export const ARLANDA_APP_PATHS = [ARLANDA_APP_PATH, ARLANDA_FALLBACK_APP_PATH] as const;

type CommandRunner = (command: string) => Promise<unknown>;

export interface ArlandaIPCRequest {
  command: 'spawn' | 'focus';
  id?: string;
  title?: string;
  cwd?: string;
  cmd?: string;
}

export interface ArlandaIPCResponse {
  ok: boolean;
  id?: string;
  error?: string;
}

export interface TerminalLauncherDependencies {
  runCommand?: CommandRunner;
  sendArlandaIPC?: (request: ArlandaIPCRequest) => Promise<ArlandaIPCResponse>;
  launchArlandaApp?: (appPath: string) => Promise<unknown>;
  arlandaAppPath?: string;
  pathExists?: (path: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
  scheduleBackgroundDelete?: (paths: string[]) => void;
}

export interface SpawnAgentOptions {
  repoPath: string;
  branchName?: string;
  baseBranch?: string;
  agent: AgentType;
  prompt: string;
  terminalTarget?: TerminalTarget;
}

export interface SpawnWorktreeOptions {
  repoPath: string;
  branchName: string;
  baseBranch?: string;
  agent?: AgentType;
  terminalTarget?: TerminalTarget;
}

/**
 * Ensures a Git worktree exists for a given branch in `<parentDir>/worktrees/<branchSlug>`.
 */
export async function ensureWorktree({
  repoPath,
  branchName,
}: {
  repoPath: string;
  branchName: string;
}): Promise<string> {
  validateLocalPath(repoPath);
  const cleanBranch = sanitizeBranchName(branchName);
  const branchSlug = cleanBranch.replace(/[^a-zA-Z0-9._-]/g, '-');
  const cleanRepoPath = repoPath.replace(/\/$/, '');
  const parentDir = dirname(cleanRepoPath);
  const worktreesDir = join(parentDir, 'worktrees');
  const worktreePath = join(worktreesDir, branchSlug);

  // Ensure worktrees container directory exists
  await execFileAsync('mkdir', ['-p', worktreesDir]);

  // Check if worktree directory already exists on disk or in git worktree list
  const directoryExists = existsSync(worktreePath);
  const { stdout: existingWorktrees } = await execFileAsync('git', ['-C', cleanRepoPath, 'worktree', 'list']).catch(() => ({ stdout: '' }));
  const registeredInGit = existingWorktrees.split('\n').some((line) => line.includes(worktreePath) || line.includes(branchSlug));
  const alreadyExists = directoryExists || registeredInGit;

  if (!alreadyExists) {
    // Fetch latest commits from remote for branch
    await execFileAsync('git', ['-C', cleanRepoPath, 'fetch', 'origin', cleanBranch]).catch(() => {});

    // Try worktree add: branch directly, a new local branch from origin, then HEAD.
    const addAttempts = [
      ['worktree', 'add', worktreePath, cleanBranch],
      ['worktree', 'add', worktreePath, '-b', branchSlug, `origin/${cleanBranch}`],
      ['worktree', 'add', worktreePath, 'HEAD'],
    ];
    let addError: unknown;
    for (const args of addAttempts) {
      try {
        await execFileAsync('git', ['-C', cleanRepoPath, ...args]);
        addError = undefined;
        break;
      } catch (error: unknown) {
        addError = error;
      }
    }
    if (addError && !existsSync(worktreePath)) throw addError;
  }

  return worktreePath;
}

/**
 * Opens a terminal tab in the target Antigravity IDE window and executes commands.
 */
export async function openTerminalInAntigravity({
  cleanRepoPath,
  targetDir,
  cliCommand,
}: {
  cleanRepoPath: string;
  targetDir: string;
  cliCommand?: string;
}, dependencies: TerminalLauncherDependencies = {}): Promise<void> {
  const repoName = cleanRepoPath.split('/').pop() ?? '';
  const ideCli = '/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide';

  const fullCommand = cliCommand
    ? `cd "${targetDir}" && ${cliCommand}`
    : `cd "${targetDir}"`;

  const safeCommand = escapeAppleScriptString(fullCommand);

  const appleScript = `
set repoName to "${escapeAppleScriptString(repoName)}"
set repoPath to "${escapeAppleScriptString(cleanRepoPath)}"
set targetDir to "${escapeAppleScriptString(targetDir)}"
set ideCli to "${escapeAppleScriptString(ideCli)}"
set cmdString to "${safeCommand}"

-- Ensure the app is running
tell application "Antigravity IDE"
  activate
end tell
delay 0.5

-- Find the window whose title contains the repo folder name
set targetWindow to missing value
tell application "System Events"
  tell process "Antigravity IDE"
    repeat with w in every window
      if name of w contains repoName then
        set targetWindow to w
        exit repeat
      end if
    end repeat
  end tell
end tell

-- If no matching window, open the repo in a new window and wait for it to load
if targetWindow is missing value then
  «event sysoexec» quoted form of ideCli & " --new-window " & quoted form of repoPath
  delay 4
  tell application "System Events"
    tell process "Antigravity IDE"
      repeat with w in every window
        if name of w contains repoName then
          set targetWindow to w
          exit repeat
        end if
      end repeat
    end tell
  end tell
end if

-- Raise the matched window and open a terminal, then type command
tell application "System Events"
  tell process "Antigravity IDE"
    if targetWindow is not missing value then
      perform action "AXRaise" of targetWindow
    end if
    set frontmost to true
    delay 0.3
    -- Open command palette (Cmd+Shift+P)
    key code 35 using {command down, shift down}
    delay 0.6
    -- Create a new terminal via command ID
    keystroke "workbench.action.terminal.new"
    delay 0.4
    key code 36
    delay 1.2
    -- Paste the command into the fresh terminal
    set the clipboard to cmdString
    keystroke "v" using {command down}
    key code 36
  end tell
end tell
`;

  const tmpScript = join(tmpdir(), `antigravity-open-${Date.now()}.applescript`);
  await writeFile(tmpScript, appleScript, 'utf8');
  try {
    const runCommand: CommandRunner = dependencies.runCommand || ((command) => execAsync(command));
    await runCommand(`osascript "${tmpScript}"`);
  } catch (scriptErr: unknown) {
    const msg = scriptErr instanceof Error ? scriptErr.message : String(scriptErr);
    const normalizedMessage = msg.toLowerCase();
    if (
      normalizedMessage.includes('1002') ||
      normalizedMessage.includes('not allowed to send keystrokes') ||
      normalizedMessage.includes('-1743') ||
      normalizedMessage.includes('not authorised to send apple events') ||
      normalizedMessage.includes('not authorized to send apple events')
    ) {
      const settingsPane =
        normalizedMessage.includes('-1743') ||
        normalizedMessage.includes('apple events')
          ? 'Privacy_Automation'
          : 'Privacy_Accessibility';
      await execAsync(
        `open "x-apple.systempreferences:com.apple.preference.security?${settingsPane}"`
      ).catch(() => {});
      throw new Error(
        normalizedMessage.includes('-1743') || normalizedMessage.includes('apple events')
          ? `macOS denied Apple Events from the process running the Workflow server. Check System Settings → Privacy & Security → Automation for the process that launched Workflow (currently /usr/bin/osascript), then retry. macOS reported: ${msg}`
          : `macOS denied keystrokes to Antigravity IDE. Check System Settings → Privacy & Security → Accessibility for the process running Workflow, then retry. macOS reported: ${msg}`
      );
    }
    throw scriptErr;
  } finally {
    await unlink(tmpScript).catch(() => {});
  }
}

export function getArlandaSocketPath(): string {
  const custom = process.env.ARLANDA_SOCKET?.trim();
  if (custom) return custom;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  return `/tmp/arlanda-${uid}.sock`;
}

function sendArlandaIPCRequest(
  request: ArlandaIPCRequest,
  socketPath = getArlandaSocketPath()
): Promise<ArlandaIPCResponse> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    let buffer = '';
    let settled = false;

    const finish = (err?: Error, response?: ArlandaIPCResponse) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) {
        reject(err);
      } else if (response) {
        resolve(response);
      } else {
        reject(new Error('Empty response from Arlanda.'));
      }
    };

    socket.setTimeout(5000, () => {
      finish(new Error('Timed out waiting for Arlanda IPC response.'));
    });

    socket.on('error', (err) => {
      finish(err);
    });

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newlineIdx = buffer.indexOf('\n');
      if (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        if (!line) {
          finish(new Error('Empty response from Arlanda.'));
          return;
        }
        try {
          const parsed = JSON.parse(line) as ArlandaIPCResponse;
          finish(undefined, parsed);
        } catch (parseErr) {
          finish(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
        }
      }
    });

    socket.on('end', () => {
      const line = buffer.trim();
      if (!line) {
        finish(new Error('Arlanda closed the connection without responding.'));
        return;
      }
      try {
        const parsed = JSON.parse(line) as ArlandaIPCResponse;
        finish(undefined, parsed);
      } catch (parseErr) {
        finish(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
      }
    });
  });
}

function isArlandaConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: string }).code;
  if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE' || code === 'ECONNRESET') {
    return true;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return msg.includes('enoent') || msg.includes('econnrefused') || msg.includes('could not connect');
}

export function resolveArlandaAppPath(
  dependencies: Pick<TerminalLauncherDependencies, 'arlandaAppPath' | 'pathExists'> = {}
): string {
  const explicitPath = dependencies.arlandaAppPath?.trim() || process.env.ARLANDA_APP_PATH?.trim();
  if (explicitPath) return explicitPath;

  const pathExists = dependencies.pathExists ?? existsSync;
  for (const candidate of ARLANDA_APP_PATHS) {
    if (pathExists(candidate)) {
      return candidate;
    }
  }

  return ARLANDA_APP_PATH;
}

/**
 * Opens a new terminal tile in Arlanda.app and executes the optional command.
 * Launches Arlanda.app automatically if it is not currently running.
 */
export async function openTerminalInArlanda({
  cleanRepoPath,
  targetDir,
  cliCommand,
  title,
}: {
  cleanRepoPath: string;
  targetDir: string;
  cliCommand?: string;
  title?: string;
}, dependencies: TerminalLauncherDependencies = {}): Promise<{ id?: string }> {
  const repoName = cleanRepoPath.split('/').pop() || 'Terminal';
  const pathExists = dependencies.pathExists ?? existsSync;
  const explicitAppPath = dependencies.arlandaAppPath?.trim() || process.env.ARLANDA_APP_PATH?.trim();
  const arlandaAppPath = resolveArlandaAppPath({
    arlandaAppPath: dependencies.arlandaAppPath,
    pathExists,
  });
  const sendIPC = dependencies.sendArlandaIPC || ((req: ArlandaIPCRequest) => sendArlandaIPCRequest(req));
  const launchApp = dependencies.launchArlandaApp || ((appPath: string) => execFileAsync('open', [appPath]));
  const sleep = dependencies.sleep || ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const spawnRequest: ArlandaIPCRequest = {
    command: 'spawn',
    title: title || repoName,
    cwd: targetDir,
    ...(cliCommand ? { cmd: cliCommand } : {}),
  };

  let response: ArlandaIPCResponse | undefined;
  try {
    response = await sendIPC(spawnRequest);
  } catch (err) {
    if (!isArlandaConnectionError(err)) {
      throw err;
    }

    if (!dependencies.launchArlandaApp && !pathExists(arlandaAppPath)) {
      if (explicitAppPath) {
        throw new Error(`Arlanda app not found at "${arlandaAppPath}".`);
      }
      throw new Error(
        `Arlanda app not found at "${ARLANDA_APP_PATH}" or "${ARLANDA_FALLBACK_APP_PATH}".`
      );
    }

    await launchApp(arlandaAppPath);

    let lastErr: unknown = err;
    for (let attempt = 0; attempt < 40; attempt++) {
      await sleep(200);
      try {
        response = await sendIPC(spawnRequest);
        lastErr = undefined;
        break;
      } catch (retryErr) {
        lastErr = retryErr;
        if (!isArlandaConnectionError(retryErr)) {
          throw retryErr;
        }
      }
    }

    if (!response) {
      const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
      throw new Error(`Launched Arlanda at "${arlandaAppPath}" but could not connect to its IPC socket: ${detail}`);
    }
  }

  if (!response.ok) {
    throw new Error(response.error || 'Arlanda failed to spawn terminal.');
  }

  if (response.id) {
    await sendIPC({ command: 'focus', id: response.id }).catch(() => {});
  }

  return { id: response.id };
}

export async function spawnAgentInTerminal(
  {
    repoPath,
    branchName,
    baseBranch,
    agent,
    prompt,
    terminalTarget = 'antigravity',
  }: SpawnAgentOptions,
  dependencies: TerminalLauncherDependencies = {}
): Promise<{ success: boolean; message: string }> {
  try {
    validateLocalPath(repoPath);
    const cleanRepoPath = repoPath.replace(/\/$/, '');

    let targetDir = cleanRepoPath;
    if (branchName) {
      targetDir = await ensureWorktree({ repoPath: cleanRepoPath, branchName });
    }

    const cleanBaseBranch = baseBranch ? sanitizeBranchName(baseBranch) : '';
    const cleanBranch = branchName ? sanitizeBranchName(branchName) : '';
    const promptId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const promptFile = join(tmpdir(), `workflow-prompt-${promptId}.txt`);
    const runnerScript = join(tmpdir(), `workflow-runner-${promptId}.sh`);

    await writeFile(promptFile, prompt, 'utf8');

    const runnerContent = `#!/usr/bin/env bash
PROMPT_FILE=${JSON.stringify(promptFile)}
TARGET_DIR=${JSON.stringify(targetDir)}
AGENT=${JSON.stringify(agent)}
BASE_BRANCH=${JSON.stringify(cleanBaseBranch)}
BRANCH=${JSON.stringify(cleanBranch)}

cd "$TARGET_DIR" || exit 1
PROMPT="$(cat "$PROMPT_FILE")"
rm -f "$PROMPT_FILE" "$0"

if [ -n "$BRANCH" ]; then
  echo "📥 Pulling latest changes for $BRANCH..."
  git pull origin "$BRANCH" || git pull
else
  echo "📥 Pulling latest changes..."
  git pull
fi

if [ "$AGENT" = "ocr" ]; then
  echo "⚡ Launching OpenCodeReview (Alibaba OCR with gpt-6-luna)..."
  CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")"
  TARGET_BASE="$BASE_BRANCH"

  if [ -z "$TARGET_BASE" ]; then
    if git rev-parse --verify origin/main >/dev/null 2>&1; then
      TARGET_BASE="origin/main"
    elif git rev-parse --verify main >/dev/null 2>&1; then
      TARGET_BASE="main"
    elif git rev-parse --verify origin/master >/dev/null 2>&1; then
      TARGET_BASE="origin/master"
    elif git rev-parse --verify master >/dev/null 2>&1; then
      TARGET_BASE="master"
    fi
  else
    if git rev-parse --verify "origin/$TARGET_BASE" >/dev/null 2>&1; then
      TARGET_BASE="origin/$TARGET_BASE"
    fi
  fi

  RANGE_FLAGS=""
  if [ -n "$TARGET_BASE" ] && [ "$CURRENT_BRANCH" != "$TARGET_BASE" ]; then
    RANGE_FLAGS="--from $TARGET_BASE --to HEAD"
  fi

  if [ -n "$PROMPT" ]; then
    ocr review $RANGE_FLAGS --background "$PROMPT"
  else
    ocr review $RANGE_FLAGS
  fi
  echo ""
  echo "──────────────────────────────────────────────────────────────────"
  echo "✓ OCR Code Review complete! Run 'ocr viewer' to browse results."
  echo "──────────────────────────────────────────────────────────────────"
  exec $SHELL
elif [ "$AGENT" = "agy" ]; then
  if [ -n "$PROMPT" ]; then
    exec agy -i "$PROMPT"
  else
    exec agy
  fi
else
  exec "$AGENT" "$PROMPT"
fi
`;

    await writeFile(runnerScript, runnerContent, { mode: 0o755, encoding: 'utf8' });

    // Safety fallback cleanup in case terminal launch fails or script is not executed
    const cleanupTimer = setTimeout(() => {
      unlink(promptFile).catch(() => {});
      unlink(runnerScript).catch(() => {});
    }, 60000);
    cleanupTimer.unref?.();

    const cliCommand = `bash "${runnerScript}"`;
    const repoName = cleanRepoPath.split('/').pop() || 'Repo';
    const terminalLabel = terminalTarget === 'arlanda' ? 'Arlanda' : 'Antigravity IDE';

    if (terminalTarget === 'arlanda') {
      await openTerminalInArlanda(
        {
          cleanRepoPath,
          targetDir,
          cliCommand,
          title: cleanBranch ? `${repoName} · ${cleanBranch}` : `${repoName} (${agent})`,
        },
        dependencies
      );
    } else {
      await openTerminalInAntigravity(
        {
          cleanRepoPath,
          targetDir,
          cliCommand,
        },
        dependencies
      );
    }

    return {
      success: true,
      message: branchName
        ? `Spawned ${agent} agent in ${terminalLabel} terminal in worktree for branch "${branchName}"`
        : `Spawned ${agent} agent in ${terminalLabel} terminal for ${cleanRepoPath}`,
    };
  } catch (error: unknown) {
    console.error('Failed to spawn agent in terminal:', error);
    const msg = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      message: `Failed to launch agent in terminal: ${msg}`,
    };
  }
}

export async function spawnWorktreeInAntigravity(
  {
    repoPath,
    branchName,
    baseBranch,
    agent = 'codex',
    terminalTarget = 'antigravity',
  }: SpawnWorktreeOptions,
  dependencies: TerminalLauncherDependencies = {}
): Promise<{ success: boolean; message: string; worktreePath: string; agent?: AgentType }> {
  try {
    validateLocalPath(repoPath);
    const cleanRepoPath = repoPath.replace(/\/$/, '');
    const cleanBranch = sanitizeBranchName(branchName);
    const cleanBaseBranch = baseBranch ? sanitizeBranchName(baseBranch) : undefined;
    const worktreePath = await ensureWorktree({ repoPath: cleanRepoPath, branchName: cleanBranch });

    let launchCommand = `"${agent}"`;
    if (agent === 'ocr') {
      const baseRef = cleanBaseBranch || 'main';
      const isSameBranch = cleanBranch === baseRef;
      launchCommand = isSameBranch
        ? 'ocr review'
        : `ocr review --from "${baseRef}" --to HEAD`;
    }

    const cliCommand = `git pull origin "${cleanBranch}" && ${launchCommand}`;
    const repoName = cleanRepoPath.split('/').pop() || 'Repo';
    const terminalLabel = terminalTarget === 'arlanda' ? 'Arlanda' : 'Antigravity IDE';

    if (terminalTarget === 'arlanda') {
      await openTerminalInArlanda(
        {
          cleanRepoPath,
          targetDir: worktreePath,
          cliCommand,
          title: `${repoName} · ${cleanBranch}`,
        },
        dependencies
      );
    } else {
      await openTerminalInAntigravity(
        {
          cleanRepoPath,
          targetDir: worktreePath,
          cliCommand,
        },
        dependencies
      );
    }

    return {
      success: true,
      message: `Worktree for branch "${cleanBranch}" opened with ${agent} in ${terminalLabel} at "${worktreePath}"`,
      worktreePath,
      agent,
    };
  } catch (error: unknown) {
    console.error('Failed to spawn worktree:', error);
    const msg = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      message: `Failed to spawn worktree: ${msg}`,
      worktreePath: '',
    };
  }
}

export interface CloseAllWorktreesOptions {
  targetRepoPath?: string;
  repoPaths: string[];
  terminalTarget?: TerminalTarget;
}

export interface CloseWorktreesResult {
  success: boolean;
  message: string;
  removedCount: number;
  failed: Array<{ path: string; error: string }>;
}

interface ParsedWorktreeEntry {
  path: string;
  locked: boolean;
}

function parseWorktreeListPorcelain(output: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  let current: ParsedWorktreeEntry | null = null;

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.substring(9).trim(), locked: false };
    } else if (current && (line === 'locked' || line.startsWith('locked '))) {
      current.locked = true;
    }
  }
  if (current) {
    entries.push(current);
  }
  return entries;
}

function safeRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    // Walk up to the nearest existing ancestor so symlinks like /var -> /private/var
    // still resolve consistently even when the leaf path has been pruned/deleted.
    const trailing: string[] = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return abs;
      trailing.unshift(current.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
      current = parent;
      if (existsSync(current)) {
        try {
          return join(realpathSync(current), ...trailing);
        } catch {
          return abs;
        }
      }
    }
  }
}

async function moveAsideForBackgroundDelete(dirPath: string): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpTrash = join(tmpdir(), `workflow-wt-trash-${suffix}`);
  try {
    await rename(dirPath, tmpTrash);
    return tmpTrash;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === 'EXDEV') {
      const siblingTrash = join(dirname(dirPath), `.workflow-wt-trash-${suffix}`);
      await rename(dirPath, siblingTrash);
      return siblingTrash;
    }
    throw err;
  }
}

function defaultScheduleBackgroundDelete(paths: string[]): void {
  if (paths.length === 0) return;
  try {
    const child = spawn('rm', ['-rf', '--', ...paths], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    for (const p of paths) {
      void rm(p, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function removeWorktreeDirectory(
  wtPath: string,
  repoPath: string | null,
  trashPaths: string[]
): Promise<void> {
  if (!existsSync(wtPath)) return;

  try {
    const movedTo = await moveAsideForBackgroundDelete(wtPath);
    trashPaths.push(movedTo);
    return;
  } catch {
    // Fall back to direct removal if atomic rename fails (e.g. permissions)
  }

  if (repoPath) {
    try {
      await execFileAsync('git', ['-C', repoPath, 'worktree', 'remove', '--force', '--force', wtPath]);
    } catch {
      // Fall through to fs.rm fallback
    }
  }

  if (existsSync(wtPath)) {
    await rm(wtPath, { recursive: true, force: true });
  }

  if (existsSync(wtPath)) {
    throw new Error(`Directory still exists after removal: ${wtPath}`);
  }
}

/**
 * Removes all linked worktrees across the specified repos.
 * Moves worktree directories aside via O(1) rename and deletes them in the background
 * so the request completes in milliseconds instead of blocking on recursive unlinks.
 */
export async function closeAllWorktreesInTerminal(
  {
    repoPaths,
  }: CloseAllWorktreesOptions,
  dependencies: TerminalLauncherDependencies = {}
): Promise<CloseWorktreesResult> {
  try {
    const failed: Array<{ path: string; error: string }> = [];
    const validRepoSet = new Set<string>();

    for (const rawPath of repoPaths) {
      const cleaned = typeof rawPath === 'string' ? rawPath.replace(/\/$/, '') : '';
      try {
        validateLocalPath(cleaned);
        validRepoSet.add(cleaned);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        failed.push({ path: rawPath || '(empty)', error: msg });
      }
    }

    const cleanRepoPaths = Array.from(validRepoSet);
    if (cleanRepoPaths.length === 0) {
      return {
        success: false,
        message:
          failed.length > 0
            ? `No valid repository paths found: ${failed.map((f) => f.error).join('; ')}`
            : 'No local repository paths configured or found on disk.',
        removedCount: 0,
        failed,
      };
    }

    const trashPaths: string[] = [];
    const removedRealPaths = new Set<string>();
    let totalRemoved = 0;

    // 1. Remove all registered linked worktrees in parallel across repos
    await Promise.all(
      cleanRepoPaths.map(async (repo) => {
        let listOut: string;
        try {
          const res = await execFileAsync('git', ['-C', repo, 'worktree', 'list', '--porcelain']);
          listOut = res.stdout;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          failed.push({ path: repo, error: `Failed to list worktrees: ${msg}` });
          return;
        }

        const entries = parseWorktreeListPorcelain(listOut);
        // Index 0 is the main repo root; skip it
        const linkedWorktrees = entries.slice(1).filter((entry) => Boolean(entry.path));

        await Promise.all(
          linkedWorktrees.map(async (entry) => {
            try {
              if (entry.locked) {
                await execFileAsync('git', ['-C', repo, 'worktree', 'unlock', entry.path]).catch(() => {});
              }
              const realWt = safeRealpath(entry.path);
              await removeWorktreeDirectory(entry.path, repo, trashPaths);
              removedRealPaths.add(realWt);
              totalRemoved++;
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              failed.push({ path: entry.path, error: msg });
            }
          })
        );

        try {
          await execFileAsync('git', ['-C', repo, 'worktree', 'prune', '--expire', 'now']);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          failed.push({ path: repo, error: `Failed to prune worktree metadata: ${msg}` });
        }
      })
    );

    // 2. Clean up orphaned worktree folders in <parentDir>/worktrees/ that belong to configured repos
    const repoGitWorktreePrefixes = cleanRepoPaths.map((repo) => `${safeRealpath(repo)}/.git/worktrees/`);
    const worktreesDirs = Array.from(new Set(cleanRepoPaths.map((repo) => join(dirname(repo), 'worktrees'))));

    await Promise.all(
      worktreesDirs.map(async (wtDir) => {
        if (!existsSync(wtDir)) return;
        let dirEntries;
        try {
          dirEntries = await readdir(wtDir, { withFileTypes: true });
        } catch {
          return;
        }

        await Promise.all(
          dirEntries.map(async (dirent) => {
            if (!dirent.isDirectory() || dirent.name.startsWith('.workflow-wt-trash-')) return;
            const candidatePath = join(wtDir, dirent.name);
            const realCandidate = safeRealpath(candidatePath);
            if (removedRealPaths.has(realCandidate)) return;

            const dotGitPath = join(candidatePath, '.git');
            let gitFileContent: string;
            try {
              gitFileContent = await readFile(dotGitPath, 'utf8');
            } catch {
              return;
            }

            const match = gitFileContent.match(/^gitdir:\s*(.+)$/m);
            if (!match?.[1]) return;

            const resolvedGitDir = safeRealpath(resolve(candidatePath, match[1].trim()));
            const belongsToConfiguredRepo = repoGitWorktreePrefixes.some((prefix) =>
              resolvedGitDir.startsWith(prefix)
            );
            if (!belongsToConfiguredRepo) return;

            try {
              await removeWorktreeDirectory(candidatePath, null, trashPaths);
              removedRealPaths.add(realCandidate);
              totalRemoved++;
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              failed.push({ path: candidatePath, error: msg });
            }
          })
        );
      })
    );

    // 3. Delete moved-aside directories asynchronously in the background
    const scheduleDelete = dependencies.scheduleBackgroundDelete ?? defaultScheduleBackgroundDelete;
    if (trashPaths.length > 0) {
      scheduleDelete(trashPaths);
    }

    if (failed.length > 0) {
      const failureSummary = failed
        .slice(0, 3)
        .map((f) => `${f.path}: ${f.error}`)
        .join('; ');
      const extra = failed.length > 3 ? ` (+${failed.length - 3} more)` : '';
      return {
        success: false,
        message:
          totalRemoved > 0
            ? `Removed ${totalRemoved} worktree(s), but ${failed.length} failed: ${failureSummary}${extra}`
            : `Failed to remove worktrees (${failed.length} error(s)): ${failureSummary}${extra}`,
        removedCount: totalRemoved,
        failed,
      };
    }

    return {
      success: true,
      message:
        totalRemoved === 0
          ? `No linked worktrees found across ${cleanRepoPaths.length} repo(s).`
          : `Removed ${totalRemoved} worktree(s) across ${cleanRepoPaths.length} repo(s).`,
      removedCount: totalRemoved,
      failed: [],
    };
  } catch (error: unknown) {
    console.error('Failed to close worktrees:', error);
    const msg = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      message: `Failed to close worktrees: ${msg}`,
      removedCount: 0,
      failed: [{ path: '(all)', error: msg }],
    };
  }
}
