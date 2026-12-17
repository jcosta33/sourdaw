import { type Track } from '#/modules/Arrangement/stores';

/**
 * Expand enabled bus/track strip ID sets with disabled sink IDs for output
 * routing (`resolveOutputTarget`), keeping send-bus admission on the enabled set.
 */
export function expandRoutingStripIds(
    busIds: ReadonlySet<string>,
    trackIds: ReadonlySet<string>,
    disabledSinks: readonly Track[]
): Readonly<{ routingBusIds: ReadonlySet<string>; routingTrackIds: ReadonlySet<string> }> {
    const routingBusIds = new Set(busIds);
    const routingTrackIds = new Set(trackIds);
    for (const sink of disabledSinks) {
        if (sink.kind === 'bus') {
            routingBusIds.add(sink.id);
        } else {
            routingTrackIds.add(sink.id);
        }
    }
    return { routingBusIds, routingTrackIds };
}
