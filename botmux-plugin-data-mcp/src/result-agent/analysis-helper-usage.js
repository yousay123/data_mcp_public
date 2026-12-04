import { fstatSync, readSync } from 'node:fs';

export const HELPER_FUNCTIONS = ['summarize', 'chart', 'render_reply', 'check'];
export const HELPER_SKIP_REASONS = ['unsupported_input', 'missing_measure', 'non_numeric', 'all_null',
  'missing_date', 'invalid_date', 'invalid_group', 'group_limit', 'zero_total', 'zero_baseline',
  'date_gap', 'backend_unavailable', 'unsupported_chart', 'output_error'];
export const HELPER_CUSTOM_CATEGORIES = ['change', 'comparison', 'distribution', 'ranking', 'funnel', 'forecast', 'other'];
const MAX_BYTES = 64 * 1024;
const MAX_COUNT = 10_000;

/** Double-filter at the persistent audit boundary too. These counters are
 * observations/self-reports, never authorization, completeness or speed proof. */
export function safeAnalysisHelperUsage(value) {
  const counts = (key, allowed) => Object.fromEntries(allowed.flatMap(name => {
    const count = value?.[key]?.[name];
    return Number.isSafeInteger(count) && count >= 0 && count <= MAX_COUNT ? [[name, count]] : [];
  }));
  return {
    status: ['available', 'partial', 'unavailable'].includes(value?.status) ? value.status : 'unavailable',
    functions: counts('functions', HELPER_FUNCTIONS),
    skipped: counts('skipped', HELPER_SKIP_REASONS),
    customSelfReported: counts('customSelfReported', HELPER_CUSTOM_CATEGORIES),
  };
}

/** The descriptor is opened by the host BEFORE sandbox execution. No pathname
 * supplied or changed by the model is followed, even if it replaces the log. */
export function readAnalysisHelperUsage(fd) {
  if (fd === undefined) return safeAnalysisHelperUsage();
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return safeAnalysisHelperUsage();
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_BYTES));
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const value = { status: stat.size > MAX_BYTES || stat.nlink !== 1 ? 'partial' : 'available',
      functions: {}, skipped: {}, customSelfReported: {} };
    for (const line of buffer.subarray(0, length).toString('utf8').split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { value.status = 'partial'; continue; }
      for (const [key, target, allowed] of [['use', 'functions', HELPER_FUNCTIONS],
        ['skip', 'skipped', HELPER_SKIP_REASONS], ['custom', 'customSelfReported', HELPER_CUSTOM_CATEGORIES]]) {
        if (typeof event?.[key] !== 'string' || !allowed.includes(event[key])) continue;
        value[target][event[key]] = Math.min(MAX_COUNT, (value[target][event[key]] ?? 0) + 1);
      }
    }
    return safeAnalysisHelperUsage(value);
  } catch { return safeAnalysisHelperUsage(); }
}
