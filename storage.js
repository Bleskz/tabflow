/*
  storage.js — Storage module for TabFlow.
  All reads and writes to chrome.storage.local go through this file.
  popup.js and background.js never access chrome.storage directly —
  they always call these functions instead.
  Note: Pro users also have data written to chrome.storage.sync for
  cross-device sync. Free users only use chrome.storage.local.
*/

// Default settings applied to new installs
const DEFAULT_SETTINGS = {
  plan: "free",
  licenseKey: null,
  theme: "dark",
  onboardingDone: false,
  autoSaveOnClose: false
};

// generateId — Returns a unique workspace ID using timestamp + random suffix to avoid collisions
function generateId() {
  return "ws_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
}

// generateInstallationId — Returns a UUID v4 string to uniquely identify this browser installation
function generateInstallationId() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// getInstallationId — Returns the persistent installation ID, creating one if it doesn't exist yet
async function getInstallationId() {
  return new Promise((resolve) => {
    chrome.storage.local.get("installationId", (result) => {
      if (result.installationId) {
        resolve(result.installationId);
      } else {
        const id = generateInstallationId();
        chrome.storage.local.set({ installationId: id }, () => resolve(id));
      }
    });
  });
}

// isValidUrl — Returns true only for http:// and https:// URLs
function isValidUrl(url) {
  return typeof url === "string" &&
    (url.startsWith("http://") || url.startsWith("https://"));
}

// checkStorageUsage — Returns current chrome.storage.local usage statistics
async function checkStorageUsage() {
  try {
    const usedBytes = await chrome.storage.local.getBytesInUse(null);
    const totalBytes = 5242880; // 5MB chrome.storage.local limit
    const percentUsed = (usedBytes / totalBytes) * 100;
    return {
      usedBytes,
      totalBytes,
      percentUsed,
      isNearLimit: percentUsed > 80
    };
  } catch (error) {
    throw new Error("Failed to check storage usage: " + error.message);
  }
}

// syncWorkspaces — Writes all local workspaces to chrome.storage.sync and removes orphaned keys (Pro only)
async function syncWorkspaces() {
  try {
    const settings = await getSettings();
    if (settings.plan !== "pro") return { success: false, reason: "not_pro" };

    const workspaces = await getWorkspaces();

    // Build the desired sync state: one key per workspace to stay under 8KB per-item limit
    const desiredKeys = new Set(workspaces.map(ws => `ws_${ws.id}`));
    const syncData = {};
    for (const ws of workspaces) {
      syncData[`ws_${ws.id}`] = ws;
    }

    // Remove orphaned keys in sync that no longer exist locally
    const existingSync = await chrome.storage.sync.get(null);
    const orphanedKeys = Object.keys(existingSync).filter(
      key => key.startsWith("ws_ws_") && !desiredKeys.has(key)
    );
    if (orphanedKeys.length > 0) {
      await chrome.storage.sync.remove(orphanedKeys);
    }

    try {
      if (Object.keys(syncData).length > 0) {
        await chrome.storage.sync.set(syncData);
      }
    } catch (quotaError) {
      if (quotaError.message && quotaError.message.toLowerCase().includes("quota")) {
        return { success: false, reason: "quota_exceeded" };
      }
      throw quotaError;
    }

    // Store the last synced timestamp locally for status display
    await chrome.storage.local.set({ lastSynced: new Date().toISOString() });

    return { success: true, syncedCount: workspaces.length };
  } catch (error) {
    throw new Error("Failed to sync workspaces: " + error.message);
  }
}

