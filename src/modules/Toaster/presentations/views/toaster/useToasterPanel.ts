import { useEffect, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore, type GrooveTemplateState } from '#/modules/MIDI/stores';
import { getStraightGrooveTemplateId } from '#/modules/MIDI/useCases';
import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type SixteenLevelsTarget } from '../../../models/SixteenLevelsTarget';
import { TOASTER_PAD_COUNT, getValidMorphState, type PadState, type Pattern } from '../../../models/ToasterKit';
import {
    getToasterViewState,
    pendingPadSelectionStore,
    selectPad,
    toasterStore,
    type ToasterState,
} from '../../../stores/toasterStore';
import { assignToasterPatternGroove } from '../../../useCases/assignToasterPatternGroove';
import { copyMorphTargetPattern } from '../../../useCases/copyMorphTargetPattern';
import { enter16Levels } from '../../../useCases/enter16Levels';
import { exit16Levels } from '../../../useCases/exit16Levels';
import { exportPatternToTimeline } from '../../../useCases/exportPatternToTimeline';
import { getToasterPadCapabilities } from '../../../useCases/getToasterPadCapabilities';
import {
    getToasterPatternGrooveStatus,
    type ToasterPatternGrooveStatus,
} from '../../../useCases/getToasterPatternGrooveStatus';
import { getToasterPresetSummaries } from '../../../useCases/getToasterPresetSummaries';
import { type NoteRepeatRate } from '../../../useCases/noteRepeat';
import { selectToasterFactoryKit } from '../../../useCases/selectToasterFactoryKit';
import { selectMorphSourcePattern } from '../../../useCases/setMorphPosition/selectMorphSourcePattern';
import { setMorphPosition } from '../../../useCases/setMorphPosition/setMorphPosition';
import { setMorphTarget } from '../../../useCases/setMorphPosition/setMorphTarget';
import { toggleMorph } from '../../../useCases/setMorphPosition/toggleMorph';
import { setPadParamImmediate } from '../../../useCases/setPadParamImmediate';
import { startNoteRepeat } from '../../../useCases/startNoteRepeat';
import { startSequencer } from '../../../useCases/startSequencer';
import { stopNoteRepeat } from '../../../useCases/stopNoteRepeat';
import { stopSequencer } from '../../../useCases/stopSequencer';
import { setToasterPadParam } from '../../../useCases/toasterParamBridge/setToasterPadParam';
import { trigger16Level } from '../../../useCases/trigger16Level';
import { triggerToasterPad } from '../../../useCases/triggerPad';
import { useEnsureToasterDeviceFromProject } from '../../hooks/useEnsureToasterDeviceFromProject';

import { getGrooveMessage } from './grooveMessage';
import { getEffectiveTarget, type PadCapabilities } from './panelControls';

export type ToasterView = 'Pattern' | 'Mixer';

type GrooveAmountPreview = { patternId: string; value: number };

type GrooveAssignmentFailure = { patternId: string; message: string };

type GrooveViewInput = {
    deviceId: string;
    activePattern: Pattern | undefined;
    grooveState: GrooveTemplateState;
    grooveAssignmentFailure: GrooveAssignmentFailure | null;
    grooveAmountPreview: GrooveAmountPreview | null;
};

/** What the panel redraws from. The playhead is read through `useToasterPlayhead`. */
type ToasterPanelState = Omit<ToasterState, 'currentStep'>;

type ToasterSessionView = {
    deviceId: string;
    is16Levels: boolean;
    activePadIndex: number;
    effectiveTarget: SixteenLevelsTarget;
    selectedTrackId: string | null;
    state: ToasterPanelState;
};

const TOASTER_PRESET_SUMMARIES = getToasterPresetSummaries();

function isSameApartFromPlayhead(previous: ToasterPanelState, next: ToasterPanelState): boolean {
    const nextFields = new Map(Object.entries(next));
    return Object.entries(previous).every(
        ([field, value]) => field === 'currentStep' || Object.is(value, nextFields.get(field))
    );
}

