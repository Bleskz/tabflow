/*
  popup.js — Main logic for the TabFlow extension popup.
  Runs every time the user opens the popup by clicking the extension icon.
  Depends on storage.js (loaded first) for workspace CRUD and settings access.
  Responsibilities: render workspaces, handle save/hibernate/restore/delete/rename,
  manage the Free vs Pro gate, and control UI state (loading, messages).
*/

// Holds tab data between the initial fetch and a single-tab confirmation
let pendingTabsResponse = null;
let pendingWorkspaceName = null;

// ── HELPERS ──────────────────────────────────────────────────────────────────

// showMessage — Displays a toast notification; errors stay until clicked, warnings dismiss after 5s, success after 3s
// Pass stack=true to append below existing toasts instead of replacing them
function showMessage(text, type = "success", stack = false) {
  const container = document.getElementById("toast-container");
  if (!stack) container.innerHTML = "";

  const msg = document.createElement("div");
  msg.className = `toast-message ${type}`;
  msg.textContent = text;

  if (type === "error") {
    msg.title = "Click to dismiss";
    msg.style.cursor = "pointer";
    msg.addEventListener("click", () => msg.remove());
  } else {
    const delay = type === "warning" ? 5000 : 3000;
    setTimeout(() => msg.remove(), delay);
  }

  container.appendChild(msg);
}

// formatFilteredWarning — Returns a consistent warning string for excluded Chrome internal tabs
function formatFilteredWarning(filteredCount) {
  if (filteredCount === 0) return "";
  if (filteredCount === 1) return "⚠️ 1 tab excluded (Chrome internal page).";
  return `⚠️ ${filteredCount} tabs excluded (Chrome internal pages).`;
}

// setLoading — Toggles loading state on a button with an optional custom loading label
function setLoading(button, isLoading, loadingText = "...") {
  if (isLoading) {
    button.dataset.originalText = button.textContent;
    button.textContent = loadingText;
    button.disabled = true;
  } else {
    button.textContent = button.dataset.originalText || button.textContent;
    button.disabled = false;
  }
}

// escapeHtml — Escapes special HTML characters to prevent XSS in rendered workspace names
function escapeHtml(text) {
  const div = document.createElement("div");
  div.appendChild(document.createTextNode(text));
  return div.innerHTML;
}

// formatDate — Returns a human-friendly date string relative to today
function formatDate(isoString) {
  const date = new Date(isoString);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);

  const timeStr = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });

  if (date.toDateString() === now.toDateString()) {
    return `Today at ${timeStr}`;
  }
  if (date.toDateString() === yesterday.toDateString()) {
    return `Yesterday at ${timeStr}`;
  }

  const monthDay = date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

  if (date.getFullYear() === now.getFullYear()) {
    return `${monthDay} at ${timeStr}`;
  }

  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

// suggestWorkspaceName — Analyzes open tabs and returns a smart name suggestion
function suggestWorkspaceName(tabs) {
  if (!tabs || tabs.length === 0) return "";

  const DOMAIN_NAMES = {
    'github.com': 'GitHub',
    'gitlab.com': 'GitLab',
    'stackoverflow.com': 'Stack Overflow',
    'notion.so': 'Notion',
    'figma.com': 'Figma',
    'youtube.com': 'YouTube',
    'gmail.com': 'Gmail',
    'google.com': 'Google',
    'docs.google.com': 'Google Docs',
    'drive.google.com': 'Google Drive',
    'sheets.google.com': 'Google Sheets',
    'twitter.com': 'Twitter',
    'x.com': 'X',
    'reddit.com': 'Reddit',
    'linkedin.com': 'LinkedIn',
    'netflix.com': 'Netflix',
    'spotify.com': 'Spotify',
    'amazon.com': 'Amazon',
    'trello.com': 'Trello',
    'jira.atlassian.com': 'Jira',
    'confluence.atlassian.com': 'Confluence',
    'slack.com': 'Slack',
    'discord.com': 'Discord',
    'zoom.us': 'Zoom',
    'mdn.io': 'MDN',
    'developer.mozilla.org': 'MDN',
    'medium.com': 'Medium',
    'news.ycombinator.com': 'Hacker News',
    'producthunt.com': 'Product Hunt',
  };

  // extractDomain — Gets the hostname from a URL, stripping the www. prefix
  function extractDomain(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return "";
    }
  }

  const domains = tabs.map(tab => extractDomain(tab.url)).filter(Boolean);
  if (domains.length === 0) return "";

  // 1. Single domain: 80%+ of tabs share the same domain
  const domainCounts = {};
  for (const d of domains) {
    domainCounts[d] = (domainCounts[d] || 0) + 1;
  }

  for (const [domain, count] of Object.entries(domainCounts)) {
    if (count / domains.length >= 0.8) {
      if (DOMAIN_NAMES[domain]) return DOMAIN_NAMES[domain];
      // Capitalize the first segment of the domain as a fallback
      const base = domain.split('.')[0];
      return base.charAt(0).toUpperCase() + base.slice(1);
    }
  }

  // 2. Known combinations — detect common multi-site work patterns
  const domainSet = new Set(domains);
  const has = (...ds) => ds.some(d => domainSet.has(d));

  if (has('github.com', 'gitlab.com') && has('stackoverflow.com', 'developer.mozilla.org', 'mdn.io')) {
    return 'Development';
  }
  if (has('figma.com') && has('dribbble.com', 'behance.net')) {
    return 'Design';
  }
  if (has('gmail.com') && has('calendar.google.com') && has('meet.google.com', 'zoom.us')) {
    return 'Communication';
  }
  if (has('youtube.com') && has('spotify.com', 'netflix.com', 'twitch.tv')) {
    return 'Entertainment';
  }
  if (has('docs.google.com') && has('notion.so', 'confluence.atlassian.com')) {
    return 'Documentation';
  }
  if (has('twitter.com', 'x.com') && has('reddit.com') && has('linkedin.com')) {
    return 'Social Media';
  }
  if (has('amazon.com') && has('ebay.com', 'etsy.com', 'walmart.com')) {
    return 'Shopping';
  }

  const NEWS_DOMAINS = ['cnn.com', 'bbc.com', 'bbc.co.uk', 'nytimes.com', 'theguardian.com',
    'reuters.com', 'apnews.com', 'washingtonpost.com', 'npr.org', 'nbcnews.com', 'foxnews.com'];
  const newsCount = domains.filter(d => NEWS_DOMAINS.includes(d)).length;
  if (newsCount >= 2 || (newsCount === 1 && tabs.length <= 3)) {
    return 'News';
  }

  // 3. Page title analysis — find the most common meaningful word across titles
  const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this',
    'page', 'home', 'welcome', 'index']);
  const wordCounts = {};

  for (const tab of tabs) {
    if (!tab.title) continue;
    const words = tab.title.toLowerCase().split(/\W+/).filter(w => w.length > 4 && !STOP_WORDS.has(w));
    // Count each word once per tab to avoid inflating scores from repetition in one title
    const seen = new Set(words);
    for (const word of seen) {
      wordCounts[word] = (wordCounts[word] || 0) + 1;
    }
  }

  let topWord = '';
  let topCount = 1; // Must appear in at least 2 tabs to qualify
  for (const [word, count] of Object.entries(wordCounts)) {
    if (count > topCount) {
      topCount = count;
      topWord = word;
    }
  }

  if (topWord) {
    return topWord.charAt(0).toUpperCase() + topWord.slice(1);
  }

  // 4. Time-based fallback — use the time of day as a last resort
  const hour = new Date().getHours();
  if (hour >= 6 && hour < 12) return 'Morning Session';
  if (hour >= 12 && hour < 17) return 'Afternoon Work';
  if (hour >= 17 && hour < 22) return 'Evening Browse';
  return 'Late Night Session';
}