// loadFromSync — Imports workspaces from chrome.storage.sync that don't exist or are newer locally
async function loadFromSync() {
  try {
    const settings = await getSettings();
    if (settings.plan !== "pro") return { imported: 0 };

    const syncAll = await chrome.storage.sync.get(null);
    // Use "ws_ws_" prefix to match exactly the keys written by syncWorkspaces()
    const syncKeys = Object.keys(syncAll).filter(key => key.startsWith("ws_ws_"));

    if (syncKeys.length === 0) return { imported: 0 };

    const localWorkspaces = await getWorkspaces();
    const localMap = new Map(localWorkspaces.map(ws => [ws.id, ws]));

    let importedNew = 0;
    let importedUpdated = 0;
    const toAdd = [];

    for (const key of syncKeys) {
      const syncWs = syncAll[key];
      if (!syncWs || !syncWs.id || !syncWs.tabs) continue;

      const localWs = localMap.get(syncWs.id);

      if (!localWs) {
        // Workspace only exists in sync — import it locally
        toAdd.push(syncWs);
        importedNew++;
      } else {
        // Both exist — compare updatedAt first, then fall back to createdAt
        const syncTime = new Date(syncWs.updatedAt || syncWs.createdAt).getTime();
        const localTime = new Date(localWs.updatedAt || localWs.createdAt).getTime();
        if (syncTime > localTime) {
          const idx = localWorkspaces.findIndex(ws => ws.id === syncWs.id);
          localWorkspaces[idx] = syncWs;
          importedUpdated++;
        }
      }
    }

    const imported = importedNew + importedUpdated;
    if (imported > 0) {
      const allWorkspaces = [...localWorkspaces, ...toAdd];
      await chrome.storage.local.set({ workspaces: allWorkspaces });
    }

    return { imported };
  } catch (error) {
    throw new Error("Failed to load from sync: " + error.message);
  }
}

// clearSync — Removes all TabFlow workspace data from chrome.storage.sync
async function clearSync() {
  try {
    const syncAll = await chrome.storage.sync.get(null);
    const tabflowKeys = Object.keys(syncAll).filter(key => key.startsWith("ws_ws_"));
    if (tabflowKeys.length > 0) {
      await chrome.storage.sync.remove(tabflowKeys);
    }
    return true;
  } catch (error) {
    throw new Error("Failed to clear sync: " + error.message);
  }
}

// checkSyncStatus — Returns chrome.storage.sync usage stats and last sync timestamp
async function checkSyncStatus() {
  try {
    const settings = await getSettings();
    const enabled = settings.plan === "pro";

    if (!enabled) {
      return {
        enabled: false,
        workspaceCount: 0,
        bytesUsed: 0,
        bytesTotal: 102400,
        percentUsed: 0,
        lastSynced: null
      };
    }

    const [syncAll, bytesUsed, localData] = await Promise.all([
      chrome.storage.sync.get(null),
      chrome.storage.sync.getBytesInUse(null),
      chrome.storage.local.get("lastSynced")
    ]);

    const syncKeys = Object.keys(syncAll).filter(key => key.startsWith("ws_ws_"));
    const bytesTotal = 102400; // 100KB chrome.storage.sync quota

    return {
      enabled: true,
      workspaceCount: syncKeys.length,
      bytesUsed,
      bytesTotal,
      percentUsed: (bytesUsed / bytesTotal) * 100,
      lastSynced: localData.lastSynced || null
    };
  } catch (error) {
    throw new Error("Failed to check sync status: " + error.message);
  }
}

// getWorkspaces — Returns all saved workspaces, or [] for empty/read-failure; throws for corrupt data
async function getWorkspaces() {
  let data;
  try {
    const result = await chrome.storage.local.get("workspaces");
    data = result.workspaces;
  } catch (error) {
    console.error("TabFlow: storage read failed:", error.message);
    return [];
  }

  if (!data) return [];

  if (!Array.isArray(data)) {
    throw new Error("Workspace data is corrupted. Please reload.");
  }

  return data;
}

