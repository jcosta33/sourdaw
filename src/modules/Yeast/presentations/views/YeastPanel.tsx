import {
    type ComponentProps,
    type FocusEvent,
    type ReactElement,
    type RefObject,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import {
    getScopedGrooveConsumerId,
    getStraightGrooveTemplateId,
    getSupportedGrooveSubdivisions,
} from '#/modules/MIDI/useCases';

import {
    type ArpStep,
    clampArpPatternLength,
    createDefaultPattern,
    decodeArpPatternParams,
} from '../../models/ArpPattern';
import { PROCESSOR_PARAM_DEFAULTS, PROCESSOR_TYPES } from '../../models/ProcessorCatalog';
import { namingYeastDevice } from '../../models/YeastDeviceAddress';
import {
    getActiveYeastDeviceId,
    setActiveYeastDevice,
    yeastStore,
    type YeastProcessorInfo,
    type YeastState,
} from '../../stores/yeastStore';
import { YEAST_GROOVE_OWNER_ID } from '../../useCases/getYeastGrooveAssignment';
import { readYeastDeviceRack } from '../../useCases/readYeastDeviceRack';
import { sendYeastProcessorCommand } from '../../useCases/sendYeastProcessorCommand';
import { KeyboardSplit } from '../components/KeyboardSplit';
import { ProcessorParams } from '../components/ProcessorParams';
import { StepPatternEditor } from '../components/StepPatternEditor';
import {
    dispatchAddYeastProcessor,
    dispatchRemoveYeastProcessor,
    dispatchReorderYeastProcessor,
    dispatchSetYeastProcessorBypass,
} from '../helpers/rackActions';
import { useYeastParamActions } from '../hooks/useYeastParamActions';

import { GrooveDropTarget } from './GrooveDropTarget';
import { GrooveTemplateLifecycleControls } from './GrooveTemplateLifecycleControls';
import { YeastPreviewSurface } from './YeastPreviewSurface';

import type { YeastPreviewScope, YeastPreviewUnavailableReason } from '../helpers/previews/YeastPreviewTypes';

const RACK_TASKS = ['Phrase', 'Rack', 'Notes'] as const;
type RackTask = (typeof RACK_TASKS)[number];

/**
 * How soon after a stroke ends the NEXT stroke may coalesce into the same undo
 * group — two strokes in quick succession read as one paint move; a stroke
 * minutes later must not merge into a stale group. Same window the knobs and
 * the mixer strip use.
 */
const STEP_STROKE_COALESCE_WINDOW_MS = 500;

const YeastChip = ({
    tone = 'rose',
    size = 'xs',
    shape = 'soft',
    caps = false,
    ...props
}: ComponentProps<typeof DawPluginChip>): ReactElement => (
    <DawPluginChip tone={tone} size={size} shape={shape} caps={caps} {...props} />
);

const YeastKnob = ({ tone = 'rose', ...props }: ComponentProps<typeof RotaryKnob>): ReactElement => (
    <RotaryKnob tone={tone} {...props} />
);

type PreviewBinding = Readonly<{
    scope: YeastPreviewScope | null;
    unavailableReason?: YeastPreviewUnavailableReason;
}>;

function resolvePreviewBinding(trackState: TrackStoreState, deviceId: string | null): PreviewBinding {
    if (!trackState.selectedTrackId) {
        return {
            scope: null,
            unavailableReason: { code: 'no-track', message: 'Select a MIDI track to preview Yeast output.' },
        };
    }
    const track = trackState.tracks.find((candidate) => candidate.id === trackState.selectedTrackId);
    if (!track) {
        return {
            scope: null,
            unavailableReason: { code: 'no-track', message: 'The selected MIDI track is unavailable.' },
        };
    }
    const yeastDevice = track.devices.find((device) => device.type === 'yeast' && device.id === deviceId);
    if (!yeastDevice) {
        return {
            scope: null,
            unavailableReason: { code: 'no-yeast-device', message: 'The selected track has no Yeast device.' },
        };
    }
    return {
        scope: {
            rackId: yeastDevice.id,
            routeId: track.id,
            trackId: track.id,
        },
    };
}

// ── Component ────────────────────────────────────────────────────────────────

const defaultYeastState: YeastState = {
    processors: [],
    uiLevel: 1,
};

const GROOVE_EXTRACTION_SUBDIVISIONS = getSupportedGrooveSubdivisions();

const GrooveAwareProcessorParams = ({ processor }: { processor: YeastProcessorInfo }): ReactElement => {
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
            <li key={proc.id} className="rounded-md border border-border/30 bg-surface-base/50">
                <Row align="center" gap={1} className="px-1 py-0.5">
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        aria-label={`Inspect ${proc.name}`}
                        aria-expanded={expandedId === proc.id}
                        className="min-h-6 min-w-0 flex-1 justify-start gap-1.5 px-1 text-left text-dense whitespace-normal"
                        onClick={() => onToggleExpanded(proc.id)}
                    >
                        <span aria-hidden="true" className="text-micro text-[var(--color-accent-peach)]">
                            {expandedId === proc.id ? '▼' : '▶'}
                        </span>
                        <span className={proc.bypassed ? 'text-muted-foreground line-through' : undefined}>
                            {proc.name}
                        </span>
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
                        disabled={index === processors.length - 1}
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

                {expandedId === proc.id ? (
                    <div className="border-t border-border/20 bg-surface-app/30 p-1">
                        <GrooveAwareProcessorParams processor={proc} />
                    </div>
                ) : null}
            </li>
        ))}
    </Stack>
);

