import { type ReactElement, useRef, useState } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuSectionLabel, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';
import { padColorStyle } from '#/utils/UI/padColors';

import {
    type DrumEngineType,
    type PadState,
    type Pattern,
    type StepCondition,
    type ToasterKit,
} from '../../models/ToasterKit';

import { StepSequencerCell } from './StepSequencerCell';
import { StepSequencerRuler } from './StepSequencerRuler';
import { STEP_NAME_COLUMN_CLASS_NAME } from './stepRowGeometry';

type StepSequencerProps = {
    pattern: Pattern;
    pads: PadState[];
    /** The row whose name is marked, as the pad being edited. */
    selectedPadIndex?: number;
    modalVoicing?: ToasterKit['modalVoicing'];
    currentStep: number;
    isPlaying: boolean;
    onToggleStep: (padIndex: number, stepIndex: number) => void;
    onSetVelocity: (padIndex: number, stepIndex: number, velocity: number) => void;
    onSetSoundLock?: (padIndex: number, stepIndex: number, engineType: DrumEngineType | null) => void;
    onSetRetrigger?: (padIndex: number, stepIndex: number, count: number) => void;
    onSetCondition?: (padIndex: number, stepIndex: number, condition: StepCondition) => void;
    onSetProbability?: (padIndex: number, stepIndex: number, probability: number) => void;
    onSetMicroTiming?: (padIndex: number, stepIndex: number, microTiming: number) => void;
};

const RATCHET_OPTIONS: Array<{ count: number; label: string }> = [
    { count: 0, label: 'None' },
    { count: 1, label: '2×' },
    { count: 2, label: '3×' },
    { count: 3, label: '4×' },
    { count: 7, label: '8×' },
];

const CONDITION_OPTIONS: StepCondition[] = ['always', 'fill', 'not-fill', 'first', 'not-first'];

const PROBABILITY_OPTIONS: Array<{ value: number; label: string }> = [
    { value: 1, label: '100%' },
    { value: 0.75, label: '75%' },
    { value: 0.5, label: '50%' },
    { value: 0.25, label: '25%' },
    { value: 0.1, label: '10%' },
];

const MICRO_TIMING_OPTIONS: Array<{ value: number; label: string }> = [
    { value: -0.25, label: '-25%' },
    { value: -0.1, label: '-10%' },
    { value: 0, label: 'On Beat' },
    { value: 0.1, label: '+10%' },
    { value: 0.25, label: '+25%' },
];

const BASE_SOUND_LOCK_ENGINES: readonly DrumEngineType[] = [
    'kick-808',
    'snare-808',
    'clap',
    'hihat-closed',
    'hihat-open',
    'rimshot',
    'cowbell',
    'clave',
    'tom-808-low',
    'kick-909',
    'clap-909',
    'hihat-909',
    'fm-perc',
    'fm-kick',
];

const NAMED_SOUND_LOCK_ENGINES: readonly DrumEngineType[] = [
    ...BASE_SOUND_LOCK_ENGINES,
    'modal-tabla',
    'modal-bongo',
    'modal-woodblock',
    'modal-metal',
];

function getSoundLockEngines(modalVoicing: ToasterKit['modalVoicing']): readonly DrumEngineType[] {
    return modalVoicing === 'named' ? NAMED_SOUND_LOCK_ENGINES : BASE_SOUND_LOCK_ENGINES;
}

function StepRowName({ name, selected }: { name: string; selected: boolean }): ReactElement {
    return (
        <span className={cn(STEP_NAME_COLUMN_CLASS_NAME, 'flex')}>
            <span
                data-row-name=""
                title={name}
                className={cn(
                    'h-[19px] w-full truncate rounded-micro px-2 text-xs leading-[19px]',
                    selected
                        ? 'bg-surface-raised font-[450] text-text-primary shadow-[inset_2px_0_var(--color-device-toaster)]'
                        : 'text-text-tertiary'
                )}
            >
                {name}
            </span>
        </span>
    );
}