// ── BACKGROUND MESSAGING ─────────────────────────────────────────────────────

// sendMessage — Sends an action message to background.js and returns the response
async function sendMessage(action, data = {}) {
  const response = await chrome.runtime.sendMessage({ action, ...data });
  if (!response.success) {
    throw new Error(response.error || "Unknown error from background.");
  }
  return response;
}

// ── TAB COUNT ────────────────────────────────────────────────────────────────

// loadTabCount — Fetches the current open tab count and updates the save button
async function loadTabCount() {
  try {
    const response = await sendMessage("GET_TAB_COUNT");
    document.getElementById("tab-count").textContent = response.count;
  } catch (error) {
    document.getElementById("tab-count").textContent = "?";
  }
}

// ── WORKSPACE RENDERING ──────────────────────────────────────────────────────

// loadWorkspaces — Loads all saved workspaces and renders them, or shows the appropriate empty state
async function loadWorkspaces() {
  try {
    const workspaces = await getWorkspaces();
    const list = document.getElementById("workspaces-list");
    const emptyMsg = document.getElementById("no-workspaces-msg");
    const btnManage = document.getElementById("btn-manage");

    list.innerHTML = "";

    if (workspaces.length === 0) {
      emptyMsg.classList.remove("hidden");
      list.classList.add("hidden");
    } else {
      emptyMsg.classList.add("hidden");
      list.classList.remove("hidden");
      workspaces.forEach(ws => list.appendChild(renderWorkspace(ws)));
    }

    // Show Manage button only when 2+ workspaces exist
    if (workspaces.length >= 2) {
      btnManage.classList.remove("hidden");
    } else {
      btnManage.classList.add("hidden");
    }
  } catch (error) {
    showCorruptDataState();
  }
}

// showCorruptDataState — Shows a reload prompt when workspace data cannot be loaded
function showCorruptDataState() {
  const list = document.getElementById("workspaces-list");
  const emptyMsg = document.getElementById("no-workspaces-msg");
  emptyMsg.classList.add("hidden");
  list.classList.remove("hidden");
  list.innerHTML = `
    <li class="corrupt-data-msg">
      <p>Could not load workspaces. Try reloading.</p>
      <button id="btn-reload-popup">Reload</button>
    </li>
  `;
  document.getElementById("btn-reload-popup").addEventListener("click", () => {
    window.location.reload();
  });
}

// toggleTabList — Expands or collapses the tab list for a workspace card
function toggleTabList(workspaceId) {
  const tabList = document.getElementById(`tab-list-${workspaceId}`);
  const chevron = document.getElementById(`chevron-${workspaceId}`);
  if (!tabList || !chevron) return;

  const isExpanded = tabList.classList.toggle("expanded");
  chevron.classList.toggle("expanded", isExpanded);
  sessionStorage.setItem(`expanded-${workspaceId}`, isExpanded);
}

// createTabList — Builds the expandable tab list panel for a workspace
function createTabList(workspace) {
  const container = document.createElement("div");
  container.id = `tab-list-${workspace.id}`;
  container.className = "tab-list";

  const tabs = workspace.tabs || [];

  // Show only the first 8 tabs inline; hint shown below when there are more
  const visibleTabs = tabs.slice(0, 8);

  visibleTabs.forEach(tab => {
    const row = document.createElement("div");
    row.className = "tab-row";

    // Left side: favicon + title
    const info = document.createElement("div");
    info.className = "tab-info";

    if (tab.favicon) {
      const img = document.createElement("img");
      img.src = tab.favicon;
      img.width = 14;
      img.height = 14;
      img.className = "tab-favicon";
      img.alt = "";
      img.onerror = () => { img.style.display = "none"; };
      info.appendChild(img);
    }

    const titleSpan = document.createElement("span");
    titleSpan.className = "tab-title";

    // Resolve display text: title → hostname → raw url
    let displayText = "";
    if (tab.title && tab.title.trim()) {
      displayText = tab.title.trim();
    } else {
      try {
        displayText = new URL(tab.url).hostname;
      } catch {
        displayText = tab.url || "";
      }
    }

    // Truncate in JS too to keep DOM clean
    if (displayText.length > 45) {
      displayText = displayText.slice(0, 45) + "...";
    }

    titleSpan.textContent = displayText;
    info.appendChild(titleSpan);

    // Right side: open button
    const openBtn = document.createElement("button");
    openBtn.className = "btn-open-tab";
    openBtn.textContent = "Open";
    openBtn.title = tab.url;
    openBtn.addEventListener("click", async () => {
      try {
        await sendMessage("OPEN_TAB", { url: tab.url });
      } catch {
        // Invalid or blocked URL — fail silently as specified
      }
    });

    row.appendChild(info);
    row.appendChild(openBtn);
    container.appendChild(row);
  });

  // Hint shown when workspace has more than 8 tabs
  if (tabs.length > 8) {
    const extra = tabs.length - 8;
    const hint = document.createElement("div");
    hint.className = "tab-list-hint";
    hint.textContent = `+${extra} more — restore workspace to open all`;
    container.appendChild(hint);
  }

  return container;
}

// createFaviconMosaic — Builds a row of small favicon images from a tabs array (max 6)
function createFaviconMosaic(tabs) {
  const mosaic = document.createElement("div");
  mosaic.className = "favicon-mosaic";

  const validFavicons = tabs
    .filter(tab => tab.favicon && tab.favicon !== "")
    .slice(0, 6);

  validFavicons.forEach(tab => {
    const img = document.createElement("img");
    img.src = tab.favicon;
    img.width = 16;
    img.height = 16;
    img.className = "favicon-icon";
    img.alt = tab.title || "";
    img.onerror = () => { img.style.display = "none"; };
    mosaic.appendChild(img);
  });

  return mosaic;
}