// saveWorkspace — Creates a new workspace from a name and tab array; auto-renames duplicates
async function saveWorkspace(name, tabs) {
  try {
    if (!name || name.trim() === "") {
      throw new Error("Workspace name cannot be empty.");
    }

    // Filter to only valid http/https URLs before saving
    const validTabs = (tabs || []).filter(tab => isValidUrl(tab.url));
    if (validTabs.length === 0) {
      throw new Error("No valid tabs to save.");
    }

    const workspaces = await getWorkspaces();

    // Auto-rename if a workspace with the same name already exists
    const originalName = name.trim();
    let finalName = originalName;
    let wasRenamed = false;
    const existingNames = new Set(workspaces.map(ws => ws.name));
    if (existingNames.has(finalName)) {
      let counter = 2;
      while (existingNames.has(`${originalName} (${counter})`)) {
        counter++;
      }
      finalName = `${originalName} (${counter})`;
      wasRenamed = true;
    }

    const newWorkspace = {
      id: generateId(),
      name: finalName,
      tabs: validTabs.map(tab => ({
        url: tab.url,
        title: tab.title,
        favicon: tab.favicon
      })),
      createdAt: new Date().toISOString(),
      tabCount: validTabs.length,
      isHibernated: false
    };

    workspaces.push(newWorkspace);
    await chrome.storage.local.set({ workspaces });

    // If Pro, sync the updated workspace list to chrome.storage.sync
    const settings = await getSettings();
    if (settings.plan === "pro") {
      await syncWorkspaces();
    }

    // Warn caller if storage is near the 5MB limit
    const usage = await checkStorageUsage();
    const storageWarning = usage.isNearLimit
      ? `Storage is ${Math.round(usage.percentUsed)}% full.`
      : null;

    return { workspace: newWorkspace, wasRenamed, originalName, storageWarning };
  } catch (error) {
    throw new Error(error.message);
  }
}

// deleteWorkspace — Removes a workspace by ID; returns false if the ID is not found
async function deleteWorkspace(id) {
  try {
    const workspaces = await getWorkspaces();
    const index = workspaces.findIndex(ws => ws.id === id);
    if (index === -1) return false;

    workspaces.splice(index, 1);
    await chrome.storage.local.set({ workspaces });

    // If Pro, also remove the workspace key from chrome.storage.sync
    const settings = await getSettings();
    if (settings.plan === "pro") {
      try {
        await chrome.storage.sync.remove(`ws_${id}`);
      } catch {
        // Non-critical — local delete already succeeded
      }
    }

    return true;
  } catch (error) {
    throw new Error("Failed to delete workspace: " + error.message);
  }
}

// updateWorkspace — Partially updates an existing workspace's allowed fields
async function updateWorkspace(id, data) {
  try {
    const workspaces = await getWorkspaces();
    const index = workspaces.findIndex(ws => ws.id === id);
    if (index === -1) return null;

    const allowedFields = ["name", "isHibernated", "tabs", "tabCount", "updatedAt"];
    allowedFields.forEach(field => {
      if (data[field] !== undefined) {
        workspaces[index][field] = data[field];
      }
    });

    await chrome.storage.local.set({ workspaces });

    // If Pro, sync the updated workspace list to chrome.storage.sync
    const settings = await getSettings();
    if (settings.plan === "pro") {
      await syncWorkspaces();
    }

    return workspaces[index];
  } catch (error) {
    throw new Error("Failed to update workspace: " + error.message);
  }
}

// getSettings — Returns the settings object merged with defaults so fields added in newer versions are always present
async function getSettings() {
  try {
    const result = await chrome.storage.local.get("settings");
    if (!result.settings) {
      await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
      return { ...DEFAULT_SETTINGS };
    }
    // Merge with defaults so any field added in a newer version is never undefined
    return Object.assign({}, DEFAULT_SETTINGS, result.settings);
  } catch (error) {
    throw new Error("Failed to load settings: " + error.message);
  }
}

// saveSettings — Merges the provided partial settings with existing settings and saves them
async function saveSettings(settings) {
  try {
    const current = await getSettings();
    const updated = Object.assign({}, current, settings);
    await chrome.storage.local.set({ settings: updated });
    return updated;
  } catch (error) {
    throw new Error("Failed to save settings: " + error.message);
  }
}

// checkPlan — Returns the user's current plan ("free" or "pro")
async function checkPlan() {
  try {
    const settings = await getSettings();
    return settings.plan;
  } catch (error) {
    throw new Error("Failed to check plan: " + error.message);
  }
}

// activatePro — Saves the verified purchase email and upgrades the user to Pro
async function activatePro(email) {
  try {
    await saveSettings({ plan: "pro", licenseKey: email });
    return true;
  } catch (error) {
    throw new Error("Failed to activate Pro: " + error.message);
  }
}

// deactivatePro — Resets the user's plan to free and clears the stored license key
async function deactivatePro() {
  try {
    await saveSettings({ plan: "free", licenseKey: null });
    return true;
  } catch (error) {
    throw new Error("Failed to deactivate Pro: " + error.message);
  }
}
