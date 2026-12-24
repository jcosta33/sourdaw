import { type ReactElement } from 'react';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenDividedGroup, GlutenDividedRow } from '../components/GlutenDividedRow';
import { GlutenPickOne } from '../components/GlutenPickOne';
import { gateFor } from '../helpers/glutenPanelGates';

const DETECTIONS = [
    { value: 'rms', label: 'RMS' },
    { value: 'peak', label: 'PEAK' },
] as const;

/** In the order of the engine's numbers. */
const THRUSTS = [
    { value: 0, label: 'Thrust off' },
    { value: 1, label: 'Thrust med' },
    { value: 2, label: 'Thrust loud' },
];

/** How the detector reads the level and how it weighs the low end. */
export const GlutenDetectorStrip = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => (
    <GlutenDividedRow>
        <GlutenDividedGroup>
            <GlutenPickOne
                name="Detection"
                options={DETECTIONS}
                chosen={patch.detection}
                onChoose={(mode) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.detection, mode)}
            />
        </GlutenDividedGroup>
        <GlutenDividedGroup>
            <GlutenPickOne
                name="Thrust"
                options={THRUSTS}
                chosen={patch.thrust}
                onChoose={(thrust) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.thrust, thrust)}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.thrust, 'Thrust')}
            />
        </GlutenDividedGroup>
    </GlutenDividedRow>
);
