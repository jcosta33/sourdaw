import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { HISTORY_HEIGHT, HISTORY_WIDTH } from '../helpers/glutenLevelHistory';
import { useLevelHistory } from '../hooks/useLevelHistory';

const DIVIDER_Y = 138;
/** Kept free above and below the levels' full reach, so the loudest wave stops short of both edges. */
const WAVE_MARGIN = 4;

// The halo keeps a label readable where a loud passage runs behind it.
const LABEL_CLASS_NAME =
    'absolute right-2.5 flex items-center font-display text-[11px] leading-[13px] text-screen-label [text-shadow:0_0_3px_var(--color-screen),0_0_3px_var(--color-screen)]';
// A square names its level in a colour that shows at its size; the area it names is drawn quieter. Under
// forced colours the two squares are a thin fill and an outline, as the two levels are.
const SQUARE_CLASS_NAME = 'mr-1 size-2 rounded-[1px]';

/**
 * The levels and the reduction, whose paths the history hook writes through these refs.
 * Two cuts of one drawing, so the 24px above the levels stay free for the labels while the divider keeps its
 * place at 138 of 200 units, 69% of any height.
 * SVG paint is not replaced under forced colours, so each mark names the system colour it takes.
 */
const LevelDrawing = ({
    beforeRef,
    afterRef,
    reductionFillRef,
    reductionLineRef,
}: ReturnType<typeof useLevelHistory>): ReactElement => (
    <div role="img" aria-label="Level before and after, with reduction below" className="absolute inset-0">
        {/* The box's edge is an inset shadow, which anything drawn over it hides. The paths begin left of the drawing. */}
        <div className="absolute inset-px overflow-hidden">
            <svg
                viewBox={`0 ${-WAVE_MARGIN} ${HISTORY_WIDTH} ${DIVIDER_Y + 2 * WAVE_MARGIN}`}
                preserveAspectRatio="none"
                className="absolute inset-x-0 top-6 block h-[calc(69%-24px)] w-full"
            >
                <path
                    ref={beforeRef}
                    data-slot="history-before"
                    className="fill-screen-before forced-colors:fill-[CanvasText] forced-colors:[fill-opacity:0.3]"
                />
                <path
                    ref={afterRef}
                    data-slot="history-after"
                    fillOpacity={0.3}
                    strokeWidth={1.1}
                    vectorEffect="non-scaling-stroke"
                    className="fill-device-gluten stroke-device-gluten forced-colors:fill-none forced-colors:stroke-[CanvasText]"
                />
            </svg>
            {/* The divider lies on the top edge, so its stroke may reach above it. */}
            <svg
                viewBox={`0 ${DIVIDER_Y} ${HISTORY_WIDTH} ${HISTORY_HEIGHT - DIVIDER_Y}`}
                preserveAspectRatio="none"
                className="absolute inset-x-0 top-[69%] block h-[31%] w-full overflow-visible"
            >
                <path
                    d={`M0 ${DIVIDER_Y}H${HISTORY_WIDTH}`}
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                    className="stroke-screen-grid forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.6]"
                />
                <path
                    ref={reductionFillRef}
                    data-slot="history-reduction-fill"
                    fillOpacity={0.13}
                    className="fill-screen-reduction forced-colors:fill-none"
                />
                <path
                    ref={reductionLineRef}
                    data-slot="history-reduction-line"
                    fill="none"
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                    className="stroke-screen-reduction forced-colors:stroke-[CanvasText]"
                />
            </svg>
        </div>
    </div>
);

/** A device's level going in and coming out over the last few seconds, with its gain reduction below. */
export const GlutenLevelHistory = ({ deviceId }: { deviceId: string }): ReactElement => {
    const historyRefs = useLevelHistory(deviceId);

    return (
        <div
            className={cn(
                'daw-screen relative min-h-0 w-full flex-1 overflow-hidden rounded-[3px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <LevelDrawing {...historyRefs} />
            <span className={cn(LABEL_CLASS_NAME, 'top-[7px] gap-2')}>
                <span className="flex items-center">
                    {/* Forced colours replace a background, unlike the drawing's SVG paint, so this one opts out. */}
                    <span
                        aria-hidden="true"
                        className={cn(
                            SQUARE_CLASS_NAME,
                            'bg-screen-before-key forced-colors:bg-[CanvasText]/30 forced-colors:forced-color-adjust-none'
                        )}
                    />
                    Before
                </span>
                <span className="flex items-center">
                    <span
                        aria-hidden="true"
                        className={cn(
                            SQUARE_CLASS_NAME,
                            'bg-device-gluten forced-colors:border forced-colors:border-[CanvasText] forced-colors:bg-[Canvas]'
                        )}
                    />
                    After
                </span>
            </span>
            {/* The ground keeps the label readable over the reduction's fill. */}
            <span
                className={cn(LABEL_CLASS_NAME, 'right-2 bottom-1.5 bg-screen/70 px-0.5 forced-colors:bg-transparent')}
            >
                Reduction
            </span>
        </div>
    );
};
