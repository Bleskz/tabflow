/*
  background.js — Manifest V3 service worker for TabFlow.
  This script runs in the background (not tied to the popup window).
  It handles events that happen outside the popup: extension install/update,
  scheduled alarms (e.g. auto-hibernate), and messages sent from popup.js.
  Note: as a service worker it can be stopped and restarted by Chrome at any time,
  so it must never store state in memory — always read from chrome.storage.
*/

// URL prefixes that cannot be reopened programmatically by extensions
const BLOCKED_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "about:",
  "edge://",
];

// windowTabsCache — In-memory tab list per window; fastest source during normal operation
// If the service worker is killed and restarted this map is empty, so onRemoved falls back
// to the persistent chrome.storage.local snapshots written by updateWindowCache
const windowTabsCache = new Map();

// snapshotTimers — One debounce timer per window; collapses rapid tab events into one storage write
const snapshotTimers = new Map();

// isBlockedUrl — Returns true if the URL cannot be reopened by the extension
function isBlockedUrl(url) {
  if (!url) return true;
  return BLOCKED_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

// persistWindowSnapshot — Writes a window's tab list to storage so it survives service worker restarts
async function persistWindowSnapshot(windowId, tabs) {
  try {
    const key = `_win_snap_${windowId}`;
    if (!tabs || tabs.length === 0) {
      await chrome.storage.local.remove(key);
    } else {
      await chrome.storage.local.set({ [key]: tabs });
    }
  } catch {
    // Non-critical — the in-memory cache is still the primary source during normal operation
  }
}

// updateWindowCache — Refreshes a window's tab list in memory and schedules a debounced storage write
async function updateWindowCache(windowId) {
  try {
    const win = await chrome.windows.get(windowId, { populate: true });
    const allTabs = win.tabs || [];
    const filtered = allTabs
      .filter((tab) => !isBlockedUrl(tab.url))
      .map((tab) => ({
        url: tab.url,
        title: tab.title || tab.url,
        favicon: tab.favIconUrl || "",
      }));

    // Update in-memory cache immediately — used by onRemoved if the debounce hasn't fired yet
    windowTabsCache.set(windowId, filtered);

    // Debounce storage writes: if tabs change rapidly, only write once after 500ms of calm
    clearTimeout(snapshotTimers.get(windowId));
    snapshotTimers.set(windowId, setTimeout(async () => {
      snapshotTimers.delete(windowId);
      await persistWindowSnapshot(windowId, filtered);
    }, 500));
  } catch {
    // Window may have already been removed — silently ignore
  }
}

// isValidHttpUrl — Returns true only for http:// and https:// URLs
function isValidHttpUrl(url) {
  return typeof url === "string" &&
    (url.startsWith("http://") || url.startsWith("https://"));
}

// getCurrentTabs — Gets all saveable tabs in the current window, reporting how many were filtered
async function getCurrentTabs() {
  try {
    const window = await chrome.windows.getCurrent({ populate: true });
    const allTabs = window.tabs || [];
    const totalCount = allTabs.length;

    const filtered = allTabs
      .filter((tab) => !isBlockedUrl(tab.url))
      .map((tab) => ({
        url: tab.url,
        title: tab.title || tab.url,
        favicon: tab.favIconUrl || "",
      }));

    const filteredCount = totalCount - filtered.length;
    return { tabs: filtered, filteredCount, totalCount };
  } catch (error) {
    throw new Error("Failed to get current tabs: " + error.message);
  }
}

// restoreWorkspace — Opens workspace tabs in a new window, skipping any non-http/https URLs
async function restoreWorkspace(tabs) {
  try {
    if (!tabs || tabs.length === 0) {
      throw new Error("This workspace has no tabs to restore.");
    }

    const validUrls = tabs
      .map((tab) => tab.url)
      .filter((url) => isValidHttpUrl(url));

    const skippedCount = tabs.length - validUrls.length;

    if (validUrls.length === 0) {
      throw new Error("This workspace has no tabs to restore.");
    }

    const newWindow = await chrome.windows.create({ url: validUrls });
    return { window: newWindow, skippedCount };
  } catch (error) {
    throw new Error("Failed to restore workspace: " + error.message);
  }
}

// hibernateWorkspace — Closes open tabs that match the saved workspace URLs
async function hibernateWorkspace(tabs) {
  try {
    const savedUrls = new Set(tabs.map((tab) => tab.url).filter(Boolean));

    const currentWindow = await chrome.windows.getCurrent({ populate: true });
    const allCurrentTabs = currentWindow.tabs || [];

    const tabsToClose = allCurrentTabs.filter((tab) => savedUrls.has(tab.url));

    // Report when no matching tabs are open (workspace already hibernated)
    if (tabsToClose.length === 0) {
      return { closedCount: 0, noMatchFound: true };
    }

    // Never close the very last tab — Chrome requires at least one tab to remain open
    const wouldLeaveWindowEmpty = tabsToClose.length >= allCurrentTabs.length;
    let tabsActuallyClosed = tabsToClose;
    if (wouldLeaveWindowEmpty) {
      tabsActuallyClosed = tabsToClose.slice(0, tabsToClose.length - 1);
    }

    if (tabsActuallyClosed.length > 0) {
      const tabIds = tabsActuallyClosed.map((tab) => tab.id);
      await chrome.tabs.remove(tabIds);
    }

    return { closedCount: tabsActuallyClosed.length, noMatchFound: false };
  } catch (error) {
    throw new Error("Failed to hibernate workspace: " + error.message);
  }
}

// getTabCount — Returns the number of open tabs in the current window
async function getTabCount() {
  try {
    const window = await chrome.windows.getCurrent({ populate: true });
    return (window.tabs || []).length;
  } catch (error) {
    throw new Error("Failed to get tab count: " + error.message);
  }
}

// initDefaultSettings — Sets default settings on first install if not already present
async function initDefaultSettings() {
  try {
    const result = await chrome.storage.local.get("settings");
    if (!result.settings) {
      await chrome.storage.local.set({
        settings: {
          plan: "free",
          licenseKey: null,
          theme: "dark",
          onboardingDone: false,
        },
      });
    }
  } catch (error) {
    console.error("TabFlow: failed to initialize default settings:", error.message);
  }
}

// recoverOrphanedSnapshots — On startup, converts storage snapshots from closed windows into Recovery workspaces
// This handles the case where Chrome shut down before onRemoved could finish writing the workspace
async function recoverOrphanedSnapshots() {
  try {
    const data = await chrome.storage.local.get("settings");
    const settings = data.settings || {};
    if (settings.plan !== "pro" || !settings.autoSaveOnClose) return;

    // Find all window snapshot keys in storage
    const allData = await chrome.storage.local.get(null);
    const snapKeys = Object.keys(allData).filter((k) => k.startsWith("_win_snap_"));
    if (snapKeys.length === 0) return;

    // Compare against currently open windows
    const openWindows = await chrome.windows.getAll();
    const openWindowIds = new Set(openWindows.map((w) => w.id));

    // Orphaned = snapshot exists in storage but the window is no longer open
    const orphaned = snapKeys.filter((key) => {
      const windowId = parseInt(key.replace("_win_snap_", ""), 10);
      return !openWindowIds.has(windowId);
    });

    if (orphaned.length === 0) return;

    const workspacesData = await chrome.storage.local.get("workspaces");
    let workspaces = workspacesData.workspaces || [];

    for (const key of orphaned) {
      const tabs = allData[key];
      if (!tabs || tabs.length === 0) continue;

      const now = new Date();
      const name =
        "Recovery — " +
        now.toLocaleDateString("en-US", {
          weekday: "short",
          month: "short",
          day: "numeric",
        }) +
        " at " +
        now.toLocaleTimeString("en-US", {
          hour: "numeric",
          minute: "2-digit",
        });

      workspaces.push({
        // Append a random suffix so simultaneous recoveries don't collide
        id: "ws_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        name,
        tabs,
        createdAt: now.toISOString(),
        tabCount: tabs.length,
        isHibernated: true,
        isRecovery: true,
      });
    }

    // Prune to max 10 recovery workspaces
    const allRecovery = workspaces.filter((ws) => ws.isRecovery);
    if (allRecovery.length > 10) {
      const toRemove = new Set(
        allRecovery
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
          .slice(0, allRecovery.length - 10)
          .map((ws) => ws.id)
      );
      workspaces = workspaces.filter((ws) => !toRemove.has(ws.id));
    }

    await chrome.storage.local.set({ workspaces });
    await chrome.storage.local.remove(orphaned);
  } catch (error) {
    console.error("TabFlow: orphan snapshot recovery failed:", error);
  }
}

// Keep windowTabsCache up to date as tabs change in each window

// When a tab finishes loading, refresh that window's cached tab list
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete") {
    updateWindowCache(tab.windowId);
  }
});

