export const COMMAND_CONFLICT_PREFIX = 'Action conflicts with current project state: ';

/** The owner's own reason, when it gives one, so the musician reads why rather than the operation name. */
export function describeCommandConflict(
    actionType: string,
    refusal: string | null | undefined,
    fallback: 'truthy' | 'null-only' = 'truthy'
): string {
    const conflict = `${COMMAND_CONFLICT_PREFIX}${actionType}`;
    if (fallback === 'null-only') {
        if (refusal === null || refusal === undefined) {
            return conflict;
        }
        return `${conflict}: ${refusal}`;
    }
    if (!refusal) {
        return conflict;
    }
    return `${conflict}: ${refusal}`;
}
