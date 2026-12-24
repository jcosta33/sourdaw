import { type ReactElement } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { applyEuclideanToTrack } from '../../../useCases/applyEuclidean';

import { PercentBox } from './percentBox';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

const ROW_LABEL_CLASS_NAME = 'w-[46px] shrink-0 text-[11px] text-text-tertiary';
const COUNT_CLASS_NAME = 'w-[38px] shrink-0 px-0 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none';
/** A value no pattern can have, so the morph target list can also make the B copy. */
const COPY_AS_B = ' copy-as-b';
const MORPH_EDIT_HINT =
    'The selected pattern is A; choose a different B target. To edit B, step to it with the pattern picker. ' +
    'Morph turns off while B is selected; select A again and turn morph back on to hear A → B.';

const clampCount = (text: string, min: number, max: number): number => Math.max(min, Math.min(max, Number(text)));

function EuclidRow({ panel }: PanelSectionProps): ReactElement {
    return (
        <Row align="center" className="gap-[7px]">
            <span className={ROW_LABEL_CLASS_NAME}>Euclid</span>
            <DawCompactInput
                type="number"
                align="center"
                monospace
                aria-label="Hits"
                className={COUNT_CLASS_NAME}
                value={panel.eucHits}
                onChange={(event) => panel.setEucHits(clampCount(event.target.value, 0, 32))}
            />
            <span className="text-[11px] text-text-tertiary">of</span>
            <DawCompactInput
                type="number"
                align="center"
                monospace
                aria-label="Steps"
                className={COUNT_CLASS_NAME}
                value={panel.eucSteps}
                onChange={(event) => panel.setEucSteps(clampCount(event.target.value, 1, 64))}
            />
            <Button
                type="button"
                size="panel"
                className="ml-auto"
                onClick={() =>
                    applyEuclideanToTrack(
                        panel.deviceId,
                        panel.state.selectedPadIndex,
                        panel.eucHits,
                        panel.eucSteps,
                        0
                    )
                }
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

function MorphTargetSelect({ panel }: PanelSectionProps): ReactElement {
    const kit = panel.state.kit;
    return (
        <DawCompactSelect
            id={`toaster-morph-target-${panel.deviceId}`}
            size="panel"
            className="min-w-0 flex-1"
            aria-label="Morph B target"
            title={MORPH_EDIT_HINT}
            value={panel.morph.targetPatternId ?? ''}
            onChange={(event) => {
                if (event.target.value === COPY_AS_B) {
                    void panel.onCopyMorphTarget();
                    return;
                }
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
            <option value={COPY_AS_B}>Copy this pattern as B</option>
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
                onClick={() => void panel.onToggleMorph()}
            >
                {morph.enabled ? 'On' : 'Off'}
            </Button>
            <PercentBox
                label="Morph position"
                value={morph.position}
                disabled={isTargetUnavailable}
                description={MORPH_EDIT_HINT}
                onStep={(position) => void panel.onMorphPositionChange(position)}
                onRelease={() => {}}
                onType={(position) => void panel.onMorphPositionChange(position)}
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
                <MorphTargetSelect panel={panel} />
                {panel.morph.targetPatternId === null ? null : <MorphControls panel={panel} />}
            </Row>
        </div>
    </section>
);
