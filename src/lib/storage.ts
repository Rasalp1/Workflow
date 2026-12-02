import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import type { AgentType, AppConfig, LogicalGateRule } from '../types/index.ts';

const DATA_DIR = path.join(process.cwd(), '.workflow-data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const RULES_FILE = path.join(DATA_DIR, 'rules.json');

// In-memory mtime-validated caches to avoid re-reading JSON and running migrations on every poll
let cachedConfigFile: { mtimeMs: number; data: Record<string, unknown> } | null = null;
let cachedRulesFile: { mtimeMs: number; rules: LogicalGateRule[] } | null = null;

export function toSafeClientConfig(config: AppConfig): AppConfig {
  const rawToken = config.githubToken || '';
  const maskedToken = rawToken
    ? `${rawToken.substring(0, 4)}...${rawToken.substring(Math.max(0, rawToken.length - 4))}`
    : '';
  return {
    ...config,
    githubToken: '',
    hasToken: Boolean(rawToken),
    maskedToken,
  };
}

export const DEFAULT_RULES: LogicalGateRule[] = [
  {
    id: 'convert-draft-to-ready',
    name: 'Convert Draft to Open PR',
    description: 'Converts a draft PR into a real open PR ready for review.',
    enabled: true,
    buttonLabel: 'Convert PR',
    buttonIcon: 'GitPullRequest',
    buttonColor: 'blue',
    actionType: 'undraft_pr',
    conditions: {
      isDraft: true,
    },
    promptTemplate: 'Convert PR #{pr_number} ({pr_title}) from draft to open ready-for-review PR.',
  },
  {
    id: 'address-issues',
    name: 'Address Review Issues',
    description: 'PR owned by user with latest comment from someone else.',
    enabled: true,
    buttonLabel: 'Address Issues',
    buttonIcon: 'Wrench',
    buttonColor: 'purple',
    actionType: 'spawn_agent',
    conditions: {
      prOwnedByCurrentUser: true,
      lastCommentNotCurrentUser: true,
    },
    promptTemplate: `Address review issues for PR #{pr_number} \n\nLook at the complete comment history on the pr that exists on this branch. Read it all, and then adress the reviewers recentmost feedback with the whole context of the PR in mind. Check the issues the reviewer has raised against the code. Fix the issues if they're real- but don’t trust the reviewer blindly. Check if the issues exist in the code. If they do NOT, or if it’s a design decision- Don’t be afraid to push back. If you DO decide to adress the issues, do it very thoroughly and with great effort and detail. Before you start implementing, think of the best fix really hard. Is it the optimal way to do it? Once you’re done, push the changes to the branch and post a very detailed comment to the pr explaining what you did and why. `,
  },
  {
    id: 'address-latest-comment',
    name: 'Address Recent Comment',
    description: 'Address only the very recentmost comment/review on this PR instead of full history.',
    enabled: true,
    buttonLabel: 'Address Latest',
    buttonIcon: 'Wrench',
    buttonColor: 'purple',
    actionType: 'spawn_agent',
    conditions: {
      prOwnedByCurrentUser: true,
      lastCommentNotCurrentUser: true,
    },
    promptTemplate: `Address review feedback on PR #{pr_number} ({pr_title}) based ONLY on the recentmost comment by @{last_comment_author}:\n\n"{last_comment_body}"\n\nFocus specifically and solely on addressing the issues and feedback raised in this most recent comment, without getting distracted by previous conversation history. Check the issues raised against the code. Fix the issues if they're real- but don’t trust the reviewer blindly. Check if the issues exist in the code. If they do NOT, or if it’s a design decision- Don’t be afraid to push back. If you DO decide to address the issues, do it very thoroughly and with great effort and detail. Before you start implementing, think of the best fix really hard. Is it the optimal way to do it? Once you’re done, push the changes to the branch and post a clear comment to the PR explaining what you did and why.`,
  },
  {
    id: 'code-review',
    name: 'Review',
    description: 'PR owned by someone else with no comments yet.',
    enabled: true,
    buttonLabel: 'Review',
    buttonIcon: 'Eye',
    buttonColor: 'emerald',
    actionType: 'spawn_agent',
    conditions: {
      prOwnedByNonCurrentUser: true,
      hasNoComments: true,
    },
    promptTemplate: `Perform extensive and deep code review on this branch against branch {base_branch}. Consider all aspects. 
 ## Role

You're a senior software engineer conducting a thorough code review. Provide constructive, actionable feedback.

## Review Areas

Analyze the selected code for:

1. **Security Issues**
   - Input validation and sanitization
   - Authentication and authorization
   - Data exposure risks
   - Injection vulnerabilities

2. **Performance & Efficiency**
   - Algorithm complexity
   - Memory usage patterns
   - Database query optimization
   - Unnecessary computations

3. **Code Quality**
   - Readability and maintainability
   - Proper naming conventions
   - Function/class size and responsibility
   - Code duplication

4. **Architecture & Design**
   - Design pattern usage
   - Separation of concerns
   - Dependency management
   - Error handling strategy

5. **Testing & Documentation**
   - Test coverage and quality
   - Documentation completeness
   - Comment clarity and necessity

## Output Format

Provide feedback as:

**[Critical Issues]** - Must fix before merge
**[Suggestions]** - Improvements to consider
**[Good Practices]** - What's done well

For each issue:
- Specific line references
- Clear explanation of the problem
- Suggested solution with code example
- Rationale for the change

## Publish Review Comment

When you have completed your review, post your findings as a comment on PR #{pr_number}. Ensure you use the correct review comment type:
- Request changes if changes or fixes are needed before merging.
- Approve otherwise if the pull request looks good and is ready to merge.`,
  },
  {
    id: 'opencode-review',
    name: 'OpenCode Review',
    description: 'Automated deep code review using Alibaba OpenCodeReview (OCR with Luna model).',
    enabled: true,
    buttonLabel: 'OpenCode Review',
    buttonIcon: 'Eye',
    buttonColor: 'indigo',
    agentOverride: 'ocr',
    actionType: 'spawn_agent',
    conditions: {
      prOwnedByNonCurrentUser: true,
      hasNoComments: true,
    },
    promptTemplate: `PR #{pr_number}: {pr_title}

### PR Description
{pr_body}

Review code changes against base branch '{base_branch}'. Verify correctness, edge cases, safety, performance, and adherence to requirements.`,
  },
  {
    id: 'review-light',
    name: 'Review Light',
    description: 'Lightweight code review scanning only for critical merge blockers and verifying requirements before recommending approval.',
    enabled: true,
    buttonLabel: 'Review Light',
    buttonIcon: 'Eye',
    buttonColor: 'emerald',
    actionType: 'spawn_agent',
    conditions: {
      prOwnedByNonCurrentUser: true,
      notReviewedByOthers: true,
    },
    promptTemplate: `Perform a lightweight code review on PR #{pr_number} ({pr_title}) against branch {base_branch}.

## Role & Review Focus
You are a senior software engineer conducting a fast, high-signal, lightweight code review.
Do NOT focus on minor nitpicks, stylistic nuances, code formatting, or trivial suggestions.

Your review has two strict goals:
1. **Critical Merge Blockers**: Scan specifically and solely for absolutely critical merge blockers. This includes:
   - Fatal bugs, logic errors, or crashes/unhandled exceptions
   - Severe security vulnerabilities or sensitive data exposure
   - Data corruption, data loss, or broken database integrity
   - Breaking changes or critical regressions that prevent merging
2. **Requirements Verification**: Check whether the PR requirements and core intentions have been addressed by the author.

## Decision & Publish Review Comment
When your review is complete, publish your review on PR #{pr_number}:
- **If any critical merge blockers are found**: Submit a "REQUEST_CHANGES" review comment detailing each critical blocker, specific line references, and the necessary fix before this can be merged.
- **If NO critical merge blockers are found AND the requirements have been addressed by the author**: Recommend approval by submitting an "APPROVE" review comment confirming that the core requirements are met and there are no critical blockers.`,
  },
  {
    id: 'review-with-context',
    name: 'Review With Context',
    description: 'PR owned by someone else with new comments.',
    enabled: true,
    buttonLabel: 'Review with context',
    buttonIcon: 'Eye',
    buttonColor: 'emerald',
    actionType: 'spawn_agent',
    conditions: {
      prOwnedByNonCurrentUser: true,
      lastCommentNotCurrentUser: true,
      notReviewedByOthers: true,
    },
    promptTemplate: `Look at the complete comment history on the pr that exists on this branch, PR #{pr_number}. We’re the reviewer. Has the author adressed all the issues we identified? Are there any new issues that have been created? Is the author pushing back on anything we’ve said in a previous review? Why? Do they do so rightfully, or is their pushback not justified? Do a complete code review of this PR. Think long and hard to verify that the claimed fixes are in place, and try to find any new issues that have arisen, and try to find unrelated issues on this PR that were missed before! When you’ve completed your code review, publish a "changes requested" comment type on the PR with your detailed feedback if you do find changes. Otherwise, published an approved review explaining why it's approved. `,
  },
  {
    id: 'review-latest-comment',
    name: 'Review Recent Comment',
    description: 'Review PR considering only the author’s very recentmost comment/update instead of full history.',
    enabled: true,
    buttonLabel: 'Review Latest',
    buttonIcon: 'Eye',
    buttonColor: 'emerald',
    actionType: 'spawn_agent',
    conditions: {
      prOwnedByNonCurrentUser: true,
      lastCommentNotCurrentUser: true,
      notReviewedByOthers: true,
    },
    promptTemplate: `Review PR #{pr_number} ({pr_title}) against branch {base_branch}, focusing specifically on the author’s recentmost response by @{last_comment_author}:\n\n"{last_comment_body}"\n\nWe’re the reviewer. Instead of re-evaluating the full PR comment history, focus specifically on this latest update and comment. Has the author addressed the specific points raised in the review? Are the claimed fixes in place in the code, or are they pushing back? If they are pushing back, why? Are they doing so rightfully or not? Conduct a focused code review on this update and publish a "changes requested" or "approve" review comment on the PR with clear, constructive feedback.`,
  },
  {
    id: 'rebase-user-pr',
    name: 'Solve Conflicts',
    description: 'Pull request that has merge conflicts.',
    enabled: true,
    buttonLabel: 'Solve conflicts',
    buttonIcon: 'GitBranch',
    buttonColor: 'amber',
    actionType: 'spawn_agent',
    conditions: {
      hasMergeConflicts: true,
    },
    promptTemplate: `Solve conflicts against {base_branch} for PR #{pr_number} ({pr_title}) in repository {repo_name} on branch '{branch}'.\n\nFetch origin and merge origin/{base_branch} into '{branch}'. Solve conflicts and any issues the best way you can. Don't look at only git-identified conflicts, but also at structural intention. Take a step back and assess the codebase as a whole. Does anything break with the merge? Are any intentions, from either side, lost? Verify clean test execution.\n\nOnly resort to rebasing (git rebase origin/{base_branch}) if merging does not work or if nothing else works.\n\nOnce you’re done, push the changes to the branch (only force push if you had to resort to rebasing) and post a comment on the PR explaining how conflicts were resolved.`,
  },
  {
    id: 'rebase-non-user-pr',
    name: 'Request Author Solve Merge Conflicts Comment',
    description: 'PR owned by non-user that has merge conflicts.',
    enabled: true,
    buttonLabel: 'Author: Solve conflicts',
    buttonIcon: 'GitBranch',
    buttonColor: 'amber',
    actionType: 'post_comment',
    conditions: {
      prOwnedByNonCurrentUser: true,
      hasMergeConflicts: true,
    },
    promptTemplate: `@{author} Please solve merge conflicts against target branch.`,
  },
];

async function ensureDataDirExists() {
  if (!existsSync(DATA_DIR)) {
    await fs.mkdir(DATA_DIR, { recursive: true });
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await ensureDataDirExists();
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).substring(2, 8)}.tmp`;
  const content = JSON.stringify(data, null, 2);
  await fs.writeFile(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
  // chmod is required because an existing umask or platform-specific defaults
  // can otherwise leave a newly replaced config file group/world-readable.
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, filePath);
}

export async function loadConfig(): Promise<AppConfig> {
  await ensureDataDirExists();

  const envRepos = (process.env.MONITORED_REPOS || '')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);

  const envPaths: Record<string, string> = {};
  for (const repo of envRepos) {
    const envKey = `REPO_PATH_${repo.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}`;
    if (process.env[envKey]) {
      envPaths[repo] = process.env[envKey] || '';
    }
  }

  const defaultConfig: AppConfig = {
    githubToken: process.env.GITHUB_TOKEN || '',
    defaultAgent: (process.env.DEFAULT_AGENT as AgentType) || 'codex',
    monitoredRepos: envRepos,
    repoPaths: envPaths,
    directAgentSpawn: false,
    terminalTarget: 'antigravity',
  };

  if (existsSync(CONFIG_FILE)) {
    try {
      const stat = await fs.stat(CONFIG_FILE);
      let data: Record<string, unknown>;
      if (cachedConfigFile && cachedConfigFile.mtimeMs === stat.mtimeMs) {
        data = cachedConfigFile.data;
      } else {
        const fileContent = await fs.readFile(CONFIG_FILE, 'utf-8');
        data = JSON.parse(fileContent);
        cachedConfigFile = { mtimeMs: stat.mtimeMs, data };
      }

      const cleanedStoredPaths: Record<string, string> = {};
      if (data.repoPaths && typeof data.repoPaths === 'object') {
        const candidateRepos = [
          ...envRepos,
          ...(Array.isArray(data.monitoredRepos) ? data.monitoredRepos : []),
        ];
        for (const [key, value] of Object.entries(data.repoPaths as Record<string, unknown>)) {
          if (typeof value === 'string') {
            if (/^[\w.-]+\/[\w.-]+$/.test(key)) {
              cleanedStoredPaths[key] = value;
            } else if (key.startsWith('REPO_PATH_')) {
              const matchedRepo = candidateRepos.find(
                (r) => `REPO_PATH_${r.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}` === key
              );
              if (matchedRepo && !cleanedStoredPaths[matchedRepo]) {
                cleanedStoredPaths[matchedRepo] = value;
              }
            }
          }
        }
      }

      const storedRepos = Array.isArray(data.monitoredRepos) ? data.monitoredRepos : [];
      const combinedRepos = Array.from(new Set([...storedRepos, ...envRepos]));

      return {
        ...defaultConfig,
        ...data,
        monitoredRepos: combinedRepos.length > 0 ? combinedRepos : defaultConfig.monitoredRepos,
        repoPaths: { ...defaultConfig.repoPaths, ...cleanedStoredPaths },
      };
    } catch (e) {
      console.error('Failed to parse config file:', e);
    }
  }

  return defaultConfig;
}

export async function saveConfig(config: AppConfig): Promise<void> {
  const cleanedRepoPaths: Record<string, string> = {};
  if (config.repoPaths && typeof config.repoPaths === 'object') {
    for (const [key, value] of Object.entries(config.repoPaths)) {
      if (/^[\w.-]+\/[\w.-]+$/.test(key) && typeof value === 'string') {
        cleanedRepoPaths[key] = value;
      }
    }
  }
  const cleanedConfig = {
    ...config,
    repoPaths: cleanedRepoPaths,
  };
  await atomicWriteJson(CONFIG_FILE, cleanedConfig);
  cachedConfigFile = null;
}

export async function loadRules(): Promise<LogicalGateRule[]> {
  await ensureDataDirExists();
  if (existsSync(RULES_FILE)) {
    try {
      const stat = await fs.stat(RULES_FILE);
      if (cachedRulesFile && cachedRulesFile.mtimeMs === stat.mtimeMs) {
        return cachedRulesFile.rules;
      }

      const fileContent = await fs.readFile(RULES_FILE, 'utf-8');
      const rules = JSON.parse(fileContent);
      if (Array.isArray(rules) && rules.length > 0) {
        // Migration: ensure all DEFAULT_RULES exist in rules
        const existingIds = new Set(rules.map((r: LogicalGateRule) => r.id));
        const missingDefaultRules = DEFAULT_RULES.filter((dr) => !existingIds.has(dr.id));
        const mergedRules = [...missingDefaultRules, ...rules];

        let hasChanges = missingDefaultRules.length > 0;
        const cleanedRules = mergedRules.map((r: LogicalGateRule) => {
          let updated = r;
          if (updated.id === 'review-with-context') {
            const defaultReviewWithContext = DEFAULT_RULES.find((dr) => dr.id === 'review-with-context');
            const restConditions = { ...(updated.conditions || {}) };
            delete restConditions.hasCommentsByCurrentUser;
            let tmplChanged = false;
            if (
              typeof updated.promptTemplate === 'string' &&
              (updated.promptTemplate.includes('disobedient') ||
                !updated.promptTemplate.includes('is their pushback not justified?'))
            ) {
              tmplChanged = true;
            }
            updated = {
              ...updated,
              conditions: { notReviewedByOthers: true, ...restConditions },
              promptTemplate: tmplChanged ? (defaultReviewWithContext?.promptTemplate || updated.promptTemplate) : updated.promptTemplate,
            };
            if (tmplChanged) {
              hasChanges = true;
            }
          }
          if (updated.id === 'review-latest-comment') {
            const defaultReviewLatest = DEFAULT_RULES.find((dr) => dr.id === 'review-latest-comment');
            if (
              typeof updated.promptTemplate === 'string' &&
              (updated.promptTemplate.includes('historical comment backlog') ||
                !updated.promptTemplate.includes('full PR comment history'))
            ) {
              updated = {
                ...updated,
                promptTemplate: defaultReviewLatest?.promptTemplate || updated.promptTemplate,
              };
              hasChanges = true;
            }
          }
          if (updated.id === 'review-light') {
            const defaultReviewLight = DEFAULT_RULES.find((dr) => dr.id === 'review-light');
            if (defaultReviewLight) {
              const rest = { ...updated };
              let changed = false;
              if (rest.agentOverride) {
                delete rest.agentOverride;
                changed = true;
              }
              if (
                !rest.promptTemplate ||
                rest.promptTemplate.includes('("Review Light")') ||
                rest.promptTemplate.includes('PR Description & Requirements')
              ) {
                rest.promptTemplate = defaultReviewLight.promptTemplate;
                changed = true;
              }
              if (changed) {
                updated = rest;
                hasChanges = true;
              }
            }
          }
          if (updated.id === 'address-issues') {
            if (
              typeof updated.promptTemplate === 'string' &&
              updated.promptTemplate.includes('don’t trust the reviewer  blindly')
            ) {
              const defaultAddressIssues = DEFAULT_RULES.find((dr) => dr.id === 'address-issues');
              updated = {
                ...updated,
                promptTemplate: defaultAddressIssues?.promptTemplate || updated.promptTemplate,
              };
              hasChanges = true;
            }
          }
          if (updated.id === 'rebase-non-user-pr') {
            const defaultNonUserConflictRule = DEFAULT_RULES.find((dr) => dr.id === 'rebase-non-user-pr');
            if (
              updated.buttonLabel === 'Rebase' ||
              updated.buttonLabel === 'Ask author to rebase' ||
              updated.buttonLabel === 'Ask author to solve merge conflicts against target branch'
            ) {
              updated = {
                ...updated,
                buttonLabel: defaultNonUserConflictRule?.buttonLabel || 'Author: Solve conflicts',
              };
              hasChanges = true;
            }
            if (
              updated.name === 'Request Author Rebase Comment' &&
              defaultNonUserConflictRule?.name
            ) {
              updated = {
                ...updated,
                name: defaultNonUserConflictRule.name,
              };
              hasChanges = true;
            }
            if (
              typeof updated.promptTemplate === 'string' &&
              (updated.promptTemplate.includes('Please rebase this pull request onto main') ||
                updated.promptTemplate.includes('Please rebase'))
            ) {
              updated = {
                ...updated,
                promptTemplate: defaultNonUserConflictRule?.promptTemplate || '@{author} Please solve merge conflicts against target branch.',
              };
              hasChanges = true;
            }
          }
          if (updated.id === 'rebase-user-pr') {
            const defaultConflictRule = DEFAULT_RULES.find((dr) => dr.id === 'rebase-user-pr');
            const restConditions = { ...(updated.conditions || {}) };
            let conditionsChanged = false;
            if (restConditions.prOwnedByCurrentUser) {
              delete restConditions.prOwnedByCurrentUser;
              conditionsChanged = true;
            }
            if (
              updated.buttonLabel === 'Rebase' ||
              updated.buttonLabel === 'Solve conflicts against main' ||
              updated.name === 'Rebase User PR Branch' ||
              updated.name === 'Solve Conflicts Against Main' ||
              conditionsChanged
            ) {
              updated = {
                ...updated,
                name: defaultConflictRule?.name || 'Solve Conflicts',
                buttonLabel: defaultConflictRule?.buttonLabel || 'Solve conflicts',
                conditions: restConditions,
                promptTemplate:
                  updated.promptTemplate.includes('run git rebase origin/{base_branch}')
                    ? (defaultConflictRule?.promptTemplate || updated.promptTemplate)
                    : updated.promptTemplate,
              };
              hasChanges = true;
            }
          }
          if (updated.id === 'code-review') {
            const defaultCodeReview = DEFAULT_RULES.find((dr) => dr.id === 'code-review');
            if (defaultCodeReview) {
              const rest = { ...updated };
              let changed = false;
              if (rest.agentOverride === 'ocr') {
                delete rest.agentOverride;
                changed = true;
              }
              if (rest.name === 'Perform Code Review') {
                rest.name = defaultCodeReview.name;
                changed = true;
              }
              if (rest.buttonLabel === 'Code Review' || rest.buttonLabel === 'Perform Code Review') {
                rest.buttonLabel = defaultCodeReview.buttonLabel;
                changed = true;
              }
              if (
                typeof rest.promptTemplate === 'string' &&
                (rest.promptTemplate.startsWith('PR #{pr_number}: {pr_title}') ||
                  (!rest.promptTemplate.includes('Publish Review Comment') &&
                    !rest.promptTemplate.includes('comment on PR') &&
                    !rest.promptTemplate.includes('post your review findings') &&
                    !rest.promptTemplate.includes('post your findings')))
              ) {
                rest.promptTemplate = defaultCodeReview.promptTemplate;
                changed = true;
              }
              if (changed) {
                updated = rest;
                hasChanges = true;
              }
            }
          }
          return updated;
        });

        if (hasChanges) {
          await saveRules(cleanedRules);
        }

        const latestStat = await fs.stat(RULES_FILE).catch(() => null);
        if (latestStat) {
          cachedRulesFile = { mtimeMs: latestStat.mtimeMs, rules: cleanedRules };
        }

        return cleanedRules;
      }
    } catch (e) {
      console.error('Failed to parse rules file:', e);
    }
  }
  return DEFAULT_RULES;
}

export async function saveRules(rules: LogicalGateRule[]): Promise<void> {
  await atomicWriteJson(RULES_FILE, rules);
  cachedRulesFile = null;
}