function useToasterStores(deviceId: string) {
    const pendingSelections = useStore(pendingPadSelectionStore, {});
    const state = useStoreSelector(
        toasterStore,
        (instances): ToasterPanelState => getToasterViewState(instances ?? {}, pendingSelections, deviceId),
        isSameApartFromPlayhead
    );
    const hasInstance = useStoreSelector(toasterStore, (instances) => instances?.[deviceId] !== undefined);
    const trackState = useStore(trackStore, defaultTrackState);
    const grooveState = useStore(grooveTemplateStore, defaultGrooveTemplateState);
    const selectedTrackId = trackState.selectedTrackId;
    useEnsureToasterDeviceFromProject(deviceId, hasInstance, trackState);
    return { state, grooveState, selectedTrackId };
}

function useToasterUiState() {
    const [presetQuery, setPresetQuery] = useState('');
    const [view, setView] = useState<ToasterView>('Pattern');
    const [isKitsOpen, setIsKitsOpen] = useState(false);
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
    return {
        presetQuery,
        setPresetQuery,
        view,
        setView,
        isKitsOpen,
        setIsKitsOpen,
        eucHits,
        setEucHits,
        eucSteps,
        setEucSteps,
        grooveAmountPreview,
        setGrooveAmountPreview,
        grooveAssignmentFailure,
        setGrooveAssignmentFailure,
        morphFailure,
        setMorphFailure,
        bakeNotice,
        setBakeNotice,
        is16Levels,
        setIs16Levels,
        sixteenLevelsTarget,
        setSixteenLevelsTarget,
        isRepeatActive,
        setIsRepeatActive,
        repeatRate,
        setRepeatRate,
    };
}

function selectVisiblePad(state: ToasterPanelState): PadState | undefined {
    return state.kit.pads[state.selectedPadIndex] ?? state.kit.pads[0];
}

function deriveGrooveStatus(
    deviceId: string,
    activePattern: Pattern | undefined,
    grooveState: GrooveTemplateState
): ToasterPatternGrooveStatus {
    if (!activePattern) {
        return { status: 'unassigned' };
    }
    return getToasterPatternGrooveStatus({
        deviceId,
        patternId: activePattern.id,
        stepsPerBar: activePattern.stepsPerBar,
        grooveState,
    });
}

function getAssignedGroove(status: ToasterPatternGrooveStatus): { templateId: string; amount: number } {
    if (status.status === 'ready' || status.status === 'unsupported') {
        return { templateId: status.templateId, amount: status.amount };
    }
    return { templateId: getStraightGrooveTemplateId(), amount: 1 };
}

function deriveGrooveView(input: GrooveViewInput) {
    const grooveStatus = deriveGrooveStatus(input.deviceId, input.activePattern, input.grooveState);
    const assigned = getAssignedGroove(grooveStatus);
    const isGrooveAvailable = grooveStatus.status === 'unassigned' || grooveStatus.status === 'ready';
    const canAssignGroove =
        input.activePattern !== undefined &&
        grooveStatus.status !== 'invalid-consumer' &&
        grooveStatus.status !== 'state-unavailable';
    const message = getGrooveMessage(grooveStatus, input.grooveAssignmentFailure, input.activePattern?.id);
    let displayedGrooveAmount = assigned.amount;
    if (input.grooveAmountPreview && input.grooveAmountPreview.patternId === input.activePattern?.id) {
        displayedGrooveAmount = input.grooveAmountPreview.value;
    }
    return {
        grooveStatus,
        isGrooveAvailable,
        canAssignGroove,
        assignedGrooveTemplateId: assigned.templateId,
        assignedGrooveAmount: assigned.amount,
        ...message,
        displayedGrooveAmount,
    };
}

function filterToasterPresets(presetQuery: string) {
    const presetSearch = presetQuery.trim().toLowerCase();
    if (presetSearch.length === 0) {
        return TOASTER_PRESET_SUMMARIES;
    }
    return TOASTER_PRESET_SUMMARIES.filter((preset) =>
        `${preset.name} ${preset.description} ${preset.tags.join(' ')}`.toLowerCase().includes(presetSearch)
    );
}

