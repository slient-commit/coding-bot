// Default: drop the NuGet security-audit warning family (NU1901-NU1904) — pre-existing vendored-dependency
// noise that floods .NET test output and (unfiltered) makes the reviewer chase vulns it can't fix.
export const DEFAULT_FILTERS = [/warning NU19\d\d/];

// Remove lines matching any pattern, then collapse the blank-line runs left behind.
export function filterBuildWarnings(text, patterns = DEFAULT_FILTERS) {
  if (!text) return text;
  const kept = text.split('\n').filter(line => !patterns.some(p => p.test(line)));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n');
}
