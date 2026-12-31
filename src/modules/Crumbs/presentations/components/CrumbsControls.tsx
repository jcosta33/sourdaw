/**
 * The sampler's knob strip: pitch and stack, envelope, filter and output.
 */

import { type ComponentProps, type ReactElement, type ReactNode } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { cn } from '#/utils/Styles/cn';

import {
    formatCents,
    formatCutoff,
    formatPan,
    formatPercent,
    formatResonance,
    formatSeconds,
    formatSemitones,
    formatSpokenCents,
    formatSpokenCutoff,
    formatSpokenPan,
    formatSpokenPercent,
    formatSpokenResonance,
    formatSpokenSeconds,
    formatSpokenSemitones,
} from '../helpers/formatCrumbsValue';

import type { CrumbsPersistedParamId } from '../../models/CrumbsParameterMap';
import type { EnvelopeParams, CrumbsMode, VoiceStackParams } from '../../models/CrumbsTypes';

/**
 * One handler for the knobs that ride `Device.parameterValues`, addressed by descriptor id.
 * `isTransient` marks a drag's preview, as against the value a gesture commits.
 */
type ParamChange = (paramId: CrumbsPersistedParamId, value: number, isTransient?: boolean) => void;

/** The same gesture contract as {@link ParamChange}, for the three voice-stack ids. */
type StackChange = (updates: Partial<VoiceStackParams>, isTransient?: boolean) => void;

type CrumbsControlsProps = {
    mode: CrumbsMode;
    envelope: EnvelopeParams;
    filterCutoff: number;
    filterResonance: number;
    masterGain: number;
    tune: number;
    pan: number;
    voiceStack: VoiceStackParams;
    onParamChange: ParamChange;
    onStackChange: StackChange;
};

const SINGLE_VOICE_REASON = 'Detune and Spread need at least two voices.';
const SLICE_RELEASE_REASON = 'Release has no effect on slices.';

/** A knob in its cell, ringed in its group's part colour where the group has one. */
const Knob = (knobProps: Omit<ComponentProps<typeof DeviceKnob>, 'arcColor'>): ReactElement => (
    <div className={cn('flex justify-center', knobProps.size === 'panel-lg' ? 'w-[100px]' : 'w-[72px]')}>
        <DeviceKnob {...knobProps} arcColor="var(--part-color, var(--color-device-crumbs))" />
    </div>
);

const KnobGroup = ({
    name,
    className,
    children,
}: {
    name: string;
    className?: string;
    children: ReactNode;
}): ReactElement => (
    <section aria-label={name} className={cn('min-w-0', className)}>
        <h3 className="mb-2.5 text-[13px] leading-[18px] text-text-secondary">{name}</h3>
        <div className="flex min-h-[113px] flex-wrap items-end gap-y-2.5">{children}</div>
    </section>
);

/** Stands between two groups while all four are on one row. */
const GroupDivider = (): ReactElement => (
    <div
        aria-hidden="true"
        data-slot="group-divider"
        className="daw-groove-y mx-[23px] hidden h-[141px] w-0.5 shrink-0 @min-[1194px]/crumbs:block"
    />
);

const PitchAndStackGroup = ({
    tune,
    voiceStack,
    onParamChange,
    onStackChange,
}: Pick<CrumbsControlsProps, 'tune' | 'voiceStack' | 'onParamChange' | 'onStackChange'>): ReactElement => {
    const singleVoice = voiceStack.stackCount < 2;
    const stackReason = singleVoice ? SINGLE_VOICE_REASON : undefined;

    return (
        <KnobGroup name="Pitch and stack">
            <Knob
                size="panel-lg"
                name="Tune"
                value={tune}
                valueText={formatSemitones(tune)}
                spokenText={formatSpokenSemitones(tune)}
                min={-24}
                max={24}
                step={0.1}
                defaultValue={0}
                bipolar
                onChange={(v, isTransient) => onParamChange('tune', v, isTransient)}
            />
            <Knob
                size="panel"
                name="Voices"
                value={voiceStack.stackCount}
                valueText={`${voiceStack.stackCount}`}
                min={1}
                max={8}
                step={1}
                defaultValue={1}
                onChange={(v, isTransient) => onStackChange({ stackCount: Math.round(v) }, isTransient)}
            />
            <Knob
                size="panel"
                name="Detune"
                value={voiceStack.detuneSpread}
                valueText={formatCents(voiceStack.detuneSpread)}
                spokenText={formatSpokenCents(voiceStack.detuneSpread)}
                min={0}
                max={100}
                step={0.5}
                defaultValue={0}
                dimmed={singleVoice}
                title={stackReason}
                onChange={(v, isTransient) => onStackChange({ detuneSpread: v }, isTransient)}
            />
            <Knob
                size="panel"
                name="Spread"
                value={voiceStack.stackSpread}
                valueText={formatPercent(voiceStack.stackSpread)}
                spokenText={formatSpokenPercent(voiceStack.stackSpread)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0}
                dimmed={singleVoice}
                title={stackReason}
                onChange={(v, isTransient) => onStackChange({ stackSpread: v }, isTransient)}
            />
        </KnobGroup>
    );
};

