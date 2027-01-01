import { type YeastProcessorInfo } from '../models/YeastState';

import { rebaseProcessors } from './rebasePendingYeastState';

/**
 * What one `set` asked the commit to write, recorded when it was authored. Every intent carries its own
 * rack and the rack it was authored against (`baseProcessors`), so a peer's later edits to that rack can
 * be told from this write's own.
 *
 * - `active` is a write of the view: `deviceId` is the device the view reflected when the `set` ran
 *   (`null` when none), and `processors` is the value that `set` stored.
 * - `device` is a write to a device that need not be the one the view reflects.
 * - `remove` drops the racks stored under these device ids from the document slot: the maintenance
 *   write that retires a removed device's rack once no undo entry can restore it. It writes no
 *   processors and is not a device edit.
 *
 * The storage's pending value is only a view of the last write. A device switch replaces it
 * (`setProjected`), so a commit that read it would write the newly viewed device's rack under the key of
 * the device that was edited. The intents are the record the commit reads instead.
 *
 * `sequence` is the order the intent was authored in across every owner. Each owner's journal is in
 * authoring order, but the journals of different owners interleave, so a reader that wants "the newest
 * write to a device" sorts by it.
 */
export type RackWriteIntent =
    | {
          readonly kind: 'active';
          readonly sequence: number;
          readonly deviceId: string | null;
          readonly processors: readonly YeastProcessorInfo[];
          readonly baseProcessors: readonly YeastProcessorInfo[];
      }
    | {
          readonly kind: 'device';
          readonly sequence: number;
          readonly deviceId: string;
          readonly processors: readonly YeastProcessorInfo[];
          readonly baseProcessors: readonly YeastProcessorInfo[];
      }
    | {
          readonly kind: 'remove';
          readonly sequence: number;
          readonly deviceIds: readonly string[];
      };

/**
 * Replays each write over the rack as merged, as the reflected rack's pending value is: this write's own
 * changes win and a peer's other processors survive. Writes to one device chain, each over the previous
 * one's result, in the order they were authored, and every base advances to the rack it was rebased onto.
 * An `active` write with no device addresses no rack and is returned as it is.
 */
export function rebaseRackWriteIntents(
    intents: readonly RackWriteIntent[],
    hydratedProcessorsFor: (deviceId: string) => readonly YeastProcessorInfo[]
): RackWriteIntent[] {
    const projectedByDevice = new Map<string, readonly YeastProcessorInfo[]>();
    return intents.map((intent) => {
        if (intent.kind === 'remove') {
            return intent;
        }
        if (intent.deviceId === null) {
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

/** The devices whose rack `intents` write, of either kind, once each in the order first authored. */
export function writtenRackDeviceIds(intents: readonly RackWriteIntent[] | null): string[] {
    const deviceIds = new Set<string>();
    for (const intent of intents ?? []) {
        if (intent.kind === 'remove') {
            continue;
        }
        if (intent.deviceId !== null) {
            deviceIds.add(intent.deviceId);
        }
    }
    return [...deviceIds];
}

/** The processors the last of `intents` addressed to `deviceId` writes, of either kind, if any. */
export function lastDeviceRackWrite(
    intents: readonly RackWriteIntent[] | null,
    deviceId: string
): readonly YeastProcessorInfo[] | undefined {
    const match = (intents ?? []).findLast((intent) => intent.kind !== 'remove' && intent.deviceId === deviceId);
    return match === undefined || match.kind === 'remove' ? undefined : match.processors;
}

/**
 * Writes each intent's own rack through `writeRack` and each removal through `removeRacks`, in the order
 * authored. An `active` intent with no device writes nothing.
 */
export function applyRackWriteIntents(
    intents: readonly RackWriteIntent[],
    writeRack: (deviceId: string, processors: readonly YeastProcessorInfo[]) => void,
    removeRacks?: (deviceIds: readonly string[]) => void
): void {
    for (const intent of intents) {
        if (intent.kind === 'remove') {
            removeRacks?.(intent.deviceIds);
            continue;
        }
        if (intent.deviceId !== null) {
            writeRack(intent.deviceId, intent.processors);
        }
    }
}
