/**
 * CrossoverDisplay — interactive frequency spectrum with draggable crossover boundaries.
 *
 * Shows band regions with color coding and crossover frequency handles.
 */
import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type BacteriaCrossoverMode } from '../../models/BacteriaPatch';

type CrossoverDisplayProps = {
    bandCount: number;
    crossoverFreqs: number[];
    crossoverMode: BacteriaCrossoverMode;
    activeBand: number;
    onBandSelect: (index: number) => void;
    onCrossoverChange: (index: number, freq: number) => void;
    /** A drag was released. */
    onCrossoverCommit: () => void;
    /** A drag was given up: Escape, a lost pointer, or the display going away. */
    onCrossoverCancel: () => void;
};

type CrossoverDrag = {
    lowest: number;
    highest: number;
    index: number | null;
    startX: number;
    startFreq: number;
    commit: () => void;
    cancel: () => void;
};

function cancelDrag(drag: { current: CrossoverDrag | null }): void {
    const held = drag.current;
    drag.current = null;
    held?.cancel();
}

const BAND_COLORS = [
    'rgba(244,63,94,0.15)', // rose
    'rgba(251,146,60,0.15)', // orange
    'rgba(250,204,21,0.15)', // yellow
    'rgba(74,222,128,0.15)', // green
    'rgba(96,165,250,0.15)', // blue
    'rgba(167,139,250,0.15)', // violet
];

const BAND_BORDER_COLORS = [
    'rgba(244,63,94,0.6)',
    'rgba(251,146,60,0.6)',
    'rgba(250,204,21,0.6)',
    'rgba(74,222,128,0.6)',
    'rgba(96,165,250,0.6)',
    'rgba(167,139,250,0.6)',
];

function freqToX(freq: number, width: number): number {
    const minLog = Math.log10(20);
    const maxLog = Math.log10(MAX_AUDIBLE_FREQ_HZ);
    return ((Math.log10(freq) - minLog) / (maxLog - minLog)) * width;
}

function xToFreq(x: number, width: number): number {
    const minLog = Math.log10(20);
    const maxLog = Math.log10(MAX_AUDIBLE_FREQ_HZ);
    const log = minLog + (x / width) * (maxLog - minLog);
    return Math.round(10 ** log);
}

/** The corner moves as far as the pointer has, so where on the handle it was pressed does not move it. */
function draggedFrequency(drag: CrossoverDrag, clientX: number, width: number): number {
    // Back at the press the corner is exactly what it was, which the pixel round trip would not give.
    if (clientX === drag.startX) {
        return drag.startFreq;
    }
    const x = freqToX(drag.startFreq, width) + clientX - drag.startX;
    return Math.max(MIN_AUDIBLE_FREQ_HZ, Math.min(MAX_AUDIBLE_FREQ_HZ, xToFreq(x, width)));
}

const DISPLAY_HEIGHT = 80;

