(function () {
  "use strict";

  const THEME_KEY = "kf-theme";
  const FEED_VIEW_KEY = "kf-feed-view";
  const READER_PREFS_KEY = "kf-reader-prefs";

  /* ------------------------------------------------------------------------
     Toast Notifications
     ------------------------------------------------------------------------ */
  function getToastStack() {
    let stack = document.getElementById("toast-stack");
    if (!stack) {
      stack = document.createElement("div");
      stack.id = "toast-stack";
      stack.className = "toast-stack";
      stack.setAttribute("aria-live", "polite");
      document.body.appendChild(stack);
    }
    return stack;
  }

  function showToast(message, type) {
    const stack = getToastStack();
    const toast = document.createElement("div");
    toast.className = "toast " + (type || "info");
    toast.textContent = message;
    stack.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 180ms ease";
      setTimeout(() => toast.remove(), 200);
    }, 2600);
  }

  /* ------------------------------------------------------------------------
     Theme Management (light | sepia | dark | oled)
     ------------------------------------------------------------------------ */
  const themeButtons = document.querySelectorAll("[data-set-theme]");

  function applyTheme(theme) {
    const valid = ["light", "sepia", "dark", "oled"].includes(theme) ? theme : "light";
    document.documentElement.setAttribute("data-theme", valid);
    try {
      localStorage.setItem(THEME_KEY, valid);
    } catch {
      /* ignore storage errors */
    }
    themeButtons.forEach((btn) => {
      const isActive = btn.getAttribute("data-set-theme") === valid;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", String(isActive));
    });
  }

  let savedTheme = "light";
  try {
    savedTheme = localStorage.getItem(THEME_KEY) || "light";
  } catch {
    savedTheme = "light";
  }
  applyTheme(savedTheme);
  themeButtons.forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.getAttribute("data-set-theme")));
  });

  /* ------------------------------------------------------------------------
     Mobile Sidebar Drawer
     ------------------------------------------------------------------------ */
  const openMenuBtn = document.getElementById("mobile-menu-btn");
  const closeMenuBtn = document.getElementById("sidebar-close-btn");
  const sidebarBackdrop = document.getElementById("sidebar-backdrop");

  function setSidebarOpen(open) {
    document.body.classList.toggle("sidebar-open", open);
    if (openMenuBtn) openMenuBtn.setAttribute("aria-expanded", String(open));
    if (open && closeMenuBtn) {
      closeMenuBtn.focus();
    }
  }

  if (openMenuBtn) openMenuBtn.addEventListener("click", () => setSidebarOpen(true));
  if (closeMenuBtn) closeMenuBtn.addEventListener("click", () => setSidebarOpen(false));
  if (sidebarBackdrop) sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));

  /* ------------------------------------------------------------------------
     Form Loading / Busy States
     ------------------------------------------------------------------------ */
  document.querySelectorAll("form[data-loading-form]").forEach((form) => {
    form.addEventListener("submit", () => {
      const btn = form.querySelector('button[type="submit"]');
      if (btn) {
        btn.setAttribute("aria-busy", "true");
        btn.disabled = true;
        const loadingText = btn.getAttribute("data-loading-text") || "Working...";
        btn.dataset.originalText = btn.textContent;
        btn.textContent = loadingText;
      }
    });
  });

  /* ------------------------------------------------------------------------
     Quick Clip Advanced Toggle
     ------------------------------------------------------------------------ */
  const advToggle = document.getElementById("quick-adv-toggle");
  const advPanel = document.getElementById("quick-adv-panel");
  if (advToggle && advPanel) {
    advToggle.addEventListener("click", () => {
      const isHidden = advPanel.hasAttribute("hidden");
      if (isHidden) {
        advPanel.removeAttribute("hidden");
        advToggle.setAttribute("aria-expanded", "true");
        const input = advPanel.querySelector("input");
        if (input) input.focus();
      } else {
        advPanel.setAttribute("hidden", "");
        advToggle.setAttribute("aria-expanded", "false");
      }
    });
  }

  /* ------------------------------------------------------------------------
     Feed View Density Toggle (Magazine vs Compact)
     ------------------------------------------------------------------------ */
  const feedEl = document.getElementById("article-feed");
  const viewBtns = document.querySelectorAll("[data-feed-view]");
  function applyFeedView(mode) {
    const clean = mode === "compact" ? "compact" : "magazine";
    if (feedEl) {
      feedEl.classList.toggle("is-compact", clean === "compact");
    }
    viewBtns.forEach((b) => {
      const active = b.getAttribute("data-feed-view") === clean;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", String(active));
    });
    try {
      localStorage.setItem(FEED_VIEW_KEY, clean);
    } catch {
      /* ignore */
    }
  }
  if (feedEl && viewBtns.length) {
    let savedView = "magazine";
    try {
      savedView = localStorage.getItem(FEED_VIEW_KEY) || "magazine";
    } catch {
      savedView = "magazine";
    }
    applyFeedView(savedView);
    viewBtns.forEach((b) => {
      b.addEventListener("click", () => applyFeedView(b.getAttribute("data-feed-view")));
    });
  }

  /* ------------------------------------------------------------------------
     Live Counts Updater
     ------------------------------------------------------------------------ */
  function updateSidebarCounts(counts) {
    if (!counts) return;
    const totalEl = document.querySelector('[data-count="total"]');
    const unreadEl = document.querySelector('[data-count="unread"]');
    const starredEl = document.querySelector('[data-count="starred"]');
    if (totalEl) totalEl.textContent = String(counts.total);
    if (unreadEl) unreadEl.textContent = String(counts.unread);
    if (starredEl) starredEl.textContent = String(counts.starred);
  }

  /* ------------------------------------------------------------------------
     Optimistic AJAX Actions (Read, Star, Source Toggle)
     ------------------------------------------------------------------------ */
  document.addEventListener("submit", async (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const kind = form.getAttribute("data-async-action");
    if (!kind) return;

    e.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;

    try {
      const res = await fetch(form.action, {
        method: "POST",
        headers: {
          "X-Requested-With": "fetch",
          Accept: "application/json",
        },
      });
      if (!res.ok) throw new Error("Request failed");
      const data = await res.json();

      if (kind === "toggle-read") {
        const isRead = Boolean(data.is_read);
        const card = form.closest(".article-card");
        if (card) {
          card.classList.toggle("is-read", isRead);
        }
        if (btn) {
          btn.setAttribute("aria-pressed", String(isRead));
          btn.classList.toggle("is-active", isRead);
          const label = btn.querySelector("[data-btn-label]");
          if (label) label.textContent = isRead ? "Unread" : "Mark Read";
          else btn.textContent = isRead ? "Mark Unread" : "Mark Read";
        }
        updateSidebarCounts(data.counts);
        showToast(isRead ? "Marked as read" : "Marked as unread", "info");
      } else if (kind === "toggle-starred") {
        const isStarred = Boolean(data.is_starred);
        const card = form.closest(".article-card");
        if (card) {
          const badge = card.querySelector("[data-star-badge]");
          if (badge) badge.hidden = !isStarred;
        }
        if (btn) {
          btn.setAttribute("aria-pressed", String(isStarred));
          btn.classList.toggle("is-active", isStarred);
          const label = btn.querySelector("[data-btn-label]");
          if (label) label.textContent = isStarred ? "Starred" : "Star";
          else btn.textContent = isStarred ? "Unstar" : "Star";
        }
        updateSidebarCounts(data.counts);
        showToast(isStarred ? "Added to Starred" : "Removed from Starred", "info");
      } else if (kind === "toggle-source") {
        const isActive = Boolean(data.is_active);
        const card = form.closest(".source-card");
        if (card) {
          const dot = card.querySelector("[data-source-dot]");
          if (dot) dot.classList.toggle("paused", !isActive);
          const pausedBadge = card.querySelector("[data-paused-badge]");
          if (pausedBadge) pausedBadge.hidden = isActive;
        }
        if (btn) {
          btn.textContent = isActive ? "Pause" : "Enable";
        }
        showToast(isActive ? "Source enabled" : "Source paused", "info");
      }
    } catch {
      form.submit();
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  /* ------------------------------------------------------------------------
     Popovers (Typography, Export, More Actions)
     ------------------------------------------------------------------------ */
  function closeAllPopovers(exceptPanel) {
    document.querySelectorAll("[data-popover-panel]").forEach((panel) => {
      if (panel !== exceptPanel) {
        panel.setAttribute("hidden", "");
        const wrap = panel.closest(".popover-wrap");
        const trigger = wrap ? wrap.querySelector("[data-popover-trigger]") : null;
        if (trigger) trigger.setAttribute("aria-expanded", "false");
      }
    });
  }

  document.querySelectorAll("[data-popover-trigger]").forEach((trigger) => {
    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const wrap = trigger.closest(".popover-wrap");
      const panel = wrap ? wrap.querySelector("[data-popover-panel]") : null;
      if (!panel) return;
      const isHidden = panel.hasAttribute("hidden");
      closeAllPopovers(isHidden ? panel : null);
      if (isHidden) {
        panel.removeAttribute("hidden");
        trigger.setAttribute("aria-expanded", "true");
      } else {
        panel.setAttribute("hidden", "");
        trigger.setAttribute("aria-expanded", "false");
      }
    });
  });

  document.addEventListener("click", (e) => {
    const target = e.target;
    if (target instanceof Element && !target.closest(".popover-wrap")) {
      closeAllPopovers(null);
    }
  });

  /* ------------------------------------------------------------------------
     Reader Page: Progress Bar, Typography, Focus Mode, TOC, Copy Code, MD
     ------------------------------------------------------------------------ */
  const readerProgress = document.getElementById("reading-progress");
  const readerRendered = document.getElementById("reader-rendered");
  const readerRawMd = document.getElementById("reader-markdown");
  const toggleViewBtn = document.getElementById("toggle-view-btn");
  const copyMdBtn = document.getElementById("copy-md-btn");
  const focusBtn = document.getElementById("reader-focus-btn");

  if (readerProgress && readerRendered) {
    const updateProgress = () => {
      const scrollTop = window.scrollY;
      const docHeight = document.documentElement.scrollHeight - window.innerHeight;
      const pct = docHeight > 0 ? Math.min(100, Math.max(0, (scrollTop / docHeight) * 100)) : 0;
      readerProgress.style.width = pct.toFixed(1) + "%";
    };
    window.addEventListener("scroll", updateProgress, { passive: true });
    updateProgress();
  }

  // Reader Typography Preferences
  const defaultPrefs = { font: "serif", size: 18, lh: 1.78, width: 720 };
  let readerPrefs = { ...defaultPrefs };
  try {
    const rawPrefs = localStorage.getItem(READER_PREFS_KEY);
    if (rawPrefs) readerPrefs = { ...defaultPrefs, ...JSON.parse(rawPrefs) };
  } catch {
    readerPrefs = { ...defaultPrefs };
  }

  function applyReaderPrefs(prefs) {
    const root = document.documentElement;
    const fontMap = {
      serif: "var(--font-serif)",
      sans: "var(--font-sans)",
      mono: "var(--font-mono)",
    };
    root.style.setProperty("--reader-font", fontMap[prefs.font] || fontMap.serif);
    root.style.setProperty("--reader-size", prefs.size + "px");
    root.style.setProperty("--reader-lh", String(prefs.lh));
    root.style.setProperty("--reader-width", prefs.width + "px");

    const sizeVal = document.getElementById("typo-size-val");
    if (sizeVal) sizeVal.textContent = prefs.size + "px";
    const sizeInput = document.getElementById("typo-size-range");
    if (sizeInput) sizeInput.value = String(prefs.size);

    document.querySelectorAll("[data-typo-font]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-typo-font") === prefs.font);
    });
    document.querySelectorAll("[data-typo-lh]").forEach((b) => {
      b.classList.toggle("active", Number(b.getAttribute("data-typo-lh")) === prefs.lh);
    });
    document.querySelectorAll("[data-typo-width]").forEach((b) => {
      b.classList.toggle("active", Number(b.getAttribute("data-typo-width")) === prefs.width);
    });

    try {
      localStorage.setItem(READER_PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* ignore */
    }
  }

  if (readerRendered) {
    applyReaderPrefs(readerPrefs);

    document.querySelectorAll("[data-typo-font]").forEach((b) => {
      b.addEventListener("click", () => {
        readerPrefs.font = b.getAttribute("data-typo-font") || "serif";
        applyReaderPrefs(readerPrefs);
      });
    });
    document.querySelectorAll("[data-typo-lh]").forEach((b) => {
      b.addEventListener("click", () => {
        readerPrefs.lh = Number(b.getAttribute("data-typo-lh")) || 1.78;
        applyReaderPrefs(readerPrefs);
      });
    });
    document.querySelectorAll("[data-typo-width]").forEach((b) => {
      b.addEventListener("click", () => {
        readerPrefs.width = Number(b.getAttribute("data-typo-width")) || 720;
        applyReaderPrefs(readerPrefs);
      });
    });
    const sizeRange = document.getElementById("typo-size-range");
    if (sizeRange) {
      sizeRange.addEventListener("input", () => {
        readerPrefs.size = Number(sizeRange.value) || 18;
        applyReaderPrefs(readerPrefs);
      });
    }

    // Inject copy buttons on code blocks
    readerRendered.querySelectorAll("pre").forEach((pre) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "code-copy-btn";
      btn.textContent = "Copy";
      btn.addEventListener("click", async () => {
        const code = pre.querySelector("code") ? pre.querySelector("code").textContent : pre.textContent;
        try {
          await navigator.clipboard.writeText(code || "");
          btn.textContent = "Copied";
          setTimeout(() => (btn.textContent = "Copy"), 1500);
        } catch {
          showToast("Could not copy code block", "error");
        }
      });
      pre.appendChild(btn);
    });

    // Auto-build Table of Contents
    const tocList = document.getElementById("reader-toc-list");
    const readerGrid = document.getElementById("reader-grid");
    const headings = Array.from(readerRendered.querySelectorAll("h1, h2, h3")).filter(
      (h) => h.textContent && h.textContent.trim().length > 0,
    );
    if (tocList && readerGrid && headings.length >= 2) {
      readerGrid.classList.add("has-toc");
      const tocLinks = [];
      headings.forEach((h, idx) => {
        if (!h.id) {
          h.id = "section-" + (idx + 1);
        }
        const li = document.createElement("li");
        if (h.tagName === "H3") li.className = "toc-h3";
        const a = document.createElement("a");
        a.href = "#" + h.id;
        a.textContent = h.textContent.trim();
        li.appendChild(a);
        tocList.appendChild(li);
        tocLinks.push({ id: h.id, link: a, el: h });
      });

      if ("IntersectionObserver" in window) {
        const obs = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting) {
                tocLinks.forEach((item) => {
                  item.link.classList.toggle("active", item.id === entry.target.id);
                });
              }
            }
          },
          { rootMargin: "-90px 0px -70% 0px", threshold: 0.1 },
        );
        headings.forEach((h) => obs.observe(h));
      }
    }
  }

  // Focus Mode
  function toggleFocusMode() {
    const active = document.documentElement.classList.toggle("reader-focus");
    if (focusBtn) {
      focusBtn.classList.toggle("is-active", active);
      focusBtn.setAttribute("aria-pressed", String(active));
    }
  }
  if (focusBtn) {
    focusBtn.addEventListener("click", toggleFocusMode);
  }

  // Reader vs Raw Markdown toggle + Copy .md
  function toggleMarkdownView() {
    if (!readerRendered || !readerRawMd || !toggleViewBtn) return;
    const showingMd = readerRawMd.style.display === "block";
    readerRawMd.style.display = showingMd ? "none" : "block";
    readerRendered.style.display = showingMd ? "block" : "none";
    toggleViewBtn.classList.toggle("is-active", !showingMd);
    const label = toggleViewBtn.querySelector("[data-btn-label]");
    if (label) label.textContent = showingMd ? "Markdown" : "Reader";
    else toggleViewBtn.textContent = showingMd ? "View Markdown" : "View Reader";
  }
  if (toggleViewBtn) {
    toggleViewBtn.addEventListener("click", toggleMarkdownView);
  }
  if (copyMdBtn && readerRawMd) {
    copyMdBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(readerRawMd.textContent || "");
        showToast("Markdown copied to clipboard", "success");
      } catch {
        showToast("Clipboard copy failed. Use .md download instead.", "error");
      }
    });
  }

  /* ------------------------------------------------------------------------
     Command Palette (Cmd+K / Ctrl+K) & Keyboard Shortcuts (?)
     ------------------------------------------------------------------------ */
  const cmdModal = document.getElementById("cmd-modal");
  const cmdInput = document.getElementById("cmd-input");
  const cmdResults = document.getElementById("cmd-results");
  const cmdTrigger = document.getElementById("cmd-trigger");
  const shortcutsModal = document.getElementById("shortcuts-modal");
  const shortcutsTrigger = document.getElementById("shortcuts-trigger");

  let cmdSelectedIdx = 0;
  let cmdTimer = null;

  function openCmdModal() {
    if (!cmdModal) return;
    closeAllPopovers(null);
    cmdModal.removeAttribute("hidden");
    if (cmdInput) {
      cmdInput.value = "";
      cmdInput.focus();
      runCmdSearch("");
    }
  }

  function closeCmdModal() {
    if (cmdModal) cmdModal.setAttribute("hidden", "");
  }

  function openShortcutsModal() {
    if (!shortcutsModal) return;
    closeAllPopovers(null);
    shortcutsModal.removeAttribute("hidden");
  }

  function closeShortcutsModal() {
    if (shortcutsModal) shortcutsModal.setAttribute("hidden", "");
  }

  if (cmdTrigger) cmdTrigger.addEventListener("click", openCmdModal);
  if (shortcutsTrigger) shortcutsTrigger.addEventListener("click", openShortcutsModal);

  [cmdModal, shortcutsModal].forEach((modal) => {
    if (!modal) return;
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.setAttribute("hidden", "");
    });
    modal.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => modal.setAttribute("hidden", ""));
    });
  });

  function renderCmdResults(data, query) {
    if (!cmdResults) return;
    const quickNav = [
      { label: "Go to All Articles", sub: "Feed", href: "/" },
      { label: "Go to Unread", sub: "Filter", href: "/?filter=unread" },
      { label: "Go to Starred", sub: "Filter", href: "/?filter=starred" },
      { label: "Manage Sources", sub: "Settings", href: "/sources" },
    ].filter((item) => !query || item.label.toLowerCase().includes(query.toLowerCase()));

    const htmlParts = [];
    if (data.articles && data.articles.length > 0) {
      htmlParts.push('<div class="cmd-group-label">Articles</div>');
      for (const a of data.articles) {
        const safeTitle = escapeHtml(a.title);
        const safeSite = escapeHtml(a.site_name || "Web");
        htmlParts.push(
          `<a class="cmd-item" href="/articles/${a.id}">
            <span>${safeTitle}</span>
            <span class="cmd-item-sub">${safeSite} · ${a.reading_time_minutes}m</span>
          </a>`,
        );
      }
    }
    if (data.sources && data.sources.length > 0) {
      htmlParts.push('<div class="cmd-group-label">Sources</div>');
      for (const s of data.sources) {
        htmlParts.push(
          `<a class="cmd-item" href="/?source=${s.id}">
            <span>${escapeHtml(s.name)}</span>
            <span class="cmd-item-sub">${s.article_count} articles</span>
          </a>`,
        );
      }
    }
    if (quickNav.length > 0) {
      htmlParts.push('<div class="cmd-group-label">Navigation</div>');
      for (const nav of quickNav) {
        htmlParts.push(
          `<a class="cmd-item" href="${nav.href}">
            <span>${escapeHtml(nav.label)}</span>
            <span class="cmd-item-sub">${escapeHtml(nav.sub)}</span>
          </a>`,
        );
      }
    }
    if (htmlParts.length === 0) {
      htmlParts.push('<div class="cmd-group-label">No matching articles or sources</div>');
    }
    cmdResults.innerHTML = htmlParts.join("");
    cmdSelectedIdx = 0;
    highlightCmdItem();
  }

  function highlightCmdItem() {
    if (!cmdResults) return;
    const items = cmdResults.querySelectorAll(".cmd-item");
    items.forEach((el, i) => el.classList.toggle("selected", i === cmdSelectedIdx));
  }

  async function runCmdSearch(q) {
    try {
      const res = await fetch("/api/search?q=" + encodeURIComponent(q));
      const data = await res.json();
      renderCmdResults(data, q);
    } catch {
      renderCmdResults({ articles: [], sources: [] }, q);
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  if (cmdInput) {
    cmdInput.addEventListener("input", () => {
      clearTimeout(cmdTimer);
      cmdTimer = setTimeout(() => runCmdSearch(cmdInput.value.trim()), 120);
    });
    cmdInput.addEventListener("keydown", (e) => {
      if (!cmdResults) return;
      const items = cmdResults.querySelectorAll(".cmd-item");
      if (e.key === "ArrowDown") {
        e.preventDefault();
        cmdSelectedIdx = Math.min(items.length - 1, cmdSelectedIdx + 1);
        highlightCmdItem();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        cmdSelectedIdx = Math.max(0, cmdSelectedIdx - 1);
        highlightCmdItem();
      } else if (e.key === "Enter" && items[cmdSelectedIdx]) {
        e.preventDefault();
        window.location.href = items[cmdSelectedIdx].getAttribute("href");
      }
    });
  }

  /* ------------------------------------------------------------------------
     Global Keyboard Shortcuts (j/k/o/m/s/v/f/?)
     ------------------------------------------------------------------------ */
  let kbCardIndex = -1;
  function selectFeedCard(nextIdx) {
    const cards = Array.from(document.querySelectorAll(".article-feed .article-card"));
    if (!cards.length) return;
    kbCardIndex = Math.max(0, Math.min(cards.length - 1, nextIdx));
    cards.forEach((c, i) => c.classList.toggle("is-kb-selected", i === kbCardIndex));
    cards[kbCardIndex].scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  document.addEventListener("keydown", (e) => {
    const activeEl = document.activeElement;
    const isTyping =
      activeEl &&
      (activeEl.tagName === "INPUT" ||
        activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "SELECT" ||
        activeEl.isContentEditable);

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (cmdModal && !cmdModal.hasAttribute("hidden")) closeCmdModal();
      else openCmdModal();
      return;
    }

    if (e.key === "Escape") {
      closeAllPopovers(null);
      closeCmdModal();
      closeShortcutsModal();
      setSidebarOpen(false);
      return;
    }

    if (isTyping) return;

    if (e.key === "/") {
      e.preventDefault();
      openCmdModal();
    } else if (e.key === "?") {
      e.preventDefault();
      openShortcutsModal();
    } else if (e.key === "j") {
      selectFeedCard(kbCardIndex + 1);
    } else if (e.key === "k") {
      selectFeedCard(kbCardIndex <= 0 ? 0 : kbCardIndex - 1);
    } else if (e.key === "o" || e.key === "Enter") {
      const selected = document.querySelector(".article-card.is-kb-selected .article-card-title a");
      if (selected) window.location.href = selected.getAttribute("href");
    } else if (e.key === "v" && toggleViewBtn) {
      toggleMarkdownView();
    } else if (e.key === "f" && focusBtn) {
      toggleFocusMode();
    } else if (e.key === "m") {
      const cardBtn = document.querySelector('.article-card.is-kb-selected form[data-async-action="toggle-read"] button');
      const readerBtn = document.querySelector('.reader-toolbar form[data-async-action="toggle-read"] button');
      if (cardBtn) cardBtn.click();
      else if (readerBtn) readerBtn.click();
    } else if (e.key === "s") {
      const cardBtn = document.querySelector('.article-card.is-kb-selected form[data-async-action="toggle-starred"] button');
      const readerBtn = document.querySelector('.reader-toolbar form[data-async-action="toggle-starred"] button');
      if (cardBtn) cardBtn.click();
      else if (readerBtn) readerBtn.click();
    }
  });
})();
