import { type ReactElement, type ReactNode, useEffect, useState } from 'react';

import { Cpu, Play, Send, Square } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { getStraightGrooveTemplateId } from '#/modules/MIDI/useCases';
import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { cn } from '#/utils/Styles/cn';

import { TOASTER_PAD_COUNT, getValidMorphState, type PadState } from '../../models/ToasterKit';
import {
    getToasterViewState,
    pendingPadSelectionStore,
    selectPad,
    setStepVelocity,
    toasterStore,
    toggleStep,
} from '../../stores/toasterStore';
import { applyEuclideanToTrack } from '../../useCases/applyEuclidean';
import { assignToasterPatternGroove } from '../../useCases/assignToasterPatternGroove';
import { copyMorphTargetPattern } from '../../useCases/copyMorphTargetPattern';
import { ensureToasterDeviceFromProject } from '../../useCases/ensureToasterDeviceFromProject';
import { enter16Levels } from '../../useCases/enter16Levels';
import { exit16Levels } from '../../useCases/exit16Levels';
import { exportPatternToTimeline } from '../../useCases/exportPatternToTimeline';
import { getToasterPadCapabilities } from '../../useCases/getToasterPadCapabilities';
import { getToasterPatternGrooveStatus } from '../../useCases/getToasterPatternGrooveStatus';
import { getToasterPresetSummaries } from '../../useCases/getToasterPresetSummaries';
import { type NoteRepeatRate } from '../../useCases/noteRepeat';
import { selectToasterFactoryKit } from '../../useCases/selectToasterFactoryKit';
import { selectMorphSourcePattern } from '../../useCases/setMorphPosition/selectMorphSourcePattern';
import { setMorphPosition } from '../../useCases/setMorphPosition/setMorphPosition';
import { setMorphTarget } from '../../useCases/setMorphPosition/setMorphTarget';
import { toggleMorph } from '../../useCases/setMorphPosition/toggleMorph';
import { setPadParamImmediate } from '../../useCases/setPadParamImmediate';
import { type SixteenLevelsTarget } from '../../useCases/sixteenLevels';
import { setSoundLock } from '../../useCases/soundLocks/setSoundLock';
import { startNoteRepeat } from '../../useCases/startNoteRepeat';
import { startSequencer } from '../../useCases/startSequencer';
import { setStepCondition } from '../../useCases/stepModifications/setStepCondition';
import { setStepMicroTiming } from '../../useCases/stepModifications/setStepMicroTiming';
import { setStepProbability } from '../../useCases/stepModifications/setStepProbability';
import { setStepRetrigger } from '../../useCases/stepModifications/setStepRetrigger';
import { stopNoteRepeat } from '../../useCases/stopNoteRepeat';
import { stopSequencer } from '../../useCases/stopSequencer';
import { setToasterKitParam } from '../../useCases/toasterParamBridge/setToasterKitParam';
import { setToasterPadParam } from '../../useCases/toasterParamBridge/setToasterPadParam';
import { trigger16Level } from '../../useCases/trigger16Level';
import { triggerToasterPad } from '../../useCases/triggerPad';
import { PadGrid } from '../components/PadGrid';
import { PadMixer } from '../components/PadMixer';
import { StepSequencer } from '../components/StepSequencer';

import { MasterKnob } from './MasterKnob';

const SectionCard = ({
    title,
    detail,
    className,
    children,
}: {
    title: string;
    detail?: string;
    className?: string;
    children: ReactNode;
}): ReactElement => (
    <DawPluginSectionCard
        className={cn('toaster-window shrink-0', className)}
        title={title}
        detail={detail}
        titleClassName="text-[var(--color-accent-peach)]/70"
    >
        {children}
    </DawPluginSectionCard>
);

const TOASTER_PRESET_SUMMARIES = getToasterPresetSummaries();

type GrooveAmountPreview = {
    patternId: string;
    value: number;
};

type GrooveAssignmentFailure = {
    patternId: string;
    message: string;
};

const Knob = ({
    value,
    label,
    min,
    max,
    step,
    defaultValue,
    onChange,
    readout,
    gestureOwner,
    unavailable = false,
}: {
    value: number;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    onChange: (value: number) => void;
    readout: string;
    gestureOwner?: string;
    unavailable?: boolean;
}): ReactElement => (
    <Stack align="center" gap={1}>
        <RotaryKnob
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size="sm"
            gestureOwner={gestureOwner}
            aria-label={label}
            disabled={unavailable}
            title={unavailable ? `${label} is unavailable for this pad sound` : undefined}
        />
        <div className="text-center">
            <div className="text-[8px] uppercase tracking-[0.2em] text-muted-foreground/60">{label}</div>
            <div className="font-mono text-[9px] text-foreground/85">
                {unavailable ? `Unavailable · ${readout}` : readout}
            </div>
        </div>
    </Stack>
);

type PadCapabilities = ReturnType<typeof getToasterPadCapabilities> | null;

// The closed FM hat caps the DSP decay at 60 ms (hihat.rs).
const CLOSED_FM_HIT_MAX = (0.06 - 0.01) / 0.79;

