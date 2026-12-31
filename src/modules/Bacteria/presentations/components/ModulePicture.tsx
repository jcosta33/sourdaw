import { type ReactElement } from 'react';

import { drawModulePicture, type BacteriaModuleId } from '../helpers/drawModulePicture';
import { type PictureInput, type PictureRole, type PictureSize } from '../helpers/picturePath';

type RolePaint = { on: string; off: string; strokeWidth?: Record<PictureSize, number> };

// SVG paint is not replaced under forced colours, so each mark names the system colour it takes.
const LINE_ON = 'fill-none stroke-[var(--part-color,var(--color-device-bacteria))] forced-colors:stroke-[CanvasText]';
const LINE_OFF = 'fill-none stroke-choice-idle forced-colors:stroke-[CanvasText]';
const GRID = 'fill-none stroke-screen-grid forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.2]';
const GHOST = 'fill-none stroke-choice-idle forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.6]';
const LINE_WIDTH: Record<PictureSize, number> = { tile: 1.2, large: 1.6 };
const THIN_WIDTH: Record<PictureSize, number> = { tile: 1, large: 1 };

const PAINT: Record<PictureRole, RolePaint> = {
    line: { on: LINE_ON, off: LINE_OFF, strokeWidth: LINE_WIDTH },
    'second-line': { on: LINE_ON, off: LINE_OFF, strokeWidth: LINE_WIDTH },
    area: {
        on: 'fill-[var(--part-color,var(--color-device-bacteria))] [fill-opacity:0.16] forced-colors:fill-none',
        off: 'fill-choice-fill forced-colors:fill-none',
    },
    grid: { on: GRID, off: GRID, strokeWidth: THIN_WIDTH },
    ghost: { on: GHOST, off: GHOST, strokeWidth: THIN_WIDTH },
};

type ModulePictureProps = PictureInput & {
    moduleId: BacteriaModuleId;
    enabled: boolean;
};

export const ModulePicture = ({ moduleId, enabled, ...input }: ModulePictureProps): ReactElement => {
    const { width, height, size } = input;

    return (
        <svg
            aria-hidden="true"
            focusable="false"
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            className="shrink-0 overflow-visible"
        >
            {drawModulePicture(moduleId, input).map(({ role, d }) => (
                <path
                    key={`${role}:${d}`}
                    data-role={role}
                    d={d}
                    className={enabled ? PAINT[role].on : PAINT[role].off}
                    strokeWidth={PAINT[role].strokeWidth?.[size]}
                    strokeOpacity={role === 'second-line' ? 0.55 : undefined}
                    strokeDasharray={role === 'ghost' ? '1.5 2.5' : undefined}
                    strokeLinejoin="round"
                />
            ))}
        </svg>
    );
};
