import { type Device, resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { setDeviceParameter } from '#/modules/Arrangement/useCases';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import {
    CROSSOVER_FREQ_KEYS,
    keyCrossovers,
    moveCrossover,
    readPlayedCrossovers,
    readSavedCrossovers,
} from '../../models/BacteriaCrossovers';
import { getBacteriaState, setBacteriaParam } from '../../stores/bacteriaStore';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';

import { paramBatcher } from './helpers';
import { readBacteriaFactoryPatchTarget } from './readBacteriaFactoryPatchTarget';

const LABEL = 'Move Bacteria crossover';

type Gesture = { index: number; frequency: number; sent: readonly number[] };

// Held here rather than by a control: the panel makes a new one on every render.
const gestures = new Map<string, Gesture>();
const commits = new Map<string, Promise<void>>();

/**
 * One device's crossover drag. `move` follows it in the engine and the panel but not in the project, and
 * `commit` or `cancel` ends it.
 */
export function createBacteriaCrossoverControl(deviceId: string) {
    return {
        move(index: number, frequency: number): void {
            preview(deviceId, index, frequency);
        },
        /** Save where the drag ended as one undo step. A drag that ended where it began saves nothing. */
        commit(): Promise<void> {
            const gesture = gestures.get(deviceId);
            if (!gesture) {
                return Promise.resolve();
            }
            gestures.delete(deviceId);

            // A second move is measured against the first once that one is saved.
            const previous = commits.get(deviceId) ?? Promise.resolve();
            const next = previous.then(() => saveMove(deviceId, gesture));
            commits.set(deviceId, next);
            return next;
        },
        /** Drop a drag: the panel and the engine go back to what the project saves. */
        cancel(): void {
            if (gestures.delete(deviceId)) {
                restoreSaved(deviceId);
            }
        },
    };
}

function preview(deviceId: string, index: number, frequency: number): void {
    const device = findDevice(deviceId);
    if (!device || resolveEligibleDeviceWriteTarget(deviceId).status !== 'eligible') {
        return;
    }
    const played = readPlayedCrossovers(device.parameterValues);
    const sent = gestures.get(deviceId)?.sent ?? played;
    const target = moveCrossover(played, getBacteriaState(deviceId).patch.bandCount, index, frequency);
    gestures.set(deviceId, { index, frequency, sent: target });

    for (const [position, [key, value]] of keyCrossovers(target).entries()) {
        setBacteriaParam(deviceId, key, value);
        if (value !== sent[position]) {
            sendCorner(deviceId, key, value);
        }
    }
}

/** Never rejects, so a failed write does not block the move queued behind it. */
async function saveMove(deviceId: string, { index, frequency }: Gesture): Promise<void> {
    const device = findDevice(deviceId);
    if (device) {
        const played = readPlayedCrossovers(device.parameterValues);
        const target = moveCrossover(played, getBacteriaState(deviceId).patch.bandCount, index, frequency);
        if (!valuesEqual(target, played)) {
            try {
                await writeCrossovers(device, target);
            } catch (error) {
                notifyUser(error instanceof Error ? error.message : 'Unable to move the Bacteria crossover', 'error');
            }
        }
    }
    // A refused write, or one with nothing to save, leaves the preview to take back.
    if (!gestures.has(deviceId)) {
        restoreSaved(deviceId);
    }
}

async function writeCrossovers(device: Device, target: readonly number[]): Promise<void> {
    const saved = readSavedCrossovers(device.parameterValues);
    // The engine takes corners one at a time and each write can push the others. From ascending corners to
    // ascending corners any order arrives; undo back to corners saved out of order has to send what played.
    if (saved.every((value, index) => value >= (saved[index - 1] ?? value))) {
        await writeChangedCorners(device, saved, target);
        return;
    }
    await writeEveryCorner(device.id, target);
}

async function writeChangedCorners(device: Device, saved: readonly number[], target: readonly number[]): Promise<void> {
    const track = trackStore.value?.tracks.find((candidate) => candidate.devices.some(({ id }) => id === device.id));
    if (!track) {
        return;
    }
    const actions = keyCrossovers(target).flatMap(([paramId, value], index) => {
        if (value === saved[index]) {
            return [];
        }
        paramBatcher.cancel(`${device.id}:${paramId}`);
        return [
            {
                type: 'setDeviceParameter' as const,
                payload: {
                    deviceId: device.id,
                    paramId,
                    value,
                    expectedTrackId: track.id,
                    expectedDeviceType: 'bacteria',
                    expectedDeviceIds: track.devices.map(({ id }) => id),
                    expectedTrackFrozen: track.frozen,
                    expectedValuePresent: Object.hasOwn(device.parameterValues, paramId),
                    expectedValue: device.parameterValues[paramId],
                    automationRecordingPolicy: 'suppressed' as const,
                },
            },
        ];
    });
    await executeUserAppActionBatch(actions, { source: 'manual', groupId: crypto.randomUUID(), groupLabel: LABEL });
}

/** One action owning all five corners and none of the modulation table, so a route added later does not block undo. */
async function writeEveryCorner(deviceId: string, target: readonly number[]): Promise<void> {
    const { name } = getBacteriaState(deviceId).patch;
    const project = readBacteriaFactoryPatchTarget(deviceId, CROSSOVER_FREQ_KEYS);
    if (!project) {
        return;
    }
    const { deviceState, parameterValues } = project.state;
    const before = Object.fromEntries(CROSSOVER_FREQ_KEYS.map((key) => [key, parameterValues[key] ?? null]));
    for (const key of CROSSOVER_FREQ_KEYS) {
        paramBatcher.cancel(`${deviceId}:${key}`);
    }
    await executeUserAppAction(
        {
            type: 'setBacteriaFactoryPatch',
            payload: {
                deviceId,
                trackId: project.trackId,
                deviceIds: project.deviceIds,
                label: LABEL,
                before: { name, deviceState, parameterValues: before },
                after: { name, deviceState, parameterValues: Object.fromEntries(keyCrossovers(target)) },
                deviceStateDataKeys: [],
            },
        },
        { skipMacroRecording: true }
    );
}

function restoreSaved(deviceId: string): void {
    const device = findDevice(deviceId);
    if (!device) {
        return;
    }
    for (const [key, value] of keyCrossovers(readPlayedCrossovers(device.parameterValues))) {
        sendCorner(deviceId, key, value);
    }
    hydrateBacteriaPatchFromProject(deviceId);
}

/** To the engine only: nothing is saved and no automation is recorded. */
function sendCorner(deviceId: string, key: string, value: number): void {
    paramBatcher.cancel(`${deviceId}:${key}`);
    setDeviceParameter(deviceId, key, value, { transient: true, automationRecordingPolicy: 'suppressed' });
}

function findDevice(deviceId: string): Device | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
}
