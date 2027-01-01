import { type ReactElement } from 'react';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenDividedGroup, GlutenDividedRow } from '../components/GlutenDividedRow';
import { GlutenKeyPlace, GlutenKnobCell } from '../components/GlutenKnobCell';
import { GlutenPickOne } from '../components/GlutenPickOne';
import { formatSpokenStep, formatValue } from '../helpers/formatGlutenValue';
import { gateFor } from '../helpers/glutenPanelGates';

import { GlutenKnob } from './GlutenKnob';

// The height of a small knob with its name and value, so that both groups end on one edge.
const GROUP_CLASS_NAME = 'flex h-[73px] items-start';

// The words are written in lower case and drawn with a capital; "Dual mono" is already written as drawn.
const STEREO_MODES = [
    { value: 'stereo', label: 'stereo', className: 'capitalize' },
    { value: 'mid', label: 'mid', className: 'capitalize' },
    { value: 'side', label: 'side', className: 'capitalize' },
    { value: 'dual-mono', label: 'Dual mono' },
] as const;

/** Which part of the stereo signal is compressed, and how far the two sides move together. */
export const GlutenRoutingStrip = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => (
    <GlutenDividedRow>
        <GlutenDividedGroup className={GROUP_CLASS_NAME}>
            <GlutenKeyPlace>
                <GlutenPickOne
                    name="Stereo mode"
                    options={STEREO_MODES}
                    chosen={patch.stereoMode}
                    onChoose={(mode) => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.stereoMode, mode)}
                />
            </GlutenKeyPlace>
        </GlutenDividedGroup>
        <GlutenDividedGroup className={GROUP_CLASS_NAME}>
            <GlutenKnobCell>
                <GlutenKnob
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.stereoLink}
                    size="panel-sm"
                    name="Link"
                    value={patch.stereoLink}
                    valueText={formatValue(patch.stereoLink, 'link')}
                    spokenText={formatSpokenStep(patch.stereoLink * 100, 0.1, '%')}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={1}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.stereoLink, 'Link')}
                />
            </GlutenKnobCell>
        </GlutenDividedGroup>
    </GlutenDividedRow>
);
