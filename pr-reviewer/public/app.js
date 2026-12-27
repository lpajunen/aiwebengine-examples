// The page: the settings, the pull requests waiting in the agent inbox, and
// what was done on GitHub, redrawn from /pr-reviewer/state after every change
// and every minute.
//
// A plain script, not a module: it has to run while the page is parsed,
// before the engine's account menu takes its items (#grant-link and
// #token-link) out of the document. Wrapped in a function so its names stay
// its own.

/**
 * @typedef {{ kind: string, repo: string, number: number, title: string,
 *   url: string, postedAt: string }} ReviewerWaiting
 * @typedef {{ repo: string, number: number, title: string, url: string,
 *   action: string, at: string, detail?: string }} ReviewerDone
 * @typedef {{
 *   signedIn: boolean, granted?: boolean, consentUrl?: string | null,
 *   inboxAvailable?: boolean,
 *   inbox?: { syncedAt: string | null, problem: string | null } | null,
 *   hasGitHubToken?: boolean, gitHubTokenUrl?: string,
 *   repos?: string[], paused?: boolean,
 *   waiting?: ReviewerWaiting[], done?: ReviewerDone[],
 *   status?: { checkedAt: string, problem?: string } | null,
 *   schedule?: { state: string, pausedReason: string | null,
 *     nextRunAt: string, lastRunAt: string | null } | null
 * }} ReviewerState
 */

