/**
 * The picture of one second of the LFO's wave, as the engine starts it on a note. It does not move.
 */
import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { lfoRateOf, lfoShapeOf } from '../../models/FermenterLfoWave';
import { LFO_SHAPE_NAMES } from '../../models/FermenterPatch';
import { useCanvasPicture } from '../hooks/useCanvasPicture';
import { useElementVisible } from '../hooks/useElementVisible';
import { drawLfoWave } from '../renderers/drawLfoWave';

import { formatTenth } from './knobValueText';

export const LfoDisplay = ({ shape, rate }: { shape: number; rate: number }): ReactElement => {
    const wellRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const visible = useElementVisible(wellRef);
    const scene = { shape: lfoShapeOf(shape), rate: lfoRateOf(rate) };
    const shapeName = LFO_SHAPE_NAMES[scene.shape] ?? LFO_SHAPE_NAMES[0];
    const name = `${shapeName}, ${formatTenth(scene.rate)} Hz`;

    useCanvasPicture({ canvasRef, visible, scene, draw: drawLfoWave });

    return (
        <div
            ref={wellRef}
            data-lfo-display
            // Under its group it has a height of its own; beside it, the group's.
            className={cn(
                'daw-screen relative h-[74px] min-w-0 shrink-0 overflow-clip rounded-[3px] @min-[40rem]/inspector:h-auto @min-[40rem]/inspector:min-h-[74px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <canvas
                ref={canvasRef}
                role="img"
                aria-label={`LFO wave, ${name}`}
                className="absolute inset-0 size-full"
            />
            <span className="pointer-events-none absolute top-[9px] left-3 text-[11px] leading-[14px] whitespace-nowrap text-device-fermenter">
                {name}
            </span>
            <span className="pointer-events-none absolute right-3 bottom-[3px] text-[11px] leading-[14px] whitespace-nowrap text-screen-label">
                1 s
            </span>
        </div>
    );
};
