import { readExportedLoopRegion } from './exportDriver';
import { HarnessError } from './harnessError';
import { barToBeat, loopDragXs } from './rulerCalibration';
import {
    calibrateRuler,
    describeSpan,
    dragLoopOnRuler,
    isPlaying,
    pressStop,
    readPlayheadBeat,
    seekToBeat,
    setLoopEnabled,
    zoomToFit,
    type CalibrationRecord,
    type SeekResult,
} from './transportDriver';

import type { RunContext } from './runContext';

/** Calibrates once per session: zoom fits the project, and nothing may change zoom or scroll afterwards. */
export async function ensureCalibration(context: RunContext): Promise<CalibrationRecord> {
    if (context.state.calibration !== null) {
        return context.state.calibration;
    }
    if (await isPlaying(context.page)) {
        await pressStop(context.page);
    }
    await zoomToFit(context.page);
    const calibration = await calibrateRuler(context.page);
    context.state.calibration = calibration;
    context.record.calibration = { ...calibration, span: describeSpan(calibration, calibration.rulerWidth) };
    return calibration;
}

/** Bar 1 sits at or left of the ruler's first pixel, so it is reached with Stop, which resets to the start. */
async function seekToStart(context: RunContext): Promise<SeekResult> {
    await pressStop(context.page);
    const observedBeat = await readPlayheadBeat(context.page);
    if (observedBeat !== 0) {
        throw new HarnessError(`Stop left the playhead at beat ${observedBeat}, not 0.`);
    }
    return { requestedBeat: 0, observedBeat, x: 0, recalibrated: false };
}

export async function seekToBar(context: RunContext, bar: number): Promise<SeekResult> {
    if (bar === 1) {
        return seekToStart(context);
    }
    const state = { calibration: await ensureCalibration(context) };
    const result = await seekToBeat(context.page, state, barToBeat(bar));
    context.state.calibration = state.calibration;
    return result;
}

export type SetLoopResult = { startBeat: number; endBeat: number; attempts: number; loopEnabled: boolean };

/**
 * Loop bars `startBar` up to but not including `endBar` (so bars 25 to 29 are beats 96 to
 * 112), which matches the scenario validator's `endBar > startBar`. The mapping holds only
 * for the constant 4/4 demo fixtures.
 */
export async function setLoopBars(context: RunContext, startBar: number, endBar: number): Promise<SetLoopResult> {
    const wanted = { startBeat: barToBeat(startBar), endBeat: barToBeat(endBar) };
    const observed: string[] = [];
    for (const attempt of [1, 2]) {
        const calibration = await ensureCalibration(context);
        const { startX, endX } = loopDragXs(calibration, wanted.startBeat, wanted.endBeat);
        await dragLoopOnRuler(context.page, startX, endX);
        const region = await readExportedLoopRegion(context.page);
        observed.push(region === null ? 'no loop offered' : `${region.startBeat} -> ${region.endBeat}`);
        if (region !== null && region.startBeat === wanted.startBeat && region.endBeat === wanted.endBeat) {
            await setLoopEnabled(context.page, true);
            context.state.loopBeats = wanted;
            return { ...wanted, attempts: attempt, loopEnabled: true };
        }
        context.state.calibration = null;
    }
    throw new HarnessError(
        `Setting the loop to beats ${wanted.startBeat} -> ${wanted.endBeat} failed twice; the Export dialog showed: ${observed.join('; ')}.`
    );
}
