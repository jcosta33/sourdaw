import { type ReactElement, useLayoutEffect, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { applyEuclideanToTrack } from '../../../useCases/applyEuclidean';

import { PercentBox } from './percentBox';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

const ROW_LABEL_CLASS_NAME = 'w-[46px] shrink-0 text-[11px] text-text-tertiary';
const COUNT_CLASS_NAME = 'w-[38px] shrink-0 px-0 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none';
const COPY_AS_B_HINT = 'Make a copy of the chosen pattern and set it as B';
const MORPH_EDIT_HINT =
    'The selected pattern is A; choose a different B target. To edit B, step to it with the pattern picker. ' +
    'Morph turns off while B is selected; select A again and turn morph back on to hear A → B.';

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

function EuclidRow({ panel }: PanelSectionProps): ReactElement {
    const [hitsDraft, setHitsDraft] = useState(String(panel.eucHits));
    const [stepsDraft, setStepsDraft] = useState(String(panel.eucSteps));

    function commitHits(): number {
        const hits = getEuclideanInteger(hitsDraft, panel.eucHits, 0, 32);
        panel.setEucHits(hits);
        setHitsDraft(String(hits));
        return hits;
    }

    function commitSteps(): number {
        const steps = getEuclideanInteger(stepsDraft, panel.eucSteps, 1, 64);
        panel.setEucSteps(steps);
        setStepsDraft(String(steps));
        return steps;
    }

    return (
        <Row align="center" className="gap-[7px]">
            <span className={ROW_LABEL_CLASS_NAME}>Euclid</span>
            <DawCompactInput
                type="number"
                align="center"
                monospace
                aria-label="Hits"
                className={COUNT_CLASS_NAME}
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
            />
            <span className="text-[11px] text-text-tertiary">of</span>
            <DawCompactInput
                type="number"
                align="center"
                monospace
                aria-label="Steps"
                className={COUNT_CLASS_NAME}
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
            />
            <Button
                type="button"
                size="panel"
                className="ml-auto"
                onClick={() => {
                    const hits = commitHits();
                    const steps = commitSteps();
                    applyEuclideanToTrack(panel.deviceId, panel.state.selectedPadIndex, hits, steps, 0);
                }}
            >
                Toast it
            </Button>
        </Row>
    );
}

function GrooveRow({ panel }: PanelSectionProps): ReactElement {
    return (
        <Row align="center" className="gap-[7px]">
            <span className={ROW_LABEL_CLASS_NAME}>Groove</span>
            <DawCompactSelect
                size="panel"
                className="min-w-0 flex-1"
                aria-label="Pattern groove template"
                title={panel.grooveNote}
                value={panel.assignedGrooveTemplateId}
                disabled={!panel.canAssignGroove}
                onChange={(event) => panel.onGrooveTemplateChange(event.target.value)}
            >
                {panel.grooveState.templates.map((template) => (
                    <option key={template.id} value={template.id}>
                        {template.name}
                    </option>
                ))}
            </DawCompactSelect>
            {/* Says a newly assigned groove to a screen reader. A problem is the sequence row's alert instead. */}
            <span role="status" className="sr-only">
                {panel.grooveNote}
            </span>
            <PercentBox
                label="Pattern groove amount"
                value={panel.displayedGrooveAmount}
                disabled={!panel.canAssignGroove}
                description={panel.grooveNote}
                onStep={panel.onPreviewGrooveAmount}
                onRelease={panel.onCommitGrooveAmount}
                onType={panel.onEnterGrooveAmount}
                onCancel={panel.onCancelGroovePreview}
            />
        </Row>
    );
}

const getMorphTargetId = (deviceId: string): string => `toaster-morph-target-${deviceId}`;

/** Copies the chosen pattern as B. It leaves once B is chosen, so it hands its focus on to the B list. */
function CopyAsBButton({ panel }: PanelSectionProps): ReactElement {
    // Writes queue, so a press made before the copy lands would make another.
    const isCopyingRef = useRef(false);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const targetListId = getMorphTargetId(panel.deviceId);
    // Mouse-focused means the button took its focus because the pointer pressed it. The global shortcuts keep Space
    // for the transport on such a button, so its focus is not moved to a list, which would take the keys away.
    const isMousePressedRef = useRef(false);
    const isMouseFocusedRef = useRef(false);

    // A refused write still sets B for the session, so the hand-on follows the button leaving, not the copy's result.
    // A layout cleanup runs while the button is still in the document and can still say whether it has the focus.
    useLayoutEffect(() => {
        const button = buttonRef.current;
        return () => {
            if (document.activeElement === button && !isMouseFocusedRef.current) {
                document.getElementById(targetListId)?.focus();
            }
        };
    }, [targetListId]);

    async function copyAsB(): Promise<void> {
        if (isCopyingRef.current) {
            return;
        }
        isCopyingRef.current = true;
        try {
            await panel.onCopyMorphTarget();
        } finally {
            isCopyingRef.current = false;
        }
    }

    return (
        <Button
            ref={buttonRef}
            type="button"
            size="panel"
            title={COPY_AS_B_HINT}
            onMouseDown={() => {
                isMousePressedRef.current = true;
            }}
            onMouseUp={() => {
                isMousePressedRef.current = false;
            }}
            onFocus={() => {
                isMouseFocusedRef.current = isMousePressedRef.current;
                isMousePressedRef.current = false;
            }}
            onBlur={() => {
                isMousePressedRef.current = false;
                isMouseFocusedRef.current = false;
            }}
            onClick={() => {
                void copyAsB();
            }}
        >
            Copy as B
        </Button>
    );
}

function MorphTargetSelect({ panel }: PanelSectionProps): ReactElement {
    const kit = panel.state.kit;
    return (
        <DawCompactSelect
            id={getMorphTargetId(panel.deviceId)}
            size="panel"
            className="min-w-0 flex-1"
            aria-label="Morph B target"
            title={MORPH_EDIT_HINT}
            value={panel.morph.targetPatternId ?? ''}
            onChange={(event) => {
                void panel.onSelectMorphTarget(event.target.value || null);
            }}
        >
            <option value="">Choose a pattern</option>
            {kit.patterns.map((pattern) => (
                <option key={pattern.id} value={pattern.id} disabled={pattern.id === kit.activePatternId}>
                    {pattern.name}
                    {pattern.id === kit.activePatternId ? ' (selected for editing)' : ''}
                </option>
            ))}
        </DawCompactSelect>
    );
}

function MorphControls({ panel }: PanelSectionProps): ReactElement {
    const morph = panel.morph;
    const isTargetUnavailable = morph.targetPatternId === panel.state.kit.activePatternId;
    return (
        <>
            <Button
                type="button"
                size="panel"
                className="shrink-0"
                aria-label={morph.enabled ? 'Morph on' : 'Morph off'}
                aria-pressed={morph.enabled}
                disabled={isTargetUnavailable}
                title={MORPH_EDIT_HINT}
                onClick={() => {
                    void panel.onToggleMorph();
                }}
            >
                <span className={isTargetUnavailable ? READABLE_WHEN_UNAVAILABLE_CLASS_NAME : undefined}>
                    {morph.enabled ? 'On' : 'Off'}
                </span>
            </Button>
            <PercentBox
                label="Morph position"
                value={morph.position}
                disabled={isTargetUnavailable}
                description={MORPH_EDIT_HINT}
                onStep={(position) => {
                    void panel.onMorphPositionChange(position);
                }}
                onRelease={() => {}}
                onType={(position) => {
                    void panel.onMorphPositionChange(position);
                }}
                onCancel={() => {}}
            />
        </>
    );
}

export const PatternToolsGroup = ({ panel }: PanelSectionProps): ReactElement => (
    <section aria-label="Pattern tools" className="flex w-full max-w-[304px] min-w-0 shrink-0 flex-col gap-2">
        <h2 className="text-xs leading-4 font-[450] text-text-primary">Pattern tools</h2>
        <div className="flex flex-col gap-2">
            <EuclidRow panel={panel} />
            <GrooveRow panel={panel} />
            <Row align="center" className="gap-[7px]">
                <span className={ROW_LABEL_CLASS_NAME}>Morph</span>
                {panel.morph.targetPatternId === null ? <CopyAsBButton panel={panel} /> : null}
                <MorphTargetSelect panel={panel} />
                {panel.morph.targetPatternId === null ? null : <MorphControls panel={panel} />}
            </Row>
        </div>
    </section>
);
