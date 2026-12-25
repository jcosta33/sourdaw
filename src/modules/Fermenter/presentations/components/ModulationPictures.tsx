/**
 * The Modulation tab's two pictures: the contour and the steps as the engine plays them. Neither can be edited,
 * so neither has a handle. Each curve goes to the reference colour while its amount leaves it out of the sound.
 */
import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { isAboveEngineFloor, sequencePassSeconds } from '../../models/FermenterModulation';
import { ENVELOPE_INSET } from '../renderers/drawEnvelopes';
import { CONTOUR_SHARES, contourPath, stepsPath } from '../renderers/modulationPaths';

import { formatTenth } from './knobValueText';

const CONTOUR_TIMES = ['10 ms', '200 ms', 'Held', '300 ms'];
const CONTOUR_NAME =
    'Contour: rises to 100% in 10 ms, falls to 70% in 200 ms, holds while the key is down, falls to 0% in 300 ms';
const LABEL_CLASS_NAME = 'pointer-events-none absolute text-[11px] leading-[14px] whitespace-nowrap';

type ScreenProps = {
    title: string;
    /** What the picture shows, said to a screen reader. */
    name: string;
    path: string;
    live: boolean;
    /** The clear width either side of the curve, in pixels; at 0 it runs from edge to edge. */
    margin: number;
    /** Drawn under the curve. */
    ground?: ReactNode;
    /** The labels at the foot of the picture. */
    children: ReactNode;
};

const Screen = ({ title, name, path, live, margin, ground, children }: ScreenProps): ReactElement => (
    <div
        data-modulation-picture={title}
        className={cn(
            'daw-screen relative min-h-[120px] min-w-0 flex-1 shrink-0 overflow-clip rounded-[3px]',
            FORCED_EDGE_CLASS_NAME
        )}
    >
        <svg
            role="img"
            aria-label={name}
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            fill="none"
            className={cn(
                'absolute top-7 h-[calc(100%-48px)] overflow-visible',
                // Edge to edge, it stops 1px in from the sides, off the line round the display; the curve's stroke
                // may still pass the top and foot.
                margin === 0 && 'left-0 w-full [clip-path:inset(-4px_1px)]'
            )}
            style={margin === 0 ? undefined : { left: margin, width: `calc(100% - ${2 * margin}px)` }}
        >
            {ground}
            <path
                data-curve
                d={path}
                strokeWidth={1.4}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                className={
                    live
                        ? 'stroke-device-fermenter forced-colors:stroke-[CanvasText]'
                        : 'stroke-screen-reference forced-colors:stroke-[GrayText]'
                }
            />
        </svg>
        <span className={cn(LABEL_CLASS_NAME, 'top-[9px] left-3 text-device-fermenter')}>{title}</span>
        {children}
    </div>
);

const ContourPicture = ({ amount }: { amount: number }): ReactElement => {
    const live = isAboveEngineFloor(amount);

    return (
        <Screen
            title="Contour"
            name={live ? CONTOUR_NAME : `${CONTOUR_NAME}. No effect while Filter is at 0%`}
            path={contourPath()}
            live={live}
            margin={ENVELOPE_INSET}
        >
            <div
                className={cn(LABEL_CLASS_NAME, 'bottom-[3px] grid text-center text-screen-label')}
                // The curve's own margin, so that each time stands under its part.
                style={{
                    left: ENVELOPE_INSET,
                    right: ENVELOPE_INSET,
                    gridTemplateColumns: CONTOUR_SHARES.map((share) => `${share}fr`).join(' '),
                }}
            >
                {CONTOUR_TIMES.map((time) => (
                    <span key={time}>{time}</span>
                ))}
            </div>
        </Screen>
    );
};

const StepsPicture = ({ amount, rate }: { amount: number; rate: number }): ReactElement => {
    const live = isAboveEngineFloor(amount);
    const pass = `${formatTenth(sequencePassSeconds(rate))} s`;
    const shown = `Steps: eight steps alternating +60% and −60%, one pass in ${pass}`;

    return (
        <Screen
            title="Steps"
            name={live ? shown : `${shown}. No effect while Pitch is at 0%`}
            path={stepsPath()}
            live={live}
            margin={0}
            ground={
                <line
                    data-zero
                    x1={0}
                    y1={50}
                    x2={100}
                    y2={50}
                    vectorEffect="non-scaling-stroke"
                    className="stroke-screen-grid forced-colors:stroke-[GrayText]"
                />
            }
        >
            <span className={cn(LABEL_CLASS_NAME, 'right-3 bottom-[3px] text-screen-label')}>{pass}</span>
        </Screen>
    );
};

type ModulationPicturesProps = {
    msegToFilter: number;
    seqToPitch: number;
    seqRate: number;
};

export const ModulationPictures = ({ msegToFilter, seqToPitch, seqRate }: ModulationPicturesProps): ReactElement => (
    <div className="flex min-w-0 flex-1 flex-col gap-[18px] @min-[36rem]/inspector:flex-row">
        <ContourPicture amount={msegToFilter} />
        <StepsPicture amount={seqToPitch} rate={seqRate} />
    </div>
);
