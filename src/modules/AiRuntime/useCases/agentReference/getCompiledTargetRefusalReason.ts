import { type CompiledTargetAuthority } from './admitCompiledTargets';

/** Formats a compiled target authority refusal into the bridge's rejection message, or `null` when admitted. */
export function getCompiledTargetRefusalReason(authority: CompiledTargetAuthority, argument: string): string | null {
    if (authority.status === 'admitted') {
        return null;
    }
    if (authority.reason === 'protected-or-excluded') {
        return `Compiled target ${argument} is protected or excluded`;
    }
    return `Compiled target ${argument} is not authorized by the user request`;
}
