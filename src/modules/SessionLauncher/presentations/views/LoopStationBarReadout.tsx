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

function formatHeaderValue(syncToTransport: boolean, positionBeats: number, numerator: number): string {
    if (!syncToTransport) {
        return 'Free';
    }
    return formatBarBeat(positionBeats, numerator);
}

/** Tick only the header readout while synced playback runs, without re-rendering LoopStationPanel. */
export const LoopStationBarReadout = ({
    syncToTransport,
    isTicking,
    numerator,
    discretePlayheadPosition,
}: LoopStationBarReadoutProps): ReactElement => {
    const valueRef = useRef<HTMLSpanElement>(null);
    const shouldTick = syncToTransport && isTicking;

    useEffect(() => {
        const updateOnce = (): void => {
            const positionBeats = shouldTick ? playheadPositionRef.current : discretePlayheadPosition;
            const nextText = formatHeaderValue(syncToTransport, positionBeats, numerator);
            if (valueRef.current && valueRef.current.textContent !== nextText) {
                valueRef.current.textContent = nextText;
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
            className="daw-recess flex h-[26px] w-[88px] shrink-0 items-center justify-between rounded-sm px-[9px] text-dense"
            aria-live="polite"
            aria-atomic="true"
        >
            {syncToTransport ? <span className="text-text-tertiary">Bar </span> : null}
            <span
                ref={valueRef}
                className={cn('ml-auto text-sm tabular-nums', syncToTransport ? 'text-lit' : 'text-text-tertiary')}
            >
                {formatHeaderValue(syncToTransport, initialPositionBeats, numerator)}
            </span>
        </span>
    );
};