export const StepSequencer = ({
    pattern,
    pads,
    selectedPadIndex,
    modalVoicing,
    currentStep,
    isPlaying,
    onToggleStep,
    onSetVelocity,
    onSetSoundLock,
    onSetRetrigger,
    onSetCondition,
    onSetProbability,
    onSetMicroTiming,
}: StepSequencerProps): ReactElement => {
    const dragRef = useRef<{ padIndex: number; stepIndex: number; startY: number } | null>(null);
    const [menuState, setMenuState] = useState<{
        padIndex: number;
        stepIndex: number;
        x: number;
        y: number;
    } | null>(null);
    const stepCount = pattern.stepsPerBar * pattern.bars;
    const soundLockEngines = getSoundLockEngines(modalVoicing);
    const hasContextMenu = Boolean(
        onSetSoundLock || onSetRetrigger || onSetCondition || onSetProbability || onSetMicroTiming
    );

    const targetTrack = menuState ? pattern.tracks.find((track) => track.padIndex === menuState.padIndex) : undefined;
    const targetStep = menuState ? targetTrack?.steps[menuState.stepIndex] : undefined;

    function handleStepPointerDown(
        padIndex: number,
        stepIndex: number,
        event: React.PointerEvent<HTMLDivElement>
    ): void {
        if (event.button !== 0 && event.button !== undefined) {
            return;
        }

        if (event.altKey) {
            dragRef.current = { padIndex, stepIndex, startY: event.clientY };
            event.currentTarget.setPointerCapture(event.pointerId);
            return;
        }

        onToggleStep(padIndex, stepIndex);
    }

    function openStepMenu(padIndex: number, stepIndex: number, x: number, y: number): void {
        if (hasContextMenu) {
            setMenuState({ padIndex, stepIndex, x, y });
        }
    }

    function handlePointerMove(event: React.PointerEvent<HTMLDivElement>): void {
        if (!dragRef.current) {
            return;
        }

        const delta = dragRef.current.startY - event.clientY;
        const velocity = Math.max(0.05, Math.min(1, 0.5 + delta / 100));
        onSetVelocity(dragRef.current.padIndex, dragRef.current.stepIndex, velocity);
    }

    function handlePointerUp(): void {
        dragRef.current = null;
    }

    return (
        <div
            className="flex min-h-full w-full min-w-fit flex-col justify-between gap-[3px] pr-2.5 pb-2.5 select-none"
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
        >
            <StepSequencerRuler stepCount={stepCount} currentStep={currentStep} isPlaying={isPlaying} />
            {pattern.tracks.map((track) => {
                const pad = pads[track.padIndex];
                if (!pad) {
                    return null;
                }

                return (
                    <Row className="pad-tint gap-[3px]" key={track.padIndex} style={padColorStyle(pad.color)}>
                        <StepRowName name={pad.name} selected={track.padIndex === selectedPadIndex} />

                        {track.steps.slice(0, stepCount).map((step, stepIndex) => (
                            <StepSequencerCell
                                key={stepIndex}
                                padIndex={track.padIndex}
                                stepIndex={stepIndex}
                                padName={pad.name}
                                step={step}
                                isCurrent={isPlaying && stepIndex === currentStep}
                                onPointerDown={handleStepPointerDown}
                                onToggle={onToggleStep}
                                onOpenMenu={openStepMenu}
                            />
                        ))}
                    </Row>
                );
            })}

            {menuState && hasContextMenu ? (
                <DawContextMenuSurface
                    backdrop
                    onClose={() => setMenuState(null)}
                    x={menuState.x}
                    y={menuState.y}
                    className="min-w-[160px]"
                    role="menu"
                    aria-label="Step Settings"
                >
                    {onSetRetrigger ? (
                        <>
                            <DawMenuSectionLabel>Ratchets</DawMenuSectionLabel>
                            {RATCHET_OPTIONS.map(({ count, label }) => (
                                <DawMenuButton
                                    key={count}
                                    role="menuitem"
                                    active={targetStep?.retriggerCount === count}
                                    onClick={() => {
                                        onSetRetrigger(menuState.padIndex, menuState.stepIndex, count);
                                        setMenuState(null);
                                    }}
                                >
                                    {label}
                                </DawMenuButton>
                            ))}
                            {onSetCondition || onSetProbability || onSetMicroTiming || onSetSoundLock ? (
                                <DawMenuSeparator />
                            ) : null}
                        </>
                    ) : null}

                    {onSetCondition ? (
                        <>
                            <DawMenuSectionLabel>Condition</DawMenuSectionLabel>
                            {CONDITION_OPTIONS.map((cond) => (
                                <DawMenuButton
                                    key={cond}
                                    role="menuitem"
                                    active={targetStep?.condition === cond}
                                    onClick={() => {
                                        onSetCondition(menuState.padIndex, menuState.stepIndex, cond);
                                        setMenuState(null);
                                    }}
                                >
                                    {cond}
                                </DawMenuButton>
                            ))}
                            {onSetProbability || onSetMicroTiming || onSetSoundLock ? <DawMenuSeparator /> : null}
                        </>
                    ) : null}

                    {onSetProbability ? (
                        <>
                            <DawMenuSectionLabel>Probability</DawMenuSectionLabel>
                            {PROBABILITY_OPTIONS.map(({ value, label }) => (
                                <DawMenuButton
                                    key={value}
                                    role="menuitem"
                                    active={targetStep?.probability === value}
                                    onClick={() => {
                                        onSetProbability(menuState.padIndex, menuState.stepIndex, value);
                                        setMenuState(null);
                                    }}
                                >
                                    {label}
                                </DawMenuButton>
                            ))}
                            {onSetMicroTiming || onSetSoundLock ? <DawMenuSeparator /> : null}
                        </>
                    ) : null}

                    {onSetMicroTiming ? (
                        <>
                            <DawMenuSectionLabel>Micro-timing</DawMenuSectionLabel>
                            {MICRO_TIMING_OPTIONS.map(({ value, label }) => (
                                <DawMenuButton
                                    key={value}
                                    role="menuitem"
                                    active={targetStep?.microTiming === value}
                                    onClick={() => {
                                        onSetMicroTiming(menuState.padIndex, menuState.stepIndex, value);
                                        setMenuState(null);
                                    }}
                                >
                                    {label}
                                </DawMenuButton>
                            ))}
                            {onSetSoundLock ? <DawMenuSeparator /> : null}
                        </>
                    ) : null}

                    {onSetSoundLock ? (
                        <>
                            <DawMenuSectionLabel>Sound Lock Engine</DawMenuSectionLabel>
                            {targetStep?.soundLock ? (
                                <>
                                    <DawMenuButton
                                        role="menuitem"
                                        tone="danger"
                                        onClick={() => {
                                            onSetSoundLock(menuState.padIndex, menuState.stepIndex, null);
                                            setMenuState(null);
                                        }}
                                    >
                                        Clear Sound Lock
                                    </DawMenuButton>
                                    <DawMenuSeparator />
                                </>
                            ) : null}
                            {soundLockEngines.map((engine) => (
                                <DawMenuButton
                                    key={engine}
                                    role="menuitem"
                                    active={targetStep?.soundLock === engine}
                                    onClick={() => {
                                        onSetSoundLock(menuState.padIndex, menuState.stepIndex, engine);
                                        setMenuState(null);
                                    }}
                                >
                                    {engine}
                                </DawMenuButton>
                            ))}
                        </>
                    ) : null}
                </DawContextMenuSurface>
            ) : null}
        </div>
    );
};
