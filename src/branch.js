// Conventional branch naming: <type>/<TICKET>_<slug>
// e.g. fix/OMNISSIUM-1532_fixing_login_error_message

const TYPES = new Set(['feat', 'fix', 'chore', 'refactor', 'docs', 'test', 'perf', 'build', 'ci', 'style']);

// lowercase, non-[a-z0-9] -> _, collapse repeats, trim, cap length.
export function slugify(text, max = 40) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max)
    .replace(/_+$/g, ''); // don't end on a trailing _ after the slice
}

// Validate/normalize a conventional type; unknown → 'chore'. Used for branch + PR title.
export function normalizeType(type) {
  const t = String(type || '').toLowerCase();
  return TYPES.has(t) ? t : 'chore';
}

// Build the branch name. type falls back to 'chore'; slug falls back to the key.
export function branchName(type, key, slug) {
  const s = slugify(slug);
  return s ? `${normalizeType(type)}/${key}_${s}` : `${normalizeType(type)}/${key}`;
}

// First branch name not already taken. exists(name) → boolean (may be async). Appends -2, -3, …
export async function nextFreeBranch(branch, exists) {
  if (!(await exists(branch))) return branch;
  for (let n = 2; ; n++) {
    const candidate = `${branch}-${n}`;
    if (!(await exists(candidate))) return candidate;
  }
}

// Does a branch ref belong to this ticket? KEY must sit on a boundary so OMNISSIUM-167 ≠ -1672.
// Matches fix/KEY_slug, chore/KEY, feat/KEY_slug-2, etc.
export function branchMatchesKey(ref, key) {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // escape regex metachars
  return new RegExp(`(^|/)${k}(_|-|$)`).test(ref);
}

// A PR review worth reworking: a non-dismissed request-changes/comment review that has content.
export function isActionableReview(r) {
  const hasContent = Boolean(r.body && r.body.trim()) || (r.comments_count || 0) > 0;
  return !r.dismissed && (r.state === 'REQUEST_CHANGES' || r.state === 'COMMENT') && hasContent;
}

export { TYPES };
