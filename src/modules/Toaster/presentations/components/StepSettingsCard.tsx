import { type ReactElement, useEffect } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { padColorStyle } from '#/utils/UI/padColors';

import {
    type DrumEngineType,
    type PadState,
    type Step,
    type StepCondition,
    type ToasterKit,
} from '../../models/ToasterKit';

import { focusFirstStepChoice, handleStepCardKey } from './handleStepCardKey';
import {
    CHANCE_CHOICES,
    describeChance,
    describeRepeat,
    describeTiming,
    getSoundChoices,
    PLAYS_CHOICES,
    REPEAT_CHOICES,
    TIMING_CHOICES,
} from './stepChoices';
import { getStepEngineName } from './stepEngineNames';
import { StepSettingRow, StepSoundSetting } from './StepSettingsRows';
import { type StepCardAnchor, useStepCardPlacement } from './useStepCardPlacement';

/** A setting is shown only when something can write it. */
export type StepSettingWrites = {
    onSetSoundLock?: (padIndex: number, stepIndex: number, engineType: DrumEngineType | null) => void;
    onSetRetrigger?: (padIndex: number, stepIndex: number, count: number) => void;
    onSetCondition?: (padIndex: number, stepIndex: number, condition: StepCondition) => void;
    onSetProbability?: (padIndex: number, stepIndex: number, probability: number) => void;
    onSetMicroTiming?: (padIndex: number, stepIndex: number, microTiming: number) => void;
};

type StepSettingsCardProps = StepSettingWrites & {
    pad: PadState;
    padIndex: number;
    stepIndex: number;
    step: Step;
    modalVoicing?: ToasterKit['modalVoicing'];
    anchor: StepCardAnchor;
    onClose: () => void;
};

type StepSettingRowsProps = Omit<StepSettingsCardProps, 'pad' | 'anchor'>;

function StepValueRows({ step, padIndex, stepIndex, onClose, ...writes }: StepSettingRowsProps): ReactElement {
    const { onSetRetrigger, onSetCondition, onSetProbability, onSetMicroTiming } = writes;

    return (
        <div className="flex flex-col gap-1.5">
            {onSetRetrigger ? (
                <StepSettingRow
                    label="Repeat"
                    choices={REPEAT_CHOICES}
                    value={step.retriggerCount}
                    describe={describeRepeat}
                    onWrite={(count) => onSetRetrigger(padIndex, stepIndex, count)}
                    onDone={onClose}
                />
            ) : null}
            {onSetCondition ? (
                <StepSettingRow
                    label="Plays"
                    choices={PLAYS_CHOICES}
                    value={step.condition}
                    describe={String}
                    onWrite={(condition) => onSetCondition(padIndex, stepIndex, condition)}
                    onDone={onClose}
                />
            ) : null}
            {onSetProbability ? (
                <StepSettingRow
                    label="Chance"
                    choices={CHANCE_CHOICES}
                    value={step.probability}
                    describe={describeChance}
                    onWrite={(probability) => onSetProbability(padIndex, stepIndex, probability)}
                    onDone={onClose}
                />
            ) : null}
            {onSetMicroTiming ? (
                <StepSettingRow
                    label="Timing"
                    choices={TIMING_CHOICES}
                    value={step.microTiming}
                    describe={describeTiming}
                    onWrite={(microTiming) => onSetMicroTiming(padIndex, stepIndex, microTiming)}
                    onDone={onClose}
                />
            ) : null}
        </div>
    );
}

function describeSound(engine: DrumEngineType | null): string {
    return engine ? getStepEngineName(engine) : '';
}

/** Everything that can be set on one step, at once. */
export const StepSettingsCard = ({ pad, anchor, ...rows }: StepSettingsCardProps): ReactElement => {
    const { step, padIndex, stepIndex, onClose, onSetSoundLock } = rows;
    const { cardRef, placement } = useStepCardPlacement(anchor);

    // After the surface's own effect, which remembers the step to return to and takes the focus itself.
    useEffect(() => {
        if (cardRef.current) {
            focusFirstStepChoice(cardRef.current);
        }
    }, [cardRef]);

    return (
        <DawContextMenuSurface
            ref={cardRef}
            backdrop
            onClose={onClose}
            onKeyDown={(event) => handleStepCardKey(event, onClose)}
            {...placement}
            className="w-[360px] max-w-[calc(100vw-16px)] p-3"
            role="menu"
            aria-label="Step Settings"
        >
            <p className="pad-tint mb-3 flex items-baseline gap-2 text-xs" style={padColorStyle(pad.color)}>
                <span className="truncate font-medium text-(--pad-text)">{pad.name}</span>
                <span className="shrink-0 text-text-secondary">Step {stepIndex + 1}</span>
            </p>

            <StepValueRows {...rows} />

            {onSetSoundLock ? (
                <StepSoundSetting
                    label="Sound"
                    choices={getSoundChoices(rows.modalVoicing)}
                    value={step.soundLock ?? null}
                    describe={describeSound}
                    onWrite={(engine) => onSetSoundLock(padIndex, stepIndex, engine)}
                    onDone={onClose}
                />
            ) : null}
        </DawContextMenuSurface>
    );
};
