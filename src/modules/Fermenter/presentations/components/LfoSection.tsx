/**
 * The LFO of the Envelopes tab: its knobs and shapes, and beside them the picture of its wave.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { lfoShapeOf } from '../../models/FermenterLfoWave';
import { LFO_SHAPE_NAMES } from '../../models/FermenterPatch';

import { fermenterParamDefault } from './fermenterParamDefault';
import { formatRate, formatSignedPercent, speakRate, speakSignedPercent } from './knobValueText';
import { LfoDisplay } from './LfoDisplay';
import { namedKnob, NamedKnobBaseContext } from './namedKnob';
import { PartGroove, PartGroup } from './PartGroup';
import { ReachKnob } from './ReachKnob';

const RateKnob = namedKnob('LFO rate');
const PitchKnob = namedKnob('LFO to pitch');
const FilterKnob = namedKnob('LFO to filter');

type LfoSectionProps = {
    rotaryKnob?: RotaryKnobComponent;
    rate: number;
    shape: number;
    pitchAmount: number;
    filterAmount: number;
    onRateChange: (v: number) => void;
    onShapeChange: (v: number) => void;
    onPitchAmountChange: (v: number) => void;
    onFilterAmountChange: (v: number) => void;
};

/** A stored value that is no number is shown as the parameter's default. */
const readable = (paramId: string, value: number): number =>
    Number.isFinite(value) ? value : fermenterParamDefault(paramId);

type LfoKnobsProps = Pick<
    LfoSectionProps,
    'rate' | 'pitchAmount' | 'filterAmount' | 'onRateChange' | 'onPitchAmountChange' | 'onFilterAmountChange'
>;

const LfoKnobs = ({
    rate,
    pitchAmount,
    filterAmount,
    onRateChange,
    onPitchAmountChange,
    onFilterAmountChange,
}: LfoKnobsProps): ReactElement => {
    const hertz = readable('lfoRate', rate);
    const toPitch = readable('lfoPitchAmount', pitchAmount);
    const toFilter = readable('lfoFilterAmount', filterAmount);

    return (
        <div className="grid grid-cols-[repeat(3,3.5rem)] justify-items-center">
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={RateKnob}
                paramId="lfoRate"
                name="Rate"
                valueText={formatRate(hertz)}
                spokenText={speakRate(hertz)}
                value={hertz}
                onChange={onRateChange}
                min={0}
                max={20}
                step={0.1}
                defaultValue={fermenterParamDefault('lfoRate')}
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={PitchKnob}
                paramId="lfoPitchAmount"
                name="Pitch"
                valueText={formatSignedPercent(toPitch)}
                spokenText={speakSignedPercent(toPitch)}
                value={toPitch}
                onChange={onPitchAmountChange}
                min={-1}
                max={1}
                step={0.01}
                defaultValue={fermenterParamDefault('lfoPitchAmount')}
            />
            <DeviceKnob
                size="panel-sm"
                tone="fermenter"
                rotaryKnob={FilterKnob}
                paramId="lfoFilterAmount"
                name="Filter"
                valueText={formatSignedPercent(toFilter)}
                spokenText={speakSignedPercent(toFilter)}
                value={toFilter}
                onChange={onFilterAmountChange}
                min={-1}
                max={1}
                step={0.01}
                defaultValue={fermenterParamDefault('lfoFilterAmount')}
            />
        </div>
    );
};

// The picture stands beside its group from 40rem, and under it below that.
const LAYOUT = {
    grid: '@min-[40rem]/inspector:grid-cols-[auto_2px_minmax(0,1fr)]',
    groove: '@min-[40rem]/inspector:daw-groove-y @min-[40rem]/inspector:h-auto',
};

export const LfoSection = ({
    rotaryKnob = ReachKnob,
    shape,
    onShapeChange,
    ...props
}: LfoSectionProps): ReactElement => (
    <NamedKnobBaseContext value={rotaryKnob}>
        <div className={`grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5 ${LAYOUT.grid}`}>
            <PartGroup name="LFO" className="">
                <div className="flex min-w-0 flex-wrap items-start gap-x-[18px] gap-y-3.5">
                    <LfoKnobs {...props} />
                    {/* Centred on the height of the knobs beside them, as Warp's keys are. */}
                    <div className="flex w-[158px] items-center self-stretch">
                        <div className="min-w-0 flex-1">
                            <DawKeySlot
                                size="panel"
                                role="group"
                                aria-label="LFO shape"
                                columns={{ most: 2, minWidth: 64 }}
                            >
                                {LFO_SHAPE_NAMES.map((name, index) => (
                                    <Button
                                        key={name}
                                        type="button"
                                        variant="segment"
                                        size="panel-segment"
                                        aria-pressed={lfoShapeOf(shape) === index}
                                        onClick={() => onShapeChange(index)}
                                    >
                                        {name}
                                    </Button>
                                ))}
                            </DawKeySlot>
                        </div>
                    </div>
                </div>
            </PartGroup>
            <PartGroove className={LAYOUT.groove} />
            <LfoDisplay shape={shape} rate={props.rate} />
        </div>
    </NamedKnobBaseContext>
);
