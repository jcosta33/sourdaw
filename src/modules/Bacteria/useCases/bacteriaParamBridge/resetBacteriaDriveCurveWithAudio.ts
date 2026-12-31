import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';

import { DEFAULT_BAND } from '../../models/BacteriaPatch';
import { getBacteriaState, setBacteriaBandParam } from '../../stores/bacteriaStore';

import { commitBacteriaParameterDrawing } from './commitBacteriaParameterDrawing';

const HANDLE_KEYS = ['driveCurveX1', 'driveCurveY1', 'driveCurveX2', 'driveCurveY2'] as const;

/**
 * Take one band's drive curve back to undrawn, with the handles where a first
 * drawing starts, as one undo step. A band without a drawn curve is left alone.
 */
export function resetBacteriaDriveCurveWithAudio(deviceId: string, bandIndex: number): void {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    if (!getBacteriaState(deviceId).patch.bands[bandIndex]?.driveCurveDrawn) {
        return;
    }

    setBacteriaBandParam(deviceId, bandIndex, 'driveCurveDrawn', false);
    for (const key of HANDLE_KEYS) {
        setBacteriaBandParam(deviceId, bandIndex, key, DEFAULT_BAND[key]);
    }

    // First, so the engine leaves the curve before its handles move.
    const values = [{ paramId: `band${bandIndex}_driveCurveDrawn`, value: 0 }];
    for (const key of HANDLE_KEYS) {
        values.push({ paramId: `band${bandIndex}_${key}`, value: DEFAULT_BAND[key] });
    }

    commitBacteriaParameterDrawing({ deviceId: target.deviceId, groupLabel: 'Reset drive curve', values });
}
