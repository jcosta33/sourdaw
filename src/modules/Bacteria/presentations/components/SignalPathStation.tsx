import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type BacteriaBand } from '../../models/BacteriaPatch';
import { type BacteriaModuleId } from '../helpers/drawModulePicture';
import { TILE_WIDTH } from '../helpers/signalPathLayout';
import { type CellHandlers } from '../hooks/useSignalPathGrid';

import { ModulePicture } from './ModulePicture';

const PICTURE_WIDTH = 40;
/** What a tile keeps clear above and below its picture together. */
const PICTURE_INSET = 10;

export const CELL_FOCUS_CLASS_NAME =
    'outline-none focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-ring forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-[CanvasText]';

type Look = {
    on: boolean;
    chosen: boolean;
    moved: boolean;
    live: boolean;
    /** A band the routing doesn't play shows no rings. */
    ring: boolean;
    moduleId: BacteriaModuleId;
    band: BacteriaBand;
    /** The tile's height. */
    height: number;
};

/** Inside the button: a tile's ground, picture and dot, or the ring of a module that is off. */
const StationMarks = ({ on, chosen, moved, live, ring, moduleId, band, height }: Look): ReactElement => (
    <>
        {on || chosen ? (
            <span
                aria-hidden="true"
                className={cn(
                    'absolute inset-0 rounded-[2px]',
                    chosen ? 'bg-choice-fill' : 'bg-choice-fill-hover',
                    live ? null : 'opacity-50'
                )}
            />
        ) : null}
        {on ? (
            <span className={cn('relative flex', live ? null : 'opacity-50')}>
                <ModulePicture
                    moduleId={moduleId}
                    band={band}
                    width={PICTURE_WIDTH}
                    height={height - PICTURE_INSET}
                    size="tile"
                    enabled={live}
                />
            </span>
        ) : null}
        {!on && ring ? (
            <span
                aria-hidden="true"
                data-ring=""
                className="relative size-[8px] rounded-full border border-choice-idle bg-screen forced-colors:border-[CanvasText]"
            />
        ) : null}
        {on && moved ? (
            <span
                aria-hidden="true"
                data-moved=""
                className="absolute top-[2px] right-[2px] size-1 rounded-full bg-(--color-part-pink) forced-colors:bg-[CanvasText]"
            />
        ) : null}
    </>
);

type SignalPathStationProps = Look & {
    name: string;
    /** What says why the band does nothing, while it does nothing. */
    describedBy: string | undefined;
    x: number;
    top: number;
    handlers: CellHandlers;
};

export const SignalPathStation = ({
    name,
    describedBy,
    x,
    top,
    handlers,
    ...look
}: SignalPathStationProps): ReactElement => {
    const { on, chosen, moved, height } = look;
    const state = on ? 'on' : 'off';

    return (
        <div role="gridcell">
            <button
                type="button"
                aria-label={moved ? `${name}, ${state}, moved` : `${name}, ${state}`}
                aria-describedby={describedBy}
                aria-current={chosen ? 'true' : undefined}
                className={cn(
                    'pointer-events-auto absolute flex cursor-pointer items-center justify-center rounded-[3px] border',
                    on || chosen ? 'bg-screen' : null,
                    on ? 'border-border-tile forced-colors:border-[ButtonBorder]' : 'border-transparent',
                    chosen ? 'border-text-secondary forced-colors:border-2 forced-colors:border-[Highlight]' : null,
                    CELL_FOCUS_CLASS_NAME
                )}
                style={{ left: x - TILE_WIDTH / 2, top, width: TILE_WIDTH, height }}
                {...handlers}
            >
                <StationMarks {...look} />
            </button>
        </div>
    );
};