(function () {
  const POLL_MS = 60_000;

  /**
   * @template {HTMLElement} T
   * @param {string} id
   * @returns {T}
   */
  function byId(id) {
    const node = document.getElementById(id);
    if (!node) throw new Error(`#${id} is missing`);
    return /** @type {T} */ (node);
  }

  const el = {
    notice: byId("notice"),
    grantLink: /** @type {HTMLAnchorElement} */ (byId("grant-link")),
    tokenLink: /** @type {HTMLAnchorElement} */ (byId("token-link")),
    repos: /** @type {HTMLTextAreaElement} */ (byId("repos")),
    save: /** @type {HTMLButtonElement} */ (byId("save")),
    runNow: /** @type {HTMLButtonElement} */ (byId("run-now")),
    saveStatus: byId("save-status"),
    waiting: byId("waiting"),
    done: byId("done"),
    runStatus: byId("run-status"),
  };

  /** @type {ReviewerState} */
  let state = { signedIn: false };
  /** Whether the settings field was filled from the server yet. */
  let filled = false;

  /**
   * @param {string} path
   * @param {string} [method]
   * @param {unknown} [payload]
   */
  async function api(path, method = "GET", payload) {
    const response = await fetch(path, {
      method,
      headers: payload ? { "content-type": "application/json" } : {},
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(answer.error || `HTTP ${response.status}`);
    return answer;
  }

  /**
   * @param {HTMLElement} node
   * @param {string} text
   * @param {boolean} [isError]
   */
  function say(node, text, isError) {
    node.textContent = text;
    node.classList.toggle("error", Boolean(isError));
  }

  /**
   * A notice with somewhere to go on the end of it, built rather than assigned
   * as HTML so nothing from the server becomes markup.
   * @param {string} text
   * @param {string} [label]
   * @param {string} [href]
   */
  function showNotice(text, label, href) {
    el.notice.textContent = text;
    if (label && href) {
      el.notice.append(" ");
      const link = document.createElement("a");
      link.href = href;
      link.textContent = label;
      el.notice.append(link);
    }
    el.notice.hidden = false;
  }

  /**
   * @param {string} tag
   * @param {string} [text]
   * @param {string} [className]
   */
  function make(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  /** @param {string} iso */
  function when(iso) {
    return new Date(iso).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  }

  /** @param {{ repo: string, number: number, url: string }} p */
  function pullLink(p) {
    const link = make("a", `${p.repo}#${p.number}`);
    link.setAttribute("href", p.url);
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener");
    return link;
  }

  /** @type {Record<string, string>} */
  const KIND = { merge: "To merge", review: "To review" };

  /** @type {Record<string, string>} */
  const ACTION = {
    merged: "Merged",
    approved: "Approved",
    changes: "Asked for changes",
    commented: "Commented",
    failed: "Not done",
    undone: "Taken back",
  };

  /**
   * @param {HTMLElement} list
   * @param {HTMLElement[]} rows
   * @param {string} empty
   */
  function fill(list, rows, empty) {
    list.replaceChildren(
      ...(rows.length > 0 ? rows : [make("li", empty, "empty")]),
    );
  }

  function render() {
    el.notice.hidden = true;
    if (!state.signedIn) {
      showNotice(
        "Sign in to have your pull requests brought to you.",
        "Sign in",
        "/auth/login?redirect=" + encodeURIComponent(location.pathname),
      );
      el.waiting.replaceChildren();
      return;
    }
    const consent = state.consentUrl
      ? state.consentUrl + "&redirect=" + encodeURIComponent(location.pathname)
      : null;
    if (consent) {
      el.grantLink.hidden = false;
      el.grantLink.href = consent;
    }
    // The token is entered on the engine's own page, so this page never sees it.
    if (state.gitHubTokenUrl) {
      el.tokenLink.hidden = false;
      el.tokenLink.href = state.gitHubTokenUrl;
    }
    if (!state.granted) {
      showNotice(
        "The reviewer works while you are away, so it needs your " +
          "permission: personal storage with write, your secrets for the " +
          "token, and tools to reach your agent inbox.",
        "Give permission",
        consent ?? "#",
      );
    } else if (!state.hasGitHubToken && state.gitHubTokenUrl) {
      showNotice(
        "It needs a fine-grained GitHub token with Pull requests and " +
          "Contents read and write, and Commit statuses read, on your " +
          "repositories.",
        "Add your token",
        state.gitHubTokenUrl,
      );
    } else if (!state.inboxAvailable) {
      showNotice(
        "No agent inbox is reachable: pull requests come there as cards, so " +
          "the reviewer waits until there is one.",
      );
    }

    if (!filled) {
      el.repos.value = (state.repos ?? []).join("\n");
      filled = true;
    }

    fill(
      el.waiting,
      (state.waiting ?? []).map((w) => {
        const row = make("li");
        row.append(
          pullLink(w),
          ` ${KIND[w.kind] ?? w.kind}: ${w.title} `,
          make("span", when(w.postedAt), "when"),
        );
        return row;
      }),
      "Nothing is waiting.",
    );
    fill(
      el.done,
      (state.done ?? []).map((d) => {
        const row = make("li");
        row.append(
          pullLink(d),
          ` ${ACTION[d.action] ?? d.action}: ${d.title}` +
            (d.detail ? ` (${d.detail})` : "") +
            " ",
          make("span", when(d.at), "when"),
        );
        return row;
      }),
      "Nothing yet.",
    );

    const problem = state.inbox?.problem ?? state.status?.problem ?? null;
    if (problem) {
      say(el.runStatus, problem, true);
    } else if (state.paused) {
      say(el.runStatus, "Paused from your agent inbox.");
    } else if (state.schedule) {
      say(
        el.runStatus,
        (state.schedule.lastRunAt
          ? `Last run ${when(state.schedule.lastRunAt)}. `
          : "") + `Next run ${when(state.schedule.nextRunAt)}.`,
      );
    } else {
      say(el.runStatus, "");
    }
  }

  async function refresh() {
    try {
      state = await api("/pr-reviewer/state");
      render();
    } catch (e) {
      say(el.runStatus, String(e instanceof Error ? e.message : e), true);
    }
  }

  el.save.addEventListener("click", async () => {
    el.save.disabled = true;
    try {
      await api("/pr-reviewer/settings", "POST", { repos: el.repos.value });
      say(el.saveStatus, "Saved.");
      await refresh();
    } catch (e) {
      say(el.saveStatus, String(e instanceof Error ? e.message : e), true);
    } finally {
      el.save.disabled = false;
    }
  });

  el.runNow.addEventListener("click", async () => {
    try {
      await api("/pr-reviewer/run", "POST");
      say(el.saveStatus, "Looking at your pull requests.");
      setTimeout(refresh, 10_000);
    } catch (e) {
      say(el.saveStatus, String(e instanceof Error ? e.message : e), true);
    }
  });

  refresh();
  setInterval(refresh, POLL_MS);
})();