// renderWorkspace — Builds and returns a <li> card element for a single workspace
function renderWorkspace(workspace) {
  const li = document.createElement("li");
  li.className = "workspace-card";
  li.dataset.id = workspace.id;

  const dateLabel = workspace.updatedAt ? "Updated" : "Created";
  const dateStr = workspace.updatedAt
    ? formatDate(workspace.updatedAt)
    : formatDate(workspace.createdAt);
  const isHibernated = workspace.isHibernated;
  const statusClass = isHibernated ? "hibernated" : "active";
  const statusText = isHibernated ? "😴 Hibernated" : "🟢 Active";
  const tabLabel = workspace.tabCount !== 1 ? "tabs" : "tab";

  li.innerHTML = `
    <div class="workspace-header">
      <span class="workspace-name">${escapeHtml(workspace.name)}</span>
      <div class="workspace-header-right">
        <button class="chevron-btn" id="chevron-${workspace.id}" title="Show tabs">›</button>
        <span class="workspace-status ${statusClass}">${statusText}</span>
      </div>
    </div>
    <div class="workspace-meta">${workspace.tabCount} ${tabLabel} saved · ${dateLabel} ${dateStr}</div>
    <div class="workspace-actions">
      <button class="btn-action btn-restore" id="btn-restore-${workspace.id}">▶ Restore</button>
      <button class="btn-action btn-hibernate" id="btn-hibernate-${workspace.id}">💤 Hibernate</button>
      <button class="btn-action btn-rename" id="btn-rename-${workspace.id}">✏️ Rename</button>
      <button class="btn-action btn-delete" id="btn-delete-${workspace.id}">🗑 Delete</button>
    </div>
  `;

  // Add a recovery badge next to the name for auto-saved recovery workspaces
  if (workspace.isRecovery) {
    const badge = document.createElement("span");
    badge.className = "recovery-badge";
    badge.textContent = "🔄 Recovery";
    li.querySelector(".workspace-name").after(badge);
  }

  if (workspace.tabs && workspace.tabs.length > 0) {
    const metaRow = li.querySelector(".workspace-meta");
    const mosaic = createFaviconMosaic(workspace.tabs);
    li.insertBefore(mosaic, metaRow);

    // Insert tab list after mosaic, before meta row
    const tabList = createTabList(workspace);
    li.insertBefore(tabList, metaRow);

    // Restore expanded state from sessionStorage (persists while popup stays open)
    if (sessionStorage.getItem(`expanded-${workspace.id}`) === "true") {
      tabList.classList.add("expanded");
      li.querySelector(`#chevron-${workspace.id}`).classList.add("expanded");
    }
  }

  li.querySelector(`#chevron-${workspace.id}`)
    .addEventListener("click", () => toggleTabList(workspace.id));
  li.querySelector(`#btn-restore-${workspace.id}`)
    .addEventListener("click", () => handleRestore(workspace.id));
  li.querySelector(`#btn-hibernate-${workspace.id}`)
    .addEventListener("click", () => handleHibernate(workspace.id));
  li.querySelector(`#btn-rename-${workspace.id}`)
    .addEventListener("click", () => handleRename(workspace.id));
  li.querySelector(`#btn-delete-${workspace.id}`)
    .addEventListener("click", () => handleDelete(workspace.id));

  return li;
}

// ── WORKSPACE ACTIONS ────────────────────────────────────────────────────────

// handleRestore — Opens the workspace tabs in a new window and warns about any skipped URLs
async function handleRestore(workspaceId) {
  const btn = document.getElementById(`btn-restore-${workspaceId}`);
  try {
    const workspaces = await getWorkspaces();
    const workspace = workspaces.find(ws => ws.id === workspaceId);
    if (!workspace) throw new Error("Workspace not found.");

    setLoading(btn, true, "Restoring...");
    const response = await sendMessage("RESTORE_WORKSPACE", { tabs: workspace.tabs });

    let msg = "Workspace restored in new window!";
    if (response.skippedCount > 0) {
      msg += ` (${response.skippedCount} invalid URL${response.skippedCount !== 1 ? "s" : ""} skipped)`;
    }
    showMessage(msg);
  } catch (error) {
    showMessage("Failed to restore: " + error.message, "error");
  } finally {
    setLoading(btn, false);
  }
}

// handleHibernate — Closes matching open tabs and marks the workspace as hibernated
async function handleHibernate(workspaceId) {
  const btn = document.getElementById(`btn-hibernate-${workspaceId}`);
  try {
    const workspaces = await getWorkspaces();
    const workspace = workspaces.find(ws => ws.id === workspaceId);
    if (!workspace) throw new Error("Workspace not found.");

    setLoading(btn, true, "Hibernating...");
    const response = await sendMessage("HIBERNATE_WORKSPACE", { tabs: workspace.tabs });

    if (response.noMatchFound) {
      showMessage("No matching tabs found. The workspace may already be hibernated.", "error");
      setLoading(btn, false);
      return;
    }

    // Only mark as hibernated when tabs were actually closed
    if (response.closedCount > 0) {
      await updateWorkspace(workspaceId, { isHibernated: true });
      showMessage(`Workspace hibernated. ${response.closedCount} tab${response.closedCount !== 1 ? "s" : ""} closed. 😴`);
      await loadWorkspaces();
    } else {
      showMessage("No tabs were closed.", "error");
      setLoading(btn, false);
    }
  } catch (error) {
    showMessage("Failed to hibernate: " + error.message, "error");
    setLoading(btn, false);
  }
}

// handleDelete — Two-step inline delete: first click arms it, second click confirms
function handleDelete(workspaceId) {
  const btn = document.getElementById(`btn-delete-${workspaceId}`);

  if (btn.dataset.armed === "true") {
    performDelete(workspaceId);
    return;
  }

  // First click — arm the button and wait for second click within 3 seconds
  btn.dataset.armed = "true";
  btn.textContent = "Sure? 🗑";

  setTimeout(() => {
    if (btn.dataset.armed === "true") {
      btn.dataset.armed = "false";
      btn.textContent = "🗑 Delete";
    }
  }, 3000);
}

// performDelete — Executes the actual workspace deletion after confirmation
async function performDelete(workspaceId) {
  try {
    await deleteWorkspace(workspaceId);
    showMessage("Workspace deleted.");
    await loadWorkspaces();
  } catch (error) {
    showMessage("Failed to delete: " + error.message, "error");
  }
}

