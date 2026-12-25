/**
 * The knobs under the chain, for the chosen effect. Each knob prints its own name and says the effect's too.
 */
import { use, type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { type FermenterEffect, type FermenterEffectValues } from '../../models/FermenterEffectChain';

import {
    formatCompression,
    formatDuration,
    formatPercent,
    formatRate,
    formatTenth,
    formatThreshold,
    formatWidth,
    speakDuration,
    speakPercent,
    speakRate,
    speakTenth,
    speakThreshold,
    speakWidth,
} from './knobValueText';
import { namedKnob, NamedKnobBase } from './namedKnob';

const NAMED_KNOBS = {
    voiceDrive: namedKnob('Voice drive'),
    distDrive: namedKnob('Distortion drive'),
    distTone: namedKnob('Distortion tone'),
    distMix: namedKnob('Distortion mix'),
    compThreshold: namedKnob('Compressor threshold'),
    compRatio: namedKnob('Compressor ratio'),
    compAttack: namedKnob('Compressor attack'),
    compRelease: namedKnob('Compressor release'),
    compMix: namedKnob('Compressor mix'),
    reverbDecay: namedKnob('Reverb decay'),
    reverbMix: namedKnob('Reverb mix'),
    delayTime: namedKnob('Delay time'),
    delayFeedback: namedKnob('Delay feedback'),
    delayMix: namedKnob('Delay mix'),
    chorusRate: namedKnob('Chorus rate'),
    chorusDepth: namedKnob('Chorus depth'),
    chorusMix: namedKnob('Chorus mix'),
    phaserRate: namedKnob('Phaser rate'),
    phaserDepth: namedKnob('Phaser depth'),
    phaserMix: namedKnob('Phaser mix'),
    stereoWidth: namedKnob('Output width'),
    masterGain: namedKnob('Output master'),
} satisfies Partial<Record<keyof FermenterEffectValues, RotaryKnobComponent>>;

type EffectParam = keyof typeof NAMED_KNOBS;

type KnobGroupProps = {
    values: FermenterEffectValues;
    onParam: (key: string, value: number) => void;
};

type EffectKnobProps = KnobGroupProps & {
    paramId: EffectParam;
    name: string;
    format: (value: number) => string;
    speak: (value: number) => string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
};

const EffectKnob = ({ paramId, name, format, speak, values, onParam, ...travel }: EffectKnobProps): ReactElement => (
    <DeviceKnob
        {...travel}
        size="panel-sm"
        tone="fermenter"
        rotaryKnob={NAMED_KNOBS[paramId]}
        paramId={paramId}
        name={name}
        valueText={format(values[paramId])}
        spokenText={speak(values[paramId])}
        value={values[paramId]}
        onChange={(value) => onParam(paramId, value)}
    />
);

/** One row of equal columns, which narrow together rather than leaving a knob on a line of its own. */
const KnobRow = ({ label, children }: { label: string; children: ReactElement[] | ReactElement }): ReactElement => (
    <div
        role="group"
        aria-label={label}
        className="grid min-w-0 auto-cols-[minmax(0,72px)] grid-flow-col justify-start justify-items-center"
    >
        {children}
    </div>
);

const VoiceKnobs = (props: KnobGroupProps): ReactElement => (
    <KnobRow label="Voice drive controls">
        <EffectKnob
            {...props}
            paramId="voiceDrive"
            name="Drive"
            format={formatTenth}
            speak={speakTenth}
            min={0}
            max={10}
            step={0.1}
            defaultValue={0}
        />
    </KnobRow>
);

const DistortionKnobs = (props: KnobGroupProps): ReactElement => (
    <KnobRow label="Distortion controls">
        <EffectKnob
            {...props}
            paramId="distDrive"
            name="Drive"
            format={formatTenth}
            speak={speakTenth}
            min={0}
            max={10}
            step={0.1}
            defaultValue={0}
        />
        <EffectKnob
            {...props}
            paramId="distTone"
            name="Tone"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0.5}
        />
        <EffectKnob
            {...props}
            paramId="distMix"
            name="Mix"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
        />
    </KnobRow>
);

const CompressorKnobs = (props: KnobGroupProps): ReactElement => (
    <KnobRow label="Compressor controls">
        <EffectKnob
            {...props}
            paramId="compThreshold"
            name="Threshold"
            format={formatThreshold}
            speak={speakThreshold}
            min={-60}
            max={0}
            step={1}
            defaultValue={-20}
        />
        <EffectKnob
            {...props}
            paramId="compRatio"
            name="Ratio"
            format={formatCompression}
            speak={formatCompression}
            min={1}
            max={20}
            step={0.5}
            defaultValue={4}
        />
        <EffectKnob
            {...props}
            paramId="compAttack"
            name="Attack"
            format={formatDuration}
            speak={speakDuration}
            min={0.1}
            max={100}
            step={0.1}
            defaultValue={10}
        />
        <EffectKnob
            {...props}
            paramId="compRelease"
            name="Release"
            format={formatDuration}
            speak={speakDuration}
            min={10}
            max={1000}
            step={1}
            defaultValue={100}
        />
        <EffectKnob
            {...props}
            paramId="compMix"
            name="Mix"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
        />
    </KnobRow>
);

