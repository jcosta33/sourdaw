/**
 * The Modulation tab: the pictures of the contour and the steps, then the controls in the Contour, Steps,
 * Chaos and Glide groups. The pictures take the height the controls leave.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { engineSelector } from '../../models/FermenterEngineSelector';
import { isAboveEngineFloor } from '../../models/FermenterModulation';
import { type FermenterPatch } from '../../models/FermenterPatch';

import { fermenterParamDefault } from './fermenterParamDefault';
import {
    formatGlide,
    formatPercent,
    formatRatio,
    formatSignedPercent,
    formatTenth,
    speakGlide,
    speakPercent,
    speakRatio,
    speakSignedPercent,
    speakTenth,
} from './knobValueText';
import { ModulationPictures } from './ModulationPictures';
import { chaosSpeedReason, glideModeReason, seqRateReason } from './modulationReasons';
import { namedKnob, NamedKnobBaseContext } from './namedKnob';
import { PartGroove, PartGroup } from './PartGroup';
import { ReachKnob } from './ReachKnob';
import { ReasonKnob } from './ReasonKnob';

type ModulationPatch = Pick<
    FermenterPatch,
    | 'msegToFilter'
    | 'seqRate'
    | 'seqToPitch'
    | 'chaosAmount'
    | 'chaosSpeed'
    | 'oscDrift'
    | 'portamentoTime'
    | 'portamentoMode'
>;

type ModulationSectionProps = {
    rotaryKnob?: RotaryKnobComponent;
    patch: ModulationPatch;
    onParam: (key: string, value: number) => void;
};

type GroupProps = Pick<ModulationSectionProps, 'patch' | 'onParam'>;

const GLIDE_MODE_NAMES = ['Always', 'Legato'];

const FilterAmountKnob = namedKnob('MSEG to filter');
const SeqRateKnob = namedKnob('Step sequencer rate');
const SeqPitchKnob = namedKnob('Step sequencer to pitch');
const ChaosAmountKnob = namedKnob('Chaos amount');
const ChaosSpeedKnob = namedKnob('Chaos speed');
const DriftKnob = namedKnob('Oscillator drift');
const GlideTimeKnob = namedKnob('Portamento time');

const ContourGroup = ({ patch, onParam }: GroupProps): ReactElement => (
    <div className="flex justify-center">
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={FilterAmountKnob}
            paramId="msegToFilter"
            name="Filter"
            valueText={formatSignedPercent(patch.msegToFilter)}
            spokenText={speakSignedPercent(patch.msegToFilter)}
            value={patch.msegToFilter}
            onChange={(value) => onParam('msegToFilter', value)}
            min={-1}
            max={1}
            step={0.01}
            defaultValue={fermenterParamDefault('msegToFilter')}
            bipolar
        />
    </div>
);

const StepsGroup = ({ patch, onParam }: GroupProps): ReactElement => (
    <div className="grid grid-cols-2 justify-items-center">
        <ReasonKnob
            reason={seqRateReason(patch.seqToPitch)}
            rotaryKnob={SeqRateKnob}
            paramId="seqRate"
            name="Rate"
            valueText={`${formatTenth(patch.seqRate)} Hz`}
            spokenText={`${speakTenth(patch.seqRate)} Hz`}
            value={patch.seqRate}
            onChange={(value) => onParam('seqRate', value)}
            min={0.5}
            max={20}
            step={0.1}
            defaultValue={fermenterParamDefault('seqRate')}
            scale="log"
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={SeqPitchKnob}
            paramId="seqToPitch"
            name="Pitch"
            valueText={formatSignedPercent(patch.seqToPitch)}
            spokenText={speakSignedPercent(patch.seqToPitch)}
            value={patch.seqToPitch}
            onChange={(value) => onParam('seqToPitch', value)}
            min={-1}
            max={1}
            step={0.01}
            defaultValue={fermenterParamDefault('seqToPitch')}
            bipolar
        />
    </div>
);

const ChaosGroup = ({ patch, onParam }: GroupProps): ReactElement => (
    <div className="grid grid-cols-3 justify-items-center">
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={ChaosAmountKnob}
            paramId="chaosAmount"
            name="Amount"
            valueText={formatPercent(patch.chaosAmount)}
            spokenText={speakPercent(patch.chaosAmount)}
            value={patch.chaosAmount}
            onChange={(value) => onParam('chaosAmount', value)}
            min={0}
            max={1}
            step={0.01}
            defaultValue={fermenterParamDefault('chaosAmount')}
        />
        <ReasonKnob
            reason={chaosSpeedReason(patch.chaosAmount)}
            rotaryKnob={ChaosSpeedKnob}
            paramId="chaosSpeed"
            name="Speed"
            valueText={formatRatio(patch.chaosSpeed)}
            spokenText={speakRatio(patch.chaosSpeed)}
            value={patch.chaosSpeed}
            onChange={(value) => onParam('chaosSpeed', value)}
            min={0.01}
            max={10}
            step={0.01}
            defaultValue={fermenterParamDefault('chaosSpeed')}
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={DriftKnob}
            paramId="oscDrift"
            name="Drift"
            valueText={formatPercent(patch.oscDrift)}
            spokenText={speakPercent(patch.oscDrift)}
            value={patch.oscDrift}
            onChange={(value) => onParam('oscDrift', value)}
            min={0}
            max={1}
            step={0.01}
            defaultValue={fermenterParamDefault('oscDrift')}
        />
    </div>
);

/** The two glide modes. They can be set while Time is off, and say why they do nothing then. */
const GlideModeKeys = ({ patch, onParam }: GroupProps): ReactElement => {
    const reason = glideModeReason(patch.portamentoTime);
    const chosenMode = engineSelector(patch.portamentoMode, GLIDE_MODE_NAMES.length - 1);

    return (
        <DeviceControlReason reason={reason}>
            {(reasonId) => (
                <DawKeySlot size="panel" columns={{ most: 1, minWidth: 64 }} role="group" aria-label="Glide mode">
                    {GLIDE_MODE_NAMES.map((name, index) => (
                        <Button
                            key={name}
                            type="button"
                            variant="segment"
                            size="panel-segment"
                            // As the noise colour keys: centres 24px apart.
                            className="h-[22px]"
                            aria-pressed={chosenMode === index}
                            aria-describedby={reasonId}
                            onClick={() => onParam('portamentoMode', index)}
                        >
                            {/* A chosen mode without effect is printed as quietly as a dimmed knob's value. */}
                            <span className={cn(reason !== null && chosenMode === index && 'text-text-tertiary')}>
                                {name}
                            </span>
                        </Button>
                    ))}
                </DawKeySlot>
            )}
        </DeviceControlReason>
    );
};

