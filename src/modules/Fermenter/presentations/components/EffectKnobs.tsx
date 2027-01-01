/**
 * The knobs under the chain, for the chosen effect. Each knob prints its own name and says the effect's too.
 */
import { Fragment, use, type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import {
    FERMENTER_REVERB_TYPE_NAMES,
    type FermenterEffect,
    type FermenterEffectValues,
} from '../../models/FermenterEffectChain';
import { FERMENTER_EQ_BANDS, type FermenterEqBand } from '../../models/FermenterEqResponse';

import { fermenterParamDef, fermenterParamDefault } from './fermenterParamDefault';
import {
    formatCompression,
    formatDecibels,
    formatDuration,
    formatFineMilliseconds,
    formatHertz,
    formatPercent,
    formatRate,
    formatTenth,
    formatThreshold,
    formatWidth,
    speakDecibels,
    speakFineMilliseconds,
    speakHertz,
    speakMilliseconds,
    speakPercent,
    speakRate,
    speakTenth,
    speakThreshold,
    speakWidth,
} from './knobValueText';
import { namedKnob, NamedKnobBaseContext } from './namedKnob';
import { PartGroove, PartGroup } from './PartGroup';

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
    eqLowFreq: namedKnob('EQ low frequency'),
    eqLowGain: namedKnob('EQ low gain'),
    eqLowQ: namedKnob('EQ low Q'),
    eqMidFreq: namedKnob('EQ mid frequency'),
    eqMidGain: namedKnob('EQ mid gain'),
    eqMidQ: namedKnob('EQ mid Q'),
    eqHighFreq: namedKnob('EQ high frequency'),
    eqHighGain: namedKnob('EQ high gain'),
    eqHighQ: namedKnob('EQ high Q'),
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
    scale?: 'linear' | 'log';
};

const EffectKnob = ({ paramId, name, format, speak, values, onParam, ...travel }: EffectKnobProps): ReactElement => (
    <DeviceKnob
        {...travel}
        defaultValue={fermenterParamDefault(paramId)}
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

const COLUMNS_CLASS_NAME = 'grid min-w-0 auto-cols-[minmax(0,72px)] grid-flow-col justify-start justify-items-center';

/** One row of equal columns, which narrow together rather than leaving a knob on a line of its own. */
const KnobRow = ({ label, children }: { label: string; children: ReactElement[] | ReactElement }): ReactElement => (
    <div role="group" aria-label={label} className={COLUMNS_CLASS_NAME}>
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
        />
        <EffectKnob
            {...props}
            paramId="compAttack"
            name="Attack"
            format={formatFineMilliseconds}
            speak={speakFineMilliseconds}
            min={0.1}
            max={100}
            step={0.1}
        />
        <EffectKnob
            {...props}
            paramId="compRelease"
            name="Release"
            format={formatDuration}
            speak={speakMilliseconds}
            min={10}
            max={1000}
            step={1}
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
        />
    </KnobRow>
);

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
            />
        </KnobRow>
        <div className="w-[140px]">
            <DawKeySlot size="panel" role="group" aria-label="Reverb type">
                {FERMENTER_REVERB_TYPE_NAMES.map((name, index) => (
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
            speak={speakMilliseconds}
            min={10}
            max={2000}
            step={1}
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
        />
    </KnobRow>
);

/** A knob whose travel and scale are the parameter's own. */
const definedTravel = (paramId: EffectParam) => {
    const { min, max, scaling } = fermenterParamDef(paramId);
    return { paramId, min, max, scale: scaling };
};

const EqBandKnobs = ({ band, ...props }: KnobGroupProps & { band: FermenterEqBand }): ReactElement => (
    <PartGroup name={band.name} className="">
        <div className="grid grid-cols-3 justify-items-center">
            <EffectKnob
                {...props}
                {...definedTravel(band.frequencyKey)}
                name="Frequency"
                format={formatHertz}
                speak={speakHertz}
                step={1}
            />
            <EffectKnob
                {...props}
                {...definedTravel(band.gainKey)}
                name="Gain"
                format={formatDecibels}
                speak={speakDecibels}
                step={0.5}
            />
            <EffectKnob
                {...props}
                {...definedTravel(band.qKey)}
                name="Q"
                format={formatTenth}
                speak={speakTenth}
                step={0.1}
            />
        </div>
    </PartGroup>
);

// The three bands stand on one line, in equal parts, from 40rem. Below that each has its own.
const EQ_LAYOUT = {
    grid: '@min-[40rem]/inspector:grid-cols-[minmax(0,1fr)_2px_minmax(0,1fr)_2px_minmax(0,1fr)]',
    groove: '@min-[40rem]/inspector:daw-groove-y @min-[40rem]/inspector:h-auto',
};

const EqKnobs = (props: KnobGroupProps): ReactElement => (
    <div
        role="group"
        aria-label="EQ controls"
        className={cn('grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5', EQ_LAYOUT.grid)}
    >
        {FERMENTER_EQ_BANDS.map((band, index) => (
            <Fragment key={band.name}>
                {index > 0 ? <PartGroove className={EQ_LAYOUT.groove} /> : null}
                <EqBandKnobs {...props} band={band} />
            </Fragment>
        ))}
    </div>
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
    eq: EqKnobs,
    output: OutputKnobs,
} satisfies Record<FermenterEffect, (props: KnobGroupProps) => ReactElement>;

type EffectKnobsProps = KnobGroupProps & {
    effect: FermenterEffect;
    /** Draws every knob, behind its accessible name. */
    rotaryKnob: RotaryKnobComponent | undefined;
};

export const EffectKnobs = ({ effect, rotaryKnob, ...props }: EffectKnobsProps): ReactElement => {
    const Fallback = use(NamedKnobBaseContext);
    const Group = GROUPS[effect];

    return (
        <NamedKnobBaseContext value={rotaryKnob ?? Fallback}>
            <Group {...props} />
        </NamedKnobBaseContext>
    );
};
