import { type MutableRecord, type RackCrdtState } from './yeastRackCodec';
import { type RackWriteIntent } from './yeastRackWriteIntents';

type SlotState = { racks: Record<string, RackCrdtState> };
type RackRemovalIntent = Extract<RackWriteIntent, { kind: 'remove' }>;

export type RackRemoval = {
    captureIntent(): RackRemovalIntent | null;
    removeFromSlot(doc: MutableRecord, key: string, deviceIds: readonly string[]): void;
    withRacksRemoved(deviceIds: readonly string[], write: () => void): void;
};

/**
 * The rack-removal half of the storage write path: authors the maintenance intent, captures it for
 * the write-metadata hook, and drops racks from the slot without rewriting surviving racks.
 */
export function createRackRemoval(input: {
    nextWriteSequence: () => number;
    assertSupportedSlotSchema: (value: unknown) => void;
    resolveDocumentSlot: (doc: MutableRecord, key: string) => SlotState | null;
    isSlotState: (value: unknown) => value is SlotState;
    onRacksRemoved: (deviceIds: readonly string[]) => void;
}): RackRemoval {
    let pending: readonly string[] | null = null;

    function captureIntent(): RackRemovalIntent | null {
        if (pending === null) {
            return null;
        }
        return { kind: 'remove', sequence: input.nextWriteSequence(), deviceIds: pending };
    }

    /**
     * Drop `deviceIds`' racks from the slot. A legacy single-rack slot keys no rack by device, so it
     * has nothing to retire; a v2 slot is mutated in place so every surviving rack keeps its causal
     * identity, and a conflict-collapsed slot is written back as the settled value the same way a
     * rack write settles it.
     */
    function removeFromSlot(doc: MutableRecord, key: string, deviceIds: readonly string[]): void {
        const current = doc[key];
        input.assertSupportedSlotSchema(current);
        const reconciled = input.resolveDocumentSlot(doc, key);
        const slot = reconciled ?? (input.isSlotState(current) ? current : null);
        if (slot === null) {
            return;
        }
        let removed = false;
        for (const deviceId of deviceIds) {
            if (Object.hasOwn(slot.racks, deviceId)) {
                delete slot.racks[deviceId];
                removed = true;
            }
        }
        if (!removed) {
            return;
        }
        if (reconciled !== null) {
            doc[key] = slot;
        }
        input.onRacksRemoved(deviceIds);
    }

    function withRacksRemoved(deviceIds: readonly string[], write: () => void): void {
        pending = deviceIds;
        try {
            write();
        } finally {
            pending = null;
        }
    }

    return { captureIntent, removeFromSlot, withRacksRemoved };
}