const ArpPattern = ({ state }: { state: YeastState }): ReactElement => {
    const arp = state.processors.find((processor) => processor.type === 'arpeggiator');
    // Stroke coalescing state: the open stroke's dispatch count plus when the
    // previous stroke settled. Every cell of one stroke joins the stroke's own
    // group; a NEW stroke joins it only when it starts within the coalescing
    // window — otherwise it starts a fresh group, so a correction minutes
    // later never merges with (and gets reverted by the undo of) a stale move.
    const strokeDispatchCountRef = useRef(0);
    const lastStrokeSettleTimeRef = useRef(0);
    // Dispatches serialize so a stroke's cells land in paint order and each
    // payload is built from the pattern the previous write just left behind.
    const pendingPatternDispatchRef = useRef<Promise<void>>(Promise.resolve());
    if (!arp) {
        return (
            <div className="text-micro leading-3 text-muted-foreground/60">
                Add an Arpeggiator to program a step pattern.
            </div>
        );
    }

    const steps = decodeArpPatternParams(arp.params);
    const commitPattern = (
        buildSteps: (live: readonly ArpStep[]) => readonly ArpStep[],
        withinStroke: boolean
    ): void => {
        let coalesceWithPrevious = false;
        if (withinStroke) {
            if (strokeDispatchCountRef.current > 0) {
                coalesceWithPrevious = true;
            } else if (performance.now() - lastStrokeSettleTimeRef.current <= STEP_STROKE_COALESCE_WINDOW_MS) {
                coalesceWithPrevious = true;
                lastStrokeSettleTimeRef.current = 0;
            }
            strokeDispatchCountRef.current += 1;
        }
        // The edit names the device on screen when the cell is touched, not whichever device is pinned once the
        // queue reaches it.
        const deviceId = getActiveYeastDeviceId();
        pendingPatternDispatchRef.current = pendingPatternDispatchRef.current
            .catch(() => undefined)
            .then(() => {
                // Payload and guard both read LIVE truth at execute time — not
                // the render-scoped steps, which a fast stroke would stale.
                // The guard equals the pre-write pattern, so a peer's write
                // that lands first conflicts instead of being overwritten.
                const live = decodeArpPatternParams(
                    readYeastDeviceRack(deviceId)?.processors.find((candidate) => candidate.id === arp.id)?.params
                );
                return executeUserAppAction(
                    {
                        type: 'setYeastArpPattern',
                        payload: namingYeastDevice(
                            { processorId: arp.id, steps: [...buildSteps(live)], expectedSteps: live },
                            deviceId
                        ),
                    },
                    coalesceWithPrevious ? { coalesceWithPrevious: true } : undefined
                );
            });
    };

    return (
        // The pattern binds the FIRST arpeggiator. Naming it is the only way a rack
        // with two of them can tell whose persisted pattern is on screen.
        <div role="group" aria-label={`Arp pattern — ${arp.name}`}>
            <div className="text-nano text-muted-foreground/60">{arp.name}</div>
            <StepPatternEditor
                steps={steps}
                currentStep={0}
                onStrokeStart={() => {
                    strokeDispatchCountRef.current = 0;
                }}
                onStrokeEnd={() => {
                    lastStrokeSettleTimeRef.current = performance.now();
                }}
                onStepChange={(index, step, source) => {
                    // A cell reached through a paint stroke coalesces; a
                    // discrete toggle, cycle or badge edit is its own
                    // single-dispatch undo unit.
                    commitPattern((live) => {
                        const next = [...live];
                        next[index] = step;
                        return next;
                    }, source?.stroke === true);
                }}
                onLengthChange={(length) => {
                    const nextLength = clampArpPatternLength(length);
                    const resize = (live: readonly ArpStep[]): readonly ArpStep[] =>
                        nextLength > live.length
                            ? [...live, ...createDefaultPattern(nextLength - live.length)]
                            : live.slice(0, nextLength);
                    commitPattern(resize, false);
                }}
            />
        </div>
    );
};