const EnvelopeGroup = ({
    mode,
    envelope,
    onParamChange,
}: Pick<CrumbsControlsProps, 'mode' | 'envelope' | 'onParamChange'>): ReactElement => {
    const slicing = mode === 'slice';

    return (
        <KnobGroup name="Envelope" className="[--part-color:var(--color-part-coral)]">
            <Knob
                size="panel"
                name="Attack"
                value={envelope.attack}
                valueText={formatSeconds(envelope.attack)}
                spokenText={formatSpokenSeconds(envelope.attack)}
                min={0.001}
                max={2}
                step={0.001}
                defaultValue={0.001}
                scale="log"
                onChange={(v, isTransient) => onParamChange('attack', v, isTransient)}
            />
            <Knob
                size="panel"
                name="Hold"
                value={envelope.hold}
                valueText={formatSeconds(envelope.hold)}
                spokenText={formatSpokenSeconds(envelope.hold)}
                min={0}
                max={2}
                step={0.001}
                defaultValue={0}
                onChange={(v, isTransient) => onParamChange('hold', v, isTransient)}
            />
            <Knob
                size="panel"
                name="Decay"
                value={envelope.decay}
                valueText={formatSeconds(envelope.decay)}
                spokenText={formatSpokenSeconds(envelope.decay)}
                min={0.001}
                max={5}
                step={0.001}
                defaultValue={0.3}
                scale="log"
                onChange={(v, isTransient) => onParamChange('decay', v, isTransient)}
            />
            <Knob
                size="panel"
                name="Sustain"
                value={envelope.sustain}
                valueText={formatPercent(envelope.sustain)}
                spokenText={formatSpokenPercent(envelope.sustain)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={1}
                onChange={(v, isTransient) => onParamChange('sustain', v, isTransient)}
            />
            <Knob
                size="panel"
                name="Release"
                value={envelope.release}
                valueText={formatSeconds(envelope.release)}
                spokenText={formatSpokenSeconds(envelope.release)}
                min={0.001}
                max={10}
                step={0.001}
                defaultValue={0.1}
                scale="log"
                dimmed={slicing}
                title={slicing ? SLICE_RELEASE_REASON : undefined}
                onChange={(v, isTransient) => onParamChange('release', v, isTransient)}
            />
        </KnobGroup>
    );
};

const FilterGroup = ({
    filterCutoff,
    filterResonance,
    onParamChange,
}: Pick<CrumbsControlsProps, 'filterCutoff' | 'filterResonance' | 'onParamChange'>): ReactElement => (
    <KnobGroup name="Filter" className="[--part-color:var(--color-part-steel)]">
        <Knob
            size="panel-lg"
            name="Cutoff"
            value={filterCutoff}
            valueText={formatCutoff(filterCutoff)}
            spokenText={formatSpokenCutoff(filterCutoff)}
            min={MIN_AUDIBLE_FREQ_HZ}
            max={MAX_AUDIBLE_FREQ_HZ}
            step={10}
            defaultValue={MAX_AUDIBLE_FREQ_HZ}
            scale="log"
            onChange={(v, isTransient) => onParamChange('filterCutoff', v, isTransient)}
        />
        <Knob
            size="panel"
            name="Resonance"
            value={filterResonance}
            valueText={formatResonance(filterResonance)}
            spokenText={formatSpokenResonance(filterResonance)}
            min={0.5}
            max={20}
            step={0.1}
            defaultValue={1}
            onChange={(v, isTransient) => onParamChange('filterResonance', v, isTransient)}
        />
    </KnobGroup>
);

const OutputGroup = ({
    masterGain,
    pan,
    onParamChange,
}: Pick<CrumbsControlsProps, 'masterGain' | 'pan' | 'onParamChange'>): ReactElement => (
    <KnobGroup name="Output">
        <Knob
            size="panel-lg"
            name="Gain"
            value={masterGain}
            valueText={formatPercent(masterGain)}
            spokenText={formatSpokenPercent(masterGain)}
            min={0}
            max={2}
            step={0.01}
            defaultValue={0.8}
            onChange={(v, isTransient) => onParamChange('masterGain', v, isTransient)}
        />
        <Knob
            size="panel"
            name="Pan"
            value={pan}
            valueText={formatPan(pan)}
            spokenText={formatSpokenPan(pan)}
            min={-1}
            max={1}
            step={0.01}
            defaultValue={0}
            bipolar
            onChange={(v, isTransient) => onParamChange('pan', v, isTransient)}
        />
    </KnobGroup>
);

export const CrumbsControls = ({
    mode,
    envelope,
    filterCutoff,
    filterResonance,
    masterGain,
    tune,
    pan,
    voiceStack,
    onParamChange,
    onStackChange,
}: CrumbsControlsProps): ReactElement => (
    <div className="flex flex-wrap items-start gap-x-6 gap-y-3.5 py-3.5 @min-[1194px]/crumbs:gap-x-0">
        <PitchAndStackGroup
            tune={tune}
            voiceStack={voiceStack}
            onParamChange={onParamChange}
            onStackChange={onStackChange}
        />
        <GroupDivider />
        <EnvelopeGroup mode={mode} envelope={envelope} onParamChange={onParamChange} />
        <GroupDivider />
        <FilterGroup filterCutoff={filterCutoff} filterResonance={filterResonance} onParamChange={onParamChange} />
        <GroupDivider />
        <OutputGroup masterGain={masterGain} pan={pan} onParamChange={onParamChange} />
    </div>
);
