import { type KeyboardEvent, type ReactElement } from 'react';

import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { cn } from '#/utils/Styles/cn';

import { type BacteriaCrossoverMode } from '../../models/BacteriaPatch';
import {
    cornerAt,
    CURVE_BASE_X,
    CURVE_PEAK_X,
    crossoverCurve,
    frequencyLabelRows,
    frequencyY,
    shortFrequency,
    spokenFrequency,
    stepFrequency,
} from '../helpers/signalPathCrossover';
import { BAND_COLOUR_CLASS_NAMES, LANES_BOTTOM, LANES_TOP } from '../helpers/signalPathLayout';
import { type CrossoverMoveActions, type HandleHold, useCrossoverDrag, useHeldHandle } from '../hooks/useCrossoverDrag';

import { strandClassName } from './SignalPathStrand';

/** An arrow moves a semitone, with Shift an eighth of that. */
const COARSE_STEPS_PER_OCTAVE = 12;
const FINE_STEPS_PER_OCTAVE = 96;

type CurvesProps = {
    bandCount: number;
    frequencies: readonly number[];
    slope: number;
    crossoverType: BacteriaCrossoverMode;
    correctedLinear: boolean;
    chosenBand: number;
    /** Which bands play, one flag for each shown band. */
    playing: readonly boolean[];
    /** How far right a band's passband stands. */
    peakX?: number;
    onChooseBand: (band: number) => void;
};

type SplitCurveProps = Omit<CurvesProps, 'chosenBand' | 'playing' | 'peakX'> & {
    band: number;
    live: boolean;
    chosen: boolean;
};

/** One band's curve, from single values, so that a new meter level leaves it as it was. */
const SplitCurve = ({
    band,
    live,
    chosen,
    bandCount,
    frequencies,
    slope,
    crossoverType,
    correctedLinear,
    onChooseBand,
}: SplitCurveProps): ReactElement => {
    const curve = crossoverCurve({ bandCount, frequencies, slope, crossoverType, correctedLinear }, band);

    return (
        <g className={live ? BAND_COLOUR_CLASS_NAMES[band] : undefined}>
            <path
                aria-hidden="true"
                data-area={band}
                d={`${curve}L${CURVE_BASE_X} ${LANES_BOTTOM}L${CURVE_BASE_X} ${LANES_TOP}Z`}
                className={cn(
                    'cursor-pointer [pointer-events:fill]',
                    live ? 'fill-[color-mix(in_srgb,var(--part-color)_22%,transparent)]' : 'fill-choice-fill',
                    chosen ? null : 'opacity-55',
                    'forced-colors:fill-none'
                )}
                onClick={() => onChooseBand(band)}
            />
            <path
                data-curve=""
                d={curve}
                className={cn('pointer-events-none fill-none', strandClassName(live ? 'live' : 'off', chosen))}
                strokeWidth={1.2}
                vectorEffect="non-scaling-stroke"
            />
        </g>
    );
};

export const SignalPathCurves = ({
    chosenBand,
    playing,
    peakX = CURVE_PEAK_X,
    ...split
}: CurvesProps): ReactElement => {
    // Stretched sideways from the base line; the frequency axis stays put.
    const stretch = (peakX - CURVE_BASE_X) / (CURVE_PEAK_X - CURVE_BASE_X);

    return (
        <g transform={`matrix(${stretch} 0 0 1 ${CURVE_BASE_X * (1 - stretch)} 0)`}>
            {playing.map((live, band) => (
                <SplitCurve
                    key={BAND_COLOUR_CLASS_NAMES[band]}
                    {...split}
                    band={band}
                    live={live}
                    chosen={band === chosenBand}
                />
            ))}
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

type HandleProps = CrossoverMoveActions & {
    index: number;
    /** The corners on screen. */
    corners: readonly number[];
    peakX: number;
    hold: HandleHold;
};

const SignalPathHandle = ({ index, corners, peakX, hold, onChange, onCommit, onCancel }: HandleProps): ReactElement => {
    const pointerHandlers = useCrossoverDrag({ index, corners, hold, onChange, onCommit, onCancel });
    const hz = corners[index] ?? MIN_AUDIBLE_FREQ_HZ;
    const lowest = cornerAt(corners, index, MIN_AUDIBLE_FREQ_HZ);
    const highest = cornerAt(corners, index, MAX_AUDIBLE_FREQ_HZ);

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
            {...pointerHandlers}
            onKeyDown={step}
        >
            <span className="absolute inset-x-[10px] top-[6.5px] h-px bg-text-tertiary forced-colors:bg-[CanvasText]" />
            <span className="absolute top-[3px] right-[6px] size-[8px] rounded-full border border-text-primary bg-screen group-focus-visible:outline-1 group-focus-visible:outline-offset-2 group-focus-visible:outline-ring group-focus-visible:outline-solid forced-colors:border-[CanvasText]" />
        </div>
    );
};

type HandlesProps = CrossoverMoveActions & {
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
    const hold = useHeldHandle();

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
                        hold={hold}
                        onChange={onChange}
                        onCommit={onCommit}
                        onCancel={onCancel}
                    />
                </div>
            ))}
        </div>
    );
};
