/**
 * The Oscillator tab's control row: Source, then Unison or the engine's own group, then Noise. FM's four
 * operators follow under the row.
 */
import { createContext, use, type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { NOISE_COLOR_NAMES, type FermenterPatch } from '../../models/FermenterPatch';
import { effectiveUnisonVoices } from '../../models/FermenterUnisonVoices';

import { EngineControls } from './EngineControls';
import { engineHasOwnControls } from './engineHasOwnControls';
import { FmOperators } from './FmSection';
import { formatCents, formatOffset, formatPercent, speakCents, speakOffset, speakPercent } from './knobValueText';
import { PartGroove, PartGroup } from './PartGroup';
import { pulseWidthReason } from './pulseWidthReason';
import { ReachKnob } from './ReachKnob';
import { ReasonKnob } from './ReasonKnob';
import { ENGINE_LAYOUTS, UNISON_LAYOUT } from './sourceRowLayouts';

type SourceRowProps = {
    rotaryKnob?: RotaryKnobComponent;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

// A knob is named by what is printed under it. Where that alone would not say which part of the sound it
// belongs to, one of these names it to a screen reader and draws it with the row's knob.
const RowKnob = createContext<RotaryKnobComponent>(ReachKnob);

const PulseWidthKnob: RotaryKnobComponent = (props) => {
    const Knob = use(RowKnob);
    return <Knob {...props} aria-label="Pulse width" />;
};

const NoiseLevelKnob: RotaryKnobComponent = (props) => {
    const Knob = use(RowKnob);
    return <Knob {...props} aria-label="Noise level" />;
};

type KnobGroupProps = Pick<SourceRowProps, 'patch' | 'onParam'>;

const SourceGroup = ({ patch, onParam }: KnobGroupProps): ReactElement => {
    const Knob = use(RowKnob);
    const widthReason = pulseWidthReason({
        engine: patch.oscEngine,
        waveform: patch.oscWaveform,
        voices: patch.unisonVoices,
    });

    return (
        <div className="grid grid-cols-4 justify-items-center">
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={Knob}
                paramId="oscLevel"
                name="Level"
                valueText={formatPercent(patch.oscLevel)}
                spokenText={speakPercent(patch.oscLevel)}
                value={patch.oscLevel}
                onChange={(value) => onParam('oscLevel', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.8}
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={Knob}
                paramId="oscCoarse"
                name="Coarse"
                valueText={formatOffset(patch.oscCoarse, 'st')}
                spokenText={speakOffset(patch.oscCoarse, 'st')}
                value={patch.oscCoarse}
                onChange={(value) => onParam('oscCoarse', value)}
                min={-24}
                max={24}
                step={1}
                defaultValue={0}
                bipolar
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={Knob}
                paramId="oscFine"
                name="Fine"
                valueText={formatOffset(patch.oscFine, 'ct')}
                spokenText={speakOffset(patch.oscFine, 'ct')}
                value={patch.oscFine}
                onChange={(value) => onParam('oscFine', value)}
                min={-100}
                max={100}
                step={0.1}
                defaultValue={0}
                bipolar
            />
            <ReasonKnob
                reason={widthReason}
                rotaryKnob={PulseWidthKnob}
                paramId="pulseWidth"
                name="Width"
                valueText={formatPercent(patch.pulseWidth)}
                spokenText={speakPercent(patch.pulseWidth)}
                value={patch.pulseWidth}
                onChange={(value) => onParam('pulseWidth', value)}
                min={0.05}
                max={0.95}
                step={0.01}
                defaultValue={0.5}
            />
        </div>
    );
};

const UnisonGroup = ({ patch, onParam }: KnobGroupProps): ReactElement => {
    const Knob = use(RowKnob);
    const voices = effectiveUnisonVoices(patch.unisonVoices);

    return (
        <div className="grid grid-cols-3 justify-items-center">
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={Knob}
                paramId="unisonVoices"
                name="Voices"
                valueText={String(voices)}
                value={voices}
                onChange={(value) => onParam('unisonVoices', value)}
                min={1}
                max={16}
                step={1}
                // The engine plays whole voices, so Shift cannot move by less.
                fineStep={1}
                defaultValue={1}
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={Knob}
                paramId="unisonDetune"
                name="Detune"
                valueText={formatCents(patch.unisonDetune)}
                spokenText={speakCents(patch.unisonDetune)}
                value={patch.unisonDetune}
                onChange={(value) => onParam('unisonDetune', value)}
                min={0}
                max={100}
                step={1}
                defaultValue={15}
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={Knob}
                paramId="unisonSpread"
                name="Spread"
                valueText={formatPercent(patch.unisonSpread)}
                spokenText={speakPercent(patch.unisonSpread)}
                value={patch.unisonSpread}
                onChange={(value) => onParam('unisonSpread', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.7}
            />
        </div>
    );
};

const NoiseGroup = ({ patch, onParam }: KnobGroupProps): ReactElement => (
    <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 justify-center">
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={NoiseLevelKnob}
                paramId="noiseLevel"
                name="Level"
                valueText={formatPercent(patch.noiseLevel)}
                spokenText={speakPercent(patch.noiseLevel)}
                value={patch.noiseLevel}
                onChange={(value) => onParam('noiseLevel', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0}
            />
        </div>
        <div className="w-[74px] shrink-0">
            <DawKeySlot size="panel" columns={{ most: 1, minWidth: 64 }} role="group" aria-label="Noise colour">
                {NOISE_COLOR_NAMES.map((name, index) => (
                    <Button
                        key={name}
                        type="button"
                        variant="segment"
                        size="panel-segment"
                        // 22px keys, 2px apart, put their centres 24px apart and make the slot as high as it is wide.
                        className="h-[22px]"
                        aria-pressed={patch.noiseColor === index}
                        onClick={() => onParam('noiseColor', index)}
                    >
                        {name}
                    </Button>
                ))}
            </DawKeySlot>
        </div>
    </div>
);

export const SourceRow = ({ rotaryKnob = ReachKnob, patch, onParam }: SourceRowProps): ReactElement => {
    const hasUnison = !engineHasOwnControls(patch.oscEngine);
    const layout = ENGINE_LAYOUTS[patch.oscEngine] ?? UNISON_LAYOUT;

    return (
        <RowKnob value={rotaryKnob}>
            <div className="flex min-w-0 flex-col gap-3.5">
                <div className={cn('grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5', layout.grid)}>
                    <PartGroup name="Source" className={layout.source}>
                        <SourceGroup patch={patch} onParam={onParam} />
                    </PartGroup>
                    <PartGroove className={layout.afterSource} />
                    {hasUnison ? (
                        <PartGroup name="Unison" className="">
                            <UnisonGroup patch={patch} onParam={onParam} />
                        </PartGroup>
                    ) : (
                        <EngineControls
                            rotaryKnob={rotaryKnob}
                            className={layout.middle}
                            patch={patch}
                            onParam={onParam}
                        />
                    )}
                    <PartGroove className={layout.afterMiddle} />
                    <PartGroup name="Noise" className="w-[158px]">
                        <NoiseGroup patch={patch} onParam={onParam} />
                    </PartGroup>
                </div>
                {patch.oscEngine === 2 ? (
                    <>
                        <PartGroove className="" />
                        <FmOperators
                            rotaryKnob={rotaryKnob}
                            ratios={[patch.fmRatio1, patch.fmRatio2, patch.fmRatio3, patch.fmRatio4]}
                            levels={[patch.fmLevel1, patch.fmLevel2, patch.fmLevel3, patch.fmLevel4]}
                            onParam={onParam}
                        />
                    </>
                ) : null}
            </div>
        </RowKnob>
    );
};
