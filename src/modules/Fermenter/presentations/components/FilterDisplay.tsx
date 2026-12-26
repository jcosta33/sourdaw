/**
 * The Filter tab's picture: the response of the chosen model to a quiet signal, for the values as they are set.
 * Envelope, LFO, key tracking and slide are left out. Dragging on it sets cutoff and resonance; the Cutoff and
 * Resonance knobs are the keyboard's way.
 */
import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { fermenterFilterResponse } from '../../models/FermenterFilterResponse';
import { filterModelName, filterTypeTitle, filterUsesType } from '../../models/FermenterFilterType';
import { type ReadPatchValue } from '../hooks/readPatchValue';
import { useElementVisible } from '../hooks/useElementVisible';
import { useFilterDrag } from '../hooks/useFilterDrag';
import { useFilterPicture } from '../hooks/useFilterPicture';
import { filterAxisShare } from '../renderers/drawFilterCurve';

import { filterPictureName } from './filterPictureName';
import { formatHertz, formatTenth } from './knobValueText';

const FREQUENCY_LABELS = [
    ['100 Hz', 100],
    ['1 kHz', 1000],
    ['10 kHz', 10_000],
] as const;

type FilterDisplayProps = {
    model: number;
    mode: number;
    cutoff: number;
    resonance: number;
    onCutoffChange: (cutoff: number) => void;
    onResonanceChange: (resonance: number) => void;
    readPatchValue: ReadPatchValue;
};

export const FilterDisplay = ({
    model,
    mode,
    cutoff,
    resonance,
    onCutoffChange,
    onResonanceChange,
    readPatchValue,
}: FilterDisplayProps): ReactElement => {
    const wellRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const headerRef = useRef<HTMLDivElement>(null);
    const visible = useElementVisible(wellRef);
    const setting = { filterModel: model, filterMode: mode, filterCutoff: cutoff, filterResonance: resonance };
    // A ladder past the edge of ringing has no response of its own, so the picture says that it oscillates.
    const selfOscillating = fermenterFilterResponse(setting, []).kind !== 'response';

    useFilterPicture({ canvasRef, headerRef, setting, visible });
    const drag = useFilterDrag({ cutoff, resonance, onCutoffChange, onResonanceChange, readPatchValue });

    return (
        <div
            ref={wellRef}
            data-filter-display
            className={cn(
                'daw-screen relative min-h-[150px] flex-1 shrink-0 overflow-clip rounded-[3px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            {/* In an editor too low to scroll past the picture, a finger's swipe scrolls instead of dragging. */}
            <canvas
                ref={canvasRef}
                role="img"
                aria-label={filterPictureName({ model, mode, cutoff, resonance, selfOscillating })}
                className="absolute inset-0 size-full cursor-grab touch-none [clip-path:inset(1px)] active:cursor-grabbing [@container_editor_(height<400px)]:touch-auto"
                {...drag}
            />
            <div
                ref={headerRef}
                className="pointer-events-none absolute inset-x-3 top-[9px] flex flex-wrap justify-between gap-x-3 text-[11px] leading-[14px] whitespace-nowrap"
            >
                <div className="flex gap-2">
                    <span className="text-device-fermenter">{filterModelName(model)}</span>
                    {filterUsesType(model) ? (
                        <span className="text-screen-label">{filterTypeTitle(model, mode)}</span>
                    ) : null}
                    {selfOscillating ? <span className="text-screen-label">Self-oscillating</span> : null}
                </div>
                <span className="text-[11px] text-screen-label">
                    {formatHertz(cutoff)}, resonance {formatTenth(resonance)}
                </span>
            </div>
            {FREQUENCY_LABELS.map(([label, frequency]) => (
                <span
                    key={label}
                    className="pointer-events-none absolute bottom-[3px] -translate-x-1/2 text-[11px] leading-[14px] whitespace-nowrap text-screen-label"
                    style={{ left: `${filterAxisShare(frequency) * 100}%` }}
                >
                    {label}
                </span>
            ))}
        </div>
    );
};
