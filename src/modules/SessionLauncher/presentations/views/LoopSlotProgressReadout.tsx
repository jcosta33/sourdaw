import { type ReactElement, useEffect, useRef } from 'react';

import { playheadPositionRef } from '#/modules/Transport/stores';
import { cn } from '#/utils/Styles/cn';

import { type LoopSlot } from '../../stores/loopStationStore';
import { createSlotPlaybackProgressReader } from '../../useCases/loopStation/createSlotPlaybackProgressReader';
import { formatBarBeat, formatLoopProgress } from '../helpers/loopStationProgress';

type LoopSlotProgressReadoutProps = {
    slot: LoopSlot;
    numerator: number;
    discretePlayheadPosition: number;
};

type ProgressText = {
    position: string;
    /** Null where no voice reports passes. */
    completedPasses: number | null;
};

function writeText(element: HTMLElement | null, text: string): void {
    if (element && element.textContent !== text) {
        element.textContent = text;
    }
}

/** Tick only active leaves; playback follows its voice while recording follows the transport. */
export const LoopSlotProgressReadout = ({
    slot,
    numerator,
    discretePlayheadPosition,
}: LoopSlotProgressReadoutProps): ReactElement => {
    const positionRef = useRef<HTMLSpanElement>(null);
    const countRef = useRef<HTMLSpanElement>(null);
    const passesRef = useRef<HTMLSpanElement>(null);
    const isPlaying = slot.state === 'playing';
    const isActive = isPlaying || slot.state === 'recording' || slot.state === 'overdubbing';

    useEffect(() => {
        const readPlayback = slot.state === 'playing' ? createSlotPlaybackProgressReader(slot.id) : null;
        const readProgress = (): ProgressText => {
            if (!readPlayback) {
                return {
                    position: formatLoopProgress(slot, playheadPositionRef.current, numerator),
                    completedPasses: null,
                };
            }
            const progress = readPlayback();
            if (!progress) {
                return { position: '—', completedPasses: null };
            }
            const position =
                slot.lengthBeats > 0 ? formatBarBeat(progress.fraction * slot.lengthBeats, numerator) : '—';
            return { position, completedPasses: progress.completedPasses };
        };
        const updateOnce = (): void => {
            const { position, completedPasses } = readProgress();
            writeText(positionRef.current, position);
            if (completedPasses === null) {
                writeText(countRef.current, '');
                writeText(passesRef.current, '');
                return;
            }
            const passes = completedPasses === 1 ? 'pass' : 'passes';
            writeText(countRef.current, `×${String(completedPasses)}`);
            writeText(passesRef.current, `${String(completedPasses)} ${passes}`);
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
            data-testid="loop-slot-progress"
            className={cn('flex gap-[9px] whitespace-nowrap tabular-nums', isPlaying && 'text-text-primary')}
        >
            <span ref={positionRef}>{formatLoopProgress(slot, discretePlayheadPosition, numerator)}</span>
            {isPlaying ? (
                <>
                    <span ref={countRef} aria-hidden="true" />
                    <span ref={passesRef} className="sr-only" />
                </>
            ) : null}
        </span>
    );
};
