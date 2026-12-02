import React, { useMemo } from "react";
import { isPrAwaitingComment } from "@/lib/logicGates";
import { getSizedAvatarUrl } from "@/lib/avatar";
import { ActiveAgentInfo, PRWithGates } from "@/types";
import { GitPullRequest, FolderGit2, HardDrive, RefreshCw } from "lucide-react";

interface PRSidebarProps {
  prsWithGates: PRWithGates[];
  currentUser?: string | null;
  activeCol1PRId?: string | null;
  activeCol2PRId?: string | null;
  activePRId?: string | null;
  activeAgentPRs?: Record<string, ActiveAgentInfo>;
  onSelectPR: (prId: string, position?: "top" | "bottom") => void;
}

export const PRSidebar: React.FC<PRSidebarProps> = React.memo(function PRSidebar({
  prsWithGates,
  currentUser,
  activeCol1PRId,
  activeCol2PRId,
  activePRId,
  activeAgentPRs = {},
  onSelectPR,
}) {
  // Group PRs by repo and precompute display metadata once per PR list change
  // instead of re-filtering O(R * N) and re-evaluating comments on every scroll.
  const groupedRepos = useMemo(() => {
    const repoMap = new Map<
      string,
      Array<{
        item: PRWithGates;
        cardId: string;
        needsAttention: boolean;
        status: string;
        statusClass: string;
        hasActionReady: boolean;
      }>
    >();

    for (const item of prsWithGates) {
      const { pr, evaluatedGates } = item;
      const repo = pr.repo_full_name;
      const cardId = `pr-card-${repo}-${pr.number}`;
      const needsAttention =
        typeof item.needsAttention === "boolean"
          ? item.needsAttention
          : isPrAwaitingComment(pr, currentUser || null);
      const isConflict = Boolean(
        pr.has_merge_conflicts || pr.mergeable_state === "dirty",
      );
      const status = isConflict
        ? "Conflicts"
        : pr.checks_status === "success"
          ? "Checks passed"
          : pr.checks_status === "failure"
            ? "Checks failing"
            : pr.checks_status === "pending"
              ? "Checks pending"
              : "No checks";
      const statusClass =
        isConflict || pr.checks_status === "failure"
          ? "rose"
          : pr.checks_status === "success"
            ? "green"
            : pr.checks_status === "pending"
              ? "amber"
              : "";
      const hasActionReady = evaluatedGates.some((gate) => gate.passed);

      let list = repoMap.get(repo);
      if (!list) {
        list = [];
        repoMap.set(repo, list);
      }
      list.push({
        item,
        cardId,
        needsAttention,
        status,
        statusClass,
        hasActionReady,
      });
    }

    return Array.from(repoMap.entries());
  }, [prsWithGates, currentUser]);

  return (
    <aside className="review-sidebar" aria-label="Pull request navigation">
      <div className="sidebar-heading">
        <span>Review queue</span>
        <span>{prsWithGates.length}</span>
      </div>
      <div className="sidebar-scroll">
        {groupedRepos.map(([repo, entries]) => (
          <section className="sidebar-repo" key={repo}>
            <h2 title={repo}>
              <FolderGit2 size={14} />
              <span>{repo.split("/").pop()}</span>
              <small>{entries.length}</small>
            </h2>
            {entries.map(({ item: { pr }, cardId, needsAttention, status, statusClass, hasActionReady }) => {
              const selected =
                activeCol1PRId === cardId ||
                activeCol2PRId === cardId ||
                activePRId === cardId;
              const agent = activeAgentPRs[cardId];
              return (
                <button
                  key={cardId}
                  data-column={
                    activeCol1PRId === cardId
                      ? "primary"
                      : activeCol2PRId === cardId
                        ? "secondary"
                        : undefined
                  }
                  className={`sidebar-pr ${selected ? "is-selected" : ""}`}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => onSelectPR(cardId, "top")}
                >
                  <div className="sidebar-pr-meta">
                    <GitPullRequest size={14} />
                    <span className="sidebar-pr-number">#{pr.number}</span>
                    {pr.is_draft && (
                      <span className="sidebar-draft">Draft</span>
                    )}
                    {agent && (
                      <span
                        className="sidebar-agent"
                        data-agent={agent.agent}
                      >
                        <RefreshCw size={11} className="animate-spin" />
                        {agent.agent}
                      </span>
                    )}
                  </div>
                  {needsAttention && (
                    <span className="sidebar-attention">
                      Needs your attention
                    </span>
                  )}
                  <span className="sidebar-pr-title">{pr.title}</span>
                  <span className="sidebar-pr-author">
                    {pr.user.avatar_url ? (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={getSizedAvatarUrl(pr.user.avatar_url, 40)}
                        alt=""
                        width={16}
                        height={16}
                        loading="lazy"
                        decoding="async"
                        className="sidebar-pr-author-avatar"
                      />
                    ) : (
                      <span className="sidebar-pr-author-fallback" aria-hidden="true" />
                    )}
                    <span>by @{pr.user.login}</span>
                  </span>
                  <div
                    className={
                      "sidebar-pr-status sidebar-pr-status--" + statusClass
                    }
                  >
                    <span className={`status-dot ${statusClass}`} />
                    {status}
                    {hasActionReady && (
                      <span className="sidebar-ready">Action ready</span>
                    )}
                  </div>
                </button>
              );
            })}
          </section>
        ))}
        {groupedRepos.length === 0 && (
          <p className="queue-empty">Your pull requests will appear here.</p>
        )}
      </div>
      <div className="sidebar-footer">
        <HardDrive size={16} />
        <div>
          <strong>Local workspace</strong>
          <span>{groupedRepos.length} repositories in this view</span>
        </div>
      </div>
    </aside>
  );
});