// handleRename — Replaces the workspace name with an inline input for editing
async function handleRename(workspaceId) {
  try {
    const workspaces = await getWorkspaces();
    const workspace = workspaces.find(ws => ws.id === workspaceId);
    if (!workspace) throw new Error("Workspace not found.");

    const li = document.querySelector(`[data-id="${workspaceId}"]`);
    const nameSpan = li.querySelector(".workspace-name");

    const renameInput = document.createElement("input");
    renameInput.type = "text";
    renameInput.value = workspace.name;
    renameInput.maxLength = 40;
    renameInput.className = "rename-input";

    nameSpan.replaceWith(renameInput);
    renameInput.focus();
    renameInput.select();

    // Guard flag prevents double-save from blur + Enter firing together
    let saved = false;

    // saveRename — Persists the new name and refreshes the list
    const saveRename = async () => {
      if (saved) return;
      saved = true;
      const newName = renameInput.value.trim();
      if (!newName) {
        showMessage("Workspace name cannot be empty.", "error");
        await loadWorkspaces();
        return;
      }
      try {
        await updateWorkspace(workspaceId, { name: newName });
        await loadWorkspaces();
      } catch (error) {
        showMessage("Failed to rename: " + error.message, "error");
        await loadWorkspaces();
      }
    };

    // cancelRename — Discards changes and refreshes the list
    const cancelRename = async () => {
      if (saved) return;
      saved = true;
      await loadWorkspaces();
    };

    renameInput.addEventListener("blur", saveRename);
    renameInput.addEventListener("keydown", async (e) => {
      if (e.key === "Enter") {
        renameInput.removeEventListener("blur", saveRename);
        await saveRename();
      } else if (e.key === "Escape") {
        renameInput.removeEventListener("blur", saveRename);
        await cancelRename();
      }
    });
  } catch (error) {
    showMessage("Failed to start rename: " + error.message, "error");
  }
}

// ── SAVE FLOW ────────────────────────────────────────────────────────────────

// handleSaveClick — Shows the workspace name input, suggests a name, and loads the update dropdown
async function handleSaveClick() {
  document.getElementById("btn-save").classList.add("hidden");
  document.getElementById("workspace-name-input").classList.remove("hidden");
  document.getElementById("btn-confirm-save").classList.remove("hidden");
  document.getElementById("btn-cancel-save").classList.remove("hidden");

  const input = document.getElementById("workspace-name-input");
  input.focus();

  // Suggest a workspace name based on the currently open tabs
  try {
    const response = await sendMessage("GET_CURRENT_TABS");
    if (response.tabs && response.tabs.length > 0) {
      const suggestion = suggestWorkspaceName(response.tabs);
      if (suggestion) {
        input.value = suggestion;
        input.select();
        input.classList.add("suggestion-active");
        document.getElementById("name-suggestion-label").classList.remove("hidden");
        input.addEventListener("animationend", () => input.classList.remove("suggestion-active"), { once: true });
      }
    }
  } catch {
    // Non-critical — input remains empty with placeholder
  }

  await populateWorkspaceSelect();
}

// populateWorkspaceSelect — Fills the update dropdown with all saved workspaces, or hides it if none exist
async function populateWorkspaceSelect() {
  const select = document.getElementById("workspace-select");
  const divider = document.getElementById("save-divider");
  const updateGroup = document.getElementById("update-group");

  // Remove all options except the first disabled placeholder
  while (select.options.length > 1) {
    select.remove(1);
  }

  try {
    const workspaces = await getWorkspaces();

    if (workspaces.length === 0) {
      divider.classList.add("hidden");
      updateGroup.classList.add("hidden");
      return;
    }

    workspaces.forEach(ws => {
      const option = document.createElement("option");
      option.value = ws.id;
      const tabLabel = ws.tabCount !== 1 ? "tabs" : "tab";
      option.textContent = `${ws.name} (${ws.tabCount} ${tabLabel})`;
      select.appendChild(option);
    });

    divider.classList.remove("hidden");
    updateGroup.classList.remove("hidden");
  } catch (error) {
    divider.classList.add("hidden");
    updateGroup.classList.add("hidden");
  }
}

// handleConfirmSave — Validates the name, checks plan limits, fetches tabs, and saves
async function handleConfirmSave() {
  const input = document.getElementById("workspace-name-input");
  const confirmBtn = document.getElementById("btn-confirm-save");
  const name = input.value.trim();

  if (!name) {
    showMessage("Please enter a workspace name.", "error");
    input.focus();
    return;
  }

  try {
    // Fetch workspaces and settings in parallel to reduce storage round-trips
    const [workspaces, settings] = await Promise.all([getWorkspaces(), getSettings()]);

    if (settings.plan === "free" && workspaces.length >= 3) {
      showUpgradeModal();
      return;
    }

    setLoading(confirmBtn, true, "Saving...");
    const response = await sendMessage("GET_CURRENT_TABS");

    // If only one tab is open, ask for confirmation before saving
    if (response.requiresConfirmation) {
      setLoading(confirmBtn, false);
      pendingTabsResponse = response;
      pendingWorkspaceName = name;
      showSingleTabConfirm();
      return;
    }

    await executeSave(name, response);
  } catch (error) {
    showMessage("Error saving workspace: " + error.message, "error");
    setLoading(confirmBtn, false);
  }
}

// showSingleTabConfirm — Swaps the save form for the single-tab confirmation prompt
function showSingleTabConfirm() {
  document.getElementById("workspace-name-input").classList.add("hidden");
  document.getElementById("btn-confirm-save").classList.add("hidden");
  document.getElementById("btn-cancel-save").classList.add("hidden");
  document.getElementById("single-tab-confirm").classList.remove("hidden");
}

// hideSingleTabConfirm — Hides the single-tab confirmation prompt
function hideSingleTabConfirm() {
  document.getElementById("single-tab-confirm").classList.add("hidden");
}

// executeSave — Performs the actual workspace save after all confirmations are resolved
async function executeSave(name, tabsResponse) {
  const confirmBtn = document.getElementById("btn-confirm-save");
  try {
    setLoading(confirmBtn, true, "Saving...");

    const tabs = tabsResponse.tabs;
    const filteredCount = tabsResponse.filteredCount || 0;

    // Case 3: All tabs were Chrome internal pages — nothing to save
    if (!tabs || tabs.length === 0) {
      const msg = filteredCount > 0
        ? "❌ No tabs could be saved. Chrome internal pages (chrome://, extensions, etc.) can't be saved. Try opening some regular websites first."
        : "No saveable tabs found. Open some tabs first!";
      showMessage(msg, "error");
      setLoading(confirmBtn, false);
      resetSaveUI();
      return;
    }

    const result = await saveWorkspace(name, tabs);
    const tabWord = result.workspace.tabCount !== 1 ? "tabs" : "tab";

    // Case 1: No tabs filtered — clean success
    // Case 2: Some saved, some filtered — success + stacked warning
    showMessage(`✅ Workspace saved with ${result.workspace.tabCount} ${tabWord}!`);
    if (filteredCount > 0) {
      showMessage(formatFilteredWarning(filteredCount), "warning", true);
    }
    if (result.wasRenamed) {
      showMessage(`ℹ️ Renamed to "${result.workspace.name}" (a workspace with that name already exists).`, "warning", true);
    }
    if (result.storageWarning) {
      showMessage(`⚠️ ${result.storageWarning}`, "warning", true);
    }

    resetSaveUI();
    await loadWorkspaces();
  } catch (error) {
    showMessage("Error saving workspace: " + error.message, "error");
    setLoading(confirmBtn, false);
  }
}