const REVERB_TYPE_NAMES = ['Plate', 'FDN'];

const ReverbControls = (props: KnobGroupProps): ReactElement => (
    <div className="flex min-w-0 flex-wrap items-center gap-x-[18px] gap-y-3.5">
        <KnobRow label="Reverb controls">
            <EffectKnob
                {...props}
                paramId="reverbDecay"
                name="Decay"
                format={formatPercent}
                speak={speakPercent}
                min={0}
                max={0.99}
                step={0.01}
                defaultValue={0.5}
            />
            <EffectKnob
                {...props}
                paramId="reverbMix"
                name="Mix"
                format={formatPercent}
                speak={speakPercent}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.2}
            />
        </KnobRow>
        <div className="w-[140px]">
            <DawKeySlot size="panel" role="group" aria-label="Reverb type">
                {REVERB_TYPE_NAMES.map((name, index) => (
                    <Button
                        key={name}
                        type="button"
                        variant="segment"
                        size="panel-segment"
                        aria-pressed={Math.round(props.values.reverbType) === index}
                        onClick={() => props.onParam('reverbType', index)}
                    >
                        {name}
                    </Button>
                ))}
            </DawKeySlot>
        </div>
    </div>
);

const DelayKnobs = (props: KnobGroupProps): ReactElement => (
    <KnobRow label="Delay controls">
        <EffectKnob
            {...props}
            paramId="delayTime"
            name="Time"
            format={formatDuration}
            speak={speakDuration}
            min={10}
            max={2000}
            step={1}
            defaultValue={375}
        />
        <EffectKnob
            {...props}
            paramId="delayFeedback"
            name="Feedback"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={0.95}
            step={0.01}
            defaultValue={0.35}
        />
        <EffectKnob
            {...props}
            paramId="delayMix"
            name="Mix"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
        />
    </KnobRow>
);

const ChorusKnobs = (props: KnobGroupProps): ReactElement => (
    <KnobRow label="Chorus controls">
        <EffectKnob
            {...props}
            paramId="chorusRate"
            name="Rate"
            format={formatRate}
            speak={speakRate}
            min={0.1}
            max={5}
            step={0.1}
            defaultValue={1.2}
        />
        <EffectKnob
            {...props}
            paramId="chorusDepth"
            name="Depth"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0.4}
        />
        <EffectKnob
            {...props}
            paramId="chorusMix"
            name="Mix"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
        />
    </KnobRow>
);

const PhaserKnobs = (props: KnobGroupProps): ReactElement => (
    <KnobRow label="Phaser controls">
        <EffectKnob
            {...props}
            paramId="phaserRate"
            name="Rate"
            format={formatRate}
            speak={speakRate}
            min={0.1}
            max={5}
            step={0.1}
            defaultValue={0.5}
        />
        <EffectKnob
            {...props}
            paramId="phaserDepth"
            name="Depth"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0.5}
        />
        <EffectKnob
            {...props}
            paramId="phaserMix"
            name="Mix"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
        />
    </KnobRow>
);

const OutputKnobs = (props: KnobGroupProps): ReactElement => (
    <KnobRow label="Output controls">
        <EffectKnob
            {...props}
            paramId="stereoWidth"
            name="Width"
            format={formatWidth}
            speak={speakWidth}
            min={0}
            max={2}
            step={0.01}
            defaultValue={1}
        />
        <EffectKnob
            {...props}
            paramId="masterGain"
            name="Master"
            format={formatPercent}
            speak={speakPercent}
            min={0}
            max={2}
            step={0.01}
            defaultValue={1}
        />
    </KnobRow>
);

const GROUPS = {
    voice: VoiceKnobs,
    distortion: DistortionKnobs,
    compressor: CompressorKnobs,
    reverb: ReverbControls,
    delay: DelayKnobs,
    chorus: ChorusKnobs,
    phaser: PhaserKnobs,
    output: OutputKnobs,
} satisfies Record<Exclude<FermenterEffect, 'eq'>, (props: KnobGroupProps) => ReactElement>;

type EffectKnobsProps = KnobGroupProps & {
    effect: Exclude<FermenterEffect, 'eq'>;
    /** Draws every knob, behind its accessible name. */
    rotaryKnob: RotaryKnobComponent | undefined;
};

export const EffectKnobs = ({ effect, rotaryKnob, ...props }: EffectKnobsProps): ReactElement => {
    const Fallback = use(NamedKnobBase);
    const Group = GROUPS[effect];

    return (
        <NamedKnobBase value={rotaryKnob ?? Fallback}>
            <Group {...props} />
        </NamedKnobBase>
    );
};
