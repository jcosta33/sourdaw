import { type ReactElement } from 'react';

import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenKeyPlace, GlutenKnobCell } from '../components/GlutenKnobCell';
import { GlutenLampKey } from '../components/GlutenLampKey';
import { formatSpokenStep, formatValue } from '../helpers/formatGlutenValue';
import { gateFor } from '../helpers/glutenPanelGates';

import { GlutenKnob } from './GlutenKnob';

type FetControlsProps = { deviceId: string; patch: GlutenPatch };

/** The transformer's drive and the two harmonics. */
const FetHarmonicsKnobs = ({ deviceId, patch }: FetControlsProps): ReactElement => (
    <>
        <GlutenKnobCell>
            <GlutenKnob
                deviceId={deviceId}
                param={GLUTEN_PARAM_IDS.xfmrDrive}
                size="panel-sm"
                name="Xfmr"
                value={patch.xfmrDrive}
                valueText={formatValue(patch.xfmrDrive)}
                spokenText={formatSpokenStep(patch.xfmrDrive, 0.001)}
                min={0}
                max={3}
                step={0.01}
                defaultValue={1.2}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.xfmrDrive, 'Xfmr')}
            />
        </GlutenKnobCell>
        <GlutenKnobCell>
            <GlutenKnob
                deviceId={deviceId}
                param={GLUTEN_PARAM_IDS.jfetK3}
                size="panel-sm"
                name="Odd"
                value={patch.jfetK3}
                valueText={formatValue(patch.jfetK3)}
                spokenText={formatSpokenStep(patch.jfetK3, 0.001)}
                min={0}
                max={0.5}
                step={0.01}
                defaultValue={0.15}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.jfetK3, 'Odd')}
            />
        </GlutenKnobCell>
        <GlutenKnobCell>
            <GlutenKnob
                deviceId={deviceId}
                param={GLUTEN_PARAM_IDS.xfmrK2}
                size="panel-sm"
                name="Even"
                value={patch.xfmrK2}
                valueText={formatValue(patch.xfmrK2)}
                spokenText={formatSpokenStep(patch.xfmrK2, 0.001)}
                min={0}
                max={0.3}
                step={0.01}
                defaultValue={0}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.xfmrK2, 'Even')}
            />
        </GlutenKnobCell>
    </>
);

/** The FET's drive in and out, its transformer and harmonics, and all four ratio buttons at once. */
export const GlutenFetControls = ({ deviceId, patch }: FetControlsProps): ReactElement => (
    <>
        <GlutenKnobCell>
            <GlutenKnob
                deviceId={deviceId}
                param={GLUTEN_PARAM_IDS.inputGain}
                size="panel-sm"
                name="Input"
                value={patch.inputGain}
                valueText={formatValue(patch.inputGain, 'dB')}
                spokenText={formatSpokenStep(patch.inputGain, 0.05, 'dB')}
                min={-12}
                max={24}
                step={0.5}
                defaultValue={0}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.inputGain, 'Input')}
            />
        </GlutenKnobCell>
        <GlutenKnobCell>
            <GlutenKnob
                deviceId={deviceId}
                param={GLUTEN_PARAM_IDS.outputGain}
                size="panel-sm"
                name="Output"
                value={patch.outputGain}
                valueText={formatValue(patch.outputGain, 'dB')}
                spokenText={formatSpokenStep(patch.outputGain, 0.05, 'dB')}
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                defaultValue={0}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.outputGain, 'Output')}
            />
        </GlutenKnobCell>
        <FetHarmonicsKnobs deviceId={deviceId} patch={patch} />
        <GlutenKeyPlace>
            <GlutenLampKey
                label="All buttons"
                isOn={patch.allButtons}
                gate={gateFor(patch, GLUTEN_PARAM_IDS.allButtons, 'All buttons')}
                onToggle={() => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.allButtons, !patch.allButtons)}
            />
        </GlutenKeyPlace>
    </>
);
