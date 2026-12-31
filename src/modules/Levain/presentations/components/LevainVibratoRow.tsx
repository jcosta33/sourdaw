import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { LEVAIN_PART_CLASS_NAMES } from '../helpers/levainPartColours';

import { LevainPlayingRow } from './LevainPlayingRow';
import { LevainVibratoScreen } from './LevainVibratoScreen';

import type { ExpressionConfig } from '../../models/LevainPatch';

type LevainVibratoRowProps = {
    /** The Vibrato macro, 0 to 1. */
    knob: number;
    expression: ExpressionConfig;
    onChange: (partial: Partial<ExpressionConfig>) => void;
};

// Each knob says more than the word printed under it.
const DepthDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Vibrato depth" />;
const SlowestDial: RotaryKnobComponent = (props) => (
    <RotaryKnob {...props} aria-label="Slowest, vibrato rate minimum" />
);
const FastestDial: RotaryKnobComponent = (props) => (
    <RotaryKnob {...props} aria-label="Fastest, vibrato rate maximum" />
);
const FadeInDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Fade-in, vibrato onset delay" />;

// The two rates are an ordered pair, so each knob stops at the other and a range can never be written inverted.
function RateKnobs({ expression, onChange }: LevainVibratoRowProps): ReactElement {
    const { vibratoDepthMax, vibratoRateMin, vibratoRateMax } = expression;
    const still = vibratoDepthMax === 0;
    return (
        <>
            <div className="flex w-[78px] justify-center">
                <DeviceKnob
                    size="panel"
                    name="Slowest"
                    rotaryKnob={SlowestDial}
                    valueText={`${vibratoRateMin.toFixed(1)} Hz`}
                    value={vibratoRateMin}
                    onChange={(value) => onChange({ vibratoRateMin: Math.min(value, vibratoRateMax) })}
                    min={2}
                    max={7}
                    step={0.1}
                    defaultValue={4}
                    dimmed={still}
                />
            </div>
            <div className="flex w-[78px] justify-center">
                <DeviceKnob
                    size="panel"
                    name="Fastest"
                    rotaryKnob={FastestDial}
                    valueText={`${vibratoRateMax.toFixed(1)} Hz`}
                    value={vibratoRateMax}
                    onChange={(value) => onChange({ vibratoRateMax: Math.max(value, vibratoRateMin) })}
                    min={2}
                    max={9}
                    step={0.1}
                    defaultValue={7}
                    dimmed={still}
                />
            </div>
        </>
    );
}

export function LevainVibratoRow(props: LevainVibratoRowProps): ReactElement {
    const { knob, expression, onChange } = props;
    return (
        <LevainPlayingRow
            name="Vibrato"
            partClassName={LEVAIN_PART_CLASS_NAMES.held}
            screen={<LevainVibratoScreen knob={knob} expression={expression} />}
        >
            <div className="flex w-[100px] justify-center">
                <DeviceKnob
                    size="panel-lg"
                    name="Depth"
                    rotaryKnob={DepthDial}
                    valueText={`${expression.vibratoDepthMax.toFixed(0)} ct`}
                    value={expression.vibratoDepthMax}
                    onChange={(value) => onChange({ vibratoDepthMax: value })}
                    min={0}
                    max={50}
                    step={1}
                    defaultValue={20}
                />
            </div>
            <RateKnobs {...props} />
            <div className="flex w-[78px] justify-center">
                <DeviceKnob
                    size="panel"
                    name="Fade-in"
                    rotaryKnob={FadeInDial}
                    valueText={`${Math.round(expression.vibratoOnsetDelay * 1000)} ms`}
                    value={expression.vibratoOnsetDelay}
                    onChange={(value) => onChange({ vibratoOnsetDelay: value })}
                    min={0}
                    max={0.5}
                    step={0.01}
                    defaultValue={0.2}
                    dimmed={expression.vibratoDepthMax === 0}
                />
            </div>
        </LevainPlayingRow>
    );
}
