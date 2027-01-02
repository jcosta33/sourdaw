import { type ReactElement } from 'react';

import { type TemperamentIndex } from '../../models/GrandBouleDeviceState';
import { TUNING_SVG_HEIGHT, TUNING_SVG_WIDTH, buildTuningCurveGeometry } from '../helpers/grandBoulePianoControlsModel';

type GrandBouleTuningScreenProps = {
    stretchAmount: number;
    temperament: TemperamentIndex;
};

export const GrandBouleTuningScreen = ({ stretchAmount, temperament }: GrandBouleTuningScreenProps): ReactElement => {
    const geometry = buildTuningCurveGeometry({ stretchAmount, temperament });

    return (
        <div className="grand-boule-tuning-screen">
            <svg
                viewBox={`0 0 ${TUNING_SVG_WIDTH} ${TUNING_SVG_HEIGHT}`}
                width={TUNING_SVG_WIDTH}
                height={TUNING_SVG_HEIGHT}
                role="img"
                aria-label="Tuning of all keys against equal temperament, in cents"
            >
                <path d={geometry.gridPath} stroke="var(--gb-grid)" />
                <path d={geometry.axisPath} stroke="var(--gb-axis)" />
                <path d={geometry.stemsPath} stroke="var(--gb-rest)" />
                <path d={geometry.stretchLinePath} stroke="var(--gb-dev)" strokeWidth={1.2} fill="none" />
                {geometry.dots.map((dot) => (
                    <circle key={dot.key} cx={dot.cx} cy={dot.cy} r={1} fill="var(--gb-dev)" />
                ))}
                {geometry.yLabels.map((label) => (
                    <text key={label.text} x={28} y={label.y} textAnchor="end">
                        {label.text}
                    </text>
                ))}
                <text x={34} y={107}>
                    A0
                </text>
                <text x={geometry.a4X} y={107} textAnchor="middle">
                    A4
                </text>
                <text x={232} y={107} textAnchor="end">
                    C8
                </text>
            </svg>
        </div>
    );
};
