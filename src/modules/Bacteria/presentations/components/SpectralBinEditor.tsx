/**
 * SpectralBinEditor — bin-level spectral gate editor.
 *
 * Visual editor for controlling spectral processing at the FFT bin level.
 * Users can draw threshold curves per frequency band.
 */
import { type PointerEvent, type ReactElement, useRef, useState } from 'react';

import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { readScreenPointer } from '../helpers/readScreenPointer';
import { GRID_CLASS_NAME, LINE_CLASS_NAME, MARK_CLASS_NAME } from '../helpers/shapePaint';

import { ShapeEditorFrame } from './ShapeEditorFrame';

type SpectralBinEditorProps = {
    numBins?: number;
    binValues: number[]; // 0-1 per bin (gate threshold)
    onBinValuesChange: (values: number[]) => void;
};

/** The band under the bars that holds the frequency labels, in CSS pixels. */
const LABEL_BAND_PX = 16;
/** A bar's share of its bin's width; the rest is the gap between bars. */
const BAR_SHARE = 0.85;

const FREQUENCY_MARKS = [
    { frequency: 100, label: '100' },
    { frequency: 500, label: '500' },
    { frequency: 1000, label: '1k' },
    { frequency: 5000, label: '5k' },
    { frequency: 10000, label: '10k' },
].map(({ frequency, label }) => ({
    label,
    percent:
        (Math.log10(frequency / MIN_AUDIBLE_FREQ_HZ) / Math.log10(MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ)) * 100,
}));

function useBinPainting({ numBins = 64, binValues: initialValues, onBinValuesChange }: SpectralBinEditorProps) {
    const resolveValues = (): number[] =>
        initialValues.length === numBins ? initialValues : Array.from({ length: numBins }, () => 0.5);

    // Content signature of the controlled props. Bin values are quantized
    // numbers (never NaN/object), so a join is a faithful content key.
    const controlledSignature = `${numBins}:${initialValues.join(',')}`;

    const [values, setValues] = useState<number[]>(resolveValues);
    // Re-sync local edits to the controlled props only when their *content*
    // changes. The live mount passes a fresh `binValues={[]}` literal on every
    // parent render, so a re-sync keyed on the array identity would re-fire each
    // render and clobber in-progress edits. Tracking the last-synced content
    // signature and adjusting state during render (React's recommended "reset
    // state on prop change" pattern) re-syncs on real content changes only,
    // with no dependency on the unstable array reference.
    const lastSignatureRef = useRef(controlledSignature);
    if (lastSignatureRef.current !== controlledSignature) {
        lastSignatureRef.current = controlledSignature;
        setValues(resolveValues());
    }

    const drawingRef = useRef(false);

    const updateBinsFromPointer = (event: PointerEvent<HTMLDivElement>): void => {
        const pointer = readScreenPointer(event);
        if (!pointer || pointer.height <= LABEL_BAND_PX) {
            return;
        }

        const binIdx = Math.floor(pointer.x / (pointer.width / numBins));
        if (binIdx < 0 || binIdx >= numBins) {
            return;
        }

        const value = Math.max(0, Math.min(1, 1 - pointer.y / (pointer.height - LABEL_BAND_PX)));
        const newValues = [...values];

        // Paint with a brush (affect neighboring bins for smoother editing)
        for (let offset = -1; offset <= 1; offset++) {
            const idx = binIdx + offset;
            if (idx >= 0 && idx < numBins) {
                const falloff = 1.0 - Math.abs(offset) * 0.3;
                newValues[idx] = value * falloff + (newValues[idx] ?? 0.5) * (1 - falloff);
            }
        }

        setValues(newValues);
    };

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        drawingRef.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        updateBinsFromPointer(event);
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        if (!drawingRef.current) {
            return;
        }
        updateBinsFromPointer(event);
    };

    const onPointerUp = (): void => {
        if (drawingRef.current) {
            drawingRef.current = false;
            onBinValuesChange(values);
        }
    };

    const onPointerCancel = (): void => {
        drawingRef.current = false;
    };

    return { values, pointer: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel } };
}

const BinBars = ({ values, numBins }: { values: number[]; numBins: number }): ReactElement => {
    const bins = Array.from({ length: numBins }, (_, bin) => ({ bin, value: values[bin] ?? 0.5 }));
    const tops = bins.map(({ bin, value }) => `${bin + 0.5} ${100 - value * 100}`);

    return (
        <svg
            role="img"
            aria-label="Spectral gate bins"
            viewBox={`0 0 ${numBins} 100`}
            preserveAspectRatio="none"
            className="absolute inset-x-0 top-0 w-full"
            style={{ height: `calc(100% - ${LABEL_BAND_PX}px)` }}
        >
            {bins.map(({ bin, value }) => (
                <rect
                    key={bin}
                    data-slot="bin-bar"
                    x={bin}
                    y={100 - value * 100}
                    width={BAR_SHARE}
                    height={value * 100}
                    fillOpacity={0.75}
                    className={MARK_CLASS_NAME}
                />
            ))}
            <path
                data-slot="shape-curve"
                d={`M${tops.join('L')}`}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeWidth={2.2}
                strokeLinejoin="round"
                className={LINE_CLASS_NAME}
            />
        </svg>
    );
};

const FrequencyMarks = (): ReactElement => (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full">
        {FREQUENCY_MARKS.map(({ label, percent }) => (
            <g key={label}>
                <line x1={`${percent}%`} y1="0" x2={`${percent}%`} y2="100%" className={GRID_CLASS_NAME} />
                <text
                    x={`${percent}%`}
                    y="100%"
                    dx={3}
                    dy={-4}
                    className="fill-screen-label stroke-screen font-display text-[11px] [paint-order:stroke] [stroke-width:3px] forced-colors:fill-[CanvasText] forced-colors:stroke-[Canvas]"
                >
                    {label}
                </text>
            </g>
        ))}
    </svg>
);

export const SpectralBinEditor = (props: SpectralBinEditorProps): ReactElement => {
    const { numBins = 64 } = props;
    const { values, pointer } = useBinPainting(props);

    return (
        <ShapeEditorFrame title="Spectral gate" pointer={pointer}>
            <BinBars values={values} numBins={numBins} />
            <FrequencyMarks />
        </ShapeEditorFrame>
    );
};
