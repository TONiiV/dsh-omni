/**
 * Subagents settings surface, node half. The empty apply exists so the plugin
 * appears in the host cordis.yml / Loader; the browser half owns the section
 * through exports["./client"], discovered from the package.json dsh.client
 * declaration. The section only reads the subagent domain, so this package
 * registers no namespace and owns no Host state.
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
