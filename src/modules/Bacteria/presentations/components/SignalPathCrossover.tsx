import { type KeyboardEvent, type PointerEvent, type ReactElement, useRef } from 'react';

import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { cn } from '#/utils/Styles/cn';

import { type BacteriaCrossoverMode } from '../../models/BacteriaPatch';
import {
    CURVE_BASE_X,
    crossoverCurve,
    frequencyAtY,
    frequencyLabelRows,
    frequencyY,
    moveCrossover,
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
};

export const SignalPathCurves = ({ chosenBand, playing, ...split }: CurvesProps): ReactElement => (
    <>
        {playing.map((live, band) => {
            const curve = crossoverCurve(split, band);
            const chosen = band === chosenBand;
            return (
                <g key={BAND_COLOUR_CLASS_NAMES[band]} className={live ? BAND_COLOUR_CLASS_NAMES[band] : undefined}>
                    <path
                        d={`${curve}L${CURVE_BASE_X} ${LANES_BOTTOM}L${CURVE_BASE_X} ${LANES_TOP}Z`}
                        className={cn(
                            live ? 'fill-[color-mix(in_srgb,var(--part-color)_22%,transparent)]' : 'fill-choice-fill',
                            chosen ? null : 'opacity-55',
                            'forced-colors:fill-none'
                        )}
                    />
                    <path
                        data-curve=""
                        d={curve}
                        className={cn('fill-none', strandClassName(live ? 'live' : 'off', chosen))}
                        strokeWidth={1.2}
                    />
                </g>
            );
        })}
    </>
);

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

type HandleProps = {
    index: number;
    hz: number;
    onMove: (hz: number) => void;
    onGestureEnd: () => void;
};

const SignalPathHandle = ({ index, hz, onMove, onGestureEnd }: HandleProps): ReactElement => {
    const dragging = useRef(false);

    const drag = (event: PointerEvent<HTMLDivElement>): void => {
        const box = event.currentTarget.closest('[data-signal-path]')?.getBoundingClientRect();
        if (dragging.current && box) {
            onMove(frequencyAtY(event.clientY - box.top));
        }
    };

    const release = (): void => {
        if (dragging.current) {
            dragging.current = false;
            onGestureEnd();
        }
    };

    const step = (event: KeyboardEvent): void => {
        const target = keyTarget(event, hz);
        if (target === undefined) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        onMove(target);
        onGestureEnd();
    };

    return (
        <div
            role="slider"
            tabIndex={0}
            aria-label={`Crossover ${index + 1}`}
            aria-orientation="vertical"
            aria-valuemin={MIN_AUDIBLE_FREQ_HZ}
            aria-valuemax={MAX_AUDIBLE_FREQ_HZ}
            aria-valuenow={Math.round(hz)}
            aria-valuetext={spokenFrequency(hz)}
            className="group pointer-events-auto absolute h-[14px] w-[144px] cursor-ns-resize touch-none outline-none"
            style={{ left: 50, top: frequencyY(hz) - 7 }}
            onPointerDown={(event) => {
                dragging.current = true;
                event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={drag}
            onPointerUp={release}
            onPointerCancel={release}
            onKeyDown={step}
        >
            <span className="absolute inset-x-[10px] top-[6.5px] h-px bg-text-tertiary forced-colors:bg-[CanvasText]" />
            <span className="absolute top-[3px] left-[130px] size-[8px] rounded-full border border-text-primary bg-screen group-focus-visible:outline-1 group-focus-visible:outline-offset-2 group-focus-visible:outline-ring group-focus-visible:outline-solid forced-colors:border-[CanvasText]" />
        </div>
    );
};

type HandlesProps = {
    frequencies: readonly number[];
    bandCount: number;
    onChange: (index: number, frequencies: number[]) => void;
    onGestureEnd: () => void;
};

export const SignalPathHandles = ({ frequencies, bandCount, onChange, onGestureEnd }: HandlesProps): ReactElement => {
    const corners = frequencies.slice(0, bandCount - 1);
    const rows = frequencyLabelRows(corners);
    const lastRow = rows.at(-1) ?? LANES_TOP;

    return (
        <div className="pointer-events-none absolute inset-0 text-[11px] leading-[14px] tabular-nums">
            <span className="absolute left-4 text-text-tertiary" style={{ top: LANES_TOP - 3 }}>
                20
            </span>
            {lastRow > LANES_BOTTOM - 13 ? null : (
                <span className="absolute left-4 whitespace-nowrap text-text-tertiary" style={{ top: 311 }}>
                    20 kHz
                </span>
            )}
            {corners.map((hz, index) => (
                <div key={BAND_COLOUR_CLASS_NAMES[index]}>
                    <span className="absolute left-4 text-text-primary" style={{ top: (rows[index] ?? 0) - 11 }}>
                        {shortFrequency(hz)}
                    </span>
                    <SignalPathHandle
                        index={index}
                        hz={hz}
                        onMove={(next) => onChange(index, moveCrossover(frequencies, index, next))}
                        onGestureEnd={onGestureEnd}
                    />
                </div>
            ))}
        </div>
    );
};
