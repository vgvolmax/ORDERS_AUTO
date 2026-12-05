import { normalizeKey } from './normalize';
import type { MinMaxDataset, ValidationIssue } from './types';

/**
 * Older imports kept one spelling in branches but used each source spelling in stocks/issues.
 * The branches array remains the source for display names and exact order addresses.
 */
export function legacyMinMaxBranchNames(
  report: MinMaxDataset | null, issues: readonly ValidationIssue[] = [],
): ReadonlyMap<string, string> {
  const canonical = new Map<string, string>();
  const legacy = new Map<string, string>();
  if (!report) return legacy;
  for (const name of report.branches) {
    const key = normalizeKey(name);
    if (!canonical.has(key)) canonical.set(key, name);
  }
  // Most rows repeat a small set of exact spellings, so normalize each spelling once.
  const seen = new Set(report.branches);
  const inspect = (branch: string) => {
    if (seen.has(branch)) return;
    seen.add(branch);
    const key = normalizeKey(branch);
    const name = canonical.get(key);
    if (name !== undefined) legacy.set(key, name);
  };
  for (const row of report.branchStocks) inspect(row.branch);
  for (const issue of issues) if (issue.branch !== undefined) inspect(issue.branch);
  return legacy;
}

export function canonicalLegacyBranch(branch: string, names: ReadonlyMap<string, string>): string {
  return names.size ? names.get(normalizeKey(branch)) ?? branch : branch;
}
