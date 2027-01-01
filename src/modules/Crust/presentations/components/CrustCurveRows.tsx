import { type ReactElement } from 'react';

import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

type CrustCurveRow<Value extends string> = {
    value: Value;
    label: string;
    /** The limiter's gain over time, in dB at or below zero. */
    gainsDb: readonly number[];
};

const DRAWING_WIDTH = 112;
const DRAWING_HEIGHT = 33;
const UNITY_Y = 4;
const UNITS_PER_DB = 4.2;

/** `list` is as high as a list row and fits the curve into it; `tall` draws the curve at full height. */
const ROW_HEIGHTS = {
    list: { rowClassName: 'h-7', curveHeight: 22 },
    tall: { rowClassName: 'h-[47px]', curveHeight: DRAWING_HEIGHT },
} as const;

type CrustCurveRowHeight = keyof typeof ROW_HEIGHTS;

const toDrawingUnit = (value: number): number => Number(value.toFixed(2));

function curvePoints(gainsDb: readonly number[]): string {
    const step = DRAWING_WIDTH / (gainsDb.length - 1);

    return gainsDb
        .map((gainDb, index) => `${toDrawingUnit(index * step)} ${toDrawingUnit(UNITY_Y - gainDb * UNITS_PER_DB)}`)
        .join(' L');
}

/** The gain reduction of one row's envelope. SVG paint outlives forced colours, so the line takes the text's. */
const CurveDrawing = ({
    gainsDb,
    chosen,
    height,
}: {
    gainsDb: readonly number[];
    chosen: boolean;
    height: number;
}): ReactElement => {
    const points = curvePoints(gainsDb);

    return (
        <svg
            viewBox={`0 0 ${DRAWING_WIDTH} ${DRAWING_HEIGHT}`}
            width={DRAWING_WIDTH}
            height={height}
            preserveAspectRatio="none"
            aria-hidden="true"
            className="block"
        >
            <path
                data-slot="curve-area"
                d={`M0 ${UNITY_Y} L${points} L${DRAWING_WIDTH} ${UNITY_Y} Z`}
                fillOpacity={chosen ? 0.24 : 0.12}
                className={cn(chosen ? 'fill-screen-reduction' : 'fill-text-primary', 'forced-colors:fill-none')}
            />
            <path
                data-slot="curve-line"
                d={`M${points}`}
                fill="none"
                strokeWidth={1.2}
                vectorEffect="non-scaling-stroke"
                className={cn(
                    chosen ? 'stroke-screen-reduction' : 'stroke-choice-idle',
                    'forced-colors:stroke-[currentColor]'
                )}
            />
        </svg>
    );
};

/** A pick-one list of limiter characters, each drawn as what it does to a short hit. */
export const CrustCurveRows = <Value extends string>({
    name,
    rows,
    chosen,
    rowHeight,
    onChoose,
}: {
    name: string;
    rows: readonly CrustCurveRow<Value>[];
    chosen: Value | null;
    rowHeight: CrustCurveRowHeight;
    onChoose: (value: Value) => void;
}): ReactElement => {
    const { rowClassName, curveHeight } = ROW_HEIGHTS[rowHeight];

    return (
        <div role="group" aria-label={name} className={cn('flex flex-col', KEY_GROUP_LINE_CLASS_NAME)}>
            {rows.map((row) => {
                const isChosen = row.value === chosen;

                return (
                    <button
                        key={row.value}
                        type="button"
                        aria-pressed={isChosen}
                        onClick={() => onChoose(row.value)}
                        className={cn(
                            'grid cursor-pointer grid-cols-[minmax(0,1fr)_112px] items-center px-[9px] text-left select-none',
                            rowClassName,
                            'focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                            isChosen
                                ? PICK_ONE_ROW_CLASS_NAMES.selected
                                : cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME)
                        )}
                    >
                        <span className="min-w-0 text-xs leading-4 whitespace-nowrap">{row.label}</span>
                        <CurveDrawing gainsDb={row.gainsDb} chosen={isChosen} height={curveHeight} />
                    </button>
                );
            })}
        </div>
    );
};
