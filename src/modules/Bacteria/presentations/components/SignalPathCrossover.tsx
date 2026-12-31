import { type KeyboardEvent, type PointerEvent, type ReactElement, useEffect, useRef } from 'react';

import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { cn } from '#/utils/Styles/cn';

import { moveCrossover } from '../../models/BacteriaCrossovers';
import { type BacteriaCrossoverMode } from '../../models/BacteriaPatch';
import {
    cornerTakenBy,
    CURVE_BASE_X,
    CURVE_PEAK_X,
    crossoverCurve,
    frequencyAtY,
    frequencyLabelRows,
    frequencyY,
    shortFrequency,
    spokenFrequency,
    stepFrequency,
} from '../helpers/signalPathCrossover';
import { BAND_COLOUR_CLASS_NAMES, LANES_BOTTOM, LANES_TOP } from '../helpers/signalPathLayout';

import { strandClassName } from './SignalPathStrand';

/** An arrow moves a semitone, with Shift an eighth of that. */
const COARSE_STEPS_PER_OCTAVE = 12;
const FINE_STEPS_PER_OCTAVE = 96;

type CurvesProps = {
    bandCount: number;
    frequencies: readonly number[];
    slope: number;
    crossoverType: BacteriaCrossoverMode;
    chosenBand: number;
    /** Which bands play, one flag for each shown band. */
    playing: readonly boolean[];
    /** How far right a band's passband stands. */
    peakX?: number;
    onChooseBand: (band: number) => void;
};

export const SignalPathCurves = ({
    chosenBand,
    playing,
    peakX = CURVE_PEAK_X,
    onChooseBand,
    ...split
}: CurvesProps): ReactElement => {
    // Stretched sideways from the base line; the frequency axis stays put.
    const stretch = (peakX - CURVE_BASE_X) / (CURVE_PEAK_X - CURVE_BASE_X);

    return (
        <g transform={`matrix(${stretch} 0 0 1 ${CURVE_BASE_X * (1 - stretch)} 0)`}>
            {playing.map((live, band) => {
                const curve = crossoverCurve(split, band);
                const chosen = band === chosenBand;
                return (
                    <g
                        key={BAND_COLOUR_CLASS_NAMES[band]}
                        className={live ? BAND_COLOUR_CLASS_NAMES[band] : undefined}
                    >
                        <path
                            aria-hidden="true"
                            data-area={band}
                            d={`${curve}L${CURVE_BASE_X} ${LANES_BOTTOM}L${CURVE_BASE_X} ${LANES_TOP}Z`}
                            className={cn(
                                'cursor-pointer [pointer-events:fill]',
                                live
                                    ? 'fill-[color-mix(in_srgb,var(--part-color)_22%,transparent)]'
                                    : 'fill-choice-fill',
                                chosen ? null : 'opacity-55',
                                'forced-colors:fill-none'
                            )}
                            onClick={() => onChooseBand(band)}
                        />
                        <path
                            data-curve=""
                            d={curve}
                            className={cn(
                                'pointer-events-none fill-none',
                                strandClassName(live ? 'live' : 'off', chosen)
                            )}
                            strokeWidth={1.2}
                            vectorEffect="non-scaling-stroke"
                        />
                    </g>
                );
            })}
        </g>
    );
};

/** Where a key takes a corner, or nothing for a key the slider leaves alone. */
function keyTarget(event: KeyboardEvent, hz: number): number | undefined {
    const perOctave = event.shiftKey ? FINE_STEPS_PER_OCTAVE : COARSE_STEPS_PER_OCTAVE;
    const targets = new Map<string, number>([
        ['ArrowUp', stepFrequency(hz, 1, perOctave)],
        ['ArrowRight', stepFrequency(hz, 1, perOctave)],
        ['ArrowDown', stepFrequency(hz, -1, perOctave)],
        ['ArrowLeft', stepFrequency(hz, -1, perOctave)],
        ['Home', MIN_AUDIBLE_FREQ_HZ],
        ['End', MAX_AUDIBLE_FREQ_HZ],
    ]);
    return targets.get(event.key);
}

/** Where a corner on screen ends up when it is taken to a frequency. */
function cornerAt(corners: readonly number[], index: number, frequency: number): number {
    return moveCrossover(corners, corners.length + 1, index, frequency)[index] ?? frequency;
}

type Drag = {
    pointerId: number;
    pressY: number;
    /** The corners as they stood at the press, which the travel is measured from. */
    start: readonly number[];
    /** The corner that moves, known once the pointer has a direction. */
    taken: number | null;
    cancel: () => void;
};

/** Gives a drag up. One that has not moved a corner has nothing to take back. */
function cancelDrag(drag: { current: Drag | null }): void {
    const held = drag.current;
    drag.current = null;
    if (held && held.taken !== null) {
        held.cancel();
    }
}

type CornerActions = {
    onChange: (index: number, frequency: number) => void;
    /** A move is finished: a released drag or a key step. */
    onCommit: () => void;
    /** A drag was given up: Escape, a lost pointer, or the handle going away. */
    onCancel: () => void;
};

type HandleProps = CornerActions & {
    index: number;
    /** The corners on screen. */
    corners: readonly number[];
    peakX: number;
};