function getEffectiveTarget(target: SixteenLevelsTarget, capabilities: PadCapabilities): SixteenLevelsTarget {
    if ((target === 'tune' && !capabilities?.tune) || (target === 'decay' && !capabilities?.hit)) {
        return 'velocity';
    }
    return target;
}

function findDeviceInTracks(
    tracks: readonly Track[] | undefined,
    deviceId: string
): Track['devices'][number] | undefined {
    if (!tracks) {
        return undefined;
    }
    for (const track of tracks) {
        const device = track.devices.find((candidate) => candidate.id === deviceId);
        if (device) {
            return device;
        }
    }
    return undefined;
}

function SixteenLevelsTargetSelect({
    value,
    capabilities,
    onChange,
}: {
    value: SixteenLevelsTarget;
    capabilities: PadCapabilities;
    onChange: (target: SixteenLevelsTarget) => void;
}): ReactElement {
    return (
        <DawCompactSelect
            size="micro"
            value={value}
            onChange={(event) => onChange(event.target.value as SixteenLevelsTarget)}
            aria-label="16 Levels target"
        >
            <option value="tune" disabled={!capabilities?.tune}>
                Tune{!capabilities?.tune ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="velocity">Velocity</option>
            <option value="decay" disabled={!capabilities?.hit}>
                Decay{!capabilities?.hit ? ' (unavailable for this pad)' : ''}
            </option>
            <option value="filter">Filter</option>
        </DawCompactSelect>
    );
}

function SelectedPadIdentity({
    selectedPad,
    selectedPadIndex,
}: {
    selectedPad: PadState;
    selectedPadIndex: number;
}): ReactElement {
    return (
        <Row gap={3} className="toaster-window px-3 py-3">
            <Row
                justify="center"
                shrink={false}
                className="size-12 rounded-[16px] border"
                style={{
                    background: `linear-gradient(180deg, ${selectedPad.color}33, rgba(0,0,0,0.18))`,
                    borderColor: `${selectedPad.color}66`,
                    boxShadow: `0 0 18px ${selectedPad.color}22`,
                }}
            >
                <span className="text-[11px] font-semibold text-white/82">{selectedPadIndex + 1}</span>
            </Row>
            <div className="min-w-0">
                <div className="wrap-anywhere text-[12px] font-semibold text-foreground">{selectedPad.name}</div>
                <div className="wrap-anywhere text-[9px] uppercase tracking-wide text-muted-foreground/60">
                    {selectedPad.engineType.replaceAll('-', ' ')}
                </div>
            </div>
        </Row>
    );
}

function PadBrightnessKnob({
    deviceId,
    selectedPadIndex,
    selectedPad,
}: {
    deviceId: string;
    selectedPadIndex: number;
    selectedPad: PadState;
}): ReactElement {
    return (
        <Knob
            value={selectedPad.filterCutoff}
            onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'filterCutoff', value)}
            label="Bright"
            min={MIN_AUDIBLE_FREQ_HZ}
            max={MAX_AUDIBLE_FREQ_HZ}
            step={10}
            defaultValue={MAX_AUDIBLE_FREQ_HZ}
            readout={
                selectedPad.filterCutoff >= 1000
                    ? `${(selectedPad.filterCutoff / 1000).toFixed(1)}k`
                    : `${selectedPad.filterCutoff.toFixed(0)}`
            }
        />
    );
}

function SelectedPadControls({
    deviceId,
    selectedPadIndex,
    selectedPad,
    capabilities,
}: {
    deviceId: string;
    selectedPadIndex: number;
    selectedPad: PadState;
    capabilities: PadCapabilities;
}): ReactElement {
    const hitMax = capabilities?.closedFmHit ? CLOSED_FM_HIT_MAX : 1;
    let hitValue = selectedPad.decay;
    if (capabilities?.closedFmHit) {
        hitValue = Math.max(0, Math.min(1, selectedPad.decay / hitMax));
    }
    return (
        <SectionCard title="Selected pad">
            <SelectedPadIdentity selectedPad={selectedPad} selectedPadIndex={selectedPadIndex} />

            <Grid cols={3} gapX={2} gapY={3}>
                <Knob
                    value={hitValue}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'decay', value * hitMax)}
                    label="Hit"
                    gestureOwner={`${deviceId}:${selectedPadIndex}:${hitMax}`}
                    unavailable={!capabilities?.hit}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={capabilities?.closedFmHit ? 1 : 0.5}
                    readout={`${Math.round(hitValue * 100)}%`}
                />
                <Knob
                    value={selectedPad.tone}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'tone', value)}
                    label="Tone"
                    unavailable={!capabilities?.tone}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.5}
                    readout={`${Math.round(selectedPad.tone * 100)}%`}
                />
                <Knob
                    value={selectedPad.drive}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'drive', value)}
                    label="Crunch"
                    unavailable={!capabilities?.crunch}
                    min={0}
                    max={10}
                    step={0.1}
                    defaultValue={0}
                    readout={selectedPad.drive.toFixed(1)}
                />
                <Knob
                    value={selectedPad.volume}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'volume', value)}
                    label="Level"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.8}
                    readout={`${Math.round(selectedPad.volume * 100)}%`}
                />
                <Knob
                    value={selectedPad.pan}
                    onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'pan', value)}
                    label="Pan"
                    min={-1}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    readout={selectedPad.pan.toFixed(2)}
                />
                <PadBrightnessKnob deviceId={deviceId} selectedPadIndex={selectedPadIndex} selectedPad={selectedPad} />
            </Grid>
        </SectionCard>
    );
}