const GlideGroup = ({ patch, onParam }: GroupProps): ReactElement => {
    // Below the engine's floor a note snaps, whatever small time is stored.
    const time = isAboveEngineFloor(patch.portamentoTime) ? patch.portamentoTime : 0;

    return (
        <div className="grid grid-cols-[minmax(0,1fr)_74px] items-center gap-x-[18px]">
            <div className="flex justify-center">
                <DeviceKnob
                    size="panel-sm"
                    tone="fermenter"
                    rotaryKnob={GlideTimeKnob}
                    paramId="portamentoTime"
                    name="Time"
                    valueText={formatGlide(time)}
                    spokenText={speakGlide(time)}
                    value={patch.portamentoTime}
                    onChange={(value) => onParam('portamentoTime', value)}
                    min={0}
                    max={2}
                    step={0.01}
                    defaultValue={fermenterParamDefault('portamentoTime')}
                />
            </div>
            {/* A block box, so that the reason's wrapper inside takes the column's width rather than the keys'. */}
            <div>
                <GlideModeKeys patch={patch} onParam={onParam} />
            </div>
        </div>
    );
};

/**
 * All four groups stand on one line from 35rem, sharing its width by their number of knobs. Below that the two
 * sources take one line, and Chaos and Glide the next; lower still each group has its own. No knob column goes
 * under 48px.
 */
const LAYOUT = {
    row: '@min-[35rem]/inspector:grid-cols-[minmax(0,1fr)_2px_minmax(0,2fr)_2px_minmax(0,3fr)_2px_minmax(0,1fr)_74px]',
    sources: '@min-[16rem]/inspector:grid-cols-[minmax(0,1fr)_2px_minmax(0,2fr)] @min-[35rem]/inspector:contents',
    voice: '@min-[21rem]/inspector:grid-cols-[minmax(0,3fr)_2px_minmax(0,1fr)_74px] @min-[35rem]/inspector:contents',
    withinSources: '@min-[16rem]/inspector:daw-groove-y @min-[16rem]/inspector:h-auto',
    betweenPairs: '@min-[35rem]/inspector:daw-groove-y @min-[35rem]/inspector:h-auto',
    withinVoice: '@min-[21rem]/inspector:daw-groove-y @min-[21rem]/inspector:h-auto',
    glide: '@min-[21rem]/inspector:col-span-2',
};

const GRID_CLASS_NAME = 'grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5';

export const ModulationSection = ({ rotaryKnob = ReachKnob, patch, onParam }: ModulationSectionProps): ReactElement => (
    <NamedKnobBaseContext value={rotaryKnob}>
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
            <ModulationPictures
                msegToFilter={patch.msegToFilter}
                seqToPitch={patch.seqToPitch}
                seqRate={patch.seqRate}
            />
            <div className={cn(GRID_CLASS_NAME, LAYOUT.row)}>
                <div className={cn(GRID_CLASS_NAME, LAYOUT.sources)}>
                    <PartGroup name="Contour" className="">
                        <ContourGroup patch={patch} onParam={onParam} />
                    </PartGroup>
                    <PartGroove className={LAYOUT.withinSources} />
                    <PartGroup name="Steps" className="">
                        <StepsGroup patch={patch} onParam={onParam} />
                    </PartGroup>
                </div>
                <PartGroove className={LAYOUT.betweenPairs} />
                <div className={cn(GRID_CLASS_NAME, LAYOUT.voice)}>
                    <PartGroup name="Chaos" className="">
                        <ChaosGroup patch={patch} onParam={onParam} />
                    </PartGroup>
                    <PartGroove className={LAYOUT.withinVoice} />
                    <PartGroup name="Glide" className={LAYOUT.glide}>
                        <GlideGroup patch={patch} onParam={onParam} />
                    </PartGroup>
                </div>
            </div>
        </div>
    </NamedKnobBaseContext>
);
