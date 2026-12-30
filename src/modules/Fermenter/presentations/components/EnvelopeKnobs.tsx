/**
 * The four knobs of one envelope. Each is printed with its stage and named to a screen reader with its
 * envelope too.
 */
import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { ENVELOPE_TIME_RANGES, type EnvelopeSettings, type EnvelopeStage } from '../../models/FermenterEnvelopeShape';

import { fermenterParamDefault } from './fermenterParamDefault';
import { formatPercent, formatSeconds, speakPercent, speakSeconds } from './knobValueText';
import { namedKnob } from './namedKnob';

const KNOBS = {
    ampAttack: namedKnob('Amp attack'),
    ampDecay: namedKnob('Amp decay'),
    ampSustain: namedKnob('Amp sustain'),
    ampRelease: namedKnob('Amp release'),
    filterAttack: namedKnob('Filter attack'),
    filterDecay: namedKnob('Filter decay'),
    filterSustain: namedKnob('Filter sustain'),
    filterRelease: namedKnob('Filter release'),
} as const;

const STAGES = [
    ['attack', 'Attack'],
    ['decay', 'Decay'],
    ['sustain', 'Sustain'],
    ['release', 'Release'],
] as const;

/** A time turns on a log scale in seconds; the sustain is a level. */
function travelOf(stage: EnvelopeStage) {
    if (stage === 'sustain') {
        return { min: 0, max: 1, step: 0.01, scale: 'linear', print: formatPercent, speak: speakPercent } as const;
    }
    const { min, max } = ENVELOPE_TIME_RANGES[stage];
    return { min, max, step: 0.005, scale: 'log', print: formatSeconds, speak: speakSeconds } as const;
}

type EnvelopeKnobsProps = {
    keys: Record<EnvelopeStage, keyof typeof KNOBS>;
    settings: EnvelopeSettings;
    onChange: (stage: EnvelopeStage, value: number) => void;
};

export const EnvelopeKnobs = ({ keys, settings, onChange }: EnvelopeKnobsProps): ReactElement => (
    <div className="grid grid-cols-4 justify-items-center">
        {STAGES.map(([stage, name]) => {
            const paramId = keys[stage];
            const { min, max, step, scale, print, speak } = travelOf(stage);
            return (
                <DeviceKnob
                    key={paramId}
                    size="panel-sm"
                    tone="fermenter"
                    rotaryKnob={KNOBS[paramId]}
                    paramId={paramId}
                    name={name}
                    valueText={print(settings[stage])}
                    spokenText={speak(settings[stage])}
                    value={settings[stage]}
                    onChange={(value) => onChange(stage, value)}
                    min={min}
                    max={max}
                    step={step}
                    scale={scale}
                    defaultValue={fermenterParamDefault(paramId)}
                />
            );
        })}
    </div>
);