export const YeastPanel = ({ deviceId = null }: { deviceId?: string | null }): ReactElement => {
    const state = useStore(yeastStore, defaultYeastState);
    const trackState = useStore(trackStore, defaultTrackState);
    const [task, setTask] = useState<RackTask>('Phrase');
    const [soundingNotes, setSoundingNotes] = useState<readonly number[]>([]);
    const viewportRef = useRef<HTMLDivElement>(null);
    const addArpeggiatorRef = useRef<HTMLButtonElement>(null);
    const phraseModeRef = useRef<HTMLSelectElement>(null);
    const focusedPhraseRef = useRef<HTMLElement>(null);

    // Racks are per device instance (issue #2422). Pin the store to this
    // panel's device for the panel's lifetime; with no explicit device the
    // store resolves the selected track's Yeast device itself. The cleanup
    // unpins so a closed panel leaves no stale device pinned.
    useEffect(() => {
        setActiveYeastDevice(deviceId);
        return () => setActiveYeastDevice(null);
    }, [deviceId]);

    const selectedTrack = trackState.tracks.find((candidate) => candidate.id === trackState.selectedTrackId);
    const effectiveDeviceId = deviceId ?? selectedTrack?.devices.find((device) => device.type === 'yeast')?.id ?? null;
    const previewBinding = resolvePreviewBinding(trackState, effectiveDeviceId);

    const arp = state.processors.find((processor) => processor.type === 'arpeggiator');
    const hasArp = arp !== undefined;
    const enabledCount = state.processors.filter((processor) => !processor.bypassed).length;

    useLayoutEffect(() => {
        const focused = focusedPhraseRef.current;
        if (!focused || focused.isConnected) {
            return;
        }
        focusedPhraseRef.current = null;
        if (
            task !== 'Phrase' ||
            (document.activeElement !== document.body && document.activeElement !== document.documentElement)
        ) {
            return;
        }
        (hasArp ? phraseModeRef.current : addArpeggiatorRef.current)?.focus();
    }, [hasArp, task]);

    function handlePhraseFocus(event: FocusEvent<HTMLDivElement>): void {
        if (event.target instanceof HTMLElement) {
            focusedPhraseRef.current = event.target;
        }
    }

    function handlePhraseBlur(event: FocusEvent<HTMLDivElement>): void {
        const focused = focusedPhraseRef.current;
        if (!focused) {
            return;
        }
        if (event.relatedTarget !== null) {
            focusedPhraseRef.current = null;
            return;
        }
        // Chromium may blur with no related target before removing the focused node.
        queueMicrotask(() => {
            if (focusedPhraseRef.current === focused && focused.isConnected && document.activeElement !== focused) {
                focusedPhraseRef.current = null;
            }
        });
    }

    function selectTask(nextTask: RackTask): void {
        if (task === nextTask) {
            return;
        }
        setTask(nextTask);
        if (viewportRef.current) {
            viewportRef.current.scrollTop = 0;
        }
    }

    return (
        <div className="@container h-full min-h-0">
            <Stack
                role="region"
                aria-label="Yeast rack panel"
                gap={1}
                className="yeast-faceplate h-full min-h-0 rounded-xl p-1 @[480px]:gap-2 @[480px]:p-2"
            >
                <Row
                    as="header"
                    align="center"
                    justify="between"
                    gap={1}
                    wrap
                    className="yeast-window shrink-0 rounded-lg px-2 py-1"
                >
                    <Row align="center" gap={2} className="whitespace-nowrap">
                        <h2 className="text-dense font-semibold text-foreground">Rack frame</h2>
                        <span className="text-micro text-muted-foreground">
                            {enabledCount}/{state.processors.length} enabled
                        </span>
                        {state.runtimeError ? (
                            <span
                                role="status"
                                className="text-micro text-[var(--color-state-danger)]"
                                title={state.runtimeError}
                            >
                                Error
                            </span>
                        ) : null}
                    </Row>
                    <Row role="group" aria-label="Rack tasks" gap={1}>
                        {RACK_TASKS.map((entry) => (
                            <YeastChip
                                key={entry}
                                active={task === entry}
                                className="min-h-6"
                                onClick={() => selectTask(entry)}
                            >
                                {entry}
                            </YeastChip>
                        ))}
                    </Row>
                    <DawPluginToggle
                        pressed={arp !== undefined}
                        tone="peach"
                        shape="soft"
                        caps={false}
                        className="min-h-6"
                        onClick={() => {
                            if (arp) {
                                dispatchRemoveYeastProcessor(arp.id);
                            } else {
                                dispatchAddYeastProcessor('arpeggiator');
                            }
                        }}
                    >
                        {arp ? 'Arp On' : 'Arp Off'}
                    </DawPluginToggle>
                </Row>

                <Stack
                    as="section"
                    ref={viewportRef}
                    aria-label="Rack controls"
                    tabIndex={0}
                    className="min-w-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-[var(--color-accent-peach)]"
                >
                    <div
                        hidden={task !== 'Phrase'}
                        className="shrink-0"
                        onFocus={handlePhraseFocus}
                        onBlur={handlePhraseBlur}
                    >
                        {arp ? (
                            <Grid gap={2} className="grid-cols-1 @[600px]:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                                <section
                                    aria-label="Arpeggiator controls"
                                    className="yeast-window min-w-0 rounded-lg p-2"
                                >
                                    <PhraseControls arp={arp} modeRef={phraseModeRef} />
                                </section>
                                <section aria-label="Arp step pattern" className="yeast-window min-w-0 rounded-lg p-2">
                                    <ArpPattern state={state} />
                                </section>
                            </Grid>
                        ) : (
                            <section className="yeast-window rounded-lg p-2">
                                <Button
                                    type="button"
                                    ref={addArpeggiatorRef}
                                    onClick={() => dispatchAddYeastProcessor('arpeggiator')}
                                >
                                    Add Arpeggiator
                                </Button>
                            </section>
                        )}
                    </div>
                    <div hidden={task !== 'Rack'} className="shrink-0">
                        <RackControls processors={state.processors} />
                    </div>
                    <div hidden={task !== 'Notes'} className="shrink-0">
                        <Stack gap={2}>
                            <section aria-label="Note activity" className="yeast-window min-w-0 rounded-lg p-2">
                                <h3 className="mb-1 text-dense font-medium text-foreground">Note activity</h3>
                                <KeyboardSplit height={32} soundingNotes={soundingNotes} />
                            </section>
                            <YeastPreviewSurface
                                scope={previewBinding.scope}
                                unavailableReason={previewBinding.unavailableReason}
                                processors={state.processors}
                                runtimeStatus={state.runtimeStatus}
                                runtimeError={state.runtimeError}
                                onSoundingNotesChange={setSoundingNotes}
                            />
                        </Stack>
                    </div>
                </Stack>
            </Stack>
        </div>
    );
};