// When a tab is removed but the window is staying open, refresh the cache
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  if (!removeInfo.isWindowClosing) {
    updateWindowCache(removeInfo.windowId);
  }
});

// When a new tab opens, add it to that window's cache
chrome.tabs.onCreated.addListener((tab) => {
  updateWindowCache(tab.windowId);
});

// When a tab is reordered, keep the cache current
chrome.tabs.onMoved.addListener((tabId, moveInfo) => {
  updateWindowCache(moveInfo.windowId);
});

// onWindowRemoved — Auto-saves a recovery workspace when a Chrome window is closed (Pro only)
// Strategy: prefer the in-memory cache (most up-to-date) then fall back to the storage snapshot
// (written continuously while the window was open). If Chrome closes so fast that onRemoved
// itself doesn't complete, recoverOrphanedSnapshots() will finish the job on the next startup.
chrome.windows.onRemoved.addListener(async (windowId) => {
  try {
    // Cancel any pending debounced storage write — the window is gone, no need to write
    clearTimeout(snapshotTimers.get(windowId));
    snapshotTimers.delete(windowId);

    // In-memory cache has the most current tabs (updated synchronously on every tab event)
    let cachedTabs = windowTabsCache.get(windowId);

    // If the service worker was restarted since the window opened, fall back to storage snapshot
    if (!cachedTabs) {
      const snapData = await chrome.storage.local.get(`_win_snap_${windowId}`);
      cachedTabs = snapData[`_win_snap_${windowId}`] || null;
    }

    // Clean up both sources
    windowTabsCache.delete(windowId);
    chrome.storage.local.remove(`_win_snap_${windowId}`); // fire-and-forget

    // Nothing to save if no valid tabs were captured
    if (!cachedTabs || cachedTabs.length === 0) return;

    // Read settings directly (storage.js is not importable from a service worker)
    const data = await chrome.storage.local.get("settings");
    const settings = data.settings || {};

    // Feature is Pro-only
    if (settings.plan !== "pro") return;

    // User must have opted in
    if (!settings.autoSaveOnClose) return;

    const now = new Date();
    const name =
      "Recovery — " +
      now.toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
      }) +
      " at " +
      now.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
      });

    const workspacesData = await chrome.storage.local.get("workspaces");
    let workspaces = workspacesData.workspaces || [];

    // Cleanup: keep only the 9 most recent recovery workspaces so the new one stays within 10 total
    const recoveryWorkspaces = workspaces.filter((ws) => ws.isRecovery);
    if (recoveryWorkspaces.length >= 10) {
      const oldest = recoveryWorkspaces
        .slice()
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
        .slice(0, recoveryWorkspaces.length - 9);
      const idsToRemove = new Set(oldest.map((ws) => ws.id));
      workspaces = workspaces.filter((ws) => !idsToRemove.has(ws.id));
    }

    const newWorkspace = {
      // Append a random suffix so simultaneous window closes don't collide
      id: "ws_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      name,
      tabs: cachedTabs,
      createdAt: now.toISOString(),
      tabCount: cachedTabs.length,
      isHibernated: true,
      isRecovery: true,
    };

    workspaces.push(newWorkspace);
    await chrome.storage.local.set({ workspaces });
  } catch (error) {
    console.error("TabFlow: auto-save on close failed:", error);
  }
});

