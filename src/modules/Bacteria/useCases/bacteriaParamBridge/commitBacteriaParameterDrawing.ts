import { trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppActionBatch, generateGroupId } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';

import { paramBatcher } from './helpers';

type BacteriaDrawnValue = {
    paramId: string;
    value: number;
};

type CommitBacteriaParameterDrawingInput = {
    deviceId: string;
    groupLabel: string;
    values: readonly BacteriaDrawnValue[];
};

type PendingDrawings = { latest: Promise<void>; hasUncommitted: boolean };

const pendingDrawingsByDevice = new Map<string, PendingDrawings>();

/**
 * Commit the values one drawing changes, as one undo step. Drawings on one device
 * take turns, so each is compared with what the earlier ones really wrote.
 */
export function commitBacteriaParameterDrawing({
    deviceId,
    groupLabel,
    values,
}: CommitBacteriaParameterDrawingInput): void {
    for (const { paramId } of values) {
        paramBatcher.cancel(`${deviceId}:${paramId}`);
    }

    const drawings = pendingDrawingsByDevice.get(deviceId) ?? { latest: Promise.resolve(), hasUncommitted: false };
    pendingDrawingsByDevice.set(deviceId, drawings);

    const commit = commitAfter(drawings.latest, drawings, { deviceId, groupLabel, values });
    drawings.latest = commit;
    void readBackAfterLast(deviceId, drawings, commit);
}

/** Never rejects, so a failed write does not block the drawing queued behind it. */
async function commitAfter(
    previous: Promise<void>,
    drawings: PendingDrawings,
    { deviceId, groupLabel, values }: CommitBacteriaParameterDrawingInput
): Promise<void> {
    await previous;

    const stored = storedParameterValues(deviceId);
    const actions = values
        .filter(({ paramId, value }) => stored[paramId] !== value)
        .map(({ paramId, value }) => ({
            type: 'setDeviceParameter' as const,
            payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' as const },
        }));
    if (actions.length === 0) {
        return;
    }

    let committed = false;
    function onCommitted(): void {
        committed = true;
    }
    try {
        // A batch of one is given no group of its own, and history shows a label only for a group.
        const { groupId } = generateGroupId(groupLabel);
        await executeUserAppActionBatch(actions, { groupId, groupLabel, onCommitted });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : `${groupLabel} failed`, 'error');
    }
    drawings.hasUncommitted ||= !committed;
}

async function readBackAfterLast(deviceId: string, drawings: PendingDrawings, commit: Promise<void>): Promise<void> {
    await commit;
    if (drawings.latest !== commit) {
        return;
    }
    pendingDrawingsByDevice.delete(deviceId);
    // Read back only once nothing is waiting, so a later drawing is not overwritten.
    if (drawings.hasUncommitted) {
        hydrateBacteriaPatchFromProject(deviceId);
    }
}

function storedParameterValues(deviceId: string): Record<string, number> {
    const device = trackStore.value?.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    return device?.parameterValues ?? {};
}
