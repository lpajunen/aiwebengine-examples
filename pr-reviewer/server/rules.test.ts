/**
 * Tests for the PR reviewer's rules: reading GitHub's answers, which pull
 * requests wait for the person, the cards, and what each answer does.
 */

import {
  APPROVE,
  CARD_MS,
  CHANGES,
  COMMENT,
  MAX_DIFF,
  MERGE,
  cardBody,
  cardId,
  changesText,
  checksText,
  effectsOf,
  fitsInbox,
  kindOf,
  mergeCard,
  mergeMethod,
  notReady,
  parseRepos,
  pullKey,
  readChecks,
  readDetail,
  readPulls,
  readReviews,
  reviewCard,
  reviewedHead,
  verdicts,
  type Checks,
  type Pull,
  type PullDetail,
} from "./rules.ts";

const REPO = "acme/widgets";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const NOW = Date.parse("2026-12-14T08:00:00.000Z");

function pull(extra?: Partial<Pull>): Pull {
  return {
    repo: REPO,
    number: 7,
    title: "Fix the cart total",
    body: "Rounds once, at the end.",
    url: `https://github.com/${REPO}/pull/7`,
    author: "anna",
    draft: false,
    headSha: SHA,
    headRef: "fix/cart",
    baseRef: "main",
    requested: [],
    requestedTeams: 0,
    updatedAt: "2026-12-14T07:00:00Z",
    ...extra,
  };
}

const DETAIL: PullDetail = {
  mergeable: true,
  mergeableState: "blocked",
  additions: 12,
  deletions: 3,
  changedFiles: 2,
};

const GREEN: Checks = { readable: true, passed: 2, failed: [], pending: [] };

describe("settings", function () {
  test("reads repositories as owner/name or a URL, once each", function () {
    const { repos, errors } = parseRepos(
      "acme/widgets\nhttps://github.com/acme/widgets.git\n\nnot a repo",
    );
    expect(repos).toEqual(["acme/widgets"]);
    expect(errors.length).toBe(1);
  });

  test("refuses more than five", function () {
    const text = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"].join("\n");
    expect(parseRepos(text).errors.length).toBe(1);
  });
});

describe("GitHub's answers", function () {
  test("reads the list, leaving out what is not a pull request", function () {
    const pulls = readPulls(REPO, [
      {
        number: 7,
        title: "Fix",
        body: null,
        html_url: "https://github.com/acme/widgets/pull/7",
        user: { login: "anna" },
        draft: false,
        head: { sha: SHA, ref: "fix" },
        base: { ref: "main" },
        requested_reviewers: [{ login: "me" }],
        requested_teams: [],
        updated_at: "2026-12-14T07:00:00Z",
      },
      { number: 8, title: "No head" },
    ]);
    expect(pulls.length).toBe(1);
    expect(pulls[0].author).toBe("anna");
    expect(pulls[0].requested).toEqual(["me"]);
    expect(pulls[0].body).toBe("");
  });

  test("reads mergeable as unknown while GitHub works it out", function () {
    expect(readDetail({ mergeable: null }).mergeable).toBe(null);
    expect(readDetail({ mergeable: true, additions: 4 }).additions).toBe(4);
  });

  test("counts check runs once by name, and statuses beside them", function () {
    const checks = readChecks(
      {
        check_runs: [
          { name: "test", status: "completed", conclusion: "failure" },
          { name: "test", status: "completed", conclusion: "success" },
          { name: "lint", status: "completed", conclusion: "skipped" },
          { name: "build", status: "in_progress", conclusion: null },
        ],
      },
      { statuses: [{ context: "ci/legacy", state: "success" }] },
    );
    expect(checks.failed).toEqual(["test"]);
    expect(checks.pending).toEqual(["build"]);
    expect(checks.passed).toBe(2);
    expect(checksText(checks)).toBe("2 passed; 1 failed: test; 1 running");
  });

  test("says when the check runs could not be read", function () {
    const checks = readChecks(null, null);
    expect(checks.readable).toBe(false);
    expect(checksText(checks)).toBe("Could not be read with this token");
  });

  test("keeps each reviewer's standing verdict", function () {
    const reviews = readReviews([
      {
        id: 1,
        user: { login: "Bob" },
        state: "CHANGES_REQUESTED",
        commit_id: "a",
      },
      { id: 2, user: { login: "bob" }, state: "COMMENTED", commit_id: "b" },
      { id: 3, user: { login: "cat" }, state: "APPROVED", commit_id: "b" },
      { id: 4, user: { login: "cat" }, state: "DISMISSED", commit_id: "b" },
    ]);
    const standing = verdicts(reviews);
    expect(standing.get("bob")?.state).toBe("CHANGES_REQUESTED");
    expect(standing.has("cat")).toBe(false);
  });

  test("merges by squash when the repository allows it", function () {
    expect(mergeMethod({ allow_squash_merge: true })).toBe("squash");
    expect(
      mergeMethod({ allow_squash_merge: false, allow_merge_commit: true }),
    ).toBe("merge");
    expect(
      mergeMethod({ allow_squash_merge: false, allow_merge_commit: false }),
    ).toBe("rebase");
  });
});

