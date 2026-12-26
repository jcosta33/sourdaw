/**
 * The Envelopes tab's picture: both envelopes over the four stages, the chosen one with a handle at the end of
 * each timed stage. The knobs under it are the keyboard's way.
 */
import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type EnvelopeSettings, type EnvelopeStage } from '../../models/FermenterEnvelopeShape';
import { useCanvasPicture } from '../hooks/useCanvasPicture';
import { useElementVisible } from '../hooks/useElementVisible';
import { useEnvelopeDrag } from '../hooks/useEnvelopeDrag';
import {
    drawEnvelopes,
    ENVELOPE_MIN_STAGE_PX,
    ENVELOPE_SUSTAIN_SHARE,
    envelopeStageShare,
} from '../renderers/drawEnvelopes';

import { formatPercent, formatSeconds } from './knobValueText';

export type EnvelopeName = 'Amp' | 'Filter';

type EnvelopeDisplayProps = {
    chosen: EnvelopeName;
    amp: EnvelopeSettings;
    filter: EnvelopeSettings;
    /** Writes a stage of the chosen envelope. */
    onChange: (stage: EnvelopeStage, value: number) => void;
    /** A stage of the chosen envelope as the store holds it. */
    readStage: (stage: EnvelopeStage) => number;
};

function pictureName(chosen: EnvelopeName, { attack, decay, sustain, release }: EnvelopeSettings): string {
    return `Envelopes, ${chosen} envelope to drag: attack ${formatSeconds(attack)}, decay ${formatSeconds(decay)}, sustain ${formatPercent(sustain)}, release ${formatSeconds(release)}`;
}

/** The stages' names, each under its stage of the chosen envelope, never narrower than the name. */
const StageNames = ({ settings }: { settings: EnvelopeSettings }): ReactElement => {
    const widthOf = (share: number) => `max(${ENVELOPE_MIN_STAGE_PX}px, ${share * 100}%)`;
    const stages = [
        ['Attack', envelopeStageShare('attack', settings.attack)],
        ['Decay', envelopeStageShare('decay', settings.decay)],
        ['Sustain', ENVELOPE_SUSTAIN_SHARE],
        ['Release', envelopeStageShare('release', settings.release)],
    ] as const;

    return (
        <div className="pointer-events-none absolute inset-x-3 bottom-[3px] flex text-[11px] leading-[14px] whitespace-nowrap text-screen-label">
            {stages.map(([name, share]) => (
                <span key={name} className="min-w-max text-center" style={{ width: widthOf(share) }}>
                    {name}
                </span>
            ))}
        </div>
    );
};

export const EnvelopeDisplay = ({ chosen, amp, filter, onChange, readStage }: EnvelopeDisplayProps): ReactElement => {
    const wellRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const visible = useElementVisible(wellRef);
    const settings = chosen === 'Amp' ? amp : filter;
    const other = chosen === 'Amp' ? filter : amp;

    useCanvasPicture({ canvasRef, visible, scene: { chosen: settings, other }, draw: drawEnvelopes });
    const drag = useEnvelopeDrag({ envelope: chosen, settings, onChange, readStage });

    return (
        <div
            ref={wellRef}
            data-envelope-display
            className={cn(
                'daw-screen relative min-h-[150px] flex-1 shrink-0 overflow-clip rounded-[3px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            {/* In an editor too low to scroll past the picture, a finger's swipe scrolls instead of dragging. */}
            <canvas
                ref={canvasRef}
                role="img"
                aria-label={pictureName(chosen, settings)}
                className="absolute inset-0 size-full cursor-grab touch-none active:cursor-grabbing [@container_editor_(height<400px)]:touch-auto"
                {...drag}
            />
            <div className="pointer-events-none absolute left-3 top-[9px] flex gap-2 text-[11px] leading-[14px] whitespace-nowrap">
                <span className={chosen === 'Amp' ? 'text-device-fermenter' : 'text-screen-label'}>Amp</span>
                <span className={chosen === 'Filter' ? 'text-device-fermenter' : 'text-screen-label'}>Filter</span>
            </div>
            <StageNames settings={settings} />
        </div>
    );
};
