import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppActionBatch } from '#/modules/Command/useCases';

import { clampDriveCurveHandle } from '../../models/BacteriaPatch';
import { getBacteriaState, setBacteriaBandParam } from '../../stores/bacteriaStore';

import { paramBatcher } from './helpers';

type BacteriaDriveCurve = { x1: number; y1: number; x2: number; y2: number };

/**
 * Give one band the drive curve its `custom` distortion shapes with.
 *
 * One drawing is one undo step: the numbers that differ from what the project
 * holds are committed together as `setDeviceParameter` actions, which reach the
 * document and the engine. A band that never held a curve stores all five, and
 * undoing that removes them again, which means not drawn.
 */
export function drawBacteriaDriveCurveWithAudio(deviceId: string, bandIndex: number, curve: BacteriaDriveCurve): void {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    const bands = getBacteriaState(deviceId).patch.bands;
    if (bandIndex < 0 || bandIndex >= bands.length) {
        return;
    }
    if (![curve.x1, curve.y1, curve.x2, curve.y2].every((value) => Number.isFinite(value))) {
        return;
    }

    const x1 = clampDriveCurveHandle(curve.x1);
    const y1 = clampDriveCurveHandle(curve.y1);
    const x2 = clampDriveCurveHandle(curve.x2);
    const y2 = clampDriveCurveHandle(curve.y2);

    setBacteriaBandParam(deviceId, bandIndex, 'driveCurveDrawn', true);
    setBacteriaBandParam(deviceId, bandIndex, 'driveCurveX1', x1);
    setBacteriaBandParam(deviceId, bandIndex, 'driveCurveY1', y1);
    setBacteriaBandParam(deviceId, bandIndex, 'driveCurveX2', x2);
    setBacteriaBandParam(deviceId, bandIndex, 'driveCurveY2', y2);

    const stored = storedParameterValues(target.deviceId);
    const changed = [
        { name: 'driveCurveX1', value: x1 },
        { name: 'driveCurveY1', value: y1 },
        { name: 'driveCurveX2', value: x2 },
        { name: 'driveCurveY2', value: y2 },
        // Last, so the engine holds the whole curve before it starts using it.
        { name: 'driveCurveDrawn', value: 1 },
    ]
        .map(({ name, value }) => ({ paramId: `band${bandIndex}_${name}`, value }))
        .filter(({ paramId, value }) => stored[paramId] !== value);

    for (const { paramId } of changed) {
        paramBatcher.cancel(`${target.deviceId}:${paramId}`);
    }
    if (changed.length === 0) {
        return;
    }

    void executeUserAppActionBatch(
        changed.map(({ paramId, value }) => ({
            type: 'setDeviceParameter' as const,
            payload: { deviceId: target.deviceId, paramId, value, automationRecordingPolicy: 'suppressed' as const },
        })),
        { groupLabel: 'Draw drive curve' }
    );
}

function storedParameterValues(deviceId: string): Record<string, number> {
    const device = trackStore.value?.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    return device?.parameterValues ?? {};
}
