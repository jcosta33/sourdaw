import { type ReactElement, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { Row, Stack } from '#/components/layout';
import { Input } from '#/components/ui/input';

import { setStepVelocity, toggleStep } from '../../../stores/toasterStore';
import { applyEuclideanToTrack } from '../../../useCases/applyEuclidean';
import { setSoundLock } from '../../../useCases/soundLocks/setSoundLock';
import { setStepCondition } from '../../../useCases/stepModifications/setStepCondition';
import { setStepMicroTiming } from '../../../useCases/stepModifications/setStepMicroTiming';
import { setStepProbability } from '../../../useCases/stepModifications/setStepProbability';
import { setStepRetrigger } from '../../../useCases/stepModifications/setStepRetrigger';
import { StepSequencer } from '../../components/StepSequencer';

import { SectionCard } from './panelControls';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

function PatternStoryHeader({ panel }: PanelSectionProps): ReactElement {
    const kit = panel.state.kit;
    return (
        <Row align="start" justify="between" wrap gap={3}>
            <Stack gap={2}>
                <div className="text-[8px] uppercase tracking-[0.26em] text-[var(--color-accent-peach)]/70">
                    Pattern story
                </div>
                <div className="text-[16px] font-semibold text-foreground">{kit.name}</div>
            </Stack>
            <Row align="stretch" justify="end" wrap gap={2}>
                <DawPluginMetricTile
                    className="toaster-window min-w-[94px]"
                    label="Step"
                    value={`${panel.state.currentStep + 1}`}
                    detail="Playback cursor"
                />
                <DawPluginMetricTile
                    className="toaster-window min-w-[94px]"
                    label="Swing"
                    value={`${Math.round(kit.swing * 100)}%`}
                    detail="Groove push"
                />
                <DawPluginMetricTile
                    className="toaster-window min-w-[94px]"
                    label="Voices"
                    value={`${panel.state.activeVoices}`}
                    detail="Live hits"
                />
            </Row>
        </Row>
    );
}

function MorphToolbar({ panel }: PanelSectionProps): ReactElement {
    const kit = panel.state.kit;
    const morph = panel.morph;
    const isTargetUnavailable = !morph.targetPatternId || morph.targetPatternId === kit.activePatternId;
    return (
        <Row align="center" wrap gap={2}>
            <DawPluginChip type="button" tone="peach" size="sm" onClick={panel.onCopyMorphTarget}>
                Copy selected pattern as B
            </DawPluginChip>
            <label className="text-[10px] text-muted-foreground" htmlFor={`toaster-morph-target-${panel.deviceId}`}>
                B target
            </label>
            <DawCompactSelect
                id={`toaster-morph-target-${panel.deviceId}`}
                aria-label="Morph B target"
                value={morph.targetPatternId ?? ''}
                onChange={(event) => panel.onSelectMorphTarget(event.target.value || null)}
            >
                <option value="">Choose a pattern</option>
                {kit.patterns.map((pattern) => (
                    <option key={pattern.id} value={pattern.id} disabled={pattern.id === kit.activePatternId}>
                        {pattern.name}
                        {pattern.id === kit.activePatternId ? ' (selected for editing)' : ''}
                    </option>
                ))}
            </DawCompactSelect>
            <DawPluginChip
                type="button"
                active={morph.enabled}
                disabled={isTargetUnavailable}
                aria-pressed={morph.enabled}
                tone="peach"
                size="sm"
                onClick={panel.onToggleMorph}
            >
                {morph.enabled ? 'Morph on' : 'Morph off'}
            </DawPluginChip>
        </Row>
    );
}

function MorphPosition({ panel }: PanelSectionProps): ReactElement {
    const morph = panel.morph;
    const isTargetUnavailable = !morph.targetPatternId || morph.targetPatternId === panel.state.kit.activePatternId;
    return (
        <>
            <label className="text-[10px] text-muted-foreground" htmlFor={`toaster-morph-position-${panel.deviceId}`}>
                Position {Math.round(morph.position * 100)}%
            </label>
            <Input
                id={`toaster-morph-position-${panel.deviceId}`}
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={morph.position}
                disabled={isTargetUnavailable}
                onChange={(event) => panel.onMorphPositionChange(Number(event.target.value))}
            />
            <DawInlineHint>
                To edit B, select it in the Pattern menu. Morph turns off while B is selected; select A again and turn
                morph back on to hear A → B.
            </DawInlineHint>
            {panel.morphFailure ? (
                <div role="alert" className="text-[10px] text-destructive">
                    {panel.morphFailure}
                </div>
            ) : null}
        </>
    );
}

function PatternMorphCard({ panel }: PanelSectionProps): ReactElement {
    return (
        <SectionCard title="Pattern morph" detail="The selected pattern is A; choose a different B target.">
            <MorphToolbar panel={panel} />
            <MorphPosition panel={panel} />
        </SectionCard>
    );
}

function StepSequencerCard({ panel }: PanelSectionProps): ReactElement {
    return (
        <div
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard users to focus and scroll the overflow region
            tabIndex={0}
            className="toaster-window max-h-[min(28rem,calc(100vh-14rem))] min-h-0 shrink-0 overflow-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent-peach)]"
            role="region"
            aria-label="Pattern steps"
        >
            {panel.activePattern ? (
                <StepSequencer
                    pattern={panel.activePattern}
                    pads={panel.state.kit.pads}
                    modalVoicing={panel.state.kit.modalVoicing}
                    currentStep={panel.state.currentStep}
                    isPlaying={panel.state.isPlaying}
                    onToggleStep={(trackId, stepIndex) => toggleStep(panel.deviceId, trackId, stepIndex)}
                    onSetVelocity={(trackId, stepIndex, velocity) =>
                        setStepVelocity(panel.deviceId, trackId, stepIndex, velocity)
                    }
                    onSetSoundLock={(trackId, stepIndex, engine) =>
                        setSoundLock(panel.deviceId, trackId, stepIndex, engine)
                    }
                    onSetRetrigger={(trackId, stepIndex, count) =>
                        setStepRetrigger(panel.deviceId, trackId, stepIndex, count)
                    }
                    onSetCondition={(trackId, stepIndex, condition) =>
                        setStepCondition(panel.deviceId, trackId, stepIndex, condition)
                    }
                    onSetProbability={(trackId, stepIndex, probability) =>
                        setStepProbability(panel.deviceId, trackId, stepIndex, probability)
                    }
                    onSetMicroTiming={(trackId, stepIndex, microTiming) =>
                        setStepMicroTiming(panel.deviceId, trackId, stepIndex, microTiming)
                    }
                />
            ) : null}
        </div>
    );
}

function getEuclideanInteger(draft: string, previous: number, min: number, max: number): number {
    if (draft.trim() === '') {
        return previous;
    }
    const value = Number(draft);
    if (!Number.isFinite(value)) {
        return previous;
    }
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function FillTools({ panel }: PanelSectionProps): ReactElement {
    const [hitsDraft, setHitsDraft] = useState(String(panel.eucHits));
    const [stepsDraft, setStepsDraft] = useState(String(panel.eucSteps));

    function commitHits() {
        const hits = getEuclideanInteger(hitsDraft, panel.eucHits, 0, 32);
        panel.setEucHits(hits);
        setHitsDraft(String(hits));
        return hits;
    }

    function commitSteps() {
        const steps = getEuclideanInteger(stepsDraft, panel.eucSteps, 1, 64);
        panel.setEucSteps(steps);
        setStepsDraft(String(steps));
        return steps;
    }

    return (
        <SectionCard title="Fill tools" detail="Euclid stays playful instead of turning into a spreadsheet.">
            <Row wrap gap={2}>
                <Input
                    type="number"
                    aria-label="Euclidean hits"
                    min={0}
                    max={32}
                    step={1}
                    value={hitsDraft}
                    onChange={(event) => setHitsDraft(event.target.value)}
                    onBlur={commitHits}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                            event.preventDefault();
                            commitHits();
                        } else if (event.key === 'Escape') {
                            setHitsDraft(String(panel.eucHits));
                        }
                    }}
                    className="toaster-window h-9 w-14 px-2 text-center text-[11px] text-foreground outline-none"
                />
                <span className="text-[10px] text-muted-foreground">of</span>
                <Input
                    type="number"
                    aria-label="Euclidean steps"
                    min={1}
                    max={64}
                    step={1}
                    value={stepsDraft}
                    onChange={(event) => setStepsDraft(event.target.value)}
                    onBlur={commitSteps}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                            event.preventDefault();
                            commitSteps();
                        } else if (event.key === 'Escape') {
                            setStepsDraft(String(panel.eucSteps));
                        }
                    }}
                    className="toaster-window h-9 w-14 px-2 text-center text-[11px] text-foreground outline-none"
                />
                <DawPluginChip
                    tone="peach"
                    size="sm"
                    className="border-[var(--color-accent-peach)]/60 bg-[var(--color-accent-peach)]/12 text-[var(--color-accent-peach)] hover:bg-[var(--color-accent-peach)]/12"
                    onClick={() => {
                        const hits = commitHits();
                        const steps = commitSteps();
                        applyEuclideanToTrack(
                            panel.deviceId,
                            panel.state.selectedPadIndex,
                            hits,
                            steps,
                            0
                        );
                    }}
                >
                    Toast
                </DawPluginChip>
            </Row>
        </SectionCard>
    );
}