describe("what waits for the person", function () {
  test("their own is to merge, someone else's to review", function () {
    expect(kindOf(pull({ author: "Me" }), "me")).toBe("merge");
    expect(kindOf(pull(), "me")).toBe("review");
  });

  test("skips drafts, and reviews asked of other people only", function () {
    expect(kindOf(pull({ draft: true }), "me")).toBe(null);
    expect(kindOf(pull({ requested: ["bob"] }), "me")).toBe(null);
    expect(kindOf(pull({ requested: ["bob", "me"] }), "me")).toBe("review");
    expect(kindOf(pull({ requested: ["bob"], requestedTeams: 1 }), "me")).toBe(
      "review",
    );
  });

  test("one's own is ready with no conflicts, green checks and no changes asked", function () {
    expect(notReady(DETAIL, GREEN, [])).toBe(null);
    expect(notReady({ ...DETAIL, mergeable: false }, GREEN, [])).toBe(
      "it has conflicts",
    );
    expect(notReady({ ...DETAIL, mergeable: null }, GREEN, [])).toBe(
      "GitHub is still checking it",
    );
    expect(notReady(DETAIL, { ...GREEN, pending: ["test"] }, [])).toBe(
      "checks are still running",
    );
    expect(notReady(DETAIL, { ...GREEN, failed: ["test"] }, [])).toBe(
      "checks failed: test",
    );
    expect(notReady(DETAIL, { ...GREEN, readable: false }, [])).toBe(
      "its checks could not be read",
    );
    expect(
      notReady(DETAIL, GREEN, [
        { id: 1, user: "bob", state: "CHANGES_REQUESTED", commitId: "x" },
      ]),
    ).toBe("bob asked for changes");
  });

  test("a review on the head commit settles it; one on an older does not", function () {
    const on = (commitId: string) => [
      { id: 1, user: "me", state: "APPROVED", commitId },
    ];
    expect(reviewedHead(pull(), on(SHA), "me")).toBe(true);
    expect(reviewedHead(pull(), on("older"), "me")).toBe(false);
    expect(reviewedHead(pull(), [], "me")).toBe(false);
  });
});

describe("cards", function () {
  test("ids fit the inbox and name the commit", function () {
    expect(pullKey(REPO, 7)).toBe("acme:widgets:7");
    expect(cardId(REPO, 7, SHA, NOW)).toBe(
      `pr:acme:widgets:7:${SHA.slice(0, 10)}:${NOW / 1000}`,
    );
    expect(fitsInbox(REPO, 7)).toBe(true);
    expect(fitsInbox(`a/${"x".repeat(100)}`, 7)).toBe(false);
  });

  test("a merge card is must, bound to the commit, and Merge is consequential", function () {
    const card = mergeCard(pull({ author: "me" }), DETAIL, GREEN, "", NOW);
    expect(card.level).toBe("must");
    expect(card.topic).toBe("pr:acme:widgets:7");
    expect(card.boundTo.value).toBe(SHA.slice(0, 12));
    expect(card.options.map((o) => o.id)).toEqual([MERGE, COMMENT]);
    expect(card.options[0].weight).toBe("consequential");
    expect(card.expiresAt - NOW).toBe(CARD_MS);
    expect(CARD_MS < 24 * 60 * 60 * 1000).toBe(true);
  });

  test("a review card offers Approve and Request changes, each with a note", function () {
    const card = reviewCard(pull(), DETAIL, GREEN, "", NOW);
    expect(card.options.map((o) => o.id)).toEqual([APPROVE, CHANGES]);
    expect(card.options.every((o) => o.weight === "instruction")).toBe(true);
    expect(card.title).toContain("by anna");
  });

  test("the body holds the description and the diff in a fence it cannot close", function () {
    const diff = "+const s = ```x```;\n";
    const text = cardBody(pull(), diff);
    expect(text.startsWith("Rounds once")).toBe(true);
    expect(text).toContain("````diff\n+const s = ```x```;\n````");
  });

  test("a long diff is cut at a line, and says so", function () {
    const line = "+" + "x".repeat(99) + "\n";
    const text = cardBody(pull({ body: "" }), line.repeat(MAX_DIFF / 50));
    expect(text.length < MAX_DIFF + 500).toBe(true);
    expect(text).toContain("The diff is cut here");
  });
});

describe("answers", function () {
  const id = cardId(REPO, 7, SHA, NOW);

  test("an option is carried out with its note", function () {
    expect(
      effectsOf([
        {
          type: "decided",
          externalId: id,
          optionId: APPROVE,
          instruction: " Nice. ",
        },
      ]),
    ).toEqual([
      { kind: "answer", externalId: id, optionId: APPROVE, note: "Nice." },
    ]);
  });

  test("a cleared answer is taken back; expiry and withdrawal forget the card", function () {
    expect(
      effectsOf([
        { type: "cleared", externalId: id },
        { type: "expired", externalId: id },
        { type: "withdrawn", externalId: id },
      ]).map((e) => e.kind),
    ).toEqual(["clear", "drop", "drop"]);
  });

  test("opening, Later, questions and the welcome change nothing", function () {
    expect(
      effectsOf([
        { type: "opened", externalId: id },
        { type: "later", externalId: id },
        { type: "asked", externalId: id },
        { type: "decided", externalId: "welcome", optionId: "ok" },
        { type: "decided", externalId: id, optionId: "unknown" },
      ]),
    ).toEqual([]);
  });

  test("asking for changes always says something", function () {
    expect(changesText("")).toBe("Changes requested.");
    expect(changesText("Add a test.")).toBe("Add a test.");
  });
});
