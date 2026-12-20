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

// Build the branch name. type falls back to 'chore'; slug falls back to the key.
export function branchName(type, key, slug) {
  const t = TYPES.has(String(type).toLowerCase()) ? String(type).toLowerCase() : 'chore';
  const s = slugify(slug);
  return s ? `${t}/${key}_${s}` : `${t}/${key}`;
}

export { TYPES };