const SignalPathHandle = ({ index, corners, peakX, onChange, onCommit, onCancel }: HandleProps): ReactElement => {
    const drag = useRef<Drag | null>(null);
    const hz = corners[index] ?? MIN_AUDIBLE_FREQ_HZ;
    const lowest = cornerAt(corners, index, MIN_AUDIBLE_FREQ_HZ);
    const highest = cornerAt(corners, index, MAX_AUDIBLE_FREQ_HZ);

    useEffect(() => {
        const cancelOnEscape = (event: globalThis.KeyboardEvent): void => {
            if (event.key === 'Escape' && drag.current) {
                event.preventDefault();
                event.stopPropagation();
                cancelDrag(drag);
            }
        };
        window.addEventListener('keydown', cancelOnEscape, true);
        return () => {
            window.removeEventListener('keydown', cancelOnEscape, true);
            cancelDrag(drag);
        };
    }, []);

    const grab = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.button !== 0 || drag.current) {
            return;
        }
        drag.current = {
            pointerId: event.pointerId,
            pressY: event.clientY,
            start: corners,
            taken: null,
            cancel: onCancel,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    const move = (event: PointerEvent<HTMLDivElement>): void => {
        const held = drag.current;
        if (held?.pointerId !== event.pointerId || (held.taken === null && event.clientY === held.pressY)) {
            return;
        }
        const travel = event.clientY - held.pressY;
        // Frequency rises down the screen.
        held.taken ??= cornerTakenBy(held.start, index, travel);
        const pressed = held.start[held.taken] ?? MIN_AUDIBLE_FREQ_HZ;
        // Back at the press the corner is exactly what it was, which the pixel round trip would not give.
        const next =
            travel === 0 ? pressed : cornerAt(held.start, held.taken, frequencyAtY(frequencyY(pressed) + travel));
        onChange(held.taken, next);
    };

    const release = (event: PointerEvent<HTMLDivElement>): void => {
        const held = drag.current;
        if (held?.pointerId !== event.pointerId) {
            return;
        }
        drag.current = null;
        if (held.taken !== null) {
            onCommit();
        }
    };

    const abandon = (event: PointerEvent<HTMLDivElement>): void => {
        if (drag.current?.pointerId === event.pointerId) {
            cancelDrag(drag);
        }
    };

    const step = (event: KeyboardEvent): void => {
        const target = keyTarget(event, hz);
        if (target === undefined) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const next = cornerAt(corners, index, target);
        if (next === hz) {
            return;
        }
        onChange(index, next);
        onCommit();
    };

    return (
        <div
            role="slider"
            tabIndex={0}
            aria-label={`Crossover ${index + 1}`}
            aria-orientation="vertical"
            aria-valuemin={Math.round(lowest)}
            aria-valuemax={Math.round(highest)}
            aria-valuenow={Math.round(hz)}
            aria-valuetext={spokenFrequency(hz)}
            className="group pointer-events-auto absolute h-[14px] cursor-ns-resize touch-none outline-none"
            // From just left of the base line to past the curves' peak, so the ring's centre stands 6px beyond it.
            style={{ left: CURVE_BASE_X - 10, width: peakX + 26 - CURVE_BASE_X, top: frequencyY(hz) - 7 }}
            onPointerDown={grab}
            onPointerMove={move}
            onPointerUp={release}
            onPointerCancel={abandon}
            // A release has already ended the drag, so only a capture taken away mid-drag cancels here.
            onLostPointerCapture={abandon}
            onKeyDown={step}
        >
            <span className="absolute inset-x-[10px] top-[6.5px] h-px bg-text-tertiary forced-colors:bg-[CanvasText]" />
            <span className="absolute top-[3px] right-[6px] size-[8px] rounded-full border border-text-primary bg-screen group-focus-visible:outline-1 group-focus-visible:outline-offset-2 group-focus-visible:outline-ring group-focus-visible:outline-solid forced-colors:border-[CanvasText]" />
        </div>
    );
};

type HandlesProps = CornerActions & {
    frequencies: readonly number[];
    bandCount: number;
    labelLeft?: number;
    peakX?: number;
};

export const SignalPathHandles = ({
    frequencies,
    bandCount,
    labelLeft = 16,
    peakX = CURVE_PEAK_X,
    onChange,
    onCommit,
    onCancel,
}: HandlesProps): ReactElement => {
    const corners = frequencies.slice(0, bandCount - 1);
    const rows = frequencyLabelRows(corners);
    const lastRow = rows.at(-1) ?? LANES_TOP;

    return (
        <div className="pointer-events-none absolute inset-0 text-[11px] leading-[14px] tabular-nums">
            <span className="absolute text-text-tertiary" style={{ left: labelLeft, top: LANES_TOP - 3 }}>
                20
            </span>
            {lastRow > LANES_BOTTOM - 13 ? null : (
                <span className="absolute whitespace-nowrap text-text-tertiary" style={{ left: labelLeft, top: 311 }}>
                    20 kHz
                </span>
            )}
            {corners.map((hz, index) => (
                <div key={BAND_COLOUR_CLASS_NAMES[index]}>
                    <span
                        className="absolute text-text-primary"
                        style={{ left: labelLeft, top: (rows[index] ?? 0) - 11 }}
                    >
                        {shortFrequency(hz)}
                    </span>
                    <SignalPathHandle
                        index={index}
                        corners={corners}
                        peakX={peakX}
                        onChange={onChange}
                        onCommit={onCommit}
                        onCancel={onCancel}
                    />
                </div>
            ))}
        </div>
    );
};
