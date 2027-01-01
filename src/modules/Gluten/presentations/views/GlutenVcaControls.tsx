import { type ReactElement } from 'react';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenKeyPlace, GlutenKnobCell } from '../components/GlutenKnobCell';
import { GlutenPickOne } from '../components/GlutenPickOne';
import { formatSpokenStep, formatValue } from '../helpers/formatGlutenValue';
import { gateFor } from '../helpers/glutenPanelGates';

import { GlutenKnob } from './GlutenKnob';

const DIRECTIONS = [
    { value: false, label: 'Feedback' },
    { value: true, label: 'Feed forward' },
];

/** The VCA's own colour, its chip and where its detector listens. */
export const GlutenVcaControls = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => (
    <>
        <GlutenKnobCell>
            <GlutenKnob
                deviceId={deviceId}
                param={GLUTEN_PARAM_IDS.vcaCharacter}
                size="panel-sm"
                name="Color"
                value={patch.vcaCharacter}
                valueText={formatValue(patch.vcaCharacter, 'thousandths')}
                spokenText={formatSpokenStep(patch.vcaCharacter, 0.0001, 'thousandths')}
                min={0}
                max={0.02}
                step={0.001}
                defaultValue={0.003}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.vcaCharacter, 'Color')}
            />
        </GlutenKnobCell>
        <GlutenKnobCell>
            <GlutenKnob
                deviceId={deviceId}
                param={GLUTEN_PARAM_IDS.vcaType}
                size="panel-sm"
                name="VCA type"
                value={patch.vcaType}
                valueText={patch.vcaType.toFixed(0)}
                min={0}
                max={2}
                step={1}
                // The chip type is one of three, so Shift has no smaller step to take.
                fineStep={1}
                defaultValue={1}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.vcaType, 'VCA type')}
            />
        </GlutenKnobCell>
        <GlutenKeyPlace>
            <GlutenPickOne
                name="Feedback / Feed forward"
                options={DIRECTIONS}
                chosen={patch.feedForward}
                onChoose={(isFeedForward) =>
                    setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.feedForward, isFeedForward)
                }
                gate={gateFor(patch, GLUTEN_PARAM_IDS.feedForward, 'Feedback / Feed forward')}
            />
        </GlutenKeyPlace>
    </>
);
