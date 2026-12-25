import { type ReactElement, useState } from 'react';

import { type PadState, type Pattern, type ToasterKit } from '../../models/ToasterKit';

import { StepSequencerRow } from './StepSequencerRow';
import { StepSequencerRuler } from './StepSequencerRuler';
import { StepSettingsCard, type StepSettingWrites } from './StepSettingsCard';
import { type StepCardAnchor } from './useStepCardPlacement';
import { useStepVelocityDrag } from './useStepVelocityDrag';

type StepSequencerProps = StepSettingWrites & {
    pattern: Pattern;
    pads: PadState[];
    /** The row whose name is marked, as the pad being edited. */
    selectedPadIndex?: number;
    /** With it, a row's name is a button that chooses that pad. */
    onSelectPad?: (padIndex: number) => void;
    modalVoicing?: ToasterKit['modalVoicing'];
    currentStep: number;
    isPlaying: boolean;
    onToggleStep: (padIndex: number, stepIndex: number) => void;
    onSetVelocity: (padIndex: number, stepIndex: number, velocity: number) => void;
};

/** With more steps than this, a step is too narrow to hold a condition as a word. */
const WIDEST_PATTERN_WITH_WORDS = 16;

type OpenCard = { patternId: string; padIndex: number; stepIndex: number; anchor: StepCardAnchor };

function hasStepSettings(writes: StepSettingWrites): boolean {
    return [
        writes.onSetSoundLock,
        writes.onSetRetrigger,
        writes.onSetCondition,
        writes.onSetProbability,
        writes.onSetMicroTiming,
    ].some(Boolean);
}

/** What the open card shows, looked up afresh so that it follows each write. */
function findCardSubject(pattern: Pattern, pads: PadState[], openCard: OpenCard) {
    const track = pattern.tracks.find((candidate) => candidate.padIndex === openCard.padIndex);
    const shown = openCard.patternId === pattern.id && openCard.stepIndex < pattern.stepsPerBar * pattern.bars;
    const step = track?.steps[openCard.stepIndex];
    const pad = pads[openCard.padIndex];
    return shown && step && pad ? { step, pad } : null;
}

function getPlayingStep(isPlaying: boolean, currentStep: number): number {
    if (!isPlaying) {
        return -1;
    }
    return currentStep;
}

export const StepSequencer = (props: StepSequencerProps): ReactElement => {
    const { pattern, pads, selectedPadIndex, onSelectPad, currentStep, isPlaying, onToggleStep, onSetVelocity } = props;
    const drag = useStepVelocityDrag({ onToggleStep, onSetVelocity });
    const [openCard, setOpenCard] = useState<OpenCard | null>(null);
    const stepCount = pattern.stepsPerBar * pattern.bars;
    const playingStep = getPlayingStep(isPlaying, currentStep);
    const cardSubject = openCard ? findCardSubject(pattern, pads, openCard) : null;
    // A boolean, so the cells' handler stays the same function while the playing step changes `props`.
    const canOpenCard = hasStepSettings(props);

    // Another pattern, an undo or a shorter pattern took the card's step away. Forgotten, so it cannot come back.
    if (openCard && !cardSubject) {
        setOpenCard(null);
    }

    function openStepCard(padIndex: number, stepIndex: number, anchor: StepCardAnchor): void {
        if (canOpenCard) {
            setOpenCard({ patternId: pattern.id, padIndex, stepIndex, anchor });
        }
    }

    return (
        <div
            className="flex min-h-full w-full min-w-fit flex-col justify-between gap-[3px] pr-2.5 pb-2.5 select-none"
            onPointerMove={drag.handlePointerMove}
            onPointerUp={drag.handlePointerUp}
        >
            <StepSequencerRuler stepCount={stepCount} currentStep={currentStep} isPlaying={isPlaying} />
            {pattern.tracks.map((track) => {
                const pad = pads[track.padIndex];
                if (!pad) {
                    return null;
                }

                return (
                    <StepSequencerRow
                        key={track.padIndex}
                        pad={pad}
                        padIndex={track.padIndex}
                        steps={track.steps.slice(0, stepCount)}
                        selected={track.padIndex === selectedPadIndex}
                        playingStep={playingStep}
                        narrowSteps={stepCount > WIDEST_PATTERN_WITH_WORDS}
                        onSelectPad={onSelectPad}
                        onPointerDown={drag.handleStepPointerDown}
                        onToggle={onToggleStep}
                        onSetVelocity={onSetVelocity}
                        onOpenMenu={openStepCard}
                    />
                );
            })}

            {openCard && cardSubject ? (
                <StepSettingsCard
                    {...openCard}
                    {...cardSubject}
                    modalVoicing={props.modalVoicing}
                    onSetSoundLock={props.onSetSoundLock}
                    onSetRetrigger={props.onSetRetrigger}
                    onSetCondition={props.onSetCondition}
                    onSetProbability={props.onSetProbability}
                    onSetMicroTiming={props.onSetMicroTiming}
                    onClose={() => setOpenCard(null)}
                />
            ) : null}
        </div>
    );
};
