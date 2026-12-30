import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    CRUST_SATURATION_LABELS,
    type CrustSaturationSettings,
    crustSaturationOutput,
    isCrustSaturationActing,
} from '../helpers/crustSaturationCurve';

const DRAWING_SIZE = 144;
const CENTRE = 72;
/** Full scale, in drawing units from the centre. */
const FULL_SCALE = 58;
const SEGMENTS = FULL_SCALE * 2;

const toDrawingUnit = (value: number): number => Number(value.toFixed(2));

function curvePath(settings: CrustSaturationSettings): string {
    const points = Array.from({ length: SEGMENTS + 1 }, (_, index) => {
        const input = index / FULL_SCALE - 1;
        const output = crustSaturationOutput(settings, input);

        return `${toDrawingUnit(CENTRE + FULL_SCALE * input)} ${toDrawingUnit(CENTRE - FULL_SCALE * output)}`;
    });

    return `M${points.join(' L')}`;
}

/** Level in against level out of the saturation stage, over a dotted line for no change. */
export const CrustSaturationCurve = (settings: CrustSaturationSettings): ReactElement => {
    const isActing = isCrustSaturationActing(settings);
    const typeName = CRUST_SATURATION_LABELS[settings.satAlgorithm];
    const effect = isActing ? 'shaping the signal' : 'leaving the signal unchanged';

    return (
        <div
            role="img"
            aria-label={`Saturation curve: ${typeName}, ${effect}`}
            className={cn('daw-screen size-36 shrink-0 rounded-sm', FORCED_EDGE_CLASS_NAME)}
        >
            <svg viewBox={`0 0 ${DRAWING_SIZE} ${DRAWING_SIZE}`} aria-hidden="true" className="block size-full">
                <path
                    d="M14 72.5H130M72.5 14V130"
                    fill="none"
                    className="stroke-screen-grid forced-colors:stroke-[GrayText]"
                />
                <path
                    d="M14 130L130 14"
                    fill="none"
                    strokeDasharray="1.5 3"
                    className="stroke-choice-idle forced-colors:stroke-[GrayText]"
                />
                <path
                    data-slot="curve-line"
                    d={curvePath(settings)}
                    fill="none"
                    strokeWidth={1.6}
                    className={cn(
                        isActing ? 'stroke-(--color-device-crust)' : 'stroke-choice-idle',
                        'forced-colors:stroke-[currentColor]'
                    )}
                />
            </svg>
        </div>
    );
};
