/**
 * Active per-device Rectifier Heavy runtime installation tokens. Cleared on
 * project switch so a rejected preset write from an earlier project cannot
 * surface a stale refusal notice after the user loads another project.
 */
export const rectifierHeavyInstallations = new Map<string, object>();