// handleCancelSave — Cancels the save flow and resets the UI to just the save button
function handleCancelSave() {
  hideSingleTabConfirm();
  resetSaveUI();
}

// resetSaveUI — Restores the save section to its initial state
function resetSaveUI() {
  const nameInput = document.getElementById("workspace-name-input");
  nameInput.value = "";
  nameInput.disabled = false;
  nameInput.placeholder = "Workspace name...";
  nameInput.classList.add("hidden");
  nameInput.classList.remove("suggestion-active");
  document.getElementById("name-suggestion-label").classList.add("hidden");
  document.getElementById("btn-confirm-save").classList.add("hidden");
  document.getElementById("btn-cancel-save").classList.add("hidden");
  document.getElementById("single-tab-confirm").classList.add("hidden");
  document.getElementById("save-divider").classList.add("hidden");
  document.getElementById("update-group").classList.add("hidden");
  document.getElementById("workspace-select").selectedIndex = 0;
  document.getElementById("btn-save").classList.remove("hidden");
  setLoading(document.getElementById("btn-confirm-save"), false);
  setLoading(document.getElementById("btn-confirm-update"), false);
  pendingTabsResponse = null;
  pendingWorkspaceName = null;
}

// handleConfirmUpdate — Overwrites a selected workspace with the current open tabs
async function handleConfirmUpdate() {
  const select = document.getElementById("workspace-select");
  const btn = document.getElementById("btn-confirm-update");
  const selectedId = select.value;

  if (!selectedId) {
    showMessage("Please select a workspace to update.", "error");
    return;
  }

  try {
    setLoading(btn, true, "Updating...");
    const response = await sendMessage("GET_CURRENT_TABS");

    if (!response.tabs || response.tabs.length === 0) {
      showMessage("No saveable tabs found.", "error");
      setLoading(btn, false);
      return;
    }

    const workspaces = await getWorkspaces();
    const workspace = workspaces.find(ws => ws.id === selectedId);
    if (!workspace) throw new Error("Workspace not found.");

    const wasHibernated = workspace.isHibernated;
    const filteredCount = response.filteredCount || 0;

    await updateWorkspace(selectedId, {
      tabs: response.tabs,
      tabCount: response.tabs.length,
      updatedAt: new Date().toISOString(),
      isHibernated: false
    });

    const tabLabel = response.tabs.length !== 1 ? "tabs" : "tab";
    const msg = wasHibernated
      ? `✅ '${workspace.name}' updated and marked as active.`
      : `✅ '${workspace.name}' updated with ${response.tabs.length} ${tabLabel}.`;

    showMessage(msg);
    if (filteredCount > 0) {
      showMessage(formatFilteredWarning(filteredCount), "warning", true);
    }
    await loadWorkspaces();
    resetSaveUI();
  } catch (error) {
    showMessage("Failed to update workspace: " + error.message, "error");
    setLoading(btn, false);
  }
}

// ── MANAGER PANEL ────────────────────────────────────────────────────────────

// createManagerFaviconStrip — Builds a small row of favicons (12px) for a manager list item
function createManagerFaviconStrip(tabs) {
  const strip = document.createElement("div");
  strip.className = "manager-item-favicon-strip";

  const valid = (tabs || []).filter(t => t.favicon && t.favicon !== "").slice(0, 6);
  valid.forEach(tab => {
    const img = document.createElement("img");
    img.src = tab.favicon;
    img.width = 12;
    img.height = 12;
    img.alt = "";
    img.onerror = () => { img.style.display = "none"; };
    strip.appendChild(img);
  });

  return strip;
}

// renderManagerList — Builds the checkable workspace list inside the manager panel
function renderManagerList(workspaces) {
  const list = document.getElementById("manager-list");
  list.innerHTML = "";

  const total = workspaces.length;
  document.getElementById("manager-total-count").textContent =
    `${total} workspace${total !== 1 ? "s" : ""}`;

  workspaces.forEach(workspace => {
    const item = document.createElement("div");
    item.className = "manager-item";
    item.dataset.id = workspace.id;

    // Checkbox
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = `manager-check-${workspace.id}`;
    checkbox.className = "manager-item-checkbox";
    checkbox.addEventListener("change", updateManagerSelection);

    // Info container
    const info = document.createElement("div");
    info.className = "manager-item-info";

    // Name (with optional recovery badge)
    const nameDiv = document.createElement("div");
    nameDiv.className = "manager-item-name";
    nameDiv.textContent = workspace.name;
    if (workspace.isRecovery) {
      const badge = document.createElement("span");
      badge.className = "recovery-badge";
      badge.textContent = "🔄 Recovery";
      nameDiv.appendChild(badge);
    }

    // Meta line
    const tabLabel = workspace.tabCount !== 1 ? "tabs" : "tab";
    const dateLabel = workspace.updatedAt ? "Updated" : "Created";
    const dateStr = workspace.updatedAt
      ? formatDate(workspace.updatedAt)
      : formatDate(workspace.createdAt);
    const statusText = workspace.isHibernated ? "😴 Hibernated" : "🟢 Active";

    const meta = document.createElement("div");
    meta.className = "manager-item-meta";
    meta.textContent = `${workspace.tabCount} ${tabLabel} · ${dateLabel} ${dateStr} · ${statusText}`;

    info.appendChild(nameDiv);

    // Favicon strip (only when tabs exist)
    if (workspace.tabs && workspace.tabs.length > 0) {
      const strip = createManagerFaviconStrip(workspace.tabs);
      info.appendChild(strip);
    }

    info.appendChild(meta);

    item.appendChild(checkbox);
    item.appendChild(info);

    // Clicking anywhere on the row toggles the checkbox
    item.addEventListener("click", (e) => {
      if (e.target !== checkbox) {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event("change"));
      }
    });

    list.appendChild(item);
  });

  // Always reset selection state after a fresh render
  document.getElementById("manager-selected-count").textContent = "0 selected";
  document.getElementById("manager-toolbar").classList.add("hidden");
  document.getElementById("manager-select-all").checked = false;
  document.getElementById("manager-select-all").indeterminate = false;
}

// updateManagerSelection — Syncs the selected-count, toolbar visibility, and select-all state
function updateManagerSelection() {
  const checkboxes = [...document.querySelectorAll(".manager-item-checkbox")];
  const checkedCount = checkboxes.filter(cb => cb.checked).length;

  document.getElementById("manager-selected-count").textContent =
    `${checkedCount} selected`;

  const toolbar = document.getElementById("manager-toolbar");
  if (checkedCount === 0) {
    toolbar.classList.add("hidden");
  } else {
    toolbar.classList.remove("hidden");
  }

  // Update each item's .selected class
  checkboxes.forEach(cb => {
    cb.closest(".manager-item").classList.toggle("selected", cb.checked);
  });

  // Update select-all indeterminate / checked state
  const selectAll = document.getElementById("manager-select-all");
  if (checkedCount === 0) {
    selectAll.checked = false;
    selectAll.indeterminate = false;
  } else if (checkedCount === checkboxes.length) {
    selectAll.checked = true;
    selectAll.indeterminate = false;
  } else {
    selectAll.indeterminate = true;
    selectAll.checked = false;
  }
}

