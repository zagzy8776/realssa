/**
 * Logs user interaction with a specific news category to build a local recommendation profile.
 * Categories with higher interaction weights are automatically promoted in the feed.
 */
import { apiUrl } from './api-base';

export async function logCategoryPreference(category: string, weight = 1) {
  if (!category) return;
  try {
    const prefs = JSON.parse(localStorage.getItem('realssa_preferences') || '{}');
    const counts = prefs.counts || {};
    const now = Date.now();
    const ageDays = Math.max(0, (now - (prefs.updatedAt || now)) / 86400000);
    for (const key of Object.keys(counts)) {
      counts[key] = Number.isFinite(counts[key]) ? Math.min(100, counts[key] * Math.pow(0.5, ageDays / 14)) : 0;
    }
    
    // Increment the category score by weight
    counts[category] = (counts[category] || 0) + weight;
    
    // Find the category with the highest interaction score
    let topCategory = prefs.topCategory || category;
    let maxCount = counts[topCategory] || 0;
    for (const cat in counts) {
      if (counts[cat] > maxCount) {
        maxCount = counts[cat];
        topCategory = cat;
      }
    }
    
    localStorage.setItem('realssa_preferences', JSON.stringify({
      ...prefs,
      counts,
      topCategory,
      updatedAt: now
    }));

    // Trigger background sync to Neon DB
    const deviceId = localStorage.getItem('realssa_device_uuid');
    if (deviceId) {
      fetch(apiUrl('/api/profile/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, counts })
      }).catch(() => {});
    }
  } catch (e) {
    console.error('Failed to log category preference:', e);
  }
}

/**
 * Returns the user's currently preferred categories sorted by interaction count.
 */
/**
 * Per-module click/scroll instrumentation for the homepage. Fire-and-forget
 * beacon to the existing behaviour endpoint; never blocks navigation.
 */
export function trackModuleEvent(module: string, action: "click" | "view" | "scroll", meta: Record<string, unknown> = {}) {
  const payload = { type: "module_event", module, action, ts: Date.now(), ...meta };
  try {
    const deviceId = localStorage.getItem("realssa_device_uuid") || "";
    if (navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify({ deviceId, ...payload })], { type: "application/json" });
      navigator.sendBeacon(apiUrl("/api/behavior/report"), blob);
    } else {
      fetch(apiUrl("/api/behavior/report"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId, ...payload }),
        keepalive: true,
      }).catch(() => {});
    }
  } catch { /* instrumentation must never break the page */ }
}

export function getPreferredCategories(): string[] {
  try {
    const prefs = JSON.parse(localStorage.getItem('realssa_preferences') || '{}');
    const counts = prefs.counts || {};
    const now = Date.now();
    const ageDays = Math.max(0, (now - (prefs.updatedAt || now)) / 86400000);
    for (const key of Object.keys(counts)) {
      counts[key] = Number.isFinite(counts[key]) ? Math.min(100, counts[key] * Math.pow(0.5, ageDays / 14)) : 0;
    }
    return Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  } catch {
    return [];
  }
}
