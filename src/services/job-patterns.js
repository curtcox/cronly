/**
 * Job name patterns for lists seen through grants limited by `resources`. A devicebasedauth.org
 * grant resource `job:pages--*` becomes the pattern `pages--*`: a trailing `*` matches a prefix,
 * anything else one name (the vendored verifier's `resourceMatches`). Kit apps name jobs
 * `<namespace>--<name>` and namespaces never contain `--`, so `pages--*` never reaches
 * `pages-pro--x` or `pages-x`.
 */

/** Names (and `?prefix=` values) share the definition grammar. */
export const JOB_PREFIX = /^[a-z0-9-]{1,64}$/;

/** Does a job name match any pattern? `null` patterns mean every job (an unrestricted caller). */
export function jobMatches(name, patterns) {
  if (patterns == null) return true;
  return patterns.some(pattern => pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : pattern === name);
}

/**
 * The names a list shows: those starting with `prefix` (if any) that match `patterns`.
 * @param {string[]} names
 * @param {{ prefix?: string | null, patterns?: string[] | null }} [filter]
 */
export function visibleJobs(names, { prefix, patterns } = {}) {
  return names.filter(name => (!prefix || name.startsWith(prefix)) && jobMatches(name, patterns));
}
