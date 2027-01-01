/** Version 2 adds the canonical project identity and supports zero or one CLAP return. */
export const CANONICAL_PROJECT_ID_VERSION = 2;

/** A file with two CLAP returns requires this version so earlier builds refuse it. */
export const PAIRED_CLAP_RETURNS_PROJECT_VERSION = 3;

/**
 * Latest supported schema. Writers use the lowest schema that represents the snapshot.
 *
 * Version-bump rule:
 * - Bump `CURRENT_PROJECT_VERSION` only when an older build would do harm
 *   (lose data, corrupt state, or misread incompatible structure).
 * - Keep the top-level `version` field at its stable location so older builds
 *   can always read it even when the rest of the format changes.
 */
export const CURRENT_PROJECT_VERSION = PAIRED_CLAP_RETURNS_PROJECT_VERSION;

/**
 * The oldest schema version this build is still able to load. Files at a
 * version below this (or above {@link CURRENT_PROJECT_VERSION}) are rejected by
 * the import validators rather than silently misread. Version 1 remains the
 * floor while the forward migration adds the canonical project identity.
 */
export const MIN_SUPPORTED_PROJECT_VERSION = 1;

export type ProjectVersionCheckResult =
    | { status: 'supported'; version: number }
    | { status: 'too-new'; version: number }
    | { status: 'invalid' };

export function classifyProjectVersion(version: unknown): ProjectVersionCheckResult {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < MIN_SUPPORTED_PROJECT_VERSION) {
        return { status: 'invalid' };
    }
    if (version > CURRENT_PROJECT_VERSION) {
        return { status: 'too-new', version };
    }
    return { status: 'supported', version };
}

export function checkProjectDataVersion(value: unknown): ProjectVersionCheckResult {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { status: 'invalid' };
    }
    return classifyProjectVersion('version' in value ? value.version : undefined);
}

/**
 * True when `version` is one this build can load — i.e. within the inclusive
 * range [{@link MIN_SUPPORTED_PROJECT_VERSION}, {@link CURRENT_PROJECT_VERSION}].
 * The import validators gate on this instead of comparing against a bare literal
 * so the supported range lives in one place.
 */
export function isSupportedProjectVersion(version: unknown): version is number {
    return classifyProjectVersion(version).status === 'supported';
}
