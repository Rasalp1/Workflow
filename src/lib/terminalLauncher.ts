import { exec, execFile } from 'child_process';
import { createConnection } from 'net';
import { promisify } from 'util';
import { writeFile, unlink, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { AgentType, TerminalTarget } from '../types/index.ts';
import { escapeAppleScriptString, sanitizeBranchName, validateLocalPath } from './security.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export const ARLANDA_APP_PATH = '/Users/rasmusalpsten/Drive C/Projects/Arlanda/dist/Arlanda.app';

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
  sleep?: (ms: number) => Promise<void>;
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
  const arlandaAppPath = dependencies.arlandaAppPath || process.env.ARLANDA_APP_PATH || ARLANDA_APP_PATH;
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

    if (!dependencies.launchArlandaApp && !existsSync(arlandaAppPath)) {
      throw new Error(`Arlanda app not found at "${arlandaAppPath}".`);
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
  targetRepoPath: string;
  repoPaths: string[];
  terminalTarget?: TerminalTarget;
}

/**
 * Removes all worktrees existing in the specified repos and opens a summary notice
 * in the configured terminal app (Antigravity IDE or Arlanda).
 */
export async function closeAllWorktreesInTerminal(
  {
    targetRepoPath,
    repoPaths,
    terminalTarget = 'antigravity',
  }: CloseAllWorktreesOptions,
  dependencies: TerminalLauncherDependencies = {}
): Promise<{ success: boolean; message: string }> {
  try {
    validateLocalPath(targetRepoPath);
    repoPaths.forEach((p) => validateLocalPath(p));

    const cleanTarget = targetRepoPath.replace(/\/$/, '');
    const cleanRepoPaths = Array.from(new Set(repoPaths.map((p) => p.replace(/\/$/, ''))));

    let totalRemoved = 0;

    for (const repo of cleanRepoPaths) {
      try {
        const { stdout: listOut } = await execFileAsync('git', ['-C', repo, 'worktree', 'list', '--porcelain']).catch(() => ({ stdout: '' }));
        const lines = listOut.split('\n');
        const worktreePaths = lines
          .filter((line) => line.startsWith('worktree '))
          .map((line) => line.substring(9).trim());

        // Index 0 is the main repo root, skip it
        for (let i = 1; i < worktreePaths.length; i++) {
          const wt = worktreePaths[i];
          if (!wt) continue;
          try {
            await execFileAsync('git', ['-C', repo, 'worktree', 'remove', '--force', wt]);
          } catch {
            if (existsSync(wt)) {
              await rm(wt, { recursive: true, force: true }).catch(() => {});
            }
          }
          totalRemoved++;
        }

        await execFileAsync('git', ['-C', repo, 'worktree', 'prune']).catch(() => {});
      } catch (repoErr) {
        console.error(`Error removing worktrees for repo ${repo}:`, repoErr);
      }
    }

    const cliCommand = `echo "=== Worktree Cleanup Complete: ${totalRemoved} worktree(s) removed across ${cleanRepoPaths.length} repo(s) ==="`;

    try {
      if (terminalTarget === 'arlanda') {
        await openTerminalInArlanda(
          {
            cleanRepoPath: cleanTarget,
            targetDir: cleanTarget,
            cliCommand,
            title: 'Worktree Cleanup',
          },
          dependencies
        );
      } else {
        await openTerminalInAntigravity(
          {
            cleanRepoPath: cleanTarget,
            targetDir: cleanTarget,
            cliCommand,
          },
          dependencies
        );
      }
    } catch (termErr) {
      console.warn('Could not open notice in terminal:', termErr);
    }

    return {
      success: true,
      message: `Successfully closed and removed ${totalRemoved} worktree(s) across ${cleanRepoPaths.length} repo(s).`,
    };
  } catch (error: unknown) {
    console.error('Failed to close worktrees:', error);
    const msg = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      message: `Failed to close worktrees: ${msg}`,
    };
  }
}
