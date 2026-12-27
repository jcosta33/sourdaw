import { type RefObject, useEffect, useRef } from 'react';

import { playheadPositionRef } from '#/modules/Transport/stores';

import { type AutomationLane } from '../../../../models/AutomationViewTypes';
import { formatParameterValue } from '../../../helpers/automationLaneConstants';

import { valueAtBeat } from './rowGeometry';

export type AutomationLaneTransportState = {
    playheadPosition: number;
    isPlaying: boolean;
};

type LanePlayheadReadoutOptions = {
    lane: AutomationLane;
    parameterUnit: string | undefined;
    transport: AutomationLaneTransportState;
};

type LanePlayheadReadout = {
    currentValue: number | null;
    currentValueRef: RefObject<HTMLSpanElement | null>;
};

const READOUT_INTERVAL_MS = 1000 / 60;

/**
 * Value at the playhead, for the header readout.
 *
 * The clock is `playheadPositionRef`, NOT `transportStore.playheadPosition`.
 * The store is written on exactly four events — start, stop, pause, seek —
 * and notably NOT on loop wrap, so a readout driven by it freezes at the beat
 * playback started from while the audible automation sweeps on. The ref is the
 * ~100 Hz channel the scheduler writes, so it matches what the user hears.
 *
 * This render-time read seeds the first paint only. The ref is invisible to
 * React (and to the Compiler's memoization), so the effect below owns every
 * subsequent update.
 */
export const useLanePlayheadReadout = ({
    lane,
    parameterUnit,
    transport,
}: LanePlayheadReadoutOptions): LanePlayheadReadout => {
    const currentValueRef = useRef<HTMLSpanElement>(null);
    const currentValue = valueAtBeat(lane.points, playheadPositionRef.current);

    // Writes the readout text directly: re-rendering the lane to move a two-glyph
    // badge would repaint the whole SVG curve at frame rate.
    useEffect(() => {
        const paintOnce = (): void => {
            const element = currentValueRef.current;
            if (!element) {
                return;
            }
            const value = valueAtBeat(lane.points, playheadPositionRef.current);
            if (value === null) {
                return;
            }
            const text = formatParameterValue(value, lane.parameterId, parameterUnit, {
                minValue: lane.minValue,
                maxValue: lane.maxValue,
            });
            if (element.textContent !== text) {
                element.textContent = text;
            }
        };

        // Discrete moves (start, stop, pause, seek) re-run this effect; repaint for them.
        paintOnce();

        if (!transport.isPlaying) {
            return undefined;
        }

        // Throttled to the same 60 Hz as `PlayheadDisplay`: rAF fires at the
        // display's refresh rate, and this runs once per visible lane.
        let rafId = 0;
        let lastPaintedAt: number | null = null;
        const loop = (frameTimestamp: number): void => {
            if (lastPaintedAt === null) {
                paintOnce();
                lastPaintedAt = frameTimestamp;
            } else {
                const elapsed = frameTimestamp - lastPaintedAt;
                if (elapsed >= READOUT_INTERVAL_MS) {
                    paintOnce();
                    lastPaintedAt = frameTimestamp - (elapsed % READOUT_INTERVAL_MS);
                }
            }
            rafId = requestAnimationFrame(loop);
        };
        rafId = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(rafId);
    }, [
        transport.isPlaying,
        transport.playheadPosition,
        lane.points,
        lane.parameterId,
        lane.minValue,
        lane.maxValue,
        parameterUnit,
    ]);

    return { currentValue, currentValueRef };
};