const PhraseControls = ({
    arp,
    modeRef,
}: {
    arp: YeastProcessorInfo | undefined;
    modeRef: RefObject<HTMLSelectElement | null>;
}): ReactElement => {
    const paramActions = useYeastParamActions();
    // Latch is processor param state, not view state: the guarded param action
    // commits it to yeastStore, and a reload or undo that restores the
    // arpeggiator must restore its latch with it.
    const latchOn = arp?.params?.latch === 1;

    return (
        <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))]">
            {/* Mode */}
            <Stack align="center" gap={1}>
                <span className="text-micro text-muted-foreground uppercase tracking-widest">Mode</span>
                <DawCompactSelect
                    ref={modeRef}
                    size="micro"
                    tone="inset"
                    className="w-full max-w-32"
                    aria-label="Mode"
                    onChange={(event) => {
                        if (arp) {
                            paramActions.applyParam(arp.id, 'mode', parseInt(event.target.value));
                        }
                    }}
                    value={arp?.params?.mode ?? 0}
                >
                    <option value={0}>Up</option>
                    <option value={1}>Down</option>
                    <option value={2}>Up-Down</option>
                    <option value={3}>Down-Up</option>
                    <option value={4}>Random</option>
                    <option value={5}>Order</option>
                    <option value={6}>Chord</option>
                    <option value={7}>Pattern</option>
                </DawCompactSelect>
            </Stack>
            {/* Rate */}
            <Stack align="center" gap={1}>
                <span className="text-micro text-muted-foreground uppercase tracking-widest">Rate</span>
                <YeastKnob
                    aria-label="Rate"
                    value={paramActions.displayValue(
                        arp?.id ?? '',
                        'rate_denom',
                        arp?.params?.rate_denom ?? PROCESSOR_PARAM_DEFAULTS.arpeggiator.rate_denom!
                    )}
                    onChange={(value, isTransient) => {
                        if (arp) {
                            paramActions.applyParam(arp.id, 'rate_denom', Math.round(value), isTransient);
                        }
                    }}
                    min={1}
                    max={32}
                    step={1}
                    defaultValue={PROCESSOR_PARAM_DEFAULTS.arpeggiator.rate_denom}
                    size="lg"
                />
                <span className="text-micro text-muted-foreground font-mono">
                    1/{arp?.params?.rate_denom ?? PROCESSOR_PARAM_DEFAULTS.arpeggiator.rate_denom!}
                </span>
            </Stack>
            {/* Latch */}
            <YeastChip
                size="sm"
                active={latchOn}
                className="place-self-center"
                onClick={() => {
                    const next = !latchOn;
                    if (arp) {
                        paramActions.applyParam(arp.id, 'latch', next ? 1 : 0);
                    }
                }}
            >
                Latch
            </YeastChip>
            <KnobCol
                label="Gate"
                value={paramActions.displayValue(
                    arp?.id ?? '',
                    'gate',
                    arp?.params?.gate ?? PROCESSOR_PARAM_DEFAULTS.arpeggiator.gate!
                )}
                onChange={(value, isTransient) => {
                    if (arp) {
                        paramActions.applyParam(arp.id, 'gate', value, isTransient);
                    }
                }}
                min={0.01}
                max={2}
                step={0.01}
                // Gate is a note-length multiplier (Arpeggiator.ts multiplies the
                // step length by this value), not a percentage — 0.8 does not mean
                // "80%", it means "0.8x the step". "%" here previously read every
                // sub-1 value as 0% or 1%.
                unit="×"
                defaultValue={PROCESSOR_PARAM_DEFAULTS.arpeggiator.gate!}
            />
            <KnobCol
                label="Swing"
                value={paramActions.displayValue(
                    arp?.id ?? '',
                    'swing',
                    arp?.params?.swing ?? PROCESSOR_PARAM_DEFAULTS.arpeggiator.swing!
                )}
                onChange={(value, isTransient) => {
                    if (arp) {
                        paramActions.applyParam(arp.id, 'swing', value, isTransient);
                    }
                }}
                min={0}
                max={1}
                step={0.01}
                unit="%"
                defaultValue={PROCESSOR_PARAM_DEFAULTS.arpeggiator.swing!}
            />
            <KnobCol
                label="Octaves"
                value={paramActions.displayValue(
                    arp?.id ?? '',
                    'octave_range',
                    arp?.params?.octave_range ?? PROCESSOR_PARAM_DEFAULTS.arpeggiator.octave_range!
                )}
                onChange={(value, isTransient) => {
                    if (arp) {
                        paramActions.applyParam(arp.id, 'octave_range', value, isTransient);
                    }
                }}
                min={1}
                max={4}
                step={1}
                unit=""
                defaultValue={PROCESSOR_PARAM_DEFAULTS.arpeggiator.octave_range!}
            />
            <KnobCol
                label="Velocity"
                value={paramActions.displayValue(
                    arp?.id ?? '',
                    'fixed_velocity',
                    arp?.params?.fixed_velocity ?? PROCESSOR_PARAM_DEFAULTS.arpeggiator.fixed_velocity!
                )}
                onChange={(value, isTransient) => {
                    if (arp) {
                        paramActions.applyParam(arp.id, 'fixed_velocity', value, isTransient);
                    }
                }}
                min={1}
                max={127}
                step={1}
                unit=""
                defaultValue={PROCESSOR_PARAM_DEFAULTS.arpeggiator.fixed_velocity!}
            />
        </Grid>
    );
};

