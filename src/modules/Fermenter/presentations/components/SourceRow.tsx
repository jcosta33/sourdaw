/**
 * The Source, Unison and Noise groups of the Oscillator tab. FM, String, Granular, Additive and Sampler have
 * no unison, so their row holds Source and Noise.
 */
import { createContext, use, type ReactElement, type ReactNode } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { NOISE_COLOR_NAMES, type FermenterPatch } from '../../models/FermenterPatch';
import { effectiveUnisonVoices } from '../../models/FermenterUnisonVoices';

import { engineHasOwnControls } from './engineHasOwnControls';
import { formatCents, formatOffset, formatPercent, speakCents, speakOffset, speakPercent } from './knobValueText';
import { PartName } from './PartName';
import { pulseWidthReason } from './pulseWidthReason';
import { ReasonKnob } from './ReasonKnob';

type SourceRowProps = {
    rotaryKnob?: RotaryKnobComponent;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

// A knob is named by what is printed under it. Where that alone would not say which part of the sound it
// belongs to, one of these names it to a screen reader and draws it with the row's knob.
const RowKnob = createContext<RotaryKnobComponent>(RotaryKnob);

const PulseWidthKnob: RotaryKnobComponent = (props) => {
    const Knob = use(RowKnob);
    return <Knob {...props} aria-label="Pulse width" />;
};

const NoiseLevelKnob: RotaryKnobComponent = (props) => {
    const Knob = use(RowKnob);
    return <Knob {...props} aria-label="Noise level" />;
};

type GroupProps = {
    name: string;
    className: string;
    children: ReactNode;
};

const Group = ({ name, className, children }: GroupProps): ReactElement => (
    <div role="group" aria-label={name} className={cn('flex min-w-0 flex-col gap-[11px]', className)}>
        <PartName>{name}</PartName>
        {children}
    </div>
);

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

/** A line between two groups: level while one stands above the other, upright once they stand side by side. */
const Groove = ({ className }: { className: string }): ReactElement => (
    <div aria-hidden="true" className={cn('daw-groove-x h-0.5', className)} />
);

// With unison, the three groups stand on one line from 40rem. Below that Unison and Noise take a second line
// together, and below 24rem each group has its own. 4fr and 3fr share the width that Noise and the grooves
// leave. Without unison, Source and Noise share a line from 27rem.
const THREE_GROUPS = {
    grid: '@min-[24rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[40rem]/inspector:grid-cols-[minmax(0,4fr)_2px_minmax(0,3fr)_2px_158px]',
    source: '@min-[24rem]/inspector:col-span-3 @min-[40rem]/inspector:col-span-1',
    afterSource:
        '@min-[24rem]/inspector:col-span-3 @min-[40rem]/inspector:col-span-1 @min-[40rem]/inspector:daw-groove-y @min-[40rem]/inspector:h-auto',
    afterUnison: '@min-[24rem]/inspector:daw-groove-y @min-[24rem]/inspector:h-auto',
};
const TWO_GROUPS = {
    grid: '@min-[27rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px]',
    source: '',
    afterSource: '@min-[27rem]/inspector:daw-groove-y @min-[27rem]/inspector:h-auto',
};

export const SourceRow = ({ rotaryKnob = RotaryKnob, patch, onParam }: SourceRowProps): ReactElement => {
    const hasUnison = !engineHasOwnControls(patch.oscEngine);
    const layout = hasUnison ? THREE_GROUPS : TWO_GROUPS;

    return (
        <RowKnob value={rotaryKnob}>
            <div className={cn('grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5', layout.grid)}>
                <Group name="Source" className={layout.source}>
                    <SourceGroup patch={patch} onParam={onParam} />
                </Group>
                <Groove className={layout.afterSource} />
                {hasUnison ? (
                    <>
                        <Group name="Unison" className="">
                            <UnisonGroup patch={patch} onParam={onParam} />
                        </Group>
                        <Groove className={THREE_GROUPS.afterUnison} />
                    </>
                ) : null}
                <Group name="Noise" className="w-[158px]">
                    <NoiseGroup patch={patch} onParam={onParam} />
                </Group>
            </div>
        </RowKnob>
    );
};