export const CrossoverDisplay = ({
    bandCount,
    crossoverFreqs,
    crossoverMode,
    activeBand,
    onBandSelect,
    onCrossoverChange,
    onCrossoverCommit,
    onCrossoverCancel,
}: CrossoverDisplayProps): ReactElement => {
    const containerRef = useRef<HTMLDivElement>(null);
    const drag = useRef<CrossoverDrag | null>(null);
    // Track the container width so layout x-positions are computed from the real
    // measured width instead of reading clientWidth during render (which is 0 on
    // first paint before layout, leaving every band/handle mispositioned).
    const [containerWidth, setContainerWidth] = useState(0);

    useLayoutEffect(() => {
        const el = containerRef.current;
        if (!el) {
            return undefined;
        }
        const observer = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry) {
                setContainerWidth(entry.contentRect.width);
            }
        });
        observer.observe(el);
        setContainerWidth(el.clientWidth);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const cancelOnEscape = (e: KeyboardEvent): void => {
            if (e.key === 'Escape' && drag.current) {
                e.preventDefault();
                e.stopPropagation();
                cancelDrag(drag);
            }
        };
        window.addEventListener('keydown', cancelOnEscape, true);
        return () => {
            window.removeEventListener('keydown', cancelOnEscape, true);
            cancelDrag(drag);
        };
    }, []);

    // Until the container is measured, fall back to a nominal width so the first
    // render still produces finite positions.
    const layoutWidth = containerWidth > 0 ? containerWidth : 800;

    const handlePointerDown = (e: React.PointerEvent, index: number): void => {
        e.stopPropagation();
        const onScreen = crossoverFreqs.slice(0, Math.max(0, bandCount - 1));
        // Only an on-screen corner has a handle to press.
        const grabbed = onScreen[index] ?? MIN_AUDIBLE_FREQ_HZ;
        const lowest = onScreen.indexOf(grabbed);
        const highest = onScreen.lastIndexOf(grabbed);
        drag.current = {
            lowest,
            highest,
            // Corners on one value are told apart by which way the drag sets off.
            index: lowest === highest ? index : null,
            startX: e.clientX,
            startFreq: grabbed,
            commit: onCrossoverCommit,
            cancel: onCrossoverCancel,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
    };

    const handlePointerMove = (e: React.PointerEvent): void => {
        const held = drag.current;
        const rect = containerRef.current?.getBoundingClientRect();
        if (!held || !rect) {
            return;
        }
        if (held.index === null) {
            if (e.clientX === held.startX) {
                return;
            }
            held.index = e.clientX < held.startX ? held.lowest : held.highest;
        }
        onCrossoverChange(held.index, draggedFrequency(held, e.clientX, rect.width));
    };

    const handlePointerUp = (): void => {
        const held = drag.current;
        drag.current = null;
        held?.commit();
    };

    const handleBandClick = (e: React.PointerEvent): void => {
        if (drag.current !== null) {
            return;
        }
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) {
            return;
        }
        const x = e.clientX - rect.left;
        const freq = xToFreq(x, rect.width);

        // Determine which band was clicked
        for (let i = 0; i < bandCount; i++) {
            const lo = i === 0 ? 20 : crossoverFreqs[i - 1]!;
            const hi = i === bandCount - 1 ? MAX_AUDIBLE_FREQ_HZ : crossoverFreqs[i]!;
            if (freq >= lo && freq <= hi) {
                onBandSelect(i);
                break;
            }
        }
    };

    return (
        <div
            ref={containerRef}
            className="relative w-full shrink-0 cursor-pointer select-none"
            style={{
                height: DISPLAY_HEIGHT,
                background: 'linear-gradient(180deg, var(--surface-base) 0%, var(--surface-default) 100%)',
                borderBottom: '1px solid rgba(255,249,242,0.05)',
            }}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={() => cancelDrag(drag)}
            // A release has already ended the drag, so only a capture taken away mid-drag cancels here.
            onLostPointerCapture={() => cancelDrag(drag)}
            onPointerDown={handleBandClick}
        >
            {/* Frequency grid */}
            {[100, 1000, 10000].map((freq) => {
                const x = freqToX(freq, layoutWidth);
                return (
                    <div
                        key={freq}
                        className="absolute top-0 pointer-events-none"
                        style={{ left: x, width: 1, height: DISPLAY_HEIGHT, background: 'rgba(255,249,242,0.04)' }}
                    >
                        <span className="absolute bottom-0.5 left-1 text-[10px] text-muted-foreground font-mono">
                            {freq >= 1000 ? `${freq / 1000}k` : freq}
                        </span>
                    </div>
                );
            })}

            {/* Band regions */}
            {Array.from({ length: bandCount }, (_, i) => {
                const lo = freqToX(i === 0 ? 20 : crossoverFreqs[i - 1]!, layoutWidth);
                const hi = freqToX(i === bandCount - 1 ? MAX_AUDIBLE_FREQ_HZ : crossoverFreqs[i]!, layoutWidth);
                return (
                    <div
                        key={i}
                        className="absolute top-0 pointer-events-none"
                        style={{
                            left: lo,
                            width: Math.max(0, hi - lo),
                            height: DISPLAY_HEIGHT,
                            background: BAND_COLORS[i % BAND_COLORS.length],
                            borderLeft:
                                i > 0 ? `1px solid ${BAND_BORDER_COLORS[i % BAND_BORDER_COLORS.length]}` : undefined,
                            opacity: activeBand === i ? 1 : 0.5,
                        }}
                    />
                );
            })}

            {/* Labels stay outside the dimmed regions so inactive-band text remains opaque. */}
            {Array.from({ length: bandCount }, (_, i) => {
                const lo = freqToX(i === 0 ? 20 : crossoverFreqs[i - 1]!, layoutWidth);
                return (
                    <span
                        key={`band-label-${i}`}
                        className="absolute top-1 text-nano font-bold text-foreground pointer-events-none"
                        style={{ left: lo + 4 }}
                    >
                        {i + 1}
                    </span>
                );
            })}

            {/* Crossover handles */}
            {Array.from({ length: Math.max(0, bandCount - 1) }, (_, i) => {
                const x = freqToX(crossoverFreqs[i]!, layoutWidth);
                return (
                    <div
                        key={`handle-${i}`}
                        className="absolute top-0 cursor-ew-resize"
                        style={{ left: x - 4, width: 8, height: DISPLAY_HEIGHT }}
                        onPointerDown={(e) => handlePointerDown(e, i)}
                    >
                        <div
                            className="absolute left-[3px] top-0 w-0.5 rounded-full"
                            style={{
                                height: DISPLAY_HEIGHT,
                                background: BAND_BORDER_COLORS[(i + 1) % BAND_BORDER_COLORS.length],
                            }}
                        />
                    </div>
                );
            })}

            {/* Mode indicator */}
            <span className="absolute top-1 right-1 text-[6px] text-muted-foreground font-mono uppercase">
                {crossoverMode}
            </span>
        </div>
    );
};
