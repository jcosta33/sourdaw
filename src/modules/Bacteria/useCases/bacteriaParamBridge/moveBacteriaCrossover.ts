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

const gestures = new Map<string, Gesture>();
const commits = new Map<string, Promise<void>>();

/**
 * Follow a crossover drag: the engine and the panel move, the project does not.
 * `commitBacteriaCrossoverMove` or `cancelBacteriaCrossoverMove` ends it.
 */
export function moveBacteriaCrossover(deviceId: string, index: number, frequency: number): void {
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

/** Save where the drag ended as one undo step. A drag that ended where it began saves nothing. */
export function commitBacteriaCrossoverMove(deviceId: string): Promise<void> {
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
}

/** Drop a drag: the panel and the engine go back to what the project saves. */
export function cancelBacteriaCrossoverMove(deviceId: string): void {
    if (gestures.delete(deviceId)) {
        restoreSaved(deviceId);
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
    // The engine takes corners one at a time and each write can push the others. From ascending corners
    // to ascending corners any order arrives; back to corners saved out of order, only one order does.
    if (saved.every((value, index) => value >= (saved[index - 1] ?? value))) {
        await writeChangedCorners(device, saved, target);
        return;
    }
    await writeEveryCorner(device.id, saved, target);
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

/**
 * The corners in the order in which the engine arrives at the saved ones from any others: those beyond
 * the band count saved below the top one on screen, then the ones on screen, then the rest.
 */
function inRestoreOrder(saved: readonly number[], target: readonly number[], bandCount: number) {
    const top = saved[bandCount - 2] ?? 0;
    const corners = keyCrossovers(target).map((corner, index) => ({ corner, below: (saved[index] ?? 0) < top }));
    const onScreen = corners.slice(0, bandCount - 1);
    const beyond = corners.slice(bandCount - 1);
    const before = beyond.filter(({ below }) => below);
    const after = beyond.filter(({ below }) => !below);
    return [...before, ...onScreen, ...after].map(({ corner }) => corner);
}

/** One action holding all five corners, which undo and redo send to the engine in the order it lists them. */
async function writeEveryCorner(deviceId: string, saved: readonly number[], target: readonly number[]): Promise<void> {
    const state = getBacteriaState(deviceId).patch;
    const project = readBacteriaFactoryPatchTarget(deviceId, CROSSOVER_FREQ_KEYS);
    if (!project) {
        return;
    }
    const { deviceState, parameterValues } = project.state;
    const order = inRestoreOrder(saved, target, state.bandCount);
    const before = Object.fromEntries(order.map(([key]) => [key, parameterValues[key] ?? null]));
    for (const [key] of order) {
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
                before: { name: state.name, deviceState, parameterValues: before },
                after: { name: state.name, deviceState, parameterValues: Object.fromEntries(order) },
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
