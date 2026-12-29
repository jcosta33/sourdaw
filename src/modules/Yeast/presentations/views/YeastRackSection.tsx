import { type ReactElement, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { getScopedGrooveConsumerId, getStraightGrooveTemplateId } from '#/modules/MIDI/useCases';

import { PROCESSOR_TYPES } from '../../models/ProcessorCatalog';
import { type YeastProcessorInfo } from '../../stores/yeastStore';
import { YEAST_GROOVE_OWNER_ID } from '../../useCases/getYeastGrooveAssignment';
import { sendYeastProcessorCommand } from '../../useCases/sendYeastProcessorCommand';
import { ProcessorParams } from '../components/ProcessorParams';
import {
    dispatchAddYeastProcessor,
    dispatchRemoveYeastProcessor,
    dispatchReorderYeastProcessor,
    dispatchSetYeastProcessorBypass,
} from '../helpers/rackActions';
import { useYeastParamActions } from '../hooks/useYeastParamActions';

import { GrooveDropTarget } from './GrooveDropTarget';
import { GrooveTemplateLifecycleControls } from './GrooveTemplateLifecycleControls';
import { GROOVE_EXTRACTION_SUBDIVISIONS } from './yeastPanelModel';
import { YeastChip } from './YeastPanelParts';

import type { YeastPanelModel } from './useYeastPanel';

const YeastGrooveAwareProcessorParams = ({ processor }: { processor: YeastProcessorInfo }): ReactElement => {
    const grooveState = useStore(grooveTemplateStore, defaultGrooveTemplateState);
    const paramActions = useYeastParamActions();
    const [extractionSubdivision, setExtractionSubdivision] = useState('1/16');
    // Derive the assignment from the SUBSCRIBED state, not from an impure
    // store read: React Compiler memoizes getYeastGrooveAssignment(processor.id)
    // as pure (its only input is the id), so a store write never invalidates
    // the cached null and the panel kept rendering the straight template
    // after an assignment landed. The legacy un-scoped consumer id is probed
    // second, matching getScopedGrooveAssignment: pre-scoping builds wrote
    // assignments keyed by the raw processor id, and nothing re-scopes them
    // on load — without the fallback the runtime would apply such a groove
    // while the panel showed Straight.
    const scopedConsumerId = getScopedGrooveConsumerId({
        ownerId: YEAST_GROOVE_OWNER_ID,
        localId: processor.id,
    });
    const assignment = grooveState.assignments.find(
        (candidate) =>
            candidate.consumerType === 'yeast-processor' &&
            (candidate.consumerId === scopedConsumerId || candidate.consumerId === processor.id)
    );
    const selectedGrooveTemplateId = assignment?.templateId ?? getStraightGrooveTemplateId();
    const selectedGrooveTemplate = grooveState.templates.find((template) => template.id === selectedGrooveTemplateId);
    const canEditSelectedGroove =
        selectedGrooveTemplate !== undefined &&
        selectedGrooveTemplate.id !== getStraightGrooveTemplateId() &&
        selectedGrooveTemplate.provenance.type !== 'builtin';

    return (
        <>
            <ProcessorParams
                processorId={processor.id}
                processorType={processor.type}
                // The gesture overlay rides on params so every knob below
                // draws the thumb value while a drag is open.
                params={paramActions.displayParams(processor.id, processor.params)}
                onSetParam={paramActions.applyParam}
                onCommand={sendYeastProcessorCommand}
                grooveTemplates={grooveState.templates.map(({ id, name }) => ({ id, name }))}
                selectedGrooveTemplateId={selectedGrooveTemplateId}
                grooveAmount={paramActions.displayValue(
                    processor.id,
                    'amount',
                    assignment?.amount ?? processor.params?.amount ?? 0.5
                )}
                onSetGrooveTemplate={paramActions.setGrooveAmount}
            />
            {processor.type === 'groove' ? (
                <Stack gap={1} className="px-1">
                    <Row as="label" justify="between" gap={1} className="text-nano text-muted-foreground">
                        Extraction subdivision
                        <DawCompactSelect
                            aria-label="Groove extraction subdivision"
                            value={extractionSubdivision}
                            onChange={(event) => setExtractionSubdivision(event.target.value)}
                        >
                            {GROOVE_EXTRACTION_SUBDIVISIONS.map((subdivision) => (
                                <option key={subdivision} value={subdivision}>
                                    {subdivision}
                                </option>
                            ))}
                        </DawCompactSelect>
                    </Row>
                    <GrooveDropTarget subdivision={extractionSubdivision} />
                </Stack>
            ) : null}
            {processor.type === 'groove' && canEditSelectedGroove ? (
                <GrooveTemplateLifecycleControls
                    templateId={selectedGrooveTemplate.id}
                    templateName={selectedGrooveTemplate.name}
                />
            ) : null}
        </>
    );
};

type ProcessorRowProps = {
    proc: YeastProcessorInfo;
    index: number;
    count: number;
    expanded: boolean;
    onToggleExpanded: (id: string) => void;
};

const YeastProcessorRow = ({ proc, index, count, expanded, onToggleExpanded }: ProcessorRowProps): ReactElement => (
    <li className="rounded-md border border-border/30 bg-surface-base/50">
        <Row align="center" gap={1} className="px-1 py-0.5">
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label={`Inspect ${proc.name}`}
                aria-expanded={expanded}
                className="min-h-6 min-w-0 flex-1 justify-start gap-1.5 px-1 text-left text-dense whitespace-normal"
                onClick={() => onToggleExpanded(proc.id)}
            >
                <span aria-hidden="true" className="text-micro text-[var(--color-accent-peach)]">
                    {expanded ? '▼' : '▶'}
                </span>
                <span className={proc.bypassed ? 'text-muted-foreground line-through' : undefined}>{proc.name}</span>
            </Button>
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label={`Move ${proc.name} up`}
                disabled={index === 0}
                className="size-6 text-muted-foreground hover:text-foreground"
                onClick={() => dispatchReorderYeastProcessor(proc.id, index - 1)}
            >
                ↑
            </Button>
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label={`Move ${proc.name} down`}
                disabled={index === count - 1}
                className="size-6 text-muted-foreground hover:text-foreground"
                onClick={() => dispatchReorderYeastProcessor(proc.id, index + 1)}
            >
                ↓
            </Button>
            <DawPluginToggle
                aria-label={`${proc.name} enabled`}
                pressed={!proc.bypassed}
                tone="peach"
                size="xs"
                shape="soft"
                className="min-h-6"
                onClick={() => dispatchSetYeastProcessorBypass(proc.id)}
            >
                {proc.bypassed ? 'Off' : 'On'}
            </DawPluginToggle>
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label={`Remove ${proc.name}`}
                className="size-6 text-muted-foreground hover:text-[var(--color-state-danger)]"
                onClick={() => dispatchRemoveYeastProcessor(proc.id)}
            >
                ✕
            </Button>
        </Row>

        {expanded ? (
            <div className="border-t border-border/20 bg-surface-app/30 p-1">
                <YeastGrooveAwareProcessorParams processor={proc} />
            </div>
        ) : null}
    </li>
);

const ProcessorRackChain = ({
    processors,
    expandedId,
    onToggleExpanded,
}: {
    processors: readonly YeastProcessorInfo[];
    expandedId: string | null;
    onToggleExpanded: (id: string) => void;
}): ReactElement => (
    <Stack as="ol" gap={1} aria-label="Processor chain">
        {processors.map((proc, index) => (
            <YeastProcessorRow
                key={proc.id}
                proc={proc}
                index={index}
                count={processors.length}
                expanded={expandedId === proc.id}
                onToggleExpanded={onToggleExpanded}
            />
        ))}
    </Stack>
);

const YeastRackControls = ({ processors }: { processors: readonly YeastProcessorInfo[] }): ReactElement => {
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const addGroups = [
        { title: 'Standard', processors: PROCESSOR_TYPES.filter(({ level }) => level < 5) },
        { title: 'Generative', processors: PROCESSOR_TYPES.filter(({ level }) => level >= 5) },
    ];

    return (
        <Grid gap={2} className="grid-cols-1 @[600px]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <section aria-label="Rack chain" className="yeast-window min-w-0 rounded-lg p-2">
                <h3 className="mb-1 text-dense font-medium text-foreground">Processor chain</h3>
                {processors.length > 0 ? (
                    <ProcessorRackChain
                        processors={processors}
                        expandedId={expandedId}
                        onToggleExpanded={(id) => setExpandedId(expandedId === id ? null : id)}
                    />
                ) : (
                    <p className="text-dense text-muted-foreground">No processors yet.</p>
                )}
            </section>
            <Stack as="section" aria-label="Add processor" gap={2} className="yeast-window min-w-0 rounded-lg p-2">
                <h3 className="text-dense font-medium text-foreground">Add processor</h3>
                {addGroups.map(({ title, processors: choices }) => (
                    <Stack key={title} gap={1}>
                        <h4 className="text-micro text-muted-foreground">{title}</h4>
                        <Row wrap gap={1} role="group" aria-label={title}>
                            {choices.map((processor) => (
                                <YeastChip
                                    key={processor.type}
                                    tone={title === 'Generative' ? 'mint' : 'rose'}
                                    className="min-h-6"
                                    onClick={() => dispatchAddYeastProcessor(processor.type)}
                                    title={processor.description}
                                >
                                    + {processor.name}
                                </YeastChip>
                            ))}
                        </Row>
                    </Stack>
                ))}
            </Stack>
        </Grid>
    );
};

export function YeastRackSection({ panel }: { panel: YeastPanelModel }): ReactElement {
    return <YeastRackControls processors={panel.state.processors} />;
}
