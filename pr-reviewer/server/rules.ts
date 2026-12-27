// The PR reviewer's rules: reading what the person typed and what GitHub
// answers, which pull requests wait for the person, the cards an agent inbox
// is sent (docs/guides/agent-inbox.md in aiwebengine-dev), and what each
// answer means. No storage or calls here — main.ts does those — so the rules
// can be tested on their own.
//
// Two kinds of card, one per pull request and head commit:
// - merge: the person's own pull request, once it can be merged (no
//   conflicts, every check finished and passed, no changes requested). GitHub
//   does not let anyone approve their own pull request, so the card offers
//   Merge, which is consequential: the inbox confirms it and holds it for a
//   minute. Or a comment for whoever works on it.
// - review: someone else's pull request in the person's repositories, unless
//   its review was asked of other people only. Approve or Request changes,
//   each with an optional note that becomes the review's text.
// Every card is bound to the head commit: an answer is carried out only on
// that commit, and a new commit brings a new card on the same topic.

/** The name this producer posts under; the inbox's allow-list names it. */
export const PRODUCER = "pr-reviewer";
export const MAX_REPOS = 5;
/** Pull requests looked at closely in one run, across the repositories. */
export const MAX_CANDIDATES = 15;
/** How long a card stays open: a consequential option needs under a day. */
export const CARD_MS = 20 * 60 * 60 * 1000;
/** What a card's body shows of the diff, in characters. */
export const MAX_DIFF = 40_000;
/** What a card shows of the description, in characters. */
export const MAX_DESCRIPTION = 3_000;

export const MERGE = "merge";
export const COMMENT = "comment";
export const APPROVE = "approve";
export const CHANGES = "changes";

/** owner/name as GitHub allows them. */
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** The inbox's identifiers: letters, digits, '.', '_', ':' or '-'. */
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA = /^[0-9a-f]{7,64}$/;

export interface Settings {
  repos: string[];
  /** Stopped by the person from their agent inbox; not scheduled until resumed. */
  paused?: boolean;
}

/** An open pull request as the rules use it. */
export interface Pull {
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  draft: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  /** Logins asked for a review and not yet given one. */
  requested: string[];
  /** Teams asked for a review. */
  requestedTeams: number;
  updatedAt: string;
}

/** What only the single pull request's answer says. */
export interface PullDetail {
  /** Null while GitHub is still working it out. */
  mergeable: boolean | null;
  mergeableState: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}

/** The checks on a commit: names of those that failed or are not done. */
export interface Checks {
  /** False when GitHub would not show the check runs to this token. */
  readable: boolean;
  passed: number;
  failed: string[];
  pending: string[];
}

export interface Review {
  id: number;
  user: string;
  state: string;
  commitId: string;
}

export type Kind = "merge" | "review";

/** A card the reviewer posted, under the pull request's key. */
export interface Posted {
  externalId: string;
  kind: Kind;
  repo: string;
  number: number;
  title: string;
  url: string;
  sha: string;
  postedAt: string;
  /** The answer carried out, so a correction can take it back. */
  answer?: {
    optionId: string;
    reviewId?: number;
    commentId?: number;
  };
}

/** What was done on GitHub, newest first on the page. */
export interface Done {
  repo: string;
  number: number;
  title: string;
  url: string;
  action: "merged" | "approved" | "changes" | "commented" | "failed" | "undone";
  at: string;
  detail?: string;
}

/** Where the reviewer stands with the inbox, kept in its storage. */
export interface InboxState {
  cursor: number;
  problem?: string;
  syncedAt?: string;
  /** Whether the welcome card was posted; false while it is still owed. */
  welcomed?: boolean;
}

/** An event as `inbox_events` answers it; only the fields used here. */
export interface InboxEvent {
  type: string;
  externalId: string;
  itemId?: string | null;
  optionId?: string | null;
  instruction?: string | null;
}

/** What an answer does to the card `externalId`. */
export type Effect =
  | { kind: "answer"; externalId: string; optionId: string; note: string }
  | { kind: "clear"; externalId: string }
  | { kind: "drop"; externalId: string };

