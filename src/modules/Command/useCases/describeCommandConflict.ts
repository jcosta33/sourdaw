/** The owner's own reason, when it gives one, so the musician reads why rather than the operation name. */
export function describeCommandConflict(
    actionType: string,
    refusal: string | null,
    fallback: 'truthy' | 'null-only' = 'truthy'
): string {
    const conflict = `Action conflicts with current project state: ${actionType}`;
    if (fallback === 'null-only') {
        if (refusal === null) {
            return conflict;
        }
        return `${conflict}: ${refusal}`;
    }
    if (!refusal) {
        return conflict;
    }
    return `${conflict}: ${refusal}`;
}
