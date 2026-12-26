/**
 * The Filter, Movement and Type groups under the filter picture.
 */
import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { cn } from '#/utils/Styles/cn';

import { FilterTypeKeys } from './FilterTypeKeys';
import {
    formatHertz,
    formatPercent,
    formatSignedPercent,
    formatTenth,
    speakHertz,
    speakPercent,
    speakSignedPercent,
    speakTenth,
} from './knobValueText';
import { PartGroove, PartGroup } from './PartGroup';

export type FilterControlRowProps = {
    rotaryKnob: RotaryKnobComponent | undefined;
    model: number;
    mode: number;
    cutoff: number;
    resonance: number;
    drive: number;
    envAmount: number;
    keytrack: number;
    onModeChange: (mode: number) => void;
    onCutoffChange: (cutoff: number) => void;
    onResonanceChange: (resonance: number) => void;
    onDriveChange: (drive: number) => void;
    onEnvAmountChange: (envAmount: number) => void;
    onKeytrackChange: (keytrack: number) => void;
};

type FilterGroupProps = Pick<
    FilterControlRowProps,
    'rotaryKnob' | 'cutoff' | 'resonance' | 'drive' | 'onCutoffChange' | 'onResonanceChange' | 'onDriveChange'
>;

const FilterGroup = ({
    rotaryKnob,
    cutoff,
    resonance,
    drive,
    onCutoffChange,
    onResonanceChange,
    onDriveChange,
}: FilterGroupProps): ReactElement => (
    <div className="grid grid-cols-3 justify-items-center">
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={rotaryKnob}
            paramId="filterCutoff"
            name="Cutoff"
            valueText={formatHertz(cutoff)}
            spokenText={speakHertz(cutoff)}
            value={cutoff}
            onChange={onCutoffChange}
            min={MIN_AUDIBLE_FREQ_HZ}
            max={MAX_AUDIBLE_FREQ_HZ}
            step={10}
            defaultValue={5000}
            scale="log"
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={rotaryKnob}
            paramId="filterResonance"
            name="Resonance"
            valueText={formatTenth(resonance)}
            spokenText={speakTenth(resonance)}
            value={resonance}
            onChange={onResonanceChange}
            min={0.5}
            max={20}
            step={0.1}
            defaultValue={1}
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={rotaryKnob}
            paramId="filterDrive"
            name="Drive"
            valueText={formatTenth(drive)}
            spokenText={speakTenth(drive)}
            value={drive}
            onChange={onDriveChange}
            min={0}
            max={10}
            step={0.1}
            defaultValue={0}
        />
    </div>
);

type MovementGroupProps = Pick<
    FilterControlRowProps,
    'rotaryKnob' | 'envAmount' | 'keytrack' | 'onEnvAmountChange' | 'onKeytrackChange'
>;

const MovementGroup = ({
    rotaryKnob,
    envAmount,
    keytrack,
    onEnvAmountChange,
    onKeytrackChange,
}: MovementGroupProps): ReactElement => (
    <div className="grid grid-cols-2 justify-items-center">
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={rotaryKnob}
            paramId="filterEnvAmount"
            name="Envelope"
            valueText={formatSignedPercent(envAmount)}
            spokenText={speakSignedPercent(envAmount)}
            value={envAmount}
            onChange={onEnvAmountChange}
            min={-1}
            max={1}
            step={0.01}
            defaultValue={0.5}
        />
        <DeviceKnob
            size="panel-sm"
            tone="fermenter"
            rotaryKnob={rotaryKnob}
            paramId="filterKeytrack"
            name="Key track"
            valueText={formatPercent(keytrack)}
            spokenText={speakPercent(keytrack)}
            value={keytrack}
            onChange={onKeytrackChange}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
        />
    </div>
);

// The three groups stand on one line from 40rem. Below that Movement and Type take a second line together, and
// below 24rem each group has its own.
const LAYOUT = {
    grid: '@min-[24rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[40rem]/inspector:grid-cols-[minmax(0,3fr)_2px_minmax(0,2fr)_2px_158px]',
    filter: '@min-[24rem]/inspector:col-span-3 @min-[40rem]/inspector:col-span-1',
    afterFilter:
        '@min-[24rem]/inspector:col-span-3 @min-[40rem]/inspector:col-span-1 @min-[40rem]/inspector:daw-groove-y @min-[40rem]/inspector:h-auto',
    afterMovement: '@min-[24rem]/inspector:daw-groove-y @min-[24rem]/inspector:h-auto',
};

export const FilterControlRow = (props: FilterControlRowProps): ReactElement => (
    <div className={cn('grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5', LAYOUT.grid)}>
        <PartGroup name="Filter" className={LAYOUT.filter}>
            <FilterGroup {...props} />
        </PartGroup>
        <PartGroove className={LAYOUT.afterFilter} />
        <PartGroup name="Movement" className="">
            <MovementGroup {...props} />
        </PartGroup>
        <PartGroove className={LAYOUT.afterMovement} />
        <PartGroup name="Type" className="w-[158px]">
            {/* Centred on the height of the knobs beside them, as Warp's keys are. */}
            <div className="flex flex-1 items-center">
                <div className="min-w-0 flex-1">
                    <FilterTypeKeys model={props.model} mode={props.mode} onChoose={props.onModeChange} />
                </div>
            </div>
        </PartGroup>
    </div>
);
