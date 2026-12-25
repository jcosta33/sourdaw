/**
 * The FM engine's controls: its group in the Oscillator tab's row, and the four operators under the row.
 */
import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { FM_ALGORITHM_NAMES } from '../../models/FermenterPatch';

import { fmDepthReason } from './engineControlReasons';
import { fermenterParamDefault } from './fermenterParamDefault';
import { formatDepth, formatPercent, formatRatio, speakDepth, speakPercent, speakRatio } from './knobValueText';
import { namedKnob, NamedKnobBase } from './namedKnob';
import { PartGroove, PartGroup } from './PartGroup';
import { ReachKnob } from './ReachKnob';
import { ReasonKnob } from './ReasonKnob';

/** Each operator's place in the ratios and levels. */
const OPERATOR_PLACES = [0, 1, 2, 3] as const;

const FeedbackKnob = namedKnob('FM feedback');
const DepthKnob = namedKnob('FM depth');
const OPERATOR_KNOBS = OPERATOR_PLACES.map((place) => ({
    place,
    operator: place + 1,
    RatioKnob: namedKnob(`Operator ${place + 1} ratio`),
    LevelKnob: namedKnob(`Operator ${place + 1} level`),
}));

type FmModulationProps = {
    rotaryKnob?: RotaryKnobComponent;
    className?: string;
    algorithm: number;
    feedback: number;
    modAmount: number;
    onParam: (key: string, value: number) => void;
};

export const FmModulation = ({
    rotaryKnob = ReachKnob,
    className = '',
    algorithm,
    feedback,
    modAmount,
    onParam,
}: FmModulationProps): ReactElement => (
    <NamedKnobBase value={rotaryKnob}>
        <PartGroup name="Modulation" className={className}>
            <div className="flex items-start gap-[18px]">
                <div className="grid min-w-0 flex-1 grid-cols-2 justify-items-center">
                    <DeviceKnob
                        size="panel-sm"
                        tone="fermenter"
                        rotaryKnob={FeedbackKnob}
                        paramId="fmFeedback"
                        name="Feedback"
                        valueText={formatPercent(feedback)}
                        spokenText={speakPercent(feedback)}
                        value={feedback}
                        onChange={(value) => onParam('fmFeedback', value)}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={fermenterParamDefault('fmFeedback')}
                    />
                    <ReasonKnob
                        reason={fmDepthReason(algorithm)}
                        rotaryKnob={DepthKnob}
                        paramId="fmModAmount"
                        name="Depth"
                        valueText={formatDepth(modAmount)}
                        spokenText={speakDepth(modAmount)}
                        value={modAmount}
                        onChange={(value) => onParam('fmModAmount', value)}
                        min={0}
                        max={4}
                        step={0.01}
                        defaultValue={fermenterParamDefault('fmModAmount')}
                    />
                </div>
                <div className="flex w-[144px] shrink-0 flex-col items-center">
                    {/* As high as a knob's dial, so the list stands on the knobs' line and its name on theirs. */}
                    <div className="flex h-[38px] w-full items-center">
                        <DawCompactSelect
                            size="panel"
                            aria-label="FM algorithm"
                            value={algorithm}
                            onChange={(event) => onParam('fmAlgorithm', Number(event.target.value))}
                            className="w-full"
                        >
                            {FM_ALGORITHM_NAMES.map((name, index) => (
                                <option key={name} value={index}>
                                    {name}
                                </option>
                            ))}
                        </DawCompactSelect>
                    </div>
                    <span aria-hidden="true" className="mt-[7px] text-[11px] leading-[13px] text-text-tertiary">
                        Algorithm
                    </span>
                </div>
            </div>
        </PartGroup>
    </NamedKnobBase>
);

type FmOperatorsProps = {
    rotaryKnob?: RotaryKnobComponent;
    ratios: [number, number, number, number];
    levels: [number, number, number, number];
    onParam: (key: string, value: number) => void;
};

/** A line before an operator: level while it stands under the one before, upright while beside it. */
function operatorGrooveClassName(operator: number): string {
    // With two operators on a line, the third starts the second line.
    if (operator === 3) {
        return '@min-[15rem]/inspector:col-span-3 @min-[32rem]/inspector:col-span-1 @min-[32rem]/inspector:daw-groove-y @min-[32rem]/inspector:h-auto';
    }
    return '@min-[15rem]/inspector:daw-groove-y @min-[15rem]/inspector:h-auto';
}

export const FmOperators = ({
    rotaryKnob = ReachKnob,
    ratios,
    levels,
    onParam,
}: FmOperatorsProps): ReactElement => (
    <NamedKnobBase value={rotaryKnob}>
        <div className="grid min-w-0 grid-cols-1 gap-x-[18px] gap-y-3.5 @min-[15rem]/inspector:grid-cols-[minmax(0,1fr)_2px_minmax(0,1fr)] @min-[32rem]/inspector:grid-cols-[minmax(0,1fr)_2px_minmax(0,1fr)_2px_minmax(0,1fr)_2px_minmax(0,1fr)]">
            {OPERATOR_KNOBS.flatMap(({ place, operator, RatioKnob, LevelKnob }) => {
                const ratio = ratios[place];
                const level = levels[place];
                const groove =
                    operator === 1 ? null : (
                        <PartGroove key={`groove-${operator}`} className={operatorGrooveClassName(operator)} />
                    );

                return [
                    groove,
                    <PartGroup key={operator} name={`Operator ${operator}`} className="">
                        <div className="grid grid-cols-2 justify-items-center">
                            <DeviceKnob
                                size="panel-sm"
                                tone="fermenter"
                                rotaryKnob={RatioKnob}
                                paramId={`fmRatio${operator}`}
                                name="Ratio"
                                valueText={formatRatio(ratio)}
                                spokenText={speakRatio(ratio)}
                                value={ratio}
                                onChange={(value) => onParam(`fmRatio${operator}`, value)}
                                min={0.5}
                                max={16}
                                step={0.5}
                                defaultValue={fermenterParamDefault(`fmRatio${operator}`)}
                            />
                            <DeviceKnob
                                size="panel-sm"
                                tone="fermenter"
                                rotaryKnob={LevelKnob}
                                paramId={`fmLevel${operator}`}
                                name="Level"
                                valueText={formatPercent(level)}
                                spokenText={speakPercent(level)}
                                value={level}
                                onChange={(value) => onParam(`fmLevel${operator}`, value)}
                                min={0}
                                max={1}
                                step={0.01}
                                defaultValue={fermenterParamDefault(`fmLevel${operator}`)}
                            />
                        </div>
                    </PartGroup>,
                ];
            })}
        </div>
    </NamedKnobBase>
);
