import { type ReactElement } from 'react';

import { percentText } from '../helpers/levainReadouts';
import {
    PART_STROKE_CLASS_NAME,
    REST_FILL_CLASS_NAME,
    REST_STROKE_CLASS_NAME,
    SCREEN_AXIS_CLASS_NAME,
    SCREEN_GRID_CLASS_NAME,
    SCREEN_LABEL_CLASS_NAME,
    SCREEN_VALUE_CLASS_NAME,
} from '../helpers/levainScreenClasses';
import { buildLevainVibratoTrace, type LevainVibratoSetting, vibratoSetting } from '../helpers/levainVibratoTrace';

import { LEVAIN_SCREEN_HEIGHT, LevainScreen } from './LevainScreen';

import type { ExpressionConfig } from '../../models/LevainPatch';

type VibratoPictureProps = {
    /** The Vibrato macro, 0 to 1. */
    knob: number;
    expression: ExpressionConfig;
};

function swingText({ depthCents, rateHz }: LevainVibratoSetting): string {
    return `${Math.round(depthCents)} ct at ${rateHz.toFixed(1)} Hz`;
}

function centsText(cents: number): string {
    if (cents > 0) {
        return `+${cents}`;
    }
    return String(cents).replaceAll('-', '−');
}

function secondsAnchor(index: number, count: number): 'start' | 'middle' | 'end' {
    if (index === 0) {
        return 'start';
    }
    return index === count - 1 ? 'end' : 'middle';
}

function VibratoPicture({ width, knob, expression }: VibratoPictureProps & { width: number }): ReactElement {
    const trace = buildLevainVibratoTrace({ width, height: LEVAIN_SCREEN_HEIGHT, knob, expression });
    const { left, right, top, bottom } = trace;

    return (
        <>
            <path className={SCREEN_GRID_CLASS_NAME} d={trace.grid} fill="none" />
            <path className={SCREEN_AXIS_CLASS_NAME} d={trace.axis} />
            <path className={REST_FILL_CLASS_NAME} d={trace.range} fillOpacity={0.2} />
            <path className={REST_STROKE_CLASS_NAME} d={trace.fullWave} fill="none" strokeWidth={1.5} />
            <path className={PART_STROKE_CLASS_NAME} d={trace.currentWave} fill="none" strokeWidth={2.25} />
            {trace.cents.map(({ value, y }) => (
                <text key={value} className={SCREEN_LABEL_CLASS_NAME} textAnchor="end" x={left - 8} y={y + 4}>
                    {centsText(value)}
                </text>
            ))}
            <text className={SCREEN_VALUE_CLASS_NAME} x={left} y={top - 11}>
                {swingText(trace.current)}
            </text>
            <text className={SCREEN_LABEL_CLASS_NAME} textAnchor="end" x={right} y={top - 11}>
                {`Vibrato ${percentText(knob)}`}
            </text>
            {trace.seconds.map(({ value, x }, index) => (
                <text
                    key={value}
                    className={SCREEN_LABEL_CLASS_NAME}
                    textAnchor={secondsAnchor(index, trace.seconds.length)}
                    x={x}
                    y={bottom + 17}
                >
                    {index === trace.seconds.length - 1 ? `${value} s` : value}
                </text>
            ))}
        </>
    );
}

/** The pitch of one held note over three seconds, at the Vibrato knob's value and at its top. */
export function LevainVibratoScreen({ knob, expression }: VibratoPictureProps): ReactElement {
    const swing = swingText(vibratoSetting(knob, expression));
    return (
        <LevainScreen label={`Pitch of one held note: ${swing}, Vibrato ${percentText(knob)}`}>
            {(width) => <VibratoPicture width={width} knob={knob} expression={expression} />}
        </LevainScreen>
    );
}
