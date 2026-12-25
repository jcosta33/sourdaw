import { type ReactElement, useEffect, useRef } from 'react';

import { playheadPositionRef } from '#/modules/Transport/stores';
import { cn } from '#/utils/Styles/cn';

import { formatBarBeat } from '../helpers/loopStationProgress';

type LoopStationBarReadoutProps = {
    syncToTransport: boolean;
    isTicking: boolean;
    numerator: number;
    discretePlayheadPosition: number;
};

function formatHeaderText(syncToTransport: boolean, positionBeats: number, numerator: number): string {
    if (!syncToTransport) {
        return 'Free';
    }
    return `Bar ${formatBarBeat(positionBeats, numerator)}`;
}

/** Tick only the header readout while synced playback runs, without re-rendering LoopStationPanel. */
export const LoopStationBarReadout = ({
    syncToTransport,
    isTicking,
    numerator,
    discretePlayheadPosition,
}: LoopStationBarReadoutProps): ReactElement => {
    const readoutRef = useRef<HTMLSpanElement>(null);
    const shouldTick = syncToTransport && isTicking;

    useEffect(() => {
        const updateOnce = (): void => {
            const positionBeats = shouldTick ? playheadPositionRef.current : discretePlayheadPosition;
            const nextText = formatHeaderText(syncToTransport, positionBeats, numerator);
            if (readoutRef.current && readoutRef.current.textContent !== nextText) {
                readoutRef.current.textContent = nextText;
            }
        };
        updateOnce();
        if (!shouldTick) {
            return undefined;
        }
        let raf = 0;
        const tick = (): void => {
            updateOnce();
            raf = window.requestAnimationFrame(tick);
        };
        raf = window.requestAnimationFrame(tick);
        return () => window.cancelAnimationFrame(raf);
    }, [syncToTransport, shouldTick, numerator, discretePlayheadPosition]);

    const initialPositionBeats = shouldTick ? playheadPositionRef.current : discretePlayheadPosition;

    return (
        <span
            ref={readoutRef}
            className={cn(
                'font-mono text-[10px] tabular-nums',
                syncToTransport ? 'text-[var(--color-accent-mint)]' : 'text-muted-foreground'
            )}
            aria-live="polite"
        >
            {formatHeaderText(syncToTransport, initialPositionBeats, numerator)}
        </span>
    );
};
