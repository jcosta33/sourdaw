import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { type GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenControlGate } from '../../models/GlutenTopologyGating';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenControlReason } from '../components/GlutenControlReason';
import { type GlutenControlRange } from '../helpers/glutenControlRanges';

type GlutenKnobParam = (typeof GLUTEN_PARAM_IDS)[
    'threshold' | 'ratio' | 'knee' | 'attack' | 'release' | 'amount' | 'range' | 'makeup' | 'mix'];

/** A knob of the Dynamics overview, which keeps its reason with it while the gate dims it. */
export const GlutenKnob = ({
    deviceId,
    param,
    size,
    name,
    value,
    valueText,
    range,
    step,
    defaultValue,
    gate,
    scale,
}: {
    deviceId: string;
    param: GlutenKnobParam;
    size: 'panel' | 'panel-lg';
    name: string;
    value: number;
    valueText: string;
    range: GlutenControlRange;
    step: number;
    defaultValue: number;
    gate: GlutenControlGate;
    scale?: 'log';
}): ReactElement => (
    <GlutenControlReason reason={gate.explanation}>
        {(reasonId) => (
            <DeviceKnob
                size={size}
                tone="gluten"
                scale={scale}
                name={name}
                valueText={valueText}
                value={value}
                min={range.min}
                max={range.max}
                step={step}
                defaultValue={defaultValue}
                disabled={gate.isInert}
                aria-describedby={reasonId}
                onChange={(nextValue, isTransient) => setGlutenParamWithAudio(deviceId, param, nextValue, isTransient)}
            />
        )}
    </GlutenControlReason>
);
