// Shared by the workbench, the detector and adaptive sampling.
export function normalizeModelName(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  const slashIdx = s.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx < s.length - 1) s = s.slice(slashIdx + 1);
  return s
    .replace(/^(?:global|us|eu|ap|cn|sg):/i, "")
    .replace(/:[a-z0-9._-]+$/i, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/[._\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

// Only calendar dates are snapshots. A context length (4096), a year (2024)
// and model tiers such as "pro" must remain part of the model identity.
function modelParts(normalized) {
  const name = normalized.replace(/-(?:sg|us|eu|cn|global|latest)$/, "");
  const date = /^(.+)-(20\d{2})-(\d{2})-(\d{2})$/.exec(name) ||
    /^(.+)-(20\d{2})?(\d{2})(\d{2})$/.exec(name);
  if (date) {
    const [, base, year, month, day] = date;
    const maxDay = new Date(Date.UTC(Number(year || 2000), Number(month), 0)).getUTCDate();
    if (month >= "01" && month <= "12" && Number(day) >= 1 && Number(day) <= maxDay) {
      return { base, version: (year || "") + month + day };
    }
  }
  return { base: name, version: "" };
}

// A generic claim permits a dated prediction. In the opposite direction an
// undated prediction cannot establish which specific snapshot was served.
export function compareModelIds(claimed, predicted) {
  const a = modelParts(normalizeModelName(claimed));
  const b = modelParts(normalizeModelName(predicted));
  if (!a.base || a.base !== b.base) return "different";
  if (a.version === b.version) return "exact";
  if (!a.version) return "version_match";
  if (!b.version) return "version_unconfirmed";
  return "version_mismatch";
}

export function modelsMatch(claimed, predicted) {
  const relation = compareModelIds(claimed, predicted);
  return relation === "exact" || relation === "version_match";
}

// Prefer the ID itself, then normalized spellings, then a snapshot group.
// Never select whichever dated candidate happened to score highest.
export function findClaimedInBank(claimedModel, results = [], claimedDisplayName = "") {
  if (!Array.isArray(results) || !results.length) return null;
  for (const candidate of [claimedModel, claimedDisplayName]) {
    const name = normalizeModelName(candidate);
    if (!name) continue;
    const raw = candidate.trim().toLowerCase();
    const wanted = modelParts(name);
    for (const field of ["model", "display_name"]) {
      let best = null;
      let bestRank = 0;
      let ambiguous = false;
      const related = [];
      for (const item of results) {
        const value = item?.[field];
        if (typeof value !== "string" || !value) continue;
        const normalized = normalizeModelName(value);
        const parts = modelParts(normalized);
        const sameBase = parts.base === wanted.base;
        const rank = value.trim().toLowerCase() === raw ? 3
          : normalized === name ? 2
          : sameBase && parts.version === wanted.version ? 1 : 0;
        if (rank > bestRank) {
          best = item;
          bestRank = rank;
          ambiguous = false;
        } else if (rank && rank === bestRank && best.model !== item.model) {
          ambiguous = true;
        }
        if (field === "model" && sameBase && parts.version !== wanted.version) related.push(item);
      }
      if (best) return ambiguous ? null : best;
      if (related.length) {
        const first = related[0];
        if (related.some(item => item.family !== first.family)) return null;
        // Preserve the requested version even when the bank contains only
        // siblings. This describes group coverage, not an exact bank row.
        return { model: candidate.trim(), display_name: candidate.trim(), family: first.family,
          family_name: first.family_name, versionGroup: true };
      }
    }
  }
  return null;
}
