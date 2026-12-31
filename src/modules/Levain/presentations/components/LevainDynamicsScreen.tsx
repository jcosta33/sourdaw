import { type ReactElement } from 'react';

import { buildLevainDynamicsBlend } from '../helpers/levainDynamicsBlend';
import { percentText } from '../helpers/levainReadouts';
import {
    PART_FILL_CLASS_NAME,
    PART_STROKE_CLASS_NAME,
    REST_FILL_CLASS_NAME,
    REST_STROKE_CLASS_NAME,
    SCREEN_AXIS_CLASS_NAME,
    SCREEN_GRID_CLASS_NAME,
    SCREEN_LABEL_CLASS_NAME,
    SCREEN_VALUE_CLASS_NAME,
} from '../helpers/levainScreenClasses';

import { LEVAIN_SCREEN_HEIGHT, LevainScreen } from './LevainScreen';

function BlendPicture({ width, dynamics }: { width: number; dynamics: number }): ReactElement {
    const blend = buildLevainDynamicsBlend({ width, height: LEVAIN_SCREEN_HEIGHT, dynamics });
    const { left, right, top, bottom, markX, soft, loud } = blend;
    const wordY = top - 11;
    const scaleY = bottom + 17;

    return (
        <>
            <path className={SCREEN_GRID_CLASS_NAME} d={blend.grid} fill="none" />
            <path className={REST_FILL_CLASS_NAME} d={soft.area} fillOpacity={0.42} />
            <path className={PART_FILL_CLASS_NAME} d={loud.area} fillOpacity={0.34} />
            <path className={REST_STROKE_CLASS_NAME} d={soft.line} fill="none" strokeWidth={2} />
            <path className={PART_STROKE_CLASS_NAME} d={loud.line} fill="none" strokeWidth={2} />
            <path className={SCREEN_AXIS_CLASS_NAME} d={`M ${left} ${bottom + 0.5} H ${right}`} />
            <path
                className="stroke-text-primary forced-colors:stroke-[CanvasText]"
                d={`M ${markX} ${top - 6} V ${bottom}`}
                strokeWidth={1.5}
            />
            {[soft.mark, loud.mark].map((mark, index) => (
                <circle
                    key={index === 0 ? 'soft' : 'loud'}
                    className="fill-text-primary forced-colors:fill-[CanvasText]"
                    cx={markX}
                    cy={mark}
                    r={4}
                />
            ))}
            <text className={SCREEN_LABEL_CLASS_NAME} x={left} y={wordY}>
                Soft
            </text>
            <text className={SCREEN_LABEL_CLASS_NAME} textAnchor="end" x={right} y={wordY}>
                Loud
            </text>
            <text className={SCREEN_VALUE_CLASS_NAME} textAnchor="middle" x={blend.valueX} y={wordY}>
                {percentText(dynamics)}
            </text>
            <text className={SCREEN_LABEL_CLASS_NAME} x={left} y={scaleY}>
                0%
            </text>
            <text className={SCREEN_LABEL_CLASS_NAME} textAnchor="middle" x={(left + right) / 2} y={scaleY}>
                50%
            </text>
            <text className={SCREEN_LABEL_CLASS_NAME} textAnchor="end" x={right} y={scaleY}>
                100%
            </text>
        </>
    );
}

/** The soft and the loud layer against the Dynamics knob, the knob's value marked. */
export function LevainDynamicsScreen({ dynamics }: { dynamics: number }): ReactElement {
    return (
        <LevainScreen label={`Soft and loud recordings against Dynamics, at ${percentText(dynamics)}`}>
            {(width) => <BlendPicture width={width} dynamics={dynamics} />}
        </LevainScreen>
    );
}