// getSelectedIds — Returns an array of workspace IDs whose checkboxes are currently checked
function getSelectedIds() {
  return [...document.querySelectorAll(".manager-item-checkbox:checked")]
    .map(cb => cb.id.replace("manager-check-", ""));
}

// showManager — Opens the manager panel and populates it with all workspaces
async function showManager() {
  try {
    const workspaces = await getWorkspaces();
    if (workspaces.length < 2) {
      showMessage("Nothing to manage yet.", "error");
      return;
    }
    document.getElementById("manager-panel").classList.remove("hidden");
    renderManagerList(workspaces);
  } catch (error) {
    showMessage("Failed to open manager: " + error.message, "error");
  }
}

// hideManager — Closes the manager panel and resets all selection state
function hideManager() {
  document.getElementById("manager-panel").classList.add("hidden");
  document.getElementById("manager-list").innerHTML = "";
  document.getElementById("manager-selected-count").textContent = "0 selected";
  document.getElementById("manager-toolbar").classList.add("hidden");
  document.getElementById("manager-select-all").checked = false;
  document.getElementById("manager-select-all").indeterminate = false;
}

// handleManagerDelete — Two-step inline delete for all selected workspaces
async function handleManagerDelete() {
  const selectedIds = getSelectedIds();
  if (selectedIds.length === 0) return;

  const btn = document.getElementById("manager-btn-delete");

  if (btn.dataset.armed === "true") {
    // Second click — confirmed, proceed with deletion
    btn.dataset.armed = "false";
    const n = selectedIds.length;

    try {
      for (const id of selectedIds) {
        await deleteWorkspace(id);
      }

      showMessage(`🗑 ${n} workspace${n !== 1 ? "s" : ""} deleted`);

      const remaining = await getWorkspaces();
      if (remaining.length === 0) {
        hideManager();
      } else {
        renderManagerList(remaining);
      }

      await loadWorkspaces();
    } catch (error) {
      showMessage("Failed to delete: " + error.message, "error");
    }

    btn.textContent = "🗑 Delete selected";
    return;
  }

  // First click — arm the button for 3 seconds
  btn.dataset.armed = "true";
  btn.textContent = `Sure? Delete ${selectedIds.length} workspace${selectedIds.length !== 1 ? "s" : ""}?`;

  setTimeout(() => {
    if (btn.dataset.armed === "true") {
      btn.dataset.armed = "false";
      btn.textContent = "🗑 Delete selected";
    }
  }, 3000);
}

// handleManagerHibernate — Hibernates all selected workspaces (idempotent)
async function handleManagerHibernate() {
  const selectedIds = getSelectedIds();
  if (selectedIds.length === 0) return;

  try {
    const workspaces = await getWorkspaces();
    let alreadyHibernatedCount = 0;
    let processedCount = 0;

    for (const id of selectedIds) {
      const workspace = workspaces.find(ws => ws.id === id);
      if (!workspace) continue;

      if (workspace.isHibernated) alreadyHibernatedCount++;

      try {
        await sendMessage("HIBERNATE_WORKSPACE", { tabs: workspace.tabs });
      } catch {
        // noMatchFound or no open tabs — still mark as hibernated below (idempotent)
      }
      await updateWorkspace(id, { isHibernated: true });
      processedCount++;
    }

    let msg = `💤 ${processedCount} workspace${processedCount !== 1 ? "s" : ""} hibernated`;
    if (alreadyHibernatedCount > 0) {
      msg += ` (${alreadyHibernatedCount} already hibernated)`;
    }
    showMessage(msg);

    const remaining = await getWorkspaces();
    renderManagerList(remaining);
    await loadWorkspaces();
  } catch (error) {
    showMessage("Failed to hibernate: " + error.message, "error");
  }
}

// handleManagerExport — Exports selected workspaces as JSON (Pro only)
async function handleManagerExport() {
  try {
    const settings = await getSettings();
    if (settings.plan !== "pro") {
      showUpgradeModal();
      return;
    }

    const selectedIds = getSelectedIds();
    if (selectedIds.length === 0) return;

    const workspaces = await getWorkspaces();
    const selected = workspaces.filter(ws => selectedIds.includes(ws.id));

    const exportData = {
      version: "1.0",
      exportedAt: new Date().toISOString(),
      workspaces: selected
    };

    const json = JSON.stringify(exportData, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10);

    const a = document.createElement("a");
    a.href = url;
    a.download = `tabflow-export-${today}.json`;
    a.click();
    URL.revokeObjectURL(url);

    const n = selected.length;
    showMessage(`📤 ${n} workspace${n !== 1 ? "s" : ""} exported`);
  } catch (error) {
    showMessage("Export failed: " + error.message, "error");
  }
}

// ── SETTINGS PANEL ───────────────────────────────────────────────────────────

// showSettings — Opens the settings panel and loads current values
function showSettings() {
  document.getElementById("settings-panel").classList.remove("hidden");
  loadSettingsPanel();
}

// hideSettings — Closes the settings panel
function hideSettings() {
  document.getElementById("settings-panel").classList.add("hidden");
}

// loadSettingsPanel — Populates all settings panel fields with current values
async function loadSettingsPanel() {
  try {
    const settings = await getSettings();
    const isPro = settings.plan === "pro";

    document.getElementById("settings-plan-name").textContent = isPro ? "Pro ⭐" : "Free ✨";
    document.getElementById("license-group").classList.toggle("hidden", isPro);
    document.getElementById("btn-deactivate-pro").classList.toggle("hidden", !isPro);
    document.getElementById("theme-toggle").checked = settings.theme !== "light";

    // Auto-save rows: show the active toggle for Pro, the locked row for Free
    const autosaveRow = document.getElementById("autosave-row");
    const autosaveLockedRow = document.getElementById("autosave-locked-row");
    if (isPro) {
      autosaveRow.classList.remove("hidden");
      autosaveLockedRow.classList.add("hidden");
      document.getElementById("autosave-toggle").checked = !!settings.autoSaveOnClose;
    } else {
      autosaveRow.classList.add("hidden");
      autosaveLockedRow.classList.remove("hidden");
    }

    await loadSyncStatus();
  } catch (error) {
    showMessage("Failed to load settings: " + error.message, "error");
  }
}