// onInstalled — Runs once when the extension is first installed or updated
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install" || details.reason === "update") {
    await initDefaultSettings();
  }
});

// Run on every service worker startup to rescue tabs from any previous unexpected close
recoverOrphanedSnapshots();

// onMessage — Handles messages sent from popup.js via chrome.runtime.sendMessage
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Wrap async handler so we can use async/await and still return true synchronously
  (async () => {
    try {
      switch (message.action) {
        case "GET_CURRENT_TABS": {
          const result = await getCurrentTabs();
          // Single-tab warning: prompt user before saving only one tab
          const requiresConfirmation = result.totalCount === 1;
          sendResponse({
            success: true,
            tabs: result.tabs,
            filteredCount: result.filteredCount,
            requiresConfirmation,
          });
          break;
        }
        case "RESTORE_WORKSPACE": {
          const result = await restoreWorkspace(message.tabs);
          sendResponse({ success: true, skippedCount: result.skippedCount });
          break;
        }
        case "HIBERNATE_WORKSPACE": {
          const result = await hibernateWorkspace(message.tabs);
          sendResponse({
            success: true,
            closedCount: result.closedCount,
            noMatchFound: result.noMatchFound,
          });
          break;
        }
        case "GET_TAB_COUNT": {
          const count = await getTabCount();
          sendResponse({ success: true, count });
          break;
        }
        case "OPEN_TAB": {
          if (!isValidHttpUrl(message.url)) {
            sendResponse({ success: false, error: "Invalid URL" });
            break;
          }
          await chrome.tabs.create({ url: message.url });
          sendResponse({ success: true });
          break;
        }
        default:
          sendResponse({ success: false, error: "Unknown action: " + message.action });
      }
    } catch (error) {
      sendResponse({ success: false, error: error.message });
    }
  })();

  // Return true to keep the message channel open for async sendResponse
  return true;
});
