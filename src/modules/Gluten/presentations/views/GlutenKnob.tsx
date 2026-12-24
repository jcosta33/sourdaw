import { type ReactElement } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { type GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenControlGate } from '../../models/GlutenTopologyGating';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { type GlutenControlRange } from '../helpers/glutenControlRanges';

type GlutenKnobParam = (typeof GLUTEN_PARAM_IDS)[
    | 'threshold'
    | 'ratio'
    | 'knee'
    | 'attack'
    | 'release'
    | 'amount'
    | 'range'
    | 'makeup'
    | 'mix'
    | 'scHpfFreq'
    | 'scLpfFreq'
    | 'scEqFreq'
    | 'scEqGain'
    | 'scEqQ'
    | 'stereoLink'
    | 'lookahead'
    | 'vcaCharacter'
    | 'vcaType'
    | 'inputGain'
    | 'outputGain'
    | 'xfmrDrive'
    | 'jfetK3'
    | 'xfmrK2'];

/** A panel knob, which keeps its reason with it while the gate dims it. */
export const GlutenKnob = ({
    deviceId,
    param,
    size,
    name,
    value,
    valueText,
    spokenText,
    min,
    max,
    activeRange,
    step,
    fineStep,
    defaultValue,
    gate,
    scale,
}: {
    deviceId: string;
    param: GlutenKnobParam;
    size: 'panel-sm' | 'panel' | 'panel-lg';
    name: string;
    value: number;
    valueText: string;
    /** Said in place of `valueText` when the printed value is rounded more coarsely than the knob steps. */
    spokenText?: string;
    /**
     * The widest travel of any compressor type, written as numbers at the call site: the census of knob travel
     * against the declared parameter range reads them from the source.
     */
    min: number;
    max: number;
    /** The narrower travel of the current type, where it has one. */
    activeRange?: GlutenControlRange;
    step: number;
    /** The step with Shift, for a value that a tenth of `step` means nothing to. */
    fineStep?: number;
    defaultValue: number;
    gate: GlutenControlGate;
    scale?: 'log';
}): ReactElement => (
    <DeviceControlReason reason={gate.explanation}>
        {(reasonId) => (
            <DeviceKnob
                size={size}
                tone="gluten"
                scale={scale}
                name={name}
                valueText={valueText}
                spokenText={spokenText}
                value={value}
                min={activeRange?.min ?? min}
                max={activeRange?.max ?? max}
                step={step}
                fineStep={fineStep}
                defaultValue={defaultValue}
                disabled={gate.isInert}
                dimmed={gate.isInert}
                aria-describedby={reasonId}
                onChange={(nextValue, isTransient) => setGlutenParamWithAudio(deviceId, param, nextValue, isTransient)}
            />
        )}
    </DeviceControlReason>
);
