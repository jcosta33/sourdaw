import { type ReactElement, useEffect, useRef } from 'react';

import { playheadPositionRef } from '#/modules/Transport/stores';

import { type LoopSlot } from '../../stores/loopStationStore';
import { createSlotPlaybackProgressReader } from '../../useCases/loopStation/createSlotPlaybackProgressReader';
import { formatBarBeat, formatLoopProgress } from '../helpers/loopStationProgress';

type LoopSlotProgressReadoutProps = {
    slot: LoopSlot;
    numerator: number;
    discretePlayheadPosition: number;
};

/** Tick only active leaves; playback follows its voice while recording follows the transport. */
export const LoopSlotProgressReadout = ({
    slot,
    numerator,
    discretePlayheadPosition,
}: LoopSlotProgressReadoutProps): ReactElement => {
    const progressRef = useRef<HTMLSpanElement>(null);
    const isActive = slot.state === 'playing' || slot.state === 'recording' || slot.state === 'overdubbing';

    useEffect(() => {
        const readPlayback = slot.state === 'playing' ? createSlotPlaybackProgressReader(slot.id) : null;
        const readText = (): string => {
            if (!readPlayback) {
                return formatLoopProgress(slot, playheadPositionRef.current, numerator);
            }
            const progress = readPlayback();
            if (!progress) {
                return '—';
            }
            const position =
                slot.lengthBeats > 0 ? formatBarBeat(progress.fraction * slot.lengthBeats, numerator) : '—';
            const passes = progress.completedPasses === 1 ? 'pass' : 'passes';
            return `${position}\n${progress.completedPasses} ${passes}`;
        };
        const updateOnce = (): void => {
            const text = readText();
            if (progressRef.current && progressRef.current.textContent !== text) {
                progressRef.current.textContent = text;
            }
        };
        updateOnce();
        if (!isActive) {
            return undefined;
        }
        let raf = 0;
        const tick = (): void => {
            updateOnce();
            raf = window.requestAnimationFrame(tick);
        };
        raf = window.requestAnimationFrame(tick);
        return () => window.cancelAnimationFrame(raf);
    }, [slot, numerator, isActive, discretePlayheadPosition]);

    return (
        <span
            ref={progressRef}
            data-testid="loop-slot-progress"
            className="ml-auto shrink-0 whitespace-pre-line text-right font-mono text-[9px] leading-[10px] text-muted-foreground tabular-nums"
        >
            {formatLoopProgress(slot, discretePlayheadPosition, numerator)}
        </span>
    );
};
