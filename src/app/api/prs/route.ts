import { NextResponse } from 'next/server';
import { fetchAuthenticatedUser, getRepoPullRequests, getRateLimitStatus, GitHubRateLimitError } from '@/lib/github';
import { evaluateGatesForPR } from '@/lib/logicGates';
import { loadConfig, loadRules, toSafeClientConfig } from '@/lib/storage';
import { loadActiveAgents, reconcileActiveAgents } from '@/lib/activeAgents';
import { CompactEvaluatedGate, PRWithGates } from '@/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request: Request) {
  try {
    const [config, rules] = await Promise.all([loadConfig(), loadRules()]);

    if (!config.githubToken) {
      return NextResponse.json(
        {
          error: 'GitHub Token is missing. Please set GITHUB_TOKEN in settings or .env.local',
          prs: [],
          prsWithGates: [],
          monitoredRepos: config.monitoredRepos || [],
        },
        { status: 200 }
      );
    }

    const { searchParams } = new URL(request.url);
    const force = searchParams.get('force') === 'true';
    const view = searchParams.get('view');
    const isSummaryView = view === 'summary';

    // Check rate limit upfront
    const rateStatus = getRateLimitStatus();
    if (rateStatus.isRateLimited && rateStatus.resetAt) {
      return NextResponse.json(
        {
          success: false,
          error: `GitHub API rate limit exceeded. Resets at ${rateStatus.resetAt.toLocaleTimeString()} (in ~${rateStatus.resetMinutes} min).`,
          rateLimited: true,
          resetAt: rateStatus.resetAt.toISOString(),
          prs: [],
          prsWithGates: [],
          monitoredRepos: config.monitoredRepos || [],
        },
        { status: 200 }
      );
    }

    // Fetch authenticated user (cached in memory) and all monitored repos IN PARALLEL
    const [userResult, repoResults] = await Promise.all([
      fetchAuthenticatedUser(config.githubToken)
        .then((login) => ({ ok: true as const, login }))
        .catch((err: unknown) => ({ ok: false as const, err })),
      Promise.allSettled(
        config.monitoredRepos.map(async (repoFullName) => ({
          repoFullName,
          prs: await getRepoPullRequests(repoFullName, config.githubToken, force),
        }))
      ),
    ]);

    if (!userResult.ok) {
      if (userResult.err instanceof GitHubRateLimitError) {
        return NextResponse.json(
          {
            success: false,
            error: userResult.err.message,
            rateLimited: true,
            resetAt: userResult.err.resetAt.toISOString(),
            prs: [],
            prsWithGates: [],
            monitoredRepos: config.monitoredRepos || [],
          },
          { status: 200 }
        );
      }
      console.warn('Could not determine authenticated user:', userResult.err);
    }
    const currentUser: string | null = userResult.ok ? userResult.login : null;

    const allPRsWithGates: PRWithGates[] = [];
    const errors: string[] = [];

    for (let i = 0; i < repoResults.length; i++) {
      const repoFullName = config.monitoredRepos[i];
      const settled = repoResults[i];
      if (settled.status === 'rejected') {
        const err = settled.reason;
        console.error(`Error fetching PRs for ${repoFullName}:`, err);
        if (err instanceof GitHubRateLimitError) {
          return NextResponse.json(
            {
              success: false,
              error: err.message,
              rateLimited: true,
              resetAt: err.resetAt.toISOString(),
              prs: [],
              prsWithGates: [],
              monitoredRepos: config.monitoredRepos || [],
            },
            { status: 200 }
          );
        }
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${repoFullName}: ${msg}`);
        continue;
      }

      const { prs } = settled.value;
      const mappedPath =
        config.repoPaths[repoFullName] ||
        process.env[`REPO_PATH_${repoFullName.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}`];

      for (const pr of prs) {
        if (mappedPath) {
          pr.local_path = mappedPath;
        }

        // Prompts are rendered lazily when a user triggers an action instead of
        // pre-rendering every (PR x rule) template on every poll.
        const { evaluatedGates, needsAttention } = evaluateGatesForPR(
          rules,
          pr,
          currentUser,
          config.defaultAgent,
          { includePrompt: false }
        );

        pr.needs_attention = needsAttention;

        allPRsWithGates.push({
          pr,
          evaluatedGates,
          needsAttention,
        });
      }
    }

    // If there were repos configured and ALL failed, return error to alert the user
    if (config.monitoredRepos.length > 0 && errors.length === config.monitoredRepos.length) {
      return NextResponse.json(
        {
          success: false,
          error: `Failed to fetch PRs from GitHub: ${errors.join('; ')}`,
          prs: [],
          prsWithGates: [],
          monitoredRepos: config.monitoredRepos,
        },
        { status: 200 }
      );
    }

    const awaitingCommentCount = allPRsWithGates.filter((item) => item.needsAttention).length;
    const theirsToHandleCount = allPRsWithGates.length - awaitingCommentCount;

    // Retire agent sessions whose work has landed, then hand the shared state to
    // every client in the same payload the menu bar app already polls.
    let activeAgents: Awaited<ReturnType<typeof loadActiveAgents>> = {};
    try {
      activeAgents = await reconcileActiveAgents(allPRsWithGates, currentUser);
    } catch (agentErr) {
      console.error('Failed to reconcile active agent sessions:', agentErr);
    }

    // Lightweight payload for the macOS menu bar app (omits bodies, comments,
    // commits, and prompt templates — reducing ~2.8 MB to ~20 KB per poll).
    if (isSummaryView) {
      const summaryPRsWithGates = allPRsWithGates.map(({ pr, evaluatedGates, needsAttention }) => ({
        pr: {
          id: pr.id,
          number: pr.number,
          title: pr.title,
          html_url: pr.html_url,
          state: pr.state,
          is_draft: pr.is_draft,
          head: { ref: pr.head.ref },
          base: { ref: pr.base.ref },
          user: { login: pr.user.login },
          repo_name: pr.repo_name,
          repo_full_name: pr.repo_full_name,
          comments_count: pr.comments_count,
          has_merge_conflicts: pr.has_merge_conflicts,
          needs_attention: pr.needs_attention,
          local_path: pr.local_path,
        },
        evaluatedGates: evaluatedGates.map((gate) => ({
          rule: {
            id: gate.rule.id,
            name: gate.rule.name,
            buttonLabel: gate.rule.buttonLabel,
            buttonIcon: gate.rule.buttonIcon,
            buttonColor: gate.rule.buttonColor,
            actionType: gate.rule.actionType,
          },
          passed: gate.passed,
          targetAgent: gate.targetAgent,
        })),
        needsAttention,
      }));

      return NextResponse.json(
        {
          success: true,
          currentUser,
          prsWithGates: summaryPRsWithGates,
          activeAgents,
          monitoredRepos: config.monitoredRepos,
          awaitingCommentCount,
          theirsToHandleCount,
          warning: errors.length > 0 ? errors.join('; ') : undefined,
        },
        {
          headers: {
            'Cache-Control': 'no-store, max-age=0, must-revalidate',
          },
        }
      );
    }

    // Dashboard payload: ship `rules` once at the top level and send compact gate
    // references per PR so the client reuses shared rule objects in memory.
    const compactPRsWithGates = allPRsWithGates.map(({ pr, evaluatedGates, needsAttention }) => ({
      pr,
      evaluatedGates: evaluatedGates.map<CompactEvaluatedGate>((gate) => ({
        ruleId: gate.rule.id,
        passed: gate.passed,
        targetAgent: gate.targetAgent,
      })),
      needsAttention,
    }));

    return NextResponse.json(
      {
        success: true,
        currentUser,
        config: toSafeClientConfig(config),
        rules,
        prsWithGates: compactPRsWithGates,
        activeAgents,
        monitoredRepos: config.monitoredRepos,
        awaitingCommentCount,
        theirsToHandleCount,
        warning: errors.length > 0 ? errors.join('; ') : undefined,
      },
      {
        headers: {
          'Cache-Control': 'no-store, max-age=0, must-revalidate',
        },
      }
    );
  } catch (error: unknown) {
    console.error('API /api/prs Error:', error);
    const msg = error instanceof Error ? error.message : 'Failed to fetch PRs';
    return NextResponse.json(
      { error: msg },
      { status: 500 }
    );
  }
}
