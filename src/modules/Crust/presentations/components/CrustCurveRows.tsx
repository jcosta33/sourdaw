import { type ReactElement, useId } from 'react';

import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

type CrustCurveRow<Value extends string> = {
    value: Value;
    label: string;
    description: string;
    /** The limiter's gain over time, in dB at or below zero. */
    gainsDb: readonly number[];
};

const DRAWING_WIDTH = 112;
const DRAWING_HEIGHT = 33;
const UNITY_Y = 4;
const UNITS_PER_DB = 4.2;

const toDrawingUnit = (value: number): number => Number(value.toFixed(2));

function curvePoints(gainsDb: readonly number[]): string {
    const step = DRAWING_WIDTH / (gainsDb.length - 1);

    return gainsDb
        .map((gainDb, index) => `${toDrawingUnit(index * step)} ${toDrawingUnit(UNITY_Y - gainDb * UNITS_PER_DB)}`)
        .join(' L');
}

/** The gain reduction of one row's envelope. SVG paint outlives forced colours, so the line takes the text's. */
const CurveDrawing = ({ gainsDb, chosen }: { gainsDb: readonly number[]; chosen: boolean }): ReactElement => {
    const points = curvePoints(gainsDb);

    return (
        <svg
            viewBox={`0 0 ${DRAWING_WIDTH} ${DRAWING_HEIGHT}`}
            width={DRAWING_WIDTH}
            height={DRAWING_HEIGHT}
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
    onChoose,
}: {
    name: string;
    rows: readonly CrustCurveRow<Value>[];
    chosen: Value | null;
    onChoose: (value: Value) => void;
}): ReactElement => {
    const baseId = useId();

    return (
        <div role="group" aria-label={name} className={cn('flex flex-col', KEY_GROUP_LINE_CLASS_NAME)}>
            {rows.map((row) => {
                const isChosen = row.value === chosen;
                const descriptionId = `${baseId}-${row.value}`;

                return (
                    <button
                        key={row.value}
                        type="button"
                        aria-label={row.label}
                        aria-describedby={descriptionId}
                        aria-pressed={isChosen}
                        onClick={() => onChoose(row.value)}
                        className={cn(
                            'grid h-[47px] cursor-pointer grid-cols-[minmax(0,1fr)_112px] items-center px-[9px] text-left select-none',
                            'focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                            isChosen
                                ? PICK_ONE_ROW_CLASS_NAMES.selected
                                : cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME)
                        )}
                    >
                        <span className="flex min-w-0 flex-col whitespace-nowrap">
                            <span className="text-xs leading-4">{row.label}</span>
                            <span
                                id={descriptionId}
                                className={cn('text-[11px] leading-[14px]', isChosen && 'text-text-tertiary')}
                            >
                                {row.description}
                            </span>
                        </span>
                        <CurveDrawing gainsDb={row.gainsDb} chosen={isChosen} />
                    </button>
                );
            })}
        </div>
    );
};
