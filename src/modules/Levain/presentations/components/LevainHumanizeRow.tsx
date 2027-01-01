import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { LEVAIN_PART_CLASS_NAMES } from '../helpers/levainPartColours';
import { percentText } from '../helpers/levainReadouts';

import { LevainHumanizeScreen } from './LevainHumanizeScreen';
import { LevainPlayingRow } from './LevainPlayingRow';

import type { HumanizeConfig } from '../../models/LevainPatch';

type LevainHumanizeRowProps = {
    config: HumanizeConfig;
    onChange: (partial: Partial<HumanizeConfig>) => void;
};

// Each knob says more than the word printed under it.
const AmountDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Humanize amount" />;
const TimingDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Humanize timing" />;
const TuningDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Humanize tuning" />;
const LoudnessDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Humanize loudness" />;
const VibratoDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Humanize vibrato variation" />;

/** A spread either side of the note, to one decimal where a knob stands between whole steps. */
function spreadText(value: number, unit: ' ms' | ' ct' | '%'): string {
    return `±${Number(value.toFixed(1))}${unit}`;
}

/** The four spreads Amount scales. With Amount at nothing they change no note, and read dimmed. */
function SpreadKnobs({ config, onChange }: LevainHumanizeRowProps): ReactElement {
    const idle = config.amount === 0;
    const knobs = [
        {
            name: 'Timing',
            dial: TimingDial,
            value: config.timingMaxMs,
            unit: ' ms',
            max: 25,
            step: 0.5,
            defaultValue: 15,
            write: (value: number) => onChange({ timingMaxMs: value }),
        },
        {
            name: 'Tuning',
            dial: TuningDial,
            value: config.tuningMaxCents,
            unit: ' ct',
            max: 10,
            step: 0.5,
            defaultValue: 5,
            write: (value: number) => onChange({ tuningMaxCents: value }),
        },
        {
            name: 'Loudness',
            dial: LoudnessDial,
            value: config.dynamicMax * 100,
            unit: '%',
            max: 15,
            step: 0.5,
            defaultValue: 8,
            write: (value: number) => onChange({ dynamicMax: value / 100 }),
        },
        {
            name: 'Vibrato',
            dial: VibratoDial,
            value: config.vibratoVarMax * 100,
            unit: '%',
            max: 30,
            step: 1,
            defaultValue: 15,
            write: (value: number) => onChange({ vibratoVarMax: value / 100 }),
        },
    ] as const;

    return (
        <>
            {knobs.map((knob) => (
                <div key={knob.name} className="flex w-[78px] justify-center">
                    <DeviceKnob
                        size="panel"
                        name={knob.name}
                        rotaryKnob={knob.dial}
                        valueText={spreadText(knob.value, knob.unit)}
                        value={knob.value}
                        onChange={knob.write}
                        min={0}
                        max={knob.max}
                        step={knob.step}
                        defaultValue={knob.defaultValue}
                        dimmed={idle}
                    />
                </div>
            ))}
        </>
    );
}

export function LevainHumanizeRow(props: LevainHumanizeRowProps): ReactElement {
    const { config, onChange } = props;
    return (
        <LevainPlayingRow
            name="Humanize"
            partClassName={LEVAIN_PART_CLASS_NAMES.shape}
            screen={<LevainHumanizeScreen config={config} />}
        >
            <div className="flex w-[100px] justify-center">
                <DeviceKnob
                    size="panel-lg"
                    name="Amount"
                    rotaryKnob={AmountDial}
                    valueText={percentText(config.amount)}
                    value={config.amount}
                    onChange={(value) => onChange({ amount: value })}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.5}
                />
            </div>
            <SpreadKnobs {...props} />
        </LevainPlayingRow>
    );
}
