import { type ReactElement } from 'react';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenKeyPlace } from '../components/GlutenKnobCell';
import { GlutenPickOne } from '../components/GlutenPickOne';
import { gateFor } from '../helpers/glutenPanelGates';

const MODES = [
    { value: false, label: 'Compress' },
    { value: true, label: 'Limit' },
];

/** The opto cell's one choice. */
export const GlutenOptoControls = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => (
    <GlutenKeyPlace>
        <GlutenPickOne
            name="Compress / Limit"
            options={MODES}
            chosen={patch.limitMode}
            onChoose={(isLimiting) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.limitMode, isLimiting)}
            gate={gateFor(patch, GLUTEN_PARAM_IDS.limitMode, 'Compress / Limit')}
        />
    </GlutenKeyPlace>
);
