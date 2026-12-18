/**
 * The ids of the tracks that calls of other actions in the batch target, read from their `trackId` and
 * `trackIds` arguments. A clause that names one of these whole may belong to that call ("Keys 20% right"
 * beside a pan on Keys) rather than state a level of its own.
 */
export function collectOtherActionTrackIds(
    calls: readonly { name: string; arguments: Readonly<Record<string, unknown>> }[],
    actionName: string
): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const call of calls) {
        if (call.name === actionName) {
            continue;
        }
        const { trackId, trackIds } = call.arguments;
        if (typeof trackId === 'string') {
            ids.add(trackId);
        }
        if (Array.isArray(trackIds)) {
            for (const id of trackIds) {
                if (typeof id === 'string') {
                    ids.add(id);
                }
            }
        }
    }
    return ids;
}