function GrooveCard({ panel }: PanelSectionProps): ReactElement {
    return (
        <SectionCard title="Groove" detail="Assign timing to the active pattern.">
            <Stack as="label" gap={1} className="text-[9px] uppercase tracking-[0.16em] text-muted-foreground">
                Template
                <DawCompactSelect
                    aria-label="Pattern groove template"
                    value={panel.assignedGrooveTemplateId}
                    disabled={!panel.canAssignGroove}
                    onChange={(event) => panel.onGrooveTemplateChange(event.target.value)}
                    className="h-8 text-[10px] normal-case tracking-normal text-foreground outline-none"
                >
                    {panel.grooveState.templates.map((template) => (
                        <option key={template.id} value={template.id}>
                            {template.name}
                        </option>
                    ))}
                </DawCompactSelect>
            </Stack>
            <Stack as="label" gap={1} className="text-[9px] uppercase tracking-[0.16em] text-muted-foreground">
                Amount {Math.round(panel.displayedGrooveAmount * 100)}%
                <input
                    aria-label="Pattern groove amount"
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={panel.displayedGrooveAmount}
                    disabled={!panel.canAssignGroove}
                    onChange={(event) => panel.onPreviewGrooveAmount(Number(event.target.value))}
                    onPointerUp={panel.onCommitGrooveAmount}
                    onPointerCancel={panel.onCancelGroovePreview}
                    onKeyUp={panel.onCommitGrooveAmount}
                    onBlur={panel.onCommitGrooveAmount}
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-white/10 accent-[var(--color-accent-peach)]"
                />
            </Stack>
        </SectionCard>
    );
}

export const PatternSection = ({ panel }: PanelSectionProps): ReactElement => (
    <Stack gap={3} className="min-w-0">
        <Stack as="section" gap={3} className="min-w-0">
            <PatternStoryHeader panel={panel} />
            <PatternMorphCard panel={panel} />
            <StepSequencerCard panel={panel} />
        </Stack>
        <FillTools panel={panel} />
        <GrooveCard panel={panel} />
    </Stack>
);