export const ToasterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    // §209.1 — Typed defaults instead of non-null assertion on live values.
    const instances = useStore(toasterStore, {});
    const pendingSelections = useStore(pendingPadSelectionStore, {});
    const state = getToasterViewState(instances, pendingSelections, deviceId);
    const trackState = useStore(trackStore, defaultTrackState);
    const grooveState = useStore(grooveTemplateStore, defaultGrooveTemplateState);
    const selectedTrackId = trackState?.selectedTrackId ?? null;
    const hasInstance = instances[deviceId] !== undefined;
    const projectDevice = findDeviceInTracks(trackState?.tracks, deviceId);
    const hasProjectDevice = projectDevice !== undefined;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        ensureToasterDeviceFromProject(deviceId);
    }, [deviceId, hasInstance, hasProjectDevice, projectDeviceState]);
    const [presetQuery, setPresetQuery] = useState('');
    const [section, setSection] = useState<'Kits' | 'Pad' | 'Pattern' | 'Mixer'>('Kits');
    const [eucHits, setEucHits] = useState(4);
    const [eucSteps, setEucSteps] = useState(16);
    const [grooveAmountPreview, setGrooveAmountPreview] = useState<GrooveAmountPreview | null>(null);
    const [grooveAssignmentFailure, setGrooveAssignmentFailure] = useState<GrooveAssignmentFailure | null>(null);
    const [morphFailure, setMorphFailure] = useState<string | null>(null);
    const [bakeNotice, setBakeNotice] = useState<string | null>(null);
    const [is16Levels, setIs16Levels] = useState(false);
    const [sixteenLevelsTarget, setSixteenLevelsTarget] = useState<SixteenLevelsTarget>('tune');
    const [isRepeatActive, setIsRepeatActive] = useState(false);
    const [repeatRate, setRepeatRate] = useState<NoteRepeatRate>('1/16');

    useEffect(() => {
        return () => {
            exit16Levels(deviceId);
            stopNoteRepeat(deviceId);
        };
    }, [deviceId]);

    const activePadIndex = state.selectedPadIndex;
    const selectedPad: PadState | undefined = state.kit.pads[activePadIndex] ?? state.kit.pads[0];
    const capabilities = selectedPad ? getToasterPadCapabilities(state.kit, selectedPad) : null;
    const effectiveTarget = getEffectiveTarget(sixteenLevelsTarget, capabilities);
    useEffect(() => {
        if (is16Levels) {
            enter16Levels(deviceId, activePadIndex, effectiveTarget);
        }
    }, [deviceId, is16Levels, activePadIndex, effectiveTarget]);

    useEffect(() => {
        if (!selectedTrackId || !state) {
            return;
        }

        const tracks = getAllTracks();
        const selectedTrack = tracks.find((track) => track.id === selectedTrackId);
        if (!selectedTrack?.parentId) {
            return;
        }

        const parentTrack = tracks.find((track) => track.id === selectedTrack.parentId);
        if (!parentTrack?.devices.some((device) => device.type === 'toaster')) {
            return;
        }

        const childTracks = tracks.filter((track) => track.parentId === parentTrack.id);
        const padIndex = childTracks.findIndex((track) => track.id === selectedTrackId);
        if (padIndex >= 0 && padIndex !== state.selectedPadIndex) {
            selectPad(deviceId, padIndex);
        }
    }, [selectedTrackId, state, deviceId]);

    const liveState = state;
    if (!liveState) {
        return <div className="h-full" />;
    }

    const { kit, selectedPadIndex, activeVoices, isPlaying, currentStep } = liveState;

    // A corrupt persisted kit can deserialize with zero pads. `kit.pads[0]!`
    // would silence that real runtime case at the type level and then throw on
    // every field access below (AGENTS soundness, Finding #32). Handle it
    // explicitly with a fallback instead of asserting the array is non-empty.
    if (!selectedPad) {
        return (
            <Row justify="center" className="toaster-faceplate h-full min-h-0 rounded-[26px] p-6 text-center">
                <Stack gap={2}>
                    <div className="text-[12px] font-semibold text-foreground">This kit has no pads</div>
                    <div className="text-[10px] text-muted-foreground">
                        Load a kit from the shelf to restore the pad bay.
                    </div>
                </Stack>
            </Row>
        );
    }

    const activePattern = kit.patterns.find((pattern) => pattern.id === kit.activePatternId);
    const morph = getValidMorphState(kit);
    let grooveStatus: ReturnType<typeof getToasterPatternGrooveStatus> = { status: 'unassigned' };
    if (activePattern) {
        grooveStatus = getToasterPatternGrooveStatus({
            deviceId,
            patternId: activePattern.id,
            stepsPerBar: activePattern.stepsPerBar,
            grooveState,
        });
    }
    const isGrooveAvailable = grooveStatus.status === 'unassigned' || grooveStatus.status === 'ready';
    const canAssignGroove =
        activePattern !== undefined &&
        grooveStatus.status !== 'invalid-consumer' &&
        grooveStatus.status !== 'state-unavailable';
    let assignedGrooveTemplateId = getStraightGrooveTemplateId();
    let assignedGrooveAmount = 1;
    if (grooveStatus.status === 'ready' || grooveStatus.status === 'unsupported') {
        assignedGrooveTemplateId = grooveStatus.templateId;
        assignedGrooveAmount = grooveStatus.amount;
    }
    let grooveStatusMessage = 'Straight timing is active; no groove is assigned.';
    if (grooveStatus.status === 'ready') {
        grooveStatusMessage = 'The assigned groove is compatible with this pattern.';
    } else if (grooveStatus.status === 'unsupported') {
        grooveStatusMessage = `${grooveStatus.templateName} is not supported by this pattern grid.`;
    } else if (grooveStatus.status === 'missing-template') {
        grooveStatusMessage = `Assigned groove ${grooveStatus.templateId} is missing.`;
    } else if (grooveStatus.status === 'invalid-consumer') {
        grooveStatusMessage = 'This pattern has an invalid groove identity.';
    } else if (grooveStatus.status === 'state-unavailable') {
        grooveStatusMessage = 'Groove state is unavailable.';
    }
    if (grooveAssignmentFailure && grooveAssignmentFailure.patternId === activePattern?.id) {
        grooveStatusMessage = grooveAssignmentFailure.message;
    }
    let displayedGrooveAmount = assignedGrooveAmount;
    if (grooveAmountPreview && grooveAmountPreview.patternId === activePattern?.id) {
        displayedGrooveAmount = grooveAmountPreview.value;
    }
    const presetSearch = presetQuery.trim().toLowerCase();
    const visiblePresets = TOASTER_PRESET_SUMMARIES.filter((preset) => {
        if (presetSearch.length === 0) {
            return true;
        }

        return `${preset.name} ${preset.description} ${preset.tags.join(' ')}`.toLowerCase().includes(presetSearch);
    });

    function handleToggle16Levels(): void {
        const next = !is16Levels;
        setIs16Levels(next);
        if (!next) {
            exit16Levels(deviceId);
        }
    }

    function handleToggleRepeat(): void {
        const next = !isRepeatActive;
        setIsRepeatActive(next);
        if (!next) {
            stopNoteRepeat(deviceId);
        }
    }

    function triggerPad(index: number): void {
        const bpm = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
        if (isRepeatActive) {
            if (is16Levels) {
                if (effectiveTarget === 'velocity') {
                    const velocity = Math.round(((index + 1) / TOASTER_PAD_COUNT) * 127);
                    startNoteRepeat(deviceId, selectedPadIndex, velocity, bpm, repeatRate);
                } else {
                    const fraction = (index + 1) / TOASTER_PAD_COUNT;
                    if (effectiveTarget === 'tune') {
                        setPadParamImmediate({
                            deviceId,
                            padIndex: selectedPadIndex,
                            key: 'tune',
                            value: -24 + fraction * 48,
                        });
                    } else if (effectiveTarget === 'decay') {
                        setPadParamImmediate({
                            deviceId,
                            padIndex: selectedPadIndex,
                            key: 'decay',
                            value: fraction,
                        });
                    } else if (effectiveTarget === 'filter') {
                        setPadParamImmediate({
                            deviceId,
                            padIndex: selectedPadIndex,
                            key: 'filterCutoff',
                            value: MIN_AUDIBLE_FREQ_HZ * (MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ) ** fraction,
                        });
                    }
                    startNoteRepeat(deviceId, selectedPadIndex, 127, bpm, repeatRate);
                }
            } else {
                startNoteRepeat(deviceId, index, 100, bpm, repeatRate);
            }
        } else if (is16Levels) {
            trigger16Level(index, deviceId);
        } else {
            triggerToasterPad(deviceId, index, 100);
        }
    }

    function releasePad(_index: number): void {
        if (isRepeatActive) {
            stopNoteRepeat(deviceId);
        }
    }

    function handleSelectPattern(patternId: string): void {
        void selectMorphSourcePattern(deviceId, patternId).then((committed) => {
            setMorphFailure(committed ? null : 'Could not select the pattern.');
        });
    }

    function handlePadParam(padIndex: number, key: string, value: number): void {
        // Every pad control routes the same way. Solo used to be diverted into a
        // store-only write here because `Pad::set_param` had no `soloed` arm to
        // send it to; it has one now, and `ToasterEngine::note_on` resolves solo
        // across the pad set, so solo reaches the engine exactly like mute,
        // volume and pan. `setToasterPadParam` still writes the store — via
        // `toPadStoreUpdate`, which is what turns the numeric wire value back
        // into the boolean the persisted kit chunk requires.
        setToasterPadParam(deviceId, padIndex, key as keyof PadState, value);
    }

    function handleLoadPreset(presetId: string): void {
        void selectToasterFactoryKit(deviceId, presetId);
    }

    function handleAssignGroove(templateId: string, amount: number): void {
        if (!activePattern || !canAssignGroove) {
            return;
        }
        const patternId = activePattern.id;
        setGrooveAssignmentFailure(null);
        void assignToasterPatternGroove({ deviceId, patternId, templateId, amount }).catch(() => {
            setGrooveAssignmentFailure({
                patternId,
                message: 'Could not assign the groove. The previous assignment is still active.',
            });
        });
    }

    function previewGrooveAmount(value: number): void {
        if (!activePattern || !canAssignGroove) {
            return;
        }
        setGrooveAmountPreview({ patternId: activePattern.id, value });
    }

    function commitGrooveAmount(): void {
        if (!activePattern || grooveAmountPreview?.patternId !== activePattern.id) {
            return;
        }
        const amount = grooveAmountPreview.value;
        setGrooveAmountPreview(null);
        handleAssignGroove(assignedGrooveTemplateId, amount);
    }

    return (
        <div
            className="toaster-faceplate @container min-h-full min-w-0 rounded-[26px] p-3"
            role="region"
            aria-label="Toaster controls"
        >
            <Stack gap={3}>
                <div
                    data-testid="toaster-performance-row"
                    className="grid gap-3 @[42rem]:grid-cols-[minmax(19rem,26rem)_minmax(0,1fr)]"
                >
                    <SectionCard title="Pad bay">
                        <Row justify="between" wrap gap={2}>
                            <Row align="center" gap={1.5}>
                                <DawPluginToggle
                                    pressed={is16Levels}
                                    tone="peach"
                                    size="xs"
                                    onClick={handleToggle16Levels}
                                    aria-label="16 Levels mode"
                                >
                                    16 Levels
                                </DawPluginToggle>
                                {is16Levels ? (
                                    <SixteenLevelsTargetSelect
                                        value={effectiveTarget}
                                        capabilities={capabilities}
                                        onChange={setSixteenLevelsTarget}
                                    />
                                ) : null}
                            </Row>
                            <Row align="center" gap={1.5}>
                                <DawPluginToggle
                                    pressed={isRepeatActive}
                                    tone="amber"
                                    size="xs"
                                    onClick={handleToggleRepeat}
                                    aria-label="Note repeat mode"
                                >
                                    Repeat
                                </DawPluginToggle>
                                {isRepeatActive ? (
                                    <DawCompactSelect
                                        size="micro"
                                        value={repeatRate}
                                        onChange={(event) => setRepeatRate(event.target.value as NoteRepeatRate)}
                                        aria-label="Note repeat rate"
                                    >
                                        <option value="1/4">1/4</option>
                                        <option value="1/8">1/8</option>
                                        <option value="1/16">1/16</option>
                                        <option value="1/32">1/32</option>
                                        <option value="1/4t">1/4T</option>
                                        <option value="1/8t">1/8T</option>
                                        <option value="1/16t">1/16T</option>
                                        <option value="1/32t">1/32T</option>
                                    </DawCompactSelect>
                                ) : null}
                            </Row>
                        </Row>
                        <PadGrid
                            pads={kit.pads}
                            selectedIndex={selectedPadIndex}
                            onSelectPad={(index) => selectPad(deviceId, index)}
                            onTriggerPad={triggerPad}
                            sixteenLevelsTarget={is16Levels ? effectiveTarget : null}
                            targetPadName={selectedPad?.name}
                            onReleasePad={releasePad}
                        />
                    </SectionCard>
                    <Stack gap={3} className="toaster-window min-w-0 p-3">
                        <SectionCard title="Transport" detail="Keep the rhythm tools tight and ready.">
                            <Row wrap gap={2}>
                                <DawPluginChip
                                    active={isPlaying}
                                    disabled={!isGrooveAvailable}
                                    tone="peach"
                                    size="sm"
                                    onClick={() => {
                                        if (isPlaying) {
                                            stopSequencer(deviceId);
                                            return;
                                        }

                                        startSequencer(deviceId, transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM);
                                    }}
                                >
                                    {isPlaying ? <Square className="size-3.5" /> : <Play className="size-3.5" />}
                                    {isPlaying ? 'Stop' : 'Play'}
                                </DawPluginChip>
                                <DawPluginChip
                                    type="button"
                                    disabled={!isGrooveAvailable}
                                    tone="peach"
                                    size="sm"
                                    onClick={() => {
                                        setBakeNotice(null);
                                        void exportPatternToTimeline(deviceId).then((result) => {
                                            if (!result.ok) {
                                                setBakeNotice(result.message);
                                                return;
                                            }
                                            setBakeNotice(result.warning ?? null);
                                        });
                                    }}
                                >
                                    <Send className="size-3.5" />
                                    To timeline
                                </DawPluginChip>
                            </Row>
                            <Row align="center" wrap gap={1} role="group" aria-label="Active pattern">
                                <span className="text-[10px] text-muted-foreground">Pattern</span>
                                {kit.patterns.length > 1 ? (
                                    kit.patterns.map((pattern) => (
                                        <DawPluginChip
                                            key={pattern.id}
                                            active={pattern.id === kit.activePatternId}
                                            tone="peach"
                                            size="sm"
                                            aria-pressed={pattern.id === kit.activePatternId}
                                            onClick={() => handleSelectPattern(pattern.id)}
                                        >
                                            {pattern.name}
                                        </DawPluginChip>
                                    ))
                                ) : (
                                    <span className="text-[10px] text-foreground">{activePattern?.name ?? 'A1'}</span>
                                )}
                            </Row>
                            <DawInlineHint>
                                Play sounds the pattern live only. To timeline writes it to the arrangement for export
                                and native playback.
                            </DawInlineHint>
                            {bakeNotice ? (
                                <div role="alert" className="text-[9px] text-destructive">
                                    {bakeNotice}
                                </div>
                            ) : null}
                            <div role="status" className="text-[9px] leading-4 text-muted-foreground">
                                {grooveStatusMessage}
                            </div>
                            <DawPluginLed tone="peach" className="flex items-center gap-1">
                                <Cpu className="size-3" />
                                {activeVoices} voices
                            </DawPluginLed>
                        </SectionCard>
                        <SectionCard
                            title="Macros"
                            detail="Master motion and room stay within reach."
                            className="@[42rem]:flex-1"
                        >
                            <Grid cols={3} gapX={2} gapY={3} className="@[42rem]:flex-1">
                                <Knob
                                    value={kit.swing}
                                    onChange={(value) => setToasterKitParam(deviceId, 'swing', value)}
                                    label="Swing"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0}
                                    readout={`${Math.round(kit.swing * 100)}%`}
                                />
                                <MasterKnob deviceId={deviceId} value={kit.masterGain} />
                                <Knob
                                    value={kit.reverbMix}
                                    onChange={(value) => setToasterKitParam(deviceId, 'reverbMix', value)}
                                    label="Space"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0.15}
                                    readout={`${Math.round(kit.reverbMix * 100)}%`}
                                />
                                <Knob
                                    value={kit.delayMix}
                                    onChange={(value) => setToasterKitParam(deviceId, 'delayMix', value)}
                                    label="Spray"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0}
                                    readout={`${Math.round(kit.delayMix * 100)}%`}
                                />
                                <Knob
                                    value={kit.lofiBits}
                                    onChange={(value) => setToasterKitParam(deviceId, 'lofiBits', value)}
                                    label="Bits"
                                    min={4}
                                    max={16}
                                    step={1}
                                    defaultValue={16}
                                    readout={`${kit.lofiBits.toFixed(0)} bit`}
                                />
                                <Knob
                                    value={kit.lofiMix}
                                    onChange={(value) => setToasterKitParam(deviceId, 'lofiMix', value)}
                                    label="Dust"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0}
                                    readout={`${Math.round(kit.lofiMix * 100)}%`}
                                />
                            </Grid>
                        </SectionCard>
                    </Stack>
                </div>
                <Stack data-testid="toaster-task-pane" gap={3} className="min-w-0">
                    <div className="text-[12px] font-semibold text-foreground">{kit.name}</div>
                    <Row gap={1} wrap role="group" aria-label="Toaster sections">
                        {(['Kits', 'Pad', 'Pattern', 'Mixer'] as const).map((name) => (
                            <DawPluginChip
                                key={name}
                                type="button"
                                size="sm"
                                tone="peach"
                                active={section === name}
                                aria-pressed={section === name}
                                onClick={() => setSection(name)}
                            >
                                {name}
                            </DawPluginChip>
                        ))}
                    </Row>
                    {section === 'Kits' ? (
                        <SectionCard title="Kit shelf" detail="Find and load a kit.">
                            <Row as="label" gap={2} className="toaster-window px-3 py-2">
                                <input
                                    value={presetQuery}
                                    onChange={(event) => setPresetQuery(event.target.value)}
                                    placeholder="Find a loaf"
                                    className="min-w-0 flex-1 bg-transparent text-[11px] text-foreground outline-none placeholder:text-muted-foreground/45"
                                    aria-label="Search Toaster kits"
                                />
                            </Row>
                            <Stack gap={2} className="p-0.5" role="region" aria-label="Kit results">
                                {visiblePresets.map((preset) => {
                                    const active = preset.name === kit.name;
                                    return (
                                        <Button
                                            variant="bare"
                                            size="bare"
                                            key={preset.id}
                                            type="button"
                                            aria-pressed={active}
                                            aria-label={`Load kit ${preset.name}`}
                                            className={`toaster-window flex flex-col items-start gap-1 px-3 py-2 text-left whitespace-normal wrap-anywhere transition-all ${
                                                active
                                                    ? 'border-white/18 bg-white/[0.03]'
                                                    : 'hover:border-white/12 hover:bg-white/[0.02]'
                                            }`}
                                            onClick={() => handleLoadPreset(preset.id)}
                                        >
                                            <Row justify="between" align="baseline" wrap gap={2} className="w-full">
                                                <span className="text-[11px] font-medium text-foreground">
                                                    {preset.name}
                                                </span>
                                                <span className="text-[8px] uppercase tracking-wide text-muted-foreground/60">
                                                    {preset.tags[1] ?? 'kit'}
                                                </span>
                                            </Row>
                                            <span className="text-[9px] leading-4 text-muted-foreground">
                                                {preset.description}
                                            </span>
                                        </Button>
                                    );
                                })}
                            </Stack>
                        </SectionCard>
                    ) : null}
                    {section === 'Pad' ? (
                        <SelectedPadControls
                            deviceId={deviceId}
                            selectedPadIndex={selectedPadIndex}
                            selectedPad={selectedPad}
                            capabilities={capabilities}
                        />
                    ) : null}
                    {section === 'Pattern' ? (
                        <Stack gap={3} className="min-w-0">
                            <Stack as="section" gap={3} className="min-w-0">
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
                                            value={`${currentStep + 1}`}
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
                                            value={`${activeVoices}`}
                                            detail="Live hits"
                                        />
                                    </Row>
                                </Row>

                                <SectionCard
                                    title="Pattern morph"
                                    detail="The selected pattern is A; choose a different B target."
                                >
                                    <Row align="center" wrap gap={2}>
                                        <DawPluginChip
                                            type="button"
                                            tone="peach"
                                            size="sm"
                                            onClick={() => {
                                                void copyMorphTargetPattern(deviceId).then((committed) => {
                                                    setMorphFailure(committed ? null : 'Could not create the B copy.');
                                                });
                                            }}
                                        >
                                            Copy selected pattern as B
                                        </DawPluginChip>
                                        <label
                                            className="text-[10px] text-muted-foreground"
                                            htmlFor={`toaster-morph-target-${deviceId}`}
                                        >
                                            B target
                                        </label>
                                        <DawCompactSelect
                                            id={`toaster-morph-target-${deviceId}`}
                                            aria-label="Morph B target"
                                            value={morph.targetPatternId ?? ''}
                                            onChange={(event) => {
                                                void setMorphTarget(deviceId, event.target.value || null).then(
                                                    (committed) => {
                                                        setMorphFailure(
                                                            committed ? null : 'Could not select the B target.'
                                                        );
                                                    }
                                                );
                                            }}
                                        >
                                            <option value="">Choose a pattern</option>
                                            {kit.patterns.map((pattern) => (
                                                <option
                                                    key={pattern.id}
                                                    value={pattern.id}
                                                    disabled={pattern.id === kit.activePatternId}
                                                >
                                                    {pattern.name}
                                                    {pattern.id === kit.activePatternId
                                                        ? ' (selected for editing)'
                                                        : ''}
                                                </option>
                                            ))}
                                        </DawCompactSelect>
                                        <DawPluginChip
                                            type="button"
                                            active={morph.enabled}
                                            disabled={
                                                !morph.targetPatternId || morph.targetPatternId === kit.activePatternId
                                            }
                                            aria-pressed={morph.enabled}
                                            tone="peach"
                                            size="sm"
                                            onClick={() => {
                                                void toggleMorph(deviceId).then((committed) => {
                                                    setMorphFailure(
                                                        committed ? null : 'Could not change morph playback.'
                                                    );
                                                });
                                            }}
                                        >
                                            {morph.enabled ? 'Morph on' : 'Morph off'}
                                        </DawPluginChip>
                                    </Row>
                                    <label
                                        className="text-[10px] text-muted-foreground"
                                        htmlFor={`toaster-morph-position-${deviceId}`}
                                    >
                                        Position {Math.round(morph.position * 100)}%
                                    </label>
                                    <Input
                                        id={`toaster-morph-position-${deviceId}`}
                                        type="range"
                                        min={0}
                                        max={1}
                                        step={0.01}
                                        value={morph.position}
                                        disabled={
                                            !morph.targetPatternId || morph.targetPatternId === kit.activePatternId
                                        }
                                        onChange={(event) => {
                                            void setMorphPosition(deviceId, Number(event.target.value)).then(
                                                (committed) => {
                                                    setMorphFailure(
                                                        committed ? null : 'Could not change morph position.'
                                                    );
                                                }
                                            );
                                        }}
                                    />
                                    <DawInlineHint>
                                        To edit B, select it in the Pattern menu. Morph turns off while B is selected;
                                        select A again and turn morph back on to hear A → B.
                                    </DawInlineHint>
                                    {morphFailure ? (
                                        <div role="alert" className="text-[10px] text-destructive">
                                            {morphFailure}
                                        </div>
                                    ) : null}
                                </SectionCard>

                                <div
                                    className="toaster-window min-h-0 shrink-0 overflow-x-auto p-3"
                                    role="region"
                                    aria-label="Pattern steps"
                                >
                                    {activePattern ? (
                                        <StepSequencer
                                            pattern={activePattern}
                                            pads={kit.pads}
                                            modalVoicing={kit.modalVoicing}
                                            currentStep={currentStep}
                                            isPlaying={isPlaying}
                                            onToggleStep={(trackId, stepIndex) =>
                                                toggleStep(deviceId, trackId, stepIndex)
                                            }
                                            onSetVelocity={(trackId, stepIndex, vel) =>
                                                setStepVelocity(deviceId, trackId, stepIndex, vel)
                                            }
                                            onSetSoundLock={(trackId, stepIndex, engine) =>
                                                setSoundLock(deviceId, trackId, stepIndex, engine)
                                            }
                                            onSetRetrigger={(trackId, stepIndex, count) =>
                                                setStepRetrigger(deviceId, trackId, stepIndex, count)
                                            }
                                            onSetCondition={(trackId, stepIndex, condition) =>
                                                setStepCondition(deviceId, trackId, stepIndex, condition)
                                            }
                                            onSetProbability={(trackId, stepIndex, prob) =>
                                                setStepProbability(deviceId, trackId, stepIndex, prob)
                                            }
                                            onSetMicroTiming={(trackId, stepIndex, mt) =>
                                                setStepMicroTiming(deviceId, trackId, stepIndex, mt)
                                            }
                                        />
                                    ) : null}
                                </div>
                            </Stack>
                            <SectionCard
                                title="Fill tools"
                                detail="Euclid stays playful instead of turning into a spreadsheet."
                            >
                                <Row wrap gap={2}>
                                    <Input
                                        type="number"
                                        value={eucHits}
                                        onChange={(event) =>
                                            setEucHits(Math.max(0, Math.min(32, Number(event.target.value))))
                                        }
                                        className="toaster-window h-9 w-14 px-2 text-center text-[11px] text-foreground outline-none"
                                    />
                                    <span className="text-[10px] text-muted-foreground">of</span>
                                    <Input
                                        type="number"
                                        value={eucSteps}
                                        onChange={(event) =>
                                            setEucSteps(Math.max(1, Math.min(64, Number(event.target.value))))
                                        }
                                        className="toaster-window h-9 w-14 px-2 text-center text-[11px] text-foreground outline-none"
                                    />
                                    <DawPluginChip
                                        tone="peach"
                                        size="sm"
                                        className="border-[var(--color-accent-peach)]/60 bg-[var(--color-accent-peach)]/12 text-[var(--color-accent-peach)]"
                                        onClick={() =>
                                            applyEuclideanToTrack(deviceId, selectedPadIndex, eucHits, eucSteps, 0)
                                        }
                                    >
                                        Toast
                                    </DawPluginChip>
                                </Row>
                            </SectionCard>
                            <SectionCard title="Groove" detail="Assign timing to the active pattern.">
                                <Stack
                                    as="label"
                                    gap={1}
                                    className="text-[9px] uppercase tracking-[0.16em] text-muted-foreground"
                                >
                                    Template
                                    <DawCompactSelect
                                        aria-label="Pattern groove template"
                                        value={assignedGrooveTemplateId}
                                        disabled={!canAssignGroove}
                                        onChange={(event) => {
                                            setGrooveAmountPreview(null);
                                            handleAssignGroove(event.target.value, assignedGrooveAmount);
                                        }}
                                        className="toaster-window h-8 px-2 text-[10px] normal-case tracking-normal text-foreground outline-none"
                                    >
                                        {grooveState.templates.map((template) => (
                                            <option key={template.id} value={template.id}>
                                                {template.name}
                                            </option>
                                        ))}
                                    </DawCompactSelect>
                                </Stack>
                                <Stack
                                    as="label"
                                    gap={1}
                                    className="text-[9px] uppercase tracking-[0.16em] text-muted-foreground"
                                >
                                    Amount {Math.round(displayedGrooveAmount * 100)}%
                                    <input
                                        aria-label="Pattern groove amount"
                                        type="range"
                                        min={0}
                                        max={1}
                                        step={0.01}
                                        value={displayedGrooveAmount}
                                        disabled={!canAssignGroove}
                                        onChange={(event) => previewGrooveAmount(Number(event.target.value))}
                                        onPointerUp={commitGrooveAmount}
                                        onPointerCancel={() => setGrooveAmountPreview(null)}
                                        onKeyUp={commitGrooveAmount}
                                        onBlur={commitGrooveAmount}
                                        className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-white/10 accent-[var(--color-accent-peach)]"
                                    />
                                </Stack>
                            </SectionCard>
                        </Stack>
                    ) : null}
                    {section === 'Mixer' ? (
                        <SectionCard title="Pad mixer" detail="Per-pad level, pan, mute, and solo.">
                            <PadMixer pads={kit.pads} onPadParam={handlePadParam} />
                        </SectionCard>
                    ) : null}
                </Stack>
            </Stack>
        </div>
    );
};
