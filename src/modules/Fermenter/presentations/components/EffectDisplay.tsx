/**
 * The Effects tab's picture of the chosen effect, for the values as they are set. Where a picture can be
 * dragged, the knobs under it are the keyboard's way.
 */
import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { FERMENTER_EFFECT_NAMES, type FermenterEffectValues } from '../../models/FermenterEffectChain';
import { type ReadPatchValue } from '../hooks/readPatchValue';
import { useCanvasPicture } from '../hooks/useCanvasPicture';
import { useEffectDrag } from '../hooks/useEffectDrag';
import { useElementVisible } from '../hooks/useElementVisible';
import { drawEffectPicture } from '../renderers/drawEffectPicture';

import { effectPicture, type PicturedEffect } from './effectPicture';
import { HandleLabels } from './HandleLabels';

/** In an editor too low to scroll past the picture, a finger's swipe scrolls instead of dragging. */
const DRAG_CLASS_NAME = 'touch-none [@container_editor_(height<400px)]:touch-auto';

const CURSOR_CLASS_NAMES: Readonly<Record<PicturedEffect, string | false>> = {
    voice: false,
    distortion: cn('cursor-ns-resize', DRAG_CLASS_NAME),
    compressor: cn('cursor-ns-resize', DRAG_CLASS_NAME),
    delay: cn('cursor-grab active:cursor-grabbing', DRAG_CLASS_NAME),
    chorus: false,
    phaser: false,
    eq: cn('cursor-grab active:cursor-grabbing', DRAG_CLASS_NAME),
};

type EffectDisplayProps = {
    effect: PicturedEffect;
    values: FermenterEffectValues;
    onParam: (key: string, value: number) => void;
    readPatchValue: ReadPatchValue;
};

export const EffectDisplay = ({ effect, values, onParam, readPatchValue }: EffectDisplayProps): ReactElement => {
    const wellRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const headerRef = useRef<HTMLDivElement>(null);
    const visible = useElementVisible(wellRef);
    const { shapes, name, words, labels } = effectPicture(effect, values);

    useCanvasPicture({ canvasRef, headerRef, visible, scene: shapes, draw: drawEffectPicture });
    const drag = useEffectDrag({ effect, values, onParam, readPatchValue, headerRef });

    return (
        <div
            ref={wellRef}
            data-effect-display
            className={cn(
                'daw-screen relative min-h-[120px] flex-1 shrink-0 overflow-clip rounded-[3px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <canvas
                ref={canvasRef}
                role="img"
                aria-label={name}
                className={cn('absolute inset-0 size-full [clip-path:inset(1px)]', CURSOR_CLASS_NAMES[effect])}
                {...drag}
            />
            <div
                ref={headerRef}
                className="pointer-events-none absolute inset-x-3 top-[9px] flex flex-wrap justify-between gap-x-3 text-[11px] leading-[14px] whitespace-nowrap"
            >
                <span className="text-device-fermenter">{FERMENTER_EFFECT_NAMES[effect]}</span>
                <div className="flex gap-2">
                    {words.map(({ text, accent }) => (
                        <span key={text} className={accent ? 'text-device-fermenter' : 'text-screen-label'}>
                            {text}
                        </span>
                    ))}
                </div>
            </div>
            {shapes.handles ? <HandleLabels handles={shapes.handles} lines={shapes.lines} /> : null}
            {labels.map(({ text, share }) => (
                <span
                    key={text}
                    className="pointer-events-none absolute bottom-[3px] -translate-x-1/2 text-[11px] leading-[14px] whitespace-nowrap text-screen-label"
                    style={{ left: `${share * 100}%` }}
                >
                    {text}
                </span>
            ))}
        </div>
    );
};
