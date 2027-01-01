import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';

import { clampDriveCurveHandle } from '../../models/BacteriaPatch';
import { getBacteriaState, setBacteriaBandParam } from '../../stores/bacteriaStore';

import { commitBacteriaParameterDrawing } from './commitBacteriaParameterDrawing';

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

    const handles = [
        { name: 'driveCurveX1', value: x1 },
        { name: 'driveCurveY1', value: y1 },
        { name: 'driveCurveX2', value: x2 },
        { name: 'driveCurveY2', value: y2 },
        // Last, so the engine holds the whole curve before it starts using it.
        { name: 'driveCurveDrawn', value: 1 },
    ];

    commitBacteriaParameterDrawing({
        deviceId: target.deviceId,
        groupLabel: 'Draw drive curve',
        values: handles.map(({ name, value }) => ({ paramId: `band${bandIndex}_${name}`, value })),
    });
}
