import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  ARLANDA_APP_PATH,
  openTerminalInAntigravity,
  openTerminalInArlanda,
  spawnWorktreeInAntigravity,
  spawnAgentInTerminal,
  type ArlandaIPCRequest,
} from '../terminalLauncher.ts';

const execFileAsync = promisify(execFile);

/**
 * `osacompile` only exists on macOS, so the AppleScript syntax check is skipped
 * elsewhere (CI runs on Linux). The content assertions below run everywhere.
 */
const canCompileAppleScript = await (async () => {
  if (process.platform !== 'darwin') return false;
  try {
    await execFileAsync('osacompile', ['-h']);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ENOENT';
  }
})();

describe('Antigravity integrated terminal launcher', () => {
  it('focuses the matching repository window and pastes into its integrated terminal', async () => {
    const commands: string[] = [];
    let generatedScript = '';

    const runCommand = async (command: string): Promise<unknown> => {
      commands.push(command);
      if (command.startsWith('osascript ')) {
        const scriptPath = command.match(/^osascript ["'](.+)["']$/)?.[1];
        assert.ok(scriptPath);
        generatedScript = await readFile(scriptPath, 'utf8');
        if (canCompileAppleScript) {
          const compiledPath = `${scriptPath}.compiled`;
          await execFileAsync('osacompile', ['-o', compiledPath, scriptPath]);
          await unlink(compiledPath);
        }
      }
      return undefined;
    };

    await openTerminalInAntigravity(
      {
        cleanRepoPath: process.cwd(),
        targetDir: process.cwd(),
        cliCommand: 'codex',
      },
      { runCommand },
    );

    assert.ok(commands.some((command) => command.startsWith('osascript ')));
    assert.equal(commands.filter((command) => command.startsWith('osascript ')).length, 1);
    assert.equal(commands.length, 1);
    assert.equal(generatedScript.includes('open POSIX file repoPath'), false);
    assert.equal(generatedScript.includes('set ideCli to'), true);
    assert.equal(
      generatedScript.includes('«event sysoexec» quoted form of ideCli & " --new-window " & quoted form of repoPath'),
      true,
    );
    assert.equal(generatedScript.includes('tell application "Terminal"'), false);
    assert.equal(generatedScript.includes('set the clipboard to cmdString'), true);
    assert.equal(generatedScript.includes('keystroke "v" using {command down}'), true);
    assert.equal(generatedScript.includes('workbench.action.terminal.new'), true);
    assert.equal(generatedScript.includes('open -a "Terminal"'), false);
    assert.equal(generatedScript.includes('«event sysoexec»'), true);
  });

  it('reports the required TCC access without launching another terminal', async () => {
    const commands: string[] = [];
    const runCommand = async (command: string): Promise<unknown> => {
      commands.push(command);
      if (command.startsWith('osascript ')) {
        throw new Error('System Events got an error: Not authorised to send Apple events to System Events. (-1743)');
      }
      return undefined;
    };

    await assert.rejects(
      openTerminalInAntigravity(
        { cleanRepoPath: process.cwd(), targetDir: process.cwd(), cliCommand: 'codex' },
        { runCommand },
      ),
      /Apple Events|Accessibility.*Automation/,
    );
    assert.equal(commands.length, 1);
  });

  it('builds terminal command that cds into worktree, pulls the branch, and starts the agent', async () => {
    let generatedScript = '';
    const runCommand = async (command: string): Promise<unknown> => {
      if (command.startsWith('osascript ')) {
        const scriptPath = command.match(/^osascript ["'](.+)["']$/)?.[1];
        assert.ok(scriptPath);
        generatedScript = await readFile(scriptPath, 'utf8');
      }
      return undefined;
    };

    const targetDir = '/Users/test/Projects/worktrees/feature-test';
    const branchName = 'feature-test';
    const agent = 'claude';

    await openTerminalInAntigravity(
      {
        cleanRepoPath: '/Users/test/Projects/repo',
        targetDir,
        cliCommand: `git pull origin "${branchName}" && ${agent}`,
      },
      { runCommand },
    );

    assert.ok(
      generatedScript.includes(
        `set cmdString to "cd \\"${targetDir}\\" && git pull origin \\"${branchName}\\" && ${agent}"`
      ),
      'Generated AppleScript should cd into worktree, pull the branch, and then start the agent',
    );
  });

  it('builds terminal command for ocr agent with --from <base> --to HEAD flag', async () => {
    let generatedScript = '';
    const runCommand = async (command: string): Promise<unknown> => {
      if (command.startsWith('osascript ')) {
        const scriptPath = command.match(/^osascript ["'](.+)["']$/)?.[1];
        assert.ok(scriptPath);
        generatedScript = await readFile(scriptPath, 'utf8');
      }
      return undefined;
    };

    const targetDir = '/Users/test/Projects/worktrees/feature-test';
    const branchName = 'feature-test';
    const baseBranch = 'staging';
    const cliCommand = `git pull origin "${branchName}" && ocr review --from "${baseBranch}" --to HEAD`;

    await openTerminalInAntigravity(
      {
        cleanRepoPath: '/Users/test/Projects/repo',
        targetDir,
        cliCommand,
      },
      { runCommand },
    );

    assert.ok(
      generatedScript.includes(
        `set cmdString to "cd \\"${targetDir}\\" && git pull origin \\"${branchName}\\" && ocr review --from \\"${baseBranch}\\" --to HEAD"`
      ),
      'Generated AppleScript should launch ocr review with --from staging --to HEAD flags',
    );
  });

  it('spawnWorktreeInAntigravity handles invalid paths gracefully', async () => {
    const result = await spawnWorktreeInAntigravity({
      repoPath: '/non/existent/path',
      branchName: 'feature-test',
      agent: 'claude',
    });
    assert.equal(result.success, false);
    assert.ok(result.message.includes('does not exist on disk'));
  });

  it('spawnAgentInTerminal generates runner script that pulls before launching agent CLI', async () => {
    let runnerScriptPath = '';
    const runCommand = async (command: string): Promise<unknown> => {
      if (command.startsWith('osascript ')) {
        const scriptPath = command.match(/^osascript ["'](.+)["']$/)?.[1];
        assert.ok(scriptPath);
        const appleScript = await readFile(scriptPath, 'utf8');
        const match = appleScript.match(/cmdString to "cd \\"[^"]+\\" && bash \\"([^"]+)\\""/);
        if (match?.[1]) {
          runnerScriptPath = match[1];
        }
      }
      return undefined;
    };

    const result = await spawnAgentInTerminal(
      {
        repoPath: process.cwd(),
        agent: 'codex',
        prompt: 'Fix the failing test',
      },
      { runCommand }
    );

    assert.equal(result.success, true);
    assert.ok(runnerScriptPath, 'Should have passed runner script to Antigravity terminal');

    const runnerContent = await readFile(runnerScriptPath, 'utf8');
    assert.ok(
      runnerContent.includes('git pull'),
      'Runner script must execute git pull before launching agent'
    );
    // Ensure git pull occurs before agent execution
    const pullIndex = runnerContent.indexOf('git pull');
    const agentExecIndex = runnerContent.indexOf('exec "$AGENT" "$PROMPT"');
    assert.ok(pullIndex !== -1, 'git pull should be present');
    assert.ok(agentExecIndex !== -1, 'exec agent should be present');
    assert.ok(pullIndex < agentExecIndex, 'git pull must execute BEFORE agent CLI execution');
  });

  it('spawnAgentInTerminal launches agy interactively with -i flag for prompts', async () => {
    let runnerScriptPath = '';
    const runCommand = async (command: string): Promise<unknown> => {
      if (command.startsWith('osascript ')) {
        const scriptPath = command.match(/^osascript ["'](.+)["']$/)?.[1];
        assert.ok(scriptPath);
        const appleScript = await readFile(scriptPath, 'utf8');
        const match = appleScript.match(/cmdString to "cd \\"[^"]+\\" && bash \\"([^"]+)\\""/);
        if (match?.[1]) {
          runnerScriptPath = match[1];
        }
      }
      return undefined;
    };

    const result = await spawnAgentInTerminal(
      {
        repoPath: process.cwd(),
        agent: 'agy',
        prompt: 'Review PR changes',
      },
      { runCommand }
    );

    assert.equal(result.success, true);
    assert.ok(runnerScriptPath, 'Should have passed runner script to Antigravity terminal');

    const runnerContent = await readFile(runnerScriptPath, 'utf8');
    assert.ok(runnerContent.includes('AGENT="agy"'), 'Runner script should target agy agent');
    assert.ok(runnerContent.includes('exec agy -i "$PROMPT"'), 'Runner script should invoke agy interactively with -i');
  });
});

describe('Arlanda terminal launcher', () => {
  it('spawns and focuses a terminal via IPC when Arlanda is already running', async () => {
    const requests: ArlandaIPCRequest[] = [];
    const launchedApps: string[] = [];

    const result = await openTerminalInArlanda(
      {
        cleanRepoPath: '/Users/test/Projects/another-repo',
        targetDir: '/Users/test/Projects/worktrees/feat-x',
        cliCommand: 'codex "hello"',
        title: 'another-repo · feat-x',
      },
      {
        sendArlandaIPC: async (req) => {
          requests.push(req);
          if (req.command === 'spawn') {
            return { ok: true, id: 'term-123' };
          }
          return { ok: true, id: req.id };
        },
        launchArlandaApp: async (appPath) => {
          launchedApps.push(appPath);
        },
      }
    );

    assert.equal(result.id, 'term-123');
    assert.equal(launchedApps.length, 0);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], {
      command: 'spawn',
      title: 'another-repo · feat-x',
      cwd: '/Users/test/Projects/worktrees/feat-x',
      cmd: 'codex "hello"',
    });
    assert.deepEqual(requests[1], {
      command: 'focus',
      id: 'term-123',
    });
  });

  it('launches Arlanda.app and retries IPC when Arlanda is not yet running', async () => {
    const requests: ArlandaIPCRequest[] = [];
    const launchedApps: string[] = [];
    let spawnAttempts = 0;

    const result = await openTerminalInArlanda(
      {
        cleanRepoPath: '/Users/test/Projects/any-codebase',
        targetDir: '/Users/test/Projects/any-codebase',
        cliCommand: 'claude',
      },
      {
        sendArlandaIPC: async (req) => {
          requests.push(req);
          if (req.command === 'spawn') {
            spawnAttempts++;
            if (spawnAttempts <= 2) {
              const err = new Error('connect ENOENT /tmp/arlanda-501.sock') as Error & { code?: string };
              err.code = 'ENOENT';
              throw err;
            }
            return { ok: true, id: 'term-boot' };
          }
          return { ok: true, id: req.id };
        },
        launchArlandaApp: async (appPath) => {
          launchedApps.push(appPath);
        },
        sleep: async () => {},
      }
    );

    assert.equal(result.id, 'term-boot');
    assert.deepEqual(launchedApps, [ARLANDA_APP_PATH]);
    assert.equal(spawnAttempts, 3);
    assert.equal(requests[requests.length - 1]?.command, 'focus');
  });

  it('spawnAgentInTerminal routes to Arlanda when terminalTarget is arlanda', async () => {
    const requests: ArlandaIPCRequest[] = [];
    let appleScriptCalled = false;

    const result = await spawnAgentInTerminal(
      {
        repoPath: process.cwd(),
        agent: 'claude',
        prompt: 'Inspect the diff',
        terminalTarget: 'arlanda',
      },
      {
        runCommand: async () => {
          appleScriptCalled = true;
        },
        sendArlandaIPC: async (req) => {
          requests.push(req);
          return { ok: true, id: 'term-agent' };
        },
      }
    );

    assert.equal(result.success, true);
    assert.equal(appleScriptCalled, false);
    assert.ok(result.message.includes('Arlanda'));
    assert.equal(requests[0]?.command, 'spawn');
    assert.equal(requests[0]?.cwd, process.cwd());
    assert.ok(requests[0]?.cmd?.startsWith('bash "'));
  });
});

