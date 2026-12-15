import { type YeastProcessorInfo } from '../models/YeastState';

/**
 * What one `set` asked the commit to write, recorded when it was authored. An `active` write carries the
 * pending value for the device the view reflected at that moment; a `device` write carries its own rack
 * for a device that need not be the one the view reflects.
 */
export type RackWriteIntent =
    | { readonly kind: 'active'; readonly deviceId: string | null }
    | { readonly kind: 'device'; readonly deviceId: string; readonly processors: readonly YeastProcessorInfo[] };

/**
 * Writes each intent's rack through `writeRack`. The pending value is the last visible state, so only
 * the last `active` intent may write it.
 */
export function applyRackWriteIntents(
    intents: readonly RackWriteIntent[],
    pendingProcessors: readonly YeastProcessorInfo[],
    writeRack: (deviceId: string, processors: readonly YeastProcessorInfo[]) => void
): void {
    const valueIntentIndex = intents.findLastIndex((intent) => intent.kind === 'active');
    for (const [index, intent] of intents.entries()) {
        if (intent.kind === 'device') {
            writeRack(intent.deviceId, intent.processors);
            continue;
        }
        if (index === valueIntentIndex && intent.deviceId !== null) {
            writeRack(intent.deviceId, pendingProcessors);
        }
    }
}