function useToasterSessionEffects(view: ToasterSessionView): void {
    const { deviceId, is16Levels, activePadIndex, effectiveTarget, selectedTrackId, state } = view;
    useEffect(() => {
        return () => {
            exit16Levels(deviceId);
            stopNoteRepeat(deviceId);
        };
    }, [deviceId]);
    useEffect(() => {
        if (is16Levels) {
            enter16Levels(deviceId, activePadIndex, effectiveTarget);
        }
    }, [deviceId, is16Levels, activePadIndex, effectiveTarget]);
    useEffect(() => {
        if (!selectedTrackId) {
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
        // `state` is replaced when any field but the playhead changes, so choosing
        // another pad reruns this and snaps back to the selected track's pad.
    }, [selectedTrackId, state, deviceId]);
}

type ToasterUiState = ReturnType<typeof useToasterUiState>;

type ToasterActionContext = {
    deviceId: string;
    ui: ToasterUiState;
    selectedPadIndex: number;
    effectiveTarget: SixteenLevelsTarget;
    activePattern: Pattern | undefined;
    canAssignGroove: boolean;
    assignedGrooveTemplateId: string;
    assignedGrooveAmount: number;
    isPlaying: boolean;
    kitName: string;
};

function toggle16Levels(context: ToasterActionContext): void {
    const next = !context.ui.is16Levels;
    context.ui.setIs16Levels(next);
    if (!next) {
        exit16Levels(context.deviceId);
    }
}

function toggleRepeat(context: ToasterActionContext): void {
    const next = !context.ui.isRepeatActive;
    context.ui.setIsRepeatActive(next);
    if (!next) {
        stopNoteRepeat(context.deviceId);
    }
}

function applySixteenLevelsParameter(context: ToasterActionContext, fraction: number): void {
    if (context.effectiveTarget === 'tune') {
        setPadParamImmediate({
            deviceId: context.deviceId,
            padIndex: context.selectedPadIndex,
            key: 'tune',
            value: -24 + fraction * 48,
        });
        return;
    }
    if (context.effectiveTarget === 'decay') {
        setPadParamImmediate({
            deviceId: context.deviceId,
            padIndex: context.selectedPadIndex,
            key: 'decay',
            value: fraction,
        });
        return;
    }
    if (context.effectiveTarget === 'filter') {
        setPadParamImmediate({
            deviceId: context.deviceId,
            padIndex: context.selectedPadIndex,
            key: 'filterCutoff',
            value: MIN_AUDIBLE_FREQ_HZ * (MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ) ** fraction,
        });
    }
}

function triggerRepeatingPad(context: ToasterActionContext, index: number, bpm: number): void {
    if (!context.ui.is16Levels) {
        startNoteRepeat(context.deviceId, index, 100, bpm, context.ui.repeatRate);
        return;
    }
    const fraction = (index + 1) / TOASTER_PAD_COUNT;
    if (context.effectiveTarget === 'velocity') {
        const velocity = Math.round(fraction * 127);
        startNoteRepeat(context.deviceId, context.selectedPadIndex, velocity, bpm, context.ui.repeatRate);
        return;
    }
    applySixteenLevelsParameter(context, fraction);
    startNoteRepeat(context.deviceId, context.selectedPadIndex, 127, bpm, context.ui.repeatRate);
}

function triggerPad(context: ToasterActionContext, index: number): void {
    const bpm = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
    if (context.ui.isRepeatActive) {
        triggerRepeatingPad(context, index, bpm);
        return;
    }
    if (context.ui.is16Levels) {
        trigger16Level(index, context.deviceId);
        return;
    }
    triggerToasterPad(context.deviceId, index, 100);
}

function releasePad(context: ToasterActionContext): void {
    if (context.ui.isRepeatActive) {
        stopNoteRepeat(context.deviceId);
    }
}

async function selectPattern(context: ToasterActionContext, patternId: string): Promise<void> {
    const wasChosen = patternId === context.activePattern?.id;
    const committed = await selectMorphSourcePattern(context.deviceId, patternId);

    // Chosen when picked and still chosen: refusing that as no change is not a failure to report. A pick that
    // follows one still being saved is chosen when picked, but not once the earlier one has landed.
    const chosenId = toasterStore.value?.[context.deviceId]?.kit.activePatternId;
    if (!committed && wasChosen && chosenId === patternId) {
        return;
    }
    context.ui.setMorphFailure(committed ? null : 'Could not select the pattern.');
}

function loadPreset(context: ToasterActionContext, presetId: string): void {
    void selectToasterFactoryKit(context.deviceId, presetId);
}

/** Steps through the factory kits, wrapping at both ends; a kit that is none of them starts from an end. */
function stepKit(context: ToasterActionContext, offset: 1 | -1): void {
    const current = TOASTER_PRESET_SUMMARIES.findIndex((preset) => preset.name === context.kitName);
    let next = current + offset;
    if (current < 0) {
        next = offset > 0 ? 0 : -1;
    }
    const preset = TOASTER_PRESET_SUMMARIES.at(next % TOASTER_PRESET_SUMMARIES.length);
    if (preset) {
        loadPreset(context, preset.id);
    }
}

function showView(context: ToasterActionContext, view: ToasterView): void {
    context.ui.setView(view);
    context.ui.setIsKitsOpen(false);
}

function selectPadIndex(context: ToasterActionContext, index: number): void {
    selectPad(context.deviceId, index);
}

function changePadParam(context: ToasterActionContext, padIndex: number, key: string, value: number): void {
    setToasterPadParam(context.deviceId, padIndex, key as keyof PadState, value);
}

async function assignGroove(context: ToasterActionContext, templateId: string, amount: number): Promise<void> {
    if (!context.activePattern || !context.canAssignGroove) {
        return;
    }
    const patternId = context.activePattern.id;
    context.ui.setGrooveAssignmentFailure(null);
    try {
        await assignToasterPatternGroove({ deviceId: context.deviceId, patternId, templateId, amount });
    } catch {
        context.ui.setGrooveAssignmentFailure({
            patternId,
            message: 'Could not assign the groove. The previous assignment is still active.',
        });
    }
}

function selectGrooveTemplate(context: ToasterActionContext, templateId: string): void {
    context.ui.setGrooveAmountPreview(null);
    void assignGroove(context, templateId, context.assignedGrooveAmount);
}

function previewGrooveAmount(context: ToasterActionContext, value: number): void {
    if (!context.activePattern || !context.canAssignGroove) {
        return;
    }
    context.ui.setGrooveAmountPreview({ patternId: context.activePattern.id, value });
}

async function commitGrooveAmount(context: ToasterActionContext): Promise<void> {
    const preview = context.ui.grooveAmountPreview;
    if (!context.activePattern || preview?.patternId !== context.activePattern.id) {
        return;
    }
    context.ui.setGrooveAmountPreview(null);
    // An amount that came back to where it began leaves the assignment, and the undo history, alone.
    if (Math.round(preview.value * 100) === Math.round(context.assignedGrooveAmount * 100)) {
        return;
    }
    await assignGroove(context, context.assignedGrooveTemplateId, preview.value);
}

async function enterGrooveAmount(context: ToasterActionContext, amount: number): Promise<void> {
    context.ui.setGrooveAmountPreview(null);
    await assignGroove(context, context.assignedGrooveTemplateId, amount);
}

function cancelGroovePreview(context: ToasterActionContext): void {
    context.ui.setGrooveAmountPreview(null);
}

async function copyMorphTarget(context: ToasterActionContext): Promise<void> {
    const committed = await copyMorphTargetPattern(context.deviceId);
    context.ui.setMorphFailure(committed ? null : 'Could not create the B copy.');
}

async function selectMorphTarget(context: ToasterActionContext, targetPatternId: string | null): Promise<void> {
    const committed = await setMorphTarget(context.deviceId, targetPatternId);
    context.ui.setMorphFailure(committed ? null : 'Could not select the B target.');
}

async function changeMorphPosition(context: ToasterActionContext, position: number): Promise<void> {
    const committed = await setMorphPosition(context.deviceId, position);
    // Writes queue, so a position can be asked for again before it lands; that second write is refused as no change.
    const kit = toasterStore.value?.[context.deviceId]?.kit;
    const isThere = committed || (kit !== undefined && getValidMorphState(kit).position === position);
    context.ui.setMorphFailure(isThere ? null : 'Could not change morph position.');
}

async function toggleMorphPlayback(context: ToasterActionContext): Promise<void> {
    const committed = await toggleMorph(context.deviceId);
    context.ui.setMorphFailure(committed ? null : 'Could not change morph playback.');
}

function togglePlay(context: ToasterActionContext): void {
    if (context.isPlaying) {
        stopSequencer(context.deviceId);
        return;
    }
    startSequencer(context.deviceId, transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM);
}

async function bakeToTimeline(context: ToasterActionContext): Promise<void> {
    context.ui.setBakeNotice(null);
    const result = await exportPatternToTimeline(context.deviceId);
    if (!result.ok) {
        context.ui.setBakeNotice(result.message);
        return;
    }
    context.ui.setBakeNotice(result.warning ?? null);
}

function buildToasterActions(context: ToasterActionContext) {
    return {
        onToggle16Levels: () => toggle16Levels(context),
        onToggleRepeat: () => toggleRepeat(context),
        onTriggerPad: (index: number) => triggerPad(context, index),
        onReleasePad: () => releasePad(context),
        onSelectPattern: (patternId: string) => selectPattern(context, patternId),
        onSelectPad: (index: number) => selectPadIndex(context, index),
        onPadParam: (padIndex: number, key: string, value: number) => changePadParam(context, padIndex, key, value),
        onLoadPreset: (presetId: string) => loadPreset(context, presetId),
        onGrooveTemplateChange: (templateId: string) => selectGrooveTemplate(context, templateId),
        onPreviewGrooveAmount: (value: number) => previewGrooveAmount(context, value),
        onCommitGrooveAmount: () => commitGrooveAmount(context),
        onCancelGroovePreview: () => cancelGroovePreview(context),
        onEnterGrooveAmount: (value: number) => enterGrooveAmount(context, value),
        onPreviousKit: () => stepKit(context, -1),
        onNextKit: () => stepKit(context, 1),
        onToggleKits: () => context.ui.setIsKitsOpen(!context.ui.isKitsOpen),
        onShowView: (view: ToasterView) => showView(context, view),
        onCopyMorphTarget: () => copyMorphTarget(context),
        onSelectMorphTarget: (targetPatternId: string | null) => selectMorphTarget(context, targetPatternId),
        onMorphPositionChange: (position: number) => changeMorphPosition(context, position),
        onToggleMorph: () => toggleMorphPlayback(context),
        onTogglePlay: () => togglePlay(context),
        onBakeToTimeline: () => bakeToTimeline(context),
    };
}

export function useToasterPanel(deviceId: string) {
    const stores = useToasterStores(deviceId);
    const ui = useToasterUiState();
    const selectedPad: PadState | undefined = selectVisiblePad(stores.state);
    const capabilities: PadCapabilities = selectedPad ? getToasterPadCapabilities(stores.state.kit, selectedPad) : null;
    const effectiveTarget = getEffectiveTarget(ui.sixteenLevelsTarget, capabilities);
    useToasterSessionEffects({
        deviceId,
        is16Levels: ui.is16Levels,
        activePadIndex: stores.state.selectedPadIndex,
        effectiveTarget,
        selectedTrackId: stores.selectedTrackId,
        state: stores.state,
    });
    const activePattern = stores.state.kit.patterns.find((pattern) => pattern.id === stores.state.kit.activePatternId);
    const morph = getValidMorphState(stores.state.kit);
    const grooveView = deriveGrooveView({
        deviceId,
        activePattern,
        grooveState: stores.grooveState,
        grooveAssignmentFailure: ui.grooveAssignmentFailure,
        grooveAmountPreview: ui.grooveAmountPreview,
    });
    const visiblePresets = filterToasterPresets(ui.presetQuery);
    const actions = buildToasterActions({
        deviceId,
        ui,
        selectedPadIndex: stores.state.selectedPadIndex,
        effectiveTarget,
        activePattern,
        canAssignGroove: grooveView.canAssignGroove,
        assignedGrooveTemplateId: grooveView.assignedGrooveTemplateId,
        assignedGrooveAmount: grooveView.assignedGrooveAmount,
        isPlaying: stores.state.isPlaying,
        kitName: stores.state.kit.name,
    });
    return {
        deviceId,
        ...stores,
        ...ui,
        ...grooveView,
        ...actions,
        selectedPad,
        capabilities,
        effectiveTarget,
        activePattern,
        morph,
        visiblePresets,
        kitCount: TOASTER_PRESET_SUMMARIES.length,
    };
}

export type ToasterPanelModel = ReturnType<typeof useToasterPanel>;