export function emptyState(): InboxState {
  return { cursor: 0 };
}

// ============================================================================
// Settings
// ============================================================================

/** A repository as typed: owner/name, or its GitHub URL. Null if neither. */
export function readRepo(line: string): string | null {
  const text = line
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  return REPO.test(text) ? text : null;
}

/** The repositories typed one per line, and the lines that are not one. */
export function parseRepos(text: string): {
  repos: string[];
  errors: string[];
} {
  const repos: string[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const repo = readRepo(line);
    if (!repo) {
      errors.push(`Not a repository: ${line.slice(0, 80)}`);
      continue;
    }
    if (seen.has(repo.toLowerCase())) continue;
    seen.add(repo.toLowerCase());
    repos.push(repo);
  }
  if (repos.length > MAX_REPOS) {
    errors.push(`At most ${MAX_REPOS} repositories`);
  }
  return { repos, errors };
}

// ============================================================================
// GitHub's answers
// ============================================================================

function record(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function login(raw: unknown): string {
  return String(record(raw)?.login ?? "");
}

/** One pull request as GitHub's list or single answer has it, or null. */
export function readPull(repo: string, raw: unknown): Pull | null {
  const r = record(raw);
  if (!r) return null;
  const head = record(r.head);
  const base = record(r.base);
  const sha = String(head?.sha ?? "");
  if (
    typeof r.number !== "number" ||
    typeof r.title !== "string" ||
    typeof r.html_url !== "string" ||
    !SHA.test(sha)
  ) {
    return null;
  }
  return {
    repo,
    number: r.number,
    title: r.title,
    body: typeof r.body === "string" ? r.body : "",
    url: r.html_url,
    author: login(r.user),
    draft: r.draft === true,
    headSha: sha,
    headRef: String(head?.ref ?? ""),
    baseRef: String(base?.ref ?? ""),
    requested: (Array.isArray(r.requested_reviewers)
      ? r.requested_reviewers
      : []
    )
      .map(login)
      .filter(Boolean),
    requestedTeams: Array.isArray(r.requested_teams)
      ? r.requested_teams.length
      : 0,
    updatedAt: String(r.updated_at ?? ""),
  };
}

/** The open pull requests in an answer of GitHub's list. */
export function readPulls(repo: string, answer: unknown): Pull[] {
  if (!Array.isArray(answer)) return [];
  return answer
    .map((raw) => readPull(repo, raw))
    .filter((p): p is Pull => p !== null);
}

/** What the single pull request's answer adds to the list's. */
export function readDetail(raw: unknown): PullDetail {
  const r = record(raw) ?? {};
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  return {
    mergeable: typeof r.mergeable === "boolean" ? r.mergeable : null,
    mergeableState: String(r.mergeable_state ?? "unknown"),
    additions: n(r.additions),
    deletions: n(r.deletions),
    changedFiles: n(r.changed_files),
  };
}

/** Whether GitHub answered that the pull request is still open. */
export function isOpen(raw: unknown): boolean {
  return record(raw)?.state === "open";
}

const PASSING = new Set(["success", "neutral", "skipped"]);

/**
 * The checks on a commit, from its check runs (null when the token may not
 * read them) and its combined status. A run is counted once by name, the
 * latest first as GitHub lists them.
 */
export function readChecks(runs: unknown, status: unknown): Checks {
  const checks: Checks = {
    readable: runs !== null,
    passed: 0,
    failed: [],
    pending: [],
  };
  const seen = new Set<string>();
  const list = record(runs)?.check_runs;
  for (const raw of Array.isArray(list) ? list : []) {
    const run = record(raw);
    if (!run) continue;
    const name = String(run.name ?? "check");
    if (seen.has(name)) continue;
    seen.add(name);
    if (run.status !== "completed") checks.pending.push(name);
    else if (PASSING.has(String(run.conclusion))) checks.passed++;
    else checks.failed.push(name);
  }
  const statuses = record(status)?.statuses;
  for (const raw of Array.isArray(statuses) ? statuses : []) {
    const s = record(raw);
    if (!s) continue;
    const name = String(s.context ?? "status");
    if (seen.has(name)) continue;
    seen.add(name);
    if (s.state === "success") checks.passed++;
    else if (s.state === "pending") checks.pending.push(name);
    else checks.failed.push(name);
  }
  return checks;
}

/** The reviews in GitHub's answer, oldest first as it lists them. */
export function readReviews(answer: unknown): Review[] {
  if (!Array.isArray(answer)) return [];
  const reviews: Review[] = [];
  for (const raw of answer) {
    const r = record(raw);
    if (!r || typeof r.id !== "number") continue;
    reviews.push({
      id: r.id,
      user: login(r.user),
      state: String(r.state ?? ""),
      commitId: String(r.commit_id ?? ""),
    });
  }
  return reviews;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Each reviewer's standing verdict: their latest approval or request for
 * changes, unless it was dismissed. Comments leave a verdict standing.
 */
export function verdicts(reviews: Review[]): Map<string, Review> {
  const latest = new Map<string, Review>();
  for (const r of reviews) {
    const who = r.user.toLowerCase();
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") {
      latest.set(who, r);
    } else if (r.state === "DISMISSED") {
      latest.delete(who);
    }
  }
  return latest;
}

/** The merge method to use: squash, then merge, then rebase, as allowed. */
export function mergeMethod(repoRaw: unknown): string {
  const r = record(repoRaw) ?? {};
  if (r.allow_squash_merge !== false) return "squash";
  if (r.allow_merge_commit !== false) return "merge";
  return "rebase";
}

// ============================================================================
// What waits for the person
// ============================================================================

/**
 * Which card a pull request would get: the person's own is theirs to merge,
 * someone else's theirs to review unless the review was asked of other
 * people only. Drafts get none.
 */
export function kindOf(pull: Pull, me: string): Kind | null {
  if (pull.draft || !me) return null;
  if (same(pull.author, me)) return "merge";
  const askedOthers =
    pull.requested.length > 0 &&
    !pull.requested.some((who) => same(who, me)) &&
    pull.requestedTeams === 0;
  return askedOthers ? null : "review";
}

/** Why the person's own pull request cannot be merged yet, or null if it can. */
export function notReady(
  detail: PullDetail,
  checks: Checks,
  reviews: Review[],
): string | null {
  if (detail.mergeable === false || detail.mergeableState === "dirty") {
    return "it has conflicts";
  }
  if (detail.mergeable === null) return "GitHub is still checking it";
  if (!checks.readable) return "its checks could not be read";
  if (checks.failed.length > 0) {
    return `checks failed: ${checks.failed.slice(0, 3).join(", ")}`;
  }
  if (checks.pending.length > 0) return "checks are still running";
  for (const r of verdicts(reviews).values()) {
    if (r.state === "CHANGES_REQUESTED") {
      return `${r.user} asked for changes`;
    }
  }
  return null;
}

/** Whether the person has already given a verdict on this head commit. */
export function reviewedHead(
  pull: Pull,
  reviews: Review[],
  me: string,
): boolean {
  const mine = verdicts(reviews).get(me.toLowerCase());
  return Boolean(mine && mine.commitId === pull.headSha);
}

// ============================================================================
// Keys
// ============================================================================

/** "owner:name:12": a pull request in the inbox's identifiers. */
export function pullKey(repo: string, number: number): string {
  return `${repo.replace("/", ":")}:${number}`;
}

/**
 * A card's externalId: the pull request, its head commit, and when it was
 * posted, so a card that expired is followed by a new one.
 */
export function cardId(
  repo: string,
  number: number,
  sha: string,
  postedMs: number,
): string {
  return `pr:${pullKey(repo, number)}:${sha.slice(0, 10)}:${Math.floor(postedMs / 1000)}`;
}

/** Whether the inbox can take a pull request's ids: a long name may not. */
export function fitsInbox(repo: string, number: number): boolean {
  return ID.test(cardId(repo, number, "0".repeat(10), Date.now()));
}

// ============================================================================
// Cards
// ============================================================================

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** The checks in a line: "3 passed", "1 failed: test". */
export function checksText(checks: Checks): string {
  if (!checks.readable) return "Could not be read with this token";
  const parts: string[] = [];
  if (checks.passed > 0) parts.push(`${checks.passed} passed`);
  if (checks.failed.length > 0) {
    parts.push(`${checks.failed.length} failed: ${checks.failed.join(", ")}`);
  }
  if (checks.pending.length > 0) {
    parts.push(`${checks.pending.length} running`);
  }
  return (parts.join("; ") || "None").slice(0, 300);
}

/** A fence longer than any run of backticks in `text`. */
function fence(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/** The card's body: the description, then the diff, both cut to fit. */
export function cardBody(pull: Pull, diff: string): string {
  const parts: string[] = [];
  const description = pull.body.trim();
  if (description) {
    parts.push(
      description.length > MAX_DESCRIPTION
        ? `${description.slice(0, MAX_DESCRIPTION)}…`
        : description,
    );
  }
  if (diff) {
    const cut = diff.length > MAX_DIFF;
    const shown = cut ? diff.slice(0, diff.lastIndexOf("\n", MAX_DIFF)) : diff;
    const f = fence(shown);
    parts.push(`${f}diff\n${shown.replace(/\n$/, "")}\n${f}`);
    if (cut) {
      parts.push(
        `The diff is cut here; the whole of it is on GitHub (${plural(
          diff.split("\n").length,
          "line",
        )}).`,
      );
    }
  }
  return parts.join("\n\n") || "No description and no changes.";
}

function facts(pull: Pull, detail: PullDetail, checks: Checks) {
  return [
    { label: "Repository", value: pull.repo },
    { label: "Branch", value: `${pull.headRef} → ${pull.baseRef}` },
    {
      label: "Changes",
      value: `${plural(detail.changedFiles, "file")}, +${detail.additions} −${detail.deletions}`,
    },
    { label: "Checks", value: checksText(checks) },
  ];
}

const QUESTIONS = [
  "What does this change?",
  "What could this break?",
  "Is anything missing, such as tests?",
];

/** The card for the person's own pull request, ready to merge. */
export function mergeCard(
  pull: Pull,
  detail: PullDetail,
  checks: Checks,
  diff: string,
  postedMs: number,
) {
  return {
    externalId: cardId(pull.repo, pull.number, pull.headSha, postedMs),
    topic: `pr:${pullKey(pull.repo, pull.number)}`,
    level: "must",
    title: `Merge #${pull.number} in ${pull.repo}: ${pull.title}`.slice(0, 200),
    summary:
      "Your pull request has no conflicts and its checks passed. Merge " +
      "merges this commit and nothing newer, and cannot be undone. Comment " +
      "leaves your note on the pull request for whoever works on it.",
    facts: facts(pull, detail, checks),
    links: [{ label: `Open #${pull.number} on GitHub`, url: pull.url }],
    body: { kind: "markdown", text: cardBody(pull, diff) },
    boundTo: { label: "Head commit", value: pull.headSha.slice(0, 12) },
    options: [
      {
        id: MERGE,
        label: "Merge",
        style: "primary",
        weight: "consequential",
      },
      {
        id: COMMENT,
        label: "Comment",
        style: "neutral",
        weight: "instruction",
        placeholder: "What to change, for whoever works on it",
      },
    ],
    allowLater: true,
    suggestedQuestions: QUESTIONS,
    expiresAt: postedMs + CARD_MS,
  };
}

/** The card for someone else's pull request, to review. */
export function reviewCard(
  pull: Pull,
  detail: PullDetail,
  checks: Checks,
  diff: string,
  postedMs: number,
) {
  return {
    externalId: cardId(pull.repo, pull.number, pull.headSha, postedMs),
    topic: `pr:${pullKey(pull.repo, pull.number)}`,
    level: "must",
    title:
      `Review #${pull.number} in ${pull.repo} by ${pull.author}: ${pull.title}`.slice(
        0,
        200,
      ),
    summary:
      `${pull.author} asks to merge ${pull.headRef} into ${pull.baseRef}. ` +
      "Your note becomes the review's text, which the author is notified of.",
    facts: facts(pull, detail, checks),
    links: [{ label: `Open #${pull.number} on GitHub`, url: pull.url }],
    body: { kind: "markdown", text: cardBody(pull, diff) },
    boundTo: { label: "Head commit", value: pull.headSha.slice(0, 12) },
    options: [
      {
        id: APPROVE,
        label: "Approve",
        style: "primary",
        weight: "instruction",
        placeholder: "A comment with the approval, if any",
      },
      {
        id: CHANGES,
        label: "Request changes",
        style: "negative",
        weight: "instruction",
        placeholder: "What to change",
      },
    ],
    allowLater: true,
    suggestedQuestions: QUESTIONS,
    expiresAt: postedMs + CARD_MS,
  };
}

/** A card saying an approved merge was not made, replacing the merge card. */
export function failedCard(p: Posted, reason: string, nowMs: number) {
  return {
    externalId: `failed:${pullKey(p.repo, p.number)}:${Math.floor(nowMs / 1000)}`,
    topic: `pr:${pullKey(p.repo, p.number)}`,
    level: "know",
    title: `Not merged: #${p.number} in ${p.repo}`.slice(0, 200),
    summary: `GitHub refused the merge: ${reason}`.slice(0, 1000),
    links: [{ label: `Open #${p.number} on GitHub`, url: p.url }],
  };
}

export function needsWelcome(state: InboxState): boolean {
  return state.welcomed === false || (!state.welcomed && !state.syncedAt);
}

/** The card posted once, on the first run that reaches the inbox. */
export function welcomeCard(settings: Settings) {
  return {
    externalId: "welcome",
    title: "Your pull request reviewer is set up",
    summary:
      `Every 15 minutes it looks at the open pull requests in ` +
      `${settings.repos.join(", ")}. Your own come here to merge once their ` +
      "checks pass; other people's come here to approve or send back. " +
      "Nothing happens on GitHub until you answer here, and a merge is " +
      "confirmed first.",
    options: [
      { id: "ok", label: "Got it", style: "primary", weight: "feedback" },
    ],
  };
}

// ============================================================================
// Answers
// ============================================================================

const ANSWERS = new Set([MERGE, COMMENT, APPROVE, CHANGES]);

/**
 * What the person's answers do, in order: an option is carried out (a
 * changed answer replaces what the earlier one did), a cleared answer takes
 * it back where GitHub allows, and expiry or withdrawal forgets the card so
 * the next look can post a new one. Opening, Later and questions change
 * nothing.
 */
export function effectsOf(events: InboxEvent[]): Effect[] {
  const effects: Effect[] = [];
  for (const e of events) {
    if (e.externalId === "welcome" || !e.externalId.startsWith("pr:")) continue;
    const answered = e.type === "decided" || e.type === "changed";
    if (answered && e.optionId && ANSWERS.has(e.optionId)) {
      effects.push({
        kind: "answer",
        externalId: e.externalId,
        optionId: e.optionId,
        note: String(e.instruction ?? "")
          .trim()
          .slice(0, 4000),
      });
    } else if (e.type === "cleared") {
      effects.push({ kind: "clear", externalId: e.externalId });
    } else if (e.type === "expired" || e.type === "withdrawn") {
      effects.push({ kind: "drop", externalId: e.externalId });
    }
  }
  return effects;
}

/** The text of a review asking for changes: GitHub requires one. */
export function changesText(note: string): string {
  return note || "Changes requested.";
}

/** Why the reviewer posted a card, for a question asked on it. */
export function whyPosted(p: Posted): string {
  return p.kind === "merge"
    ? `#${p.number} in ${p.repo} is the person's own pull request; it has no conflicts and its checks passed, so it waits for them to merge it.`
    : `#${p.number} in ${p.repo} is someone else's pull request in the person's repositories, waiting for their review.`;
}