// loadSyncStatus — Fetches sync info and updates the sync status row in settings
async function loadSyncStatus() {
  try {
    const status = await checkSyncStatus();
    const row = document.getElementById("sync-status-row");

    if (!status.enabled) {
      row.classList.add("hidden");
      return;
    }

    row.classList.remove("hidden");

    const statusText = document.getElementById("sync-status-text");
    const lastSyncedEl = document.getElementById("sync-last-synced");

    statusText.textContent = status.workspaceCount > 0
      ? `Active — ${status.workspaceCount} workspace${status.workspaceCount !== 1 ? "s" : ""} synced`
      : "Not yet synced";

    lastSyncedEl.textContent = status.lastSynced
      ? `Last synced: ${formatDate(status.lastSynced)}`
      : "Last synced: Never";
  } catch {
    // Non-critical — sync row stays hidden
  }
}

// handleActivateLicense — Verifies the purchase email against the server and activates Pro
async function handleActivateLicense() {
  const input = document.getElementById("license-key-input");
  const btn = document.getElementById("btn-activate-license");
  const email = input.value.trim().toLowerCase();

  if (!email || !email.includes("@")) {
    showMessage("Please enter the email you used to purchase Pro.", "error");
    input.focus();
    return;
  }

  try {
    setLoading(btn, true, "Activating...");

    // Verify email + register this device against our server
    const installationId = await getInstallationId();
    const response = await fetch("https://mytabflow.com/api/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, installationId }),
    });
    if (!response.ok) throw new Error("Server error. Please try again in a moment.");

    const data = await response.json();
    if (!data.valid) {
      throw new Error(data.error || "Could not activate Pro. Please try again.");
    }

    await activatePro(email);
    input.value = "";
    showMessage("🎉 Pro activated! Welcome to TabFlow Pro!");
    await loadPlanUI();
    await loadSettingsPanel();
  } catch (error) {
    showMessage(error.message, "error");
  } finally {
    setLoading(btn, false);
  }
}

// handleDeactivatePro — Two-step confirmation before removing Pro access
function handleDeactivatePro() {
  const btn = document.getElementById("btn-deactivate-pro");

  if (btn.dataset.armed === "true") {
    performDeactivatePro();
    return;
  }

  btn.dataset.armed = "true";
  btn.textContent = "Sure? This will remove Pro access";

  setTimeout(() => {
    if (btn.dataset.armed === "true") {
      btn.dataset.armed = "false";
      btn.textContent = "Deactivate Pro";
    }
  }, 3000);
}

// performDeactivatePro — Executes Pro deactivation and clears sync data
async function performDeactivatePro() {
  try {
    await clearSync();
    await deactivatePro();
    showMessage("Pro deactivated. Sync data cleared.");
    await loadPlanUI();
    await loadSettingsPanel();
  } catch (error) {
    showMessage("Failed to deactivate: " + error.message, "error");
  }
}

// handleThemeToggle — Switches between dark and light theme and persists the choice
async function handleThemeToggle() {
  const isDark = document.getElementById("theme-toggle").checked;
  const theme = isDark ? "dark" : "light";
  document.body.dataset.theme = theme;
  try {
    await saveSettings({ theme });
  } catch (error) {
    showMessage("Failed to save theme: " + error.message, "error");
  }
}

// handleAutoSaveToggle — Saves the auto-save preference and confirms to the user
async function handleAutoSaveToggle() {
  const checked = document.getElementById("autosave-toggle").checked;
  try {
    await saveSettings({ autoSaveOnClose: checked });
    if (checked) {
      showMessage("✅ Auto-save enabled. TabFlow will save your tabs when you close Chrome.");
    } else {
      showMessage("Auto-save disabled.");
    }
  } catch (error) {
    showMessage("Failed to save setting: " + error.message, "error");
  }
}

// handleExport — Downloads all workspaces as a JSON backup file (Pro only)
async function handleExport() {
  try {
    const settings = await getSettings();
    if (settings.plan !== "pro") {
      showUpgradeModal();
      return;
    }

    const workspaces = await getWorkspaces();
    if (workspaces.length === 0) {
      showMessage("No workspaces to export.", "error");
      return;
    }

    const exportData = {
      version: "1.0",
      exportedAt: new Date().toISOString(),
      workspaces
    };

    const json = JSON.stringify(exportData, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10);

    const a = document.createElement("a");
    a.href = url;
    a.download = `tabflow-backup-${today}.json`;
    a.click();
    URL.revokeObjectURL(url);

    showMessage(`Exported ${workspaces.length} workspace${workspaces.length !== 1 ? "s" : ""}`);
  } catch (error) {
    showMessage("Export failed: " + error.message, "error");
  }
}

// handleImport — Triggers the file picker for importing a JSON backup (Pro only)
async function handleImport() {
  try {
    const settings = await getSettings();
    if (settings.plan !== "pro") {
      showUpgradeModal();
      return;
    }
    document.getElementById("import-file-input").click();
  } catch (error) {
    showMessage("Import failed: " + error.message, "error");
  }
}

// handleImportFile — Processes the selected backup file and saves each workspace
async function handleImportFile(event) {
  const file = event.target.files[0];
  if (!file) return;

  // Reset so the same file can be re-imported later if needed
  event.target.value = "";

  // Guard against absurdly large files before reading into memory (5 MB cap)
  const MAX_SIZE = 5 * 1024 * 1024;
  if (file.size > MAX_SIZE) {
    showMessage("Import file is too large (max 5 MB).", "error");
    return;
  }

  try {
    const text = await file.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      showMessage("Invalid backup file.", "error");
      return;
    }

    if (!parsed.workspaces || !Array.isArray(parsed.workspaces)) {
      showMessage("Invalid backup file: missing workspaces array.", "error");
      return;
    }

    let count = 0;
    for (const ws of parsed.workspaces) {
      // Validate workspace structure before saving — name must be a non-empty string, tabs must be an array
      if (typeof ws.name !== "string" || !ws.name.trim()) continue;
      if (!Array.isArray(ws.tabs)) continue;
      await saveWorkspace(ws.name, ws.tabs);
      count++;
    }

    showMessage(`Imported ${count} workspace${count !== 1 ? "s" : ""}`);
    await loadWorkspaces();
  } catch (error) {
    showMessage("Import failed: " + error.message, "error");
  }
}

// ── ONBOARDING ───────────────────────────────────────────────────────────────

// showOnboarding — Shows the multi-step onboarding flow and handles step navigation
function showOnboarding() {
  const screen = document.getElementById("onboarding-screen");
  screen.classList.remove("hidden");

  let step = 1;

  // updateStep — Transitions to the given step number, updating panels, dots, and buttons
  function updateStep(newStep) {
    document.querySelectorAll(".onboarding-step").forEach(el => {
      el.classList.toggle("active", parseInt(el.dataset.step, 10) === newStep);
    });
    document.querySelectorAll(".onboarding-dots .dot").forEach((dot, i) => {
      dot.classList.toggle("active", i + 1 === newStep);
    });
    document.getElementById("btn-onboard-back").classList.toggle("hidden", newStep === 1);
    document.getElementById("btn-onboard-next").textContent =
      newStep === 3 ? "Get Started ✨" : "Next →";
    step = newStep;
  }

  document.getElementById("btn-onboard-next").onclick = () => {
    if (step < 3) {
      updateStep(step + 1);
    } else {
      completeOnboarding();
    }
  };

  document.getElementById("btn-onboard-back").onclick = () => {
    if (step > 1) updateStep(step - 1);
  };

  updateStep(1);
}

