import { type RackWriteIntent } from './yeastRackWriteIntents';

type RackRemovalIntent = Extract<RackWriteIntent, { kind: 'remove' }>;

export type RackRemoval = {
    captureIntent(): RackRemovalIntent | null;
    withRacksRemoved(deviceIds: readonly string[], write: () => void): void;
};

/**
 * The pending-removal half of the storage write path: authors the maintenance intent and captures it
 * for the write-metadata hook. The slot-side removal is owned by the rack slot writer.
 */
export function createRackRemoval(input: { nextWriteSequence: () => number }): RackRemoval {
    let pending: readonly string[] | null = null;

    function captureIntent(): RackRemovalIntent | null {
        if (pending === null) {
            return null;
        }
        return { kind: 'remove', sequence: input.nextWriteSequence(), deviceIds: pending };
    }

    function withRacksRemoved(deviceIds: readonly string[], write: () => void): void {
        pending = deviceIds;
        try {
            write();
        } finally {
            pending = null;
        }
    }

    return { captureIntent, withRacksRemoved };
}
