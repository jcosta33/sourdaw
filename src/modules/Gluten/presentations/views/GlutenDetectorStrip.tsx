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
const THRUST_OPTIONS = ['off', 'med', 'loud'].map((level, thrust) => ({
    value: thrust,
    label: (
        <>
            {/* The space stands outside both spans, where a name keeps it. */}
            <span className="sr-only">Thrust</span> <span className="capitalize">{level}</span>
        </>
    ),
}));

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
            <div className="flex items-center gap-2">
                {/* The group and each key say the word already. */}
                <span aria-hidden="true" className="text-[11px] whitespace-nowrap text-text-tertiary">
                    Thrust
                </span>
                <GlutenPickOne
                    name="Thrust"
                    options={THRUST_OPTIONS}
                    chosen={patch.thrust}
                    onChoose={(thrust) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.thrust, thrust)}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.thrust, 'Thrust')}
                />
            </div>
        </GlutenDividedGroup>
    </GlutenDividedRow>
);