const RackControls = ({ processors }: { processors: readonly YeastProcessorInfo[] }): ReactElement => {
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

/** Render the value readout: percent units scale to 0-100, everything else keeps its raw magnitude. */
function formatKnobReadout(value: number, unit: string, step: number): string {
    if (unit === '%') {
        return `${Math.round(value * 100)}%`;
    }
    return `${value.toFixed(step >= 1 ? 0 : 1)}${unit}`;
}

const KnobCol = ({
    label,
    value,
    onChange,
    min,
    max,
    step,
    unit,
    defaultValue,
}: {
    label: string;
    value: number;
    onChange: (v: number, isTransient?: boolean) => void;
    min: number;
    max: number;
    /** Quantization step. Integer-domain params (octave count, velocity) must pass 1 — the
     *  worker rounds them (Arpeggiator.ts setParam), so a fractional commit here would store
     *  a value the audio thread silently disagrees with. */
    step: number;
    unit: string;
    /** Compiled default for this param — alt-click/double-click resets here, not to the live value. */
    defaultValue: number;
}): ReactElement => (
    <Stack align="center" gap={1}>
        <span className="text-micro text-muted-foreground uppercase tracking-widest">{label}</span>
        <YeastKnob
            aria-label={label}
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size="md"
        />
        <span className="text-nano text-muted-foreground font-mono">{formatKnobReadout(value, unit, step)}</span>
    </Stack>
);
