/** Shared failure and trusted-launcher environment contract for the delivery-script contract owners. */
import { sep } from 'node:path';

export function nativeGitWorktreePath(path: string): string {
    return path.replaceAll('/', sep);
}

export function fail(message: string): never {
    throw new Error(message);
}

/**
 * Environment names the trusted launcher hands each runner. Pinned command scripts share these
 * spellings through this leaf; they cannot live in the self-contained, primary-resident
 * trusted write bootstrap entry because pinned snapshot scripts may not import that entry. The
 * snapshot runner/launcher boundary keeps its own copies.
 */
export const TRUSTED_PRIMARY_ROOT_ENV = 'SOURDAW_TRUSTED_PRIMARY_ROOT';
export const TRUSTED_COMMON_DIR_ENV = 'SOURDAW_TRUSTED_COMMON_DIR';
export const TRUSTED_GIT_PATH_ENV = 'SOURDAW_TRUSTED_GIT_PATH';
export const TRUSTED_GH_PATH_ENV = 'SOURDAW_TRUSTED_GH_PATH';
export const TRUSTED_PS_PATH_ENV = 'SOURDAW_TRUSTED_PS_PATH';
export const TRUSTED_POWERSHELL_PATH_ENV = 'SOURDAW_TRUSTED_POWERSHELL_PATH';
export const TRUSTED_ORIGIN_COMMIT_ENV = 'SOURDAW_TRUSTED_ORIGIN_COMMIT';
export const TRUSTED_GATE_WORKFLOW_ENV = 'SOURDAW_TRUSTED_GATE_WORKFLOW';