// completeOnboarding — Saves onboarding completion flag and dismisses the screen
async function completeOnboarding() {
  try {
    await saveSettings({ onboardingDone: true });
  } catch (error) {
    // Non-critical — still dismiss the screen even if saving fails
  }
  document.getElementById("onboarding-screen").classList.add("hidden");
}

// ── UPGRADE MODAL ────────────────────────────────────────────────────────────

// showUpgradeModal — Shows the upgrade modal and wires up all its close and action handlers
function showUpgradeModal() {
  const modal = document.getElementById("upgrade-modal");
  modal.classList.remove("hidden");

  modal.querySelector(".modal-close").onclick = hideUpgradeModal;
  document.getElementById("btn-maybe-later").onclick = hideUpgradeModal;
  document.getElementById("btn-upgrade-now").onclick = () => {
    chrome.tabs.create({ url: "https://mytabflow.com/?checkout=yearly" });
  };
  modal.onclick = (e) => {
    if (e.target === modal) hideUpgradeModal();
  };
}

// hideUpgradeModal — Hides the upgrade modal overlay
function hideUpgradeModal() {
  document.getElementById("upgrade-modal").classList.add("hidden");
}

// ── PLAN UI ──────────────────────────────────────────────────────────────────

// loadPlanUI — Updates the plan badge, footer text, and applies the saved theme
async function loadPlanUI() {
  try {
    const settings = await getSettings();
    const badge = document.getElementById("plan-badge");
    const upgradeBtn = document.getElementById("btn-upgrade");
    const footerText = document.getElementById("footer-plan-text");

    if (settings.plan === "pro") {
      badge.textContent = "PRO";
      badge.className = "pro";
      upgradeBtn.classList.add("hidden");
      footerText.textContent = "TabFlow Pro ⭐";
    } else {
      badge.textContent = "FREE";
      badge.className = "free";
      upgradeBtn.classList.remove("hidden");
      footerText.textContent = "TabFlow Free";
    }

    // Apply saved theme preference
    document.body.dataset.theme = settings.theme === "light" ? "light" : "dark";
  } catch (error) {
    // Non-critical — silently fall back to showing free UI
  }
}

// ── INIT ─────────────────────────────────────────────────────────────────────

// init — Entry point; called once when the popup opens
async function init() {
  // Load all data in parallel for a fast startup
  await Promise.all([loadTabCount(), loadWorkspaces(), loadPlanUI()]);

  // If Pro, pull any workspaces synced from other devices
  try {
    const settings = await getSettings();
    if (settings.plan === "pro") {
      const syncResult = await loadFromSync();
      if (syncResult.imported > 0) {
        const n = syncResult.imported;
        showMessage(`☁️ ${n} workspace${n !== 1 ? "s" : ""} synced from another device!`);
        await loadWorkspaces();
      }
    }
  } catch {
    // Non-critical — continue with local data
  }

  // Live tab count: refresh every 2 seconds while the popup is open
  const tabCountInterval = setInterval(loadTabCount, 2000);
  window.addEventListener("beforeunload", () => clearInterval(tabCountInterval));

  // Save flow
  document.getElementById("btn-save").addEventListener("click", handleSaveClick);
  document.getElementById("btn-confirm-save").addEventListener("click", handleConfirmSave);
  document.getElementById("btn-cancel-save").addEventListener("click", handleCancelSave);
  document.getElementById("btn-confirm-update").addEventListener("click", handleConfirmUpdate);
  document.getElementById("workspace-name-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleConfirmSave();
    if (e.key === "Escape") handleCancelSave();
  });

  // Edge case: when a workspace is selected in the dropdown, disable the name input
  document.getElementById("workspace-select").addEventListener("change", () => {
    const select = document.getElementById("workspace-select");
    const nameInput = document.getElementById("workspace-name-input");
    if (select.value) {
      nameInput.disabled = true;
      nameInput.placeholder = "Selecting a workspace above will update it, ignoring the name field.";
    } else {
      nameInput.disabled = false;
      nameInput.placeholder = "Workspace name...";
    }
  });

  // Single-tab confirmation buttons
  document.getElementById("btn-single-tab-yes").addEventListener("click", async () => {
    hideSingleTabConfirm();
    if (pendingTabsResponse && pendingWorkspaceName) {
      await executeSave(pendingWorkspaceName, pendingTabsResponse);
    }
  });
  document.getElementById("btn-single-tab-no").addEventListener("click", () => {
    hideSingleTabConfirm();
    resetSaveUI();
  });

  // Upgrade modal
  document.getElementById("btn-upgrade").addEventListener("click", showUpgradeModal);

  // Workspace manager
  document.getElementById("btn-manage").addEventListener("click", showManager);
  document.getElementById("manager-close").addEventListener("click", hideManager);
  document.getElementById("manager-select-all").addEventListener("change", function () {
    const checkboxes = document.querySelectorAll(".manager-item-checkbox");
    checkboxes.forEach(cb => { cb.checked = this.checked; });
    updateManagerSelection();
  });
  document.getElementById("manager-btn-delete").addEventListener("click", handleManagerDelete);
  document.getElementById("manager-btn-hibernate").addEventListener("click", handleManagerHibernate);
  document.getElementById("manager-btn-export").addEventListener("click", handleManagerExport);

  // Settings panel
  document.getElementById("btn-settings").addEventListener("click", showSettings);
  document.querySelector(".settings-close").addEventListener("click", hideSettings);
  document.getElementById("btn-activate-license").addEventListener("click", handleActivateLicense);
  document.getElementById("btn-deactivate-pro").addEventListener("click", handleDeactivatePro);
  document.getElementById("theme-toggle").addEventListener("change", handleThemeToggle);
  document.getElementById("btn-export").addEventListener("click", handleExport);
  document.getElementById("btn-import").addEventListener("click", handleImport);
  document.getElementById("import-file-input").addEventListener("change", handleImportFile);
  document.getElementById("autosave-toggle").addEventListener("change", handleAutoSaveToggle);
  document.getElementById("autosave-locked-row").addEventListener("click", showUpgradeModal);

  // Allow pressing Enter in the license input to activate
  document.getElementById("license-key-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleActivateLicense();
  });

  // Show onboarding on first launch if not yet completed
  const settings = await getSettings();
  if (!settings.onboardingDone) {
    showOnboarding();
  }
}

document.addEventListener("DOMContentLoaded", init);
