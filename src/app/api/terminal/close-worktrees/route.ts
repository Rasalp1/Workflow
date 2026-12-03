import { NextResponse } from 'next/server';
import { closeAllWorktreesInTerminal } from '@/lib/terminalLauncher';
import { loadConfig } from '@/lib/storage';
import { validateOrigin } from '@/lib/security';
import { existsSync, statSync } from 'fs';

function isExistingDirectory(p: string | undefined): p is string {
  if (!p || typeof p !== 'string') return false;
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export async function POST(request: Request) {
  try {
    validateOrigin(request);
    const config = await loadConfig();

    // Collect all local repo paths
    const repoPathsMap = config.repoPaths || {};
    const pathSet = new Set<string>();

    Object.values(repoPathsMap).forEach((p) => {
      if (isExistingDirectory(p)) {
        pathSet.add(p);
      }
    });

    // Check env vars starting with REPO_PATH_ as fallback
    Object.keys(process.env).forEach((envKey) => {
      if (envKey.startsWith('REPO_PATH_')) {
        const p = process.env[envKey];
        if (isExistingDirectory(p)) {
          pathSet.add(p);
        }
      }
    });

    const allRepoPaths = Array.from(pathSet);

    if (allRepoPaths.length === 0) {
      return NextResponse.json(
        { error: 'No local repository paths configured or found on disk.' },
        { status: 400 }
      );
    }

    const result = await closeAllWorktreesInTerminal({
      repoPaths: allRepoPaths,
      terminalTarget: config.terminalTarget,
    });

    if (!result.success) {
      return NextResponse.json(
        {
          error: result.message,
          removedCount: result.removedCount,
          failed: result.failed,
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      message: result.message,
      removedCount: result.removedCount,
    });
  } catch (error: unknown) {
    console.error('API /api/terminal/close-worktrees Error:', error);
    const msg = error instanceof Error ? error.message : 'Failed to close worktrees';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
