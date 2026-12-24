/**
 * Pad grid for Drum mode.
 * 4x4 grid with drag-and-drop reordering, mini-waveform thumbnails,
 * and a flash animation on trigger. Triggers fire at a fixed velocity today;
 * the flash intensity is driven by the pad color, not by velocity.
 */

import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Grid } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { padColorStyle } from '#/utils/UI/padColors';

import type { PadConfig } from '../../models/CrumbsTypes';

type PadGridProps = {
    pads: PadConfig[];
    selectedIndex: number;
    /** Optional per-pad waveform peaks for mini thumbnails (flattened min/max pairs). */
    padPeaks?: (number[] | null)[];
    onSelectPad: (index: number) => void;
    onTriggerPad: (index: number) => (() => void) | undefined;
    onReorderPad?: (fromIndex: number, toIndex: number) => void;
};

type PadHold = { padId: number; index: number; release: () => void };

function releaseHold(holds: Map<string, PadHold>, key: string): void {
    const owner = holds.get(key);
    if (!owner) {
        return;
    }
    holds.delete(key);
    owner.release();
}

function releaseAllHolds(holds: Map<string, PadHold>): void {
    for (const key of holds.keys()) {
        releaseHold(holds, key);
    }
}

export const PadGrid = ({
    pads,
    selectedIndex,
    padPeaks,
    onSelectPad,
    onTriggerPad,
    onReorderPad,
}: PadGridProps): ReactElement => {
    const [dragFrom, setDragFrom] = useState<number | null>(null);
    const [dragOver, setDragOver] = useState<number | null>(null);
    // Flash state is keyed by stable pad.id, not grid index: a reorder mid-flash
    // must keep the flash on the pad that was struck, not on whatever pad now sits
    // at that index.
    const [flashingPads, setFlashingPads] = useState<Record<number, number>>({});
    const flashTimers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
    // Stamps each flash so a superseded timer leaves the newer flash in place.
    const flashSequence = useRef(0);
    const held = useRef(new Map<string, PadHold>());

    function releasePad(key: string, padId: number): void {
        if (held.current.get(key)?.padId === padId) {
            releaseHold(held.current, key);
        }
    }

    useEffect(() => {
        const holds = held.current;
        const blur = (): void => releaseAllHolds(holds);
        const releasePointer = (event: PointerEvent): void => releaseHold(holds, `pointer:${event.pointerId}`);
        window.addEventListener('blur', blur);
        window.addEventListener('pointerup', releasePointer, true);
        window.addEventListener('pointercancel', releasePointer, true);
        return () => {
            window.removeEventListener('blur', blur);
            window.removeEventListener('pointerup', releasePointer, true);
            window.removeEventListener('pointercancel', releasePointer, true);
            releaseAllHolds(holds);
        };
    }, []);

    useEffect(() => {
        const timers = flashTimers.current;
        return () => {
            for (const timer of Object.values(timers)) {
                clearTimeout(timer);
            }
        };
    }, []);

    // Cancel timers for pads that no longer exist (e.g. an instance swap drops a
    // pad.id), so a pending flash timer can never resolve against a removed pad.
    // Any flash key left over from a removed pad is inert — rendering keys by
    // pad.id, so a vanished pad is simply not drawn.
    useEffect(() => {
        const liveIds = new Set(pads.map((pad) => pad.id));
        for (const [key, owner] of held.current) {
            if (pads[owner.index]?.id !== owner.padId) {
                releaseHold(held.current, key);
            }
        }
        for (const key of Object.keys(flashTimers.current)) {
            const id = Number(key);
            if (!liveIds.has(id)) {
                clearTimeout(flashTimers.current[id]);
                delete flashTimers.current[id];
            }
        }
    }, [pads]);

    function handleTrigger(index: number, padId: number, key: string): void {
        if (held.current.has(key)) {
            return;
        }
        const stop = onTriggerPad(index);
        if (stop) {
            held.current.set(key, { padId, index, release: stop });
        }

        flashSequence.current += 1;
        const flashId = flashSequence.current;
        setFlashingPads((prev) => ({ ...prev, [padId]: flashId }));

        // Clear previous timer for this pad
        if (flashTimers.current[padId]) {
            clearTimeout(flashTimers.current[padId]);
        }

        flashTimers.current[padId] = setTimeout(() => {
            setFlashingPads((prev) => {
                if (prev[padId] === flashId) {
                    const next = { ...prev };
                    delete next[padId];
                    return next;
                }
                return prev;
            });
        }, 150);
    }

    return (
        <Grid cols={4} gap={1.5}>
            {pads.map((pad, index) => {
                const isSelected = index === selectedIndex;
                const hasSample = pad.sampleId !== null;
                const isFlashing = flashingPads[pad.id] !== undefined;
                const isDragTarget = dragOver === index && dragFrom !== null && dragFrom !== index;
                const peaks = padPeaks?.[index] ?? null;

                let padClassName = 'border-white/8 bg-white/[0.02] hover:border-white/15 hover:bg-white/[0.04]';
                if (isDragTarget) {
                    padClassName = 'border-white/40 bg-white/[0.1]';
                } else if (isSelected) {
                    padClassName = 'border-white/25 bg-white/[0.06]';
                }

                let padBoxShadow: string | undefined = undefined;
                if (isFlashing) {
                    padBoxShadow =
                        '0 0 20px color-mix(in srgb, var(--pad-line) 53%, transparent), inset 0 0 12px color-mix(in srgb, var(--pad-line) 27%, transparent)';
                } else if (isSelected) {
                    padBoxShadow = '0 0 12px color-mix(in srgb, var(--pad-line) 20%, transparent)';
                }

                return (
                    <Button
                        variant="bare"
                        size="bare"
                        key={pad.id}
                        type="button"
                        draggable={onReorderPad !== undefined}
                        aria-pressed={isSelected}
                        aria-label={`${pad.name}${hasSample ? '' : ' (empty)'}`}
                        className={`pad-tint relative flex aspect-square flex-col items-center justify-center rounded-xl border transition-all ${padClassName}`}
                        style={{
                            ...padColorStyle(pad.color),
                            boxShadow: padBoxShadow,
                        }}
                        onClick={() => onSelectPad(index)}
                        onMouseDown={(e) => e.preventDefault()}
                        onPointerDown={(e) => {
                            if (!e.isPrimary || e.button !== 0) {
                                return;
                            }
                            handleTrigger(index, pad.id, `pointer:${e.pointerId}`);
                        }}
                        onPointerLeave={(e) => releasePad(`pointer:${e.pointerId}`, pad.id)}
                        onLostPointerCapture={(e) => releasePad(`pointer:${e.pointerId}`, pad.id)}
                        onBlur={() => {
                            for (const [key, owner] of held.current) {
                                if (owner.padId === pad.id) {
                                    releaseHold(held.current, key);
                                }
                            }
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                if (!e.repeat) {
                                    onSelectPad(index);
                                    handleTrigger(index, pad.id, `key:${e.key}`);
                                }
                            }
                        }}
                        onKeyUp={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                releasePad(`key:${e.key}`, pad.id);
                            }
                        }}
                        onDragStart={() => setDragFrom(index)}
                        onDragOver={(e) => {
                            e.preventDefault();
                            setDragOver(index);
                        }}
                        onDragLeave={() => setDragOver(null)}
                        onDrop={(e) => {
                            e.preventDefault();
                            if (dragFrom !== null && dragFrom !== index && onReorderPad) {
                                releaseAllHolds(held.current);
                                onReorderPad(dragFrom, index);
                            }
                            setDragFrom(null);
                            setDragOver(null);
                        }}
                        onDragEnd={() => {
                            setDragFrom(null);
                            setDragOver(null);
                        }}
                    >
                        {/* Flash overlay */}
                        {isFlashing ? (
                            <div
                                className="pointer-events-none absolute inset-0 rounded-xl opacity-40 transition-opacity duration-150"
                                style={{ backgroundColor: 'var(--pad-line)' }}
                            />
                        ) : null}

                        {/* Mini waveform thumbnail */}
                        {peaks !== null && peaks.length > 0 ? (
                            <MiniWaveform peaks={peaks} />
                        ) : (
                            <div
                                className="mb-1 size-2 rounded-full"
                                style={{
                                    backgroundColor: hasSample ? 'var(--pad-line)' : 'rgba(255,255,255,0.1)',
                                }}
                            />
                        )}

                        <span className="relative text-[9px] font-medium text-foreground/70">{pad.name}</span>
                    </Button>
                );
            })}
        </Grid>
    );
};

/** Tiny inline waveform rendered as CSS background for each pad. */
const MiniWaveform = ({ peaks }: { peaks: number[] }): ReactElement => {
    const numBins = Math.floor(peaks.length / 2);
    if (numBins === 0) {
        return <div className="mb-1 size-2 rounded-full" />;
    }

    // Build a tiny SVG path for the waveform
    const w = 36;
    const h = 16;
    const mid = h / 2;
    const binWidth = w / numBins;

    let pathD = '';
    for (let i = 0; i < numBins; i++) {
        const min = peaks[i * 2] ?? 0;
        const max = peaks[i * 2 + 1] ?? 0;
        const x = i * binWidth + binWidth / 2;
        const yTop = mid - max * mid;
        const yBot = mid - min * mid;
        pathD += `M${x.toFixed(1)},${yTop.toFixed(1)}L${x.toFixed(1)},${yBot.toFixed(1)}`;
    }

    return (
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="mb-0.5 opacity-60">
            <path d={pathD} className="stroke-(--pad-line)" strokeWidth="1" fill="none" />
        </svg>
    );
};
