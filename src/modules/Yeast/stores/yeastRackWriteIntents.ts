import { type YeastProcessorInfo } from '../models/YeastState';

import { rebaseProcessors } from './rebasePendingYeastState';

/**
 * What one `set` asked the commit to write, recorded when it was authored. An `active` write carries the
 * pending value for the device the view reflected at that moment; a `device` write carries its own rack
 * for a device that need not be the one the view reflects, and the rack it was authored against
 * (`baseProcessors`) so a peer's later edits to that rack can be told from this write's own.
 */
export type RackWriteIntent =
    | { readonly kind: 'active'; readonly deviceId: string | null }
    | {
          readonly kind: 'device';
          readonly deviceId: string;
          readonly processors: readonly YeastProcessorInfo[];
          readonly baseProcessors: readonly YeastProcessorInfo[];
      };

type DeviceRackWriteIntent = Extract<RackWriteIntent, { kind: 'device' }>;

/**
 * Replays each device write over the rack as merged, as the reflected rack's pending value is: this
 * write's own changes win and a peer's other processors survive. Writes to one device chain, each over
 * the previous one's result, and every base advances to the rack it was rebased onto.
 */
export function rebaseDeviceRackWriteIntents(
    intents: readonly RackWriteIntent[],
    hydratedProcessorsFor: (deviceId: string) => readonly YeastProcessorInfo[]
): RackWriteIntent[] {
    const projectedByDevice = new Map<string, readonly YeastProcessorInfo[]>();
    return intents.map((intent) => {
        if (intent.kind !== 'device') {
            return intent;
        }
        const hydrated = projectedByDevice.get(intent.deviceId) ?? hydratedProcessorsFor(intent.deviceId);
        const processors = rebaseProcessors({
            base: intent.baseProcessors,
            pending: intent.processors,
            hydrated,
        });
        projectedByDevice.set(intent.deviceId, processors);
        return { ...intent, processors, baseProcessors: hydrated };
    });
}

/** The device-addressed writes among `intents`, in the order they were authored. */
export function deviceRackWriteIntents(intents: readonly RackWriteIntent[] | null): DeviceRackWriteIntent[] {
    return (intents ?? []).filter((intent): intent is DeviceRackWriteIntent => intent.kind === 'device');
}

/**
 * The devices whose rack `intents` write: every device-addressed write, and the viewed device the last
 * `active` intent writes the pending value for (see {@link applyRackWriteIntents}).
 */
export function writtenRackDeviceIds(intents: readonly RackWriteIntent[] | null): string[] {
    const activeDeviceId = (intents ?? []).findLast((intent) => intent.kind === 'active')?.deviceId ?? null;
    const deviceIds = deviceRackWriteIntents(intents).map(({ deviceId }) => deviceId);
    return activeDeviceId === null ? deviceIds : [...deviceIds, activeDeviceId];
}

/** The processors the last of `intents` addressed to `deviceId` writes, if any. */
export function lastDeviceRackWrite(
    intents: readonly RackWriteIntent[] | null,
    deviceId: string
): readonly YeastProcessorInfo[] | undefined {
    return deviceRackWriteIntents(intents).findLast((intent) => intent.deviceId === deviceId)?.processors;
}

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
