import { type ReactElement } from 'react';

import { buildLevainHumanizeSpread } from '../helpers/levainHumanizeSpread';
import { percentText } from '../helpers/levainReadouts';
import {
    PART_STROKE_CLASS_NAME,
    REST_FILL_CLASS_NAME,
    SCREEN_AXIS_CLASS_NAME,
    SCREEN_LABEL_CLASS_NAME,
    SCREEN_VALUE_CLASS_NAME,
} from '../helpers/levainScreenClasses';

import { LEVAIN_SCREEN_HEIGHT, LevainScreen } from './LevainScreen';

import type { HumanizeConfig } from '../../models/LevainPatch';

function SpreadPicture({ width, config }: { width: number; config: HumanizeConfig }): ReactElement {
    const spread = buildLevainHumanizeSpread({ width, height: LEVAIN_SCREEN_HEIGHT, config });
    return (
        <>
            {spread.lanes.map((lane) => (
                <g key={lane.name}>
                    <path className={REST_FILL_CLASS_NAME} d={lane.lane} fillOpacity={0.13} />
                    <path className={REST_FILL_CLASS_NAME} d={lane.band} fillOpacity={0.34} />
                    <path className={SCREEN_AXIS_CLASS_NAME} d={lane.zero} />
                    <path className={PART_STROKE_CLASS_NAME} d={lane.bars} strokeWidth={spread.barWidth} />
                    <text className={SCREEN_LABEL_CLASS_NAME} x={16} y={lane.middle + 4}>
                        {lane.name}
                    </text>
                    <text className={SCREEN_VALUE_CLASS_NAME} textAnchor="end" x={width - 16} y={lane.middle + 4}>
                        {lane.reading}
                    </text>
                </g>
            ))}
        </>
    );
}

/** Sixty-four example notes, each with its own error in start, pitch, level and vibrato. */
export function LevainHumanizeScreen({ config }: { config: HumanizeConfig }): ReactElement {
    return (
        <LevainScreen label={`How far 64 example notes stray, at Amount ${percentText(config.amount)}`}>
            {(width) => <SpreadPicture width={width} config={config} />}
        </LevainScreen>
    );
}
