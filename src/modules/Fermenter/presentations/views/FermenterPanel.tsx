import {
    type KeyboardEvent,
    type ReactElement,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';
import { cn } from '#/utils/Styles/cn';
import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { DEFAULT_PATCH, type FermenterPatch } from '../../models/FermenterPatch';
import {
    cloneFermenterPatch,
    fermenterPatchesEqual,
    fromFermenterDeviceState,
    readFermenterPatchFromProjectDevice,
    toFermenterDeviceState,
    type FermenterDeviceStateChunk,
} from '../../models/FermenterPatchState';
import { fermenterStore, getFermenterState, type FermenterState } from '../../stores/fermenterStore';
import { applyFermenterMacroMapping } from '../../useCases/applyFermenterMacroMapping';
import { commitFermenterPatch } from '../../useCases/commitFermenterPatch';
import { loadFermenterPatchWithAudio } from '../../useCases/fermenterParamBridge/loadFermenterPatchWithAudio';
import { setFermenterParamWithAudio } from '../../useCases/fermenterParamBridge/setFermenterParamWithAudio';
import { resolveFermenterPresetPatch } from '../../useCases/fermenterPatchOperations';
import { FERMENTER_PRESETS } from '../../useCases/fermenterQueries/helpers';
import { findFermenterPresetId } from '../../useCases/findFermenterPresetId';
import { hydrateFermenterFromProject } from '../../useCases/hydrateFermenterFromProject';
import { isLocalFermenterPatchWrite } from '../../useCases/isLocalFermenterPatchWrite';
import { randomizeFermenterPatch } from '../../useCases/randomizeFermenterPatch';
import { readFermenterPatchOwner } from '../../useCases/readFermenterPatchOwner';
import { readFermenterRemountKey } from '../../useCases/readFermenterRemountKey';
import { selectFermenterFilterChoice } from '../../useCases/selectFermenterFilterChoice';
import { selectFermenterOscillatorEngine } from '../../useCases/selectFermenterOscillatorEngine';
import { subscribeToFermenterPatchOwner } from '../../useCases/subscribeToFermenterPatchOwner';
import { loadUserPatches } from '../../useCases/user-patches/load-user-patches';
import { saveUserPatch } from '../../useCases/user-patches/save-user-patch';
import { EffectsSection } from '../components/EffectsSection';
import { EngineControls } from '../components/EngineControls';
import { engineHasOwnControls } from '../components/engineHasOwnControls';
import { EngineRow } from '../components/EngineRow';
import { EnvelopeSection } from '../components/EnvelopeSection';
import { fermenterMacroReach } from '../components/fermenterMacroReach';
import { FilterSection } from '../components/FilterSection';
import { LayerStack } from '../components/LayerStack';
import { LfoSection } from '../components/LfoSection';
import { MacroReachContext } from '../components/MacroReachContext';
import { MacroRig } from '../components/MacroRig';
import { ModulationSection } from '../components/ModulationSection';
import { OscillatorDisplay } from '../components/OscillatorDisplay';
import { OutputReadouts } from '../components/OutputReadouts';
import { PatchHeader } from '../components/PatchHeader';
import { PresetBrowser } from '../components/PresetBrowser';
import { ResponsiveOutputTrace } from '../components/ResponsiveOutputTrace';
import { type FermenterSection } from '../components/SectionNav';
import { SectionRow } from '../components/SectionRow';
import { SignalFlowView } from '../components/SignalFlowView';
import { SourceRow } from '../components/SourceRow';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';
import { WarpSection } from '../components/WarpSection';
import { XYPad } from '../components/XYPad';
import { useDeviceWindowBands } from '../hooks/useDeviceWindowBands';
import { useFermenterMacroGesture } from '../hooks/useFermenterMacroGesture';
import { usePresetFilter } from '../hooks/usePresetFilter';

import { MacroReachKnob } from './MacroReachKnob';
import { TransformPad } from './TransformPad';

const USER_PATCHES_QUERY_KEY = ['fermenter', 'user-patches'] as const;
const EMPTY_USER_PATCHES: ReturnType<typeof loadUserPatches> = [];

export { randomizeFermenterPatch as randomizePatch };

type AuditionSlot = {
    patch: FermenterPatch;
    referencePatch: FermenterPatch;
    presetId: string | null;
};

type AuditionSession = {
    a: AuditionSlot;
    b: AuditionSlot;
    active: 'a' | 'b';
};

/**
 * The engine row, the picture of the sound, Source to Noise, the engine's own controls, then warp and
 * audio-rate modulation. The picture takes the height the others leave.
 */
type OscillatorTabProps = {
    deviceId: string;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

function OscillatorTab({ deviceId, patch, onParam }: OscillatorTabProps): ReactElement {
    return (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
            <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                <EngineRow
                    activeLayer={patch.activeLayer}
                    numLayers={patch.numLayers}
                    engine={patch.oscEngine}
                    onLayerChange={(value) => onParam('activeLayer', value)}
                    onEngineChange={(value) => onParam('oscEngine', value)}
                />
                <OscillatorDisplay key={deviceId} deviceId={deviceId} patch={patch} onParam={onParam} />
            </div>
            <SourceRow rotaryKnob={MacroReachKnob} patch={patch} onParam={onParam} />
            {engineHasOwnControls(patch.oscEngine) ? (
                <>
                    <div aria-hidden="true" className="daw-groove-x h-0.5" />
                    <EngineControls rotaryKnob={MacroReachKnob} patch={patch} onParam={onParam} />
                </>
            ) : null}
            <div aria-hidden="true" className="daw-groove-x h-0.5" />
            <WarpSection
                warpMode={patch.warpMode}
                warpAmount={patch.warpAmount}
                audioModRate={patch.audioModRate}
                audioModDepth={patch.audioModDepth}
                audioModTarget={patch.audioModTarget}
                onParam={onParam}
            />
        </div>
    );
}

function SectionContent({
    section,
    deviceId,
    remountKey,
    patch,
    onParam,
    onSelectFlowSection,
}: {
    section: FermenterSection;
    deviceId: string;
    remountKey: string;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
    onSelectFlowSection: (section: Extract<FermenterSection, 'osc' | 'filter' | 'fx'>) => void;
}): ReactElement | null {
    if (section === 'layers') {
        return (
            <LayerStack
                numLayers={patch.numLayers}
                activeLayer={patch.activeLayer}
                layerLevel={patch.layerLevel}
                layerPan={patch.layerPan}
                currentEngine={patch.oscEngine}
                onActiveLayerChange={(value) => onParam('activeLayer', value)}
                onNumLayersChange={(value) => onParam('numLayers', value)}
                onLevelChange={(value) => onParam('layerLevel', value)}
                onPanChange={(value) => onParam('layerPan', value)}
            />
        );
    }

    if (section === 'flow') {
        return (
            <SignalFlowView
                patch={patch}
                numLayers={patch.numLayers}
                activeLayer={patch.activeLayer}
                onSelectSection={onSelectFlowSection}
            />
        );
    }

    if (section === 'spectrum') {
        return (
            <Stack gap={3} shrink={false} className="min-w-0">
                <Stack gap={2} shrink={false} className="fermenter-window min-w-0 p-3">
                    <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                        Spectrum
                    </div>
                    <div className="[&>canvas]:max-w-full">
                        <SpectrumAnalyzer deviceId={deviceId} width={210} height={62} />
                    </div>
                </Stack>
                <Stack gap={1} className="min-w-0">
                    <h3 className="text-xs font-semibold text-foreground">Output waveform</h3>
                    <ResponsiveOutputTrace deviceId={deviceId} />
                </Stack>
            </Stack>
        );
    }

    if (section === 'scene') {
        return null;
    }

    if (section === 'osc') {
        return <OscillatorTab deviceId={deviceId} patch={patch} onParam={onParam} />;
    }

    if (section === 'filter') {
        return (
            <FilterSection
                key={remountKey}
                rotaryKnob={MacroReachKnob}
                model={patch.filterModel}
                cutoff={patch.filterCutoff}
                resonance={patch.filterResonance}
                mode={patch.filterMode}
                envAmount={patch.filterEnvAmount}
                drive={patch.filterDrive}
                keytrack={patch.filterKeytrack}
                onModelChange={(value) => onParam('filterModel', value)}
                onCutoffChange={(value) => onParam('filterCutoff', value)}
                onResonanceChange={(value) => onParam('filterResonance', value)}
                readPatchValue={(key) => getFermenterState(deviceId).patch[key]}
                onModeChange={(value) => onParam('filterMode', value)}
                onEnvAmountChange={(value) => onParam('filterEnvAmount', value)}
                onDriveChange={(value) => onParam('filterDrive', value)}
                onKeytrackChange={(value) => onParam('filterKeytrack', value)}
            />
        );
    }

    if (section === 'env') {
        return (
            <Row align="start" wrap gap={4}>
                <EnvelopeSection
                    rotaryKnob={MacroReachKnob}
                    ampA={patch.ampAttack}
                    ampD={patch.ampDecay}
                    ampS={patch.ampSustain}
                    ampR={patch.ampRelease}
                    filterA={patch.filterAttack}
                    filterD={patch.filterDecay}
                    filterS={patch.filterSustain}
                    filterR={patch.filterRelease}
                    onAmpChange={(key, value) => onParam(key, value)}
                    onFilterChange={(key, value) => onParam(key, value)}
                />
                <div className="border-l border-border/15 pl-4">
                    <LfoSection
                        rotaryKnob={MacroReachKnob}
                        rate={patch.lfoRate}
                        shape={patch.lfoShape}
                        pitchAmount={patch.lfoPitchAmount}
                        filterAmount={patch.lfoFilterAmount}
                        onRateChange={(value) => onParam('lfoRate', value)}
                        onShapeChange={(value) => onParam('lfoShape', value)}
                        onPitchAmountChange={(value) => onParam('lfoPitchAmount', value)}
                        onFilterAmountChange={(value) => onParam('lfoFilterAmount', value)}
                    />
                </div>
            </Row>
        );
    }

    if (section === 'mod') {
        return (
            <Row align="start" wrap gap={6}>
                <ModulationSection
                    msegToFilter={patch.msegToFilter}
                    seqRate={patch.seqRate}
                    seqToPitch={patch.seqToPitch}
                    onParam={onParam}
                />
                <Stack gap={2} className="border-l border-border/20 pl-4">
                    <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Glide</div>
                    <Row gap={3} className="fermenter-window px-3 py-2">
                        <Stack gap={1}>
                            <div className="text-[8px] uppercase tracking-[0.22em] text-muted-foreground/55">Time</div>
                            <div className="font-mono text-[12px] text-foreground">
                                {patch.portamentoTime === 0 ? 'Off' : `${(patch.portamentoTime * 1000).toFixed(0)} ms`}
                            </div>
                        </Stack>
                        <Slider
                            value={[patch.portamentoTime]}
                            min={0}
                            max={2}
                            step={0.01}
                            className="flex-1"
                            aria-label="Portamento time"
                            onValueChange={(values) => {
                                const nextValue = values[0];
                                if (nextValue !== undefined) {
                                    onParam('portamentoTime', nextValue);
                                }
                            }}
                        />
                    </Row>
                </Stack>
            </Row>
        );
    }

    return (
        <EffectsSection
            rotaryKnob={MacroReachKnob}
            reverbType={patch.reverbType}
            reverbMix={patch.reverbMix}
            reverbDecay={patch.reverbDecay}
            delayTime={patch.delayTime}
            delayFeedback={patch.delayFeedback}
            delayMix={patch.delayMix}
            chorusRate={patch.chorusRate}
            chorusDepth={patch.chorusDepth}
            chorusMix={patch.chorusMix}
            phaserRate={patch.phaserRate}
            phaserDepth={patch.phaserDepth}
            phaserMix={patch.phaserMix}
            distDrive={patch.distDrive}
            distTone={patch.distTone}
            distMix={patch.distMix}
            compThreshold={patch.compThreshold}
            compRatio={patch.compRatio}
            compAttack={patch.compAttack}
            compRelease={patch.compRelease}
            compMix={patch.compMix}
            stereoWidth={patch.stereoWidth}
            masterGain={patch.masterGain}
            eqLowFreq={patch.eqLowFreq}
            eqLowGain={patch.eqLowGain}
            eqLowQ={patch.eqLowQ}
            eqMidFreq={patch.eqMidFreq}
            eqMidGain={patch.eqMidGain}
            eqMidQ={patch.eqMidQ}
            eqHighFreq={patch.eqHighFreq}
            eqHighGain={patch.eqHighGain}
            eqHighQ={patch.eqHighQ}
            onParam={onParam}
        />
    );
}

export const FermenterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const projectDevice = useStoreSelector(trackStore, (state) =>
        (state?.tracks ?? []).flatMap((track) => track.devices).find((device) => device.id === deviceId)
    );
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;
    const patchOwner = useSyncExternalStore(subscribeToFermenterPatchOwner, () => readFermenterPatchOwner(deviceId));
    const remountKey = useSyncExternalStore(subscribeToFermenterPatchOwner, () => readFermenterRemountKey(deviceId));

    useEffect(() => {
        hydrateFermenterFromProject(deviceId);
    }, [deviceId, projectParameterValues, projectDeviceState]);

    const patch = useStoreSelector(
        fermenterStore,
        (state: Record<string, FermenterState> | null) => state?.[deviceId]?.patch ?? getFermenterState(deviceId).patch
    );

    // User patches come from the TanStack Query cache — never a render-body
    // read (a per-render loadUserPatches() put a synchronous localStorage
    // read + JSON.parse on the gesture path, and the React Compiler's
    // memoization made the post-save list permanently stale). The save flow
    // invalidates the key below to refresh the preset browser.
    const queryClient = useQueryClient();
    const { data: userPatches = EMPTY_USER_PATCHES } = useQuery({
        queryKey: USER_PATCHES_QUERY_KEY,
        queryFn: loadUserPatches,
        staleTime: Infinity,
    });

    const [section, setSection] = useState<FermenterSection>('osc');
    const [chosenMacro, setChosenMacro] = useState(0);
    const sectionId = useId();
    const sectionTabIdPrefix = `fermenter-${sectionId}-section`;
    const sectionPanelId = `fermenter-${sectionId}-panel`;
    const presetsId = useId();
    const presetsRef = useRef<HTMLElement>(null);
    const editorRef = useRef<HTMLElement>(null);
    const presetsKeyRef = useRef<HTMLButtonElement>(null);
    const [leftView, setLeftView] = useState<'section' | 'presets'>('section');
    const presetsOpen = leftView === 'presets';
    const bands = useDeviceWindowBands();
    const [referencePatch, setReferencePatch] = useState(() => cloneFermenterPatch(patch));
    const referencePatchRef = useRef(referencePatch);
    const [auditionSession, setAuditionSession] = useState<AuditionSession | null>(null);
    const auditionSessionRef = useRef<AuditionSession | null>(null);
    const [currentPresetId, setCurrentPresetId] = useState<string | null>(null);
    const localCommitRef = useRef<FermenterDeviceStateChunk | null>(null);
    const observedLocalCommitRef = useRef(false);
    const hydratedOwnerRef = useRef<{ deviceId: string; patchOwner: string | null } | null>(null);
    const patchOperationRef = useRef(0);
    const waveformOperationRef = useRef<number | null>(null);
    const macroGesture = useFermenterMacroGesture({ deviceId, patchOwner, patch });

    function updateReference(value: FermenterPatch): void {
        const next = cloneFermenterPatch(value);
        referencePatchRef.current = next;
        setReferencePatch(next);
    }

    function updateSession(value: AuditionSession | null): void {
        auditionSessionRef.current = value;
        setAuditionSession(value);
    }

    function restoreProjectReference(value: FermenterPatch): void {
        updateReference(value);
        updateSession(null);
        setCurrentPresetId(findFermenterPresetId(value, userPatches));
    }

    useEffect(() => {
        const previousOwner = hydratedOwnerRef.current;
        const ownerChanged =
            previousOwner === null || previousOwner.deviceId !== deviceId || previousOwner.patchOwner !== patchOwner;
        hydratedOwnerRef.current = { deviceId, patchOwner };
        if (ownerChanged) {
            patchOperationRef.current += 1;
            localCommitRef.current = null;
            observedLocalCommitRef.current = false;
        }
        const hydrated = hydrateFermenterFromProject(deviceId);
        if (!hydrated) {
            if (ownerChanged) {
                updateSession(null);
                setCurrentPresetId(null);
            }
            return;
        }
        const currentDevice = (trackStore.value?.tracks ?? [])
            .flatMap((track) => track.devices)
            .find((device) => device.id === deviceId);
        const authoritative =
            currentDevice?.type === 'fermenter' ? readFermenterPatchFromProjectDevice(currentDevice) : hydrated;
        if (ownerChanged) {
            restoreProjectReference(hydrated);
            return;
        }
        if (isLocalFermenterPatchWrite(deviceId, hydrated)) {
            return;
        }
        if (localCommitRef.current) {
            const localCommit = fromFermenterDeviceState(localCommitRef.current);
            if (localCommit && fermenterPatchesEqual(authoritative, localCommit)) {
                observedLocalCommitRef.current = true;
                return;
            }
            if (!observedLocalCommitRef.current) {
                return;
            }
            localCommitRef.current = null;
            observedLocalCommitRef.current = false;
        }
        restoreProjectReference(authoritative);
    }, [deviceId, projectDeviceState, patchOwner]);

    useEffect(() => {
        if (!auditionSessionRef.current) {
            setCurrentPresetId(findFermenterPresetId(getFermenterState(deviceId).patch, userPatches));
        }
    }, [deviceId, userPatches]);

    useLayoutEffect(() => {
        const bench = presetsRef.current;
        const editor = editorRef.current;
        if (leftView !== 'presets' || !bench || !editor) {
            return;
        }
        bench.focus({ preventScroll: true });
        // From the top, `nearest` leaves the tab row and right part in place when the bench fits, and
        // aligns the bench's start, with its search field, when it is taller than the editor.
        editor.scrollTop = 0;
        bench.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [leftView]);

    const modified = !fermenterPatchesEqual(patch, referencePatch);
    // The Oscillator and Filter tabs fill the editor's height, so each box down to them hands the height on.
    const tabFillsHeight = (section === 'osc' || section === 'filter') && !presetsOpen;

    function closePresets(): void {
        setLeftView('section');
        presetsKeyRef.current?.focus();
    }

    function togglePresets(): void {
        if (presetsOpen) {
            closePresets();
            return;
        }
        setLeftView('presets');
    }

    function handlePresetsKeyDown(event: KeyboardEvent<HTMLElement>): void {
        if (event.nativeEvent.isComposing || !isPlainEscapePress(event.nativeEvent)) {
            return;
        }
        // The floating device window closes on any Escape that nothing inside it has claimed.
        event.preventDefault();
        event.stopPropagation();
        closePresets();
    }

    function showSection(next: FermenterSection): void {
        setSection(next);
        setLeftView('section');
    }

    function onParam(key: string, value: number): void {
        // A held knob that goes away settles its last value after another project has taken the device's place.
        if (readFermenterPatchOwner(deviceId) !== patchOwner) {
            return;
        }
        if (key === 'oscEngine') {
            void selectFermenterOscillatorEngine(deviceId, value);
            return;
        }
        if (key === 'filterModel' || key === 'filterMode') {
            void selectFermenterFilterChoice(deviceId, key, value);
            return;
        }
        if (key === 'oscWaveform') {
            void changeWaveform(value);
            return;
        }
        setFermenterParamWithAudio(deviceId, key as keyof FermenterPatch, value);
    }

    async function changeWaveform(value: number): Promise<void> {
        const current = getFermenterState(deviceId).patch;
        if (current.oscWaveform === value && waveformOperationRef.current !== patchOperationRef.current) {
            return;
        }
        const next = { ...current, oscWaveform: value };
        const operation = ++patchOperationRef.current;
        waveformOperationRef.current = operation;
        localCommitRef.current = current.oscWaveform === value ? null : toFermenterDeviceState(next);
        observedLocalCommitRef.current = false;
        const committed = await commitFermenterPatch({ deviceId, patch: next, label: 'Change Fermenter waveform' });
        if (waveformOperationRef.current === operation) {
            waveformOperationRef.current = null;
        }
        if (patchOperationRef.current === operation && !committed) {
            localCommitRef.current = null;
            observedLocalCommitRef.current = false;
        }
    }

    function setMacro(index: number, value: number): void {
        loadFermenterPatchWithAudio(deviceId, applyFermenterMacroMapping({ patch, index, value }));
    }

    function setMacroMappings(index: number, macroMappings: FermenterPatch['macroMappings']): void {
        const value = patch.macros[index] ?? 0.5;
        loadFermenterPatchWithAudio(
            deviceId,
            applyFermenterMacroMapping({ patch: { ...patch, macroMappings }, index, value })
        );
    }

    function saveActiveSlot(): AuditionSession | null {
        const current = auditionSessionRef.current;
        if (!current) {
            return null;
        }
        const active = current.active;
        const next = {
            ...current,
            [active]: {
                ...current[active],
                patch: cloneFermenterPatch(getFermenterState(deviceId).patch),
            },
        };
        updateSession(next);
        return next;
    }

    async function applyCommittedPatch(
        value: FermenterPatch,
        label: string,
        comparisonReference?: FermenterPatch
    ): Promise<boolean> {
        const operation = patchOperationRef.current + 1;
        patchOperationRef.current = operation;
        const next = cloneFermenterPatch(value);
        const unchanged = fermenterPatchesEqual(getFermenterState(deviceId).patch, next);
        updateReference(comparisonReference ?? next);
        if (!unchanged) {
            localCommitRef.current = toFermenterDeviceState(next);
            observedLocalCommitRef.current = false;
        }
        const committed = await commitFermenterPatch({ deviceId, patch: next, label });
        if (patchOperationRef.current !== operation) {
            return false;
        }
        if (!committed) {
            localCommitRef.current = null;
            observedLocalCommitRef.current = false;
            restoreProjectReference(getFermenterState(deviceId).patch);
        }
        return committed;
    }

    function loadPreset(presetId: string): void {
        const loadedPatch = resolveFermenterPresetPatch(presetId, userPatches);
        if (!loadedPatch) {
            return;
        }

        const currentPatch = cloneFermenterPatch(getFermenterState(deviceId).patch);
        const existing = auditionSessionRef.current;
        let next: AuditionSession;
        if (existing) {
            const saved = saveActiveSlot() ?? existing;
            next = {
                ...saved,
                b: { patch: loadedPatch, referencePatch: cloneFermenterPatch(loadedPatch), presetId },
                active: 'b',
            };
        } else {
            next = {
                a: {
                    patch: currentPatch,
                    referencePatch: cloneFermenterPatch(referencePatchRef.current),
                    presetId: currentPresetId,
                },
                b: { patch: loadedPatch, referencePatch: cloneFermenterPatch(loadedPatch), presetId },
                active: 'b',
            };
        }
        updateSession(next);
        setCurrentPresetId(presetId);
        void applyCommittedPatch(loadedPatch, 'Audition Fermenter preset');
    }

    function showAuditionSlot(active: 'a' | 'b'): void {
        const current = saveActiveSlot();
        if (!current || current.active === active) {
            return;
        }
        const slot = current[active];
        updateSession({ ...current, active });
        setCurrentPresetId(slot.presetId);
        void applyCommittedPatch(slot.patch, `Show Fermenter patch ${active.toUpperCase()}`, slot.referencePatch);
    }

    function initPatch(): void {
        updateSession(null);
        setCurrentPresetId(null);
        void applyCommittedPatch(cloneFermenterPatch(DEFAULT_PATCH), 'Reset Fermenter patch');
    }

    function applyRandomPatch(): void {
        updateSession(null);
        setCurrentPresetId(null);
        void applyCommittedPatch(randomizeFermenterPatch(), 'Randomize Fermenter patch');
    }

    function savePreset(name: string): boolean {
        if (!saveUserPatch({ name, patch })) {
            return false;
        }
        void queryClient.invalidateQueries({ queryKey: USER_PATCHES_QUERY_KEY });
        return true;
    }

    const presetList = usePresetFilter({
        presets: FERMENTER_PRESETS,
        userPatches,
        currentPresetId,
        onStepPreset: loadPreset,
    });

    return (
        <Stack className="fermenter-faceplate h-full min-h-0 min-w-0">
            <PatchHeader
                patchName={patch.name}
                modified={modified}
                compactStatus={bands.compactStatus}
                tabs={
                    <SectionRow
                        rowRef={bands.rowRef}
                        deviceId={deviceId}
                        showReadouts={!bands.readoutsInBody}
                        active={section}
                        onChange={showSection}
                        idPrefix={sectionTabIdPrefix}
                        panelId={sectionPanelId}
                    />
                }
                canStepPreset={presetList.canStep}
                onStepPreset={presetList.stepPreset}
                presetList={{ keyRef: presetsKeyRef, id: presetsId, open: presetsOpen, onToggle: togglePresets }}
                onSave={savePreset}
                onReset={initPatch}
                onRandomize={applyRandomPatch}
                activeSlot={auditionSession?.active ?? null}
                onShowSlot={showAuditionSlot}
            />

            <Stack
                ref={editorRef}
                as="section"
                aria-label="Fermenter editor controls"
                tabIndex={0}
                // Measured both ways: the content places itself by the width, and the pad by a low height.
                className="[container:editor/size] relative flex flex-1 scroll-py-0.5 flex-col overflow-x-hidden overflow-y-auto overscroll-contain focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring"
            >
                <div className="device-window-content flex min-w-0 shrink-0 grow flex-col">
                    {/* In a narrow window the readouts scroll away with the content rather than take a fixed row. */}
                    {bands.readoutsInBody ? (
                        <Row justify="end" shrink={false} className="pt-1">
                            <OutputReadouts deviceId={deviceId} />
                        </Row>
                    ) : null}

                    {/* The divider's track is empty: its 2px straddle it, leaving 18px to each column. */}
                    <div className="grid shrink-0 grow grid-cols-1 content-start gap-x-[18px] gap-y-3.5 pt-3.5 pb-4 @min-[56rem]/editor:grid-cols-[minmax(0,1fr)_0px_364px] @min-[56rem]/editor:content-stretch">
                        <div className={cn('min-w-0', tabFillsHeight && 'flex flex-col')}>
                            <section
                                aria-label="Fermenter inspector"
                                hidden={presetsOpen}
                                className={cn('@container/inspector min-w-0', tabFillsHeight && 'flex flex-1 flex-col')}
                            >
                                <div
                                    className={cn(tabFillsHeight && 'flex flex-1 flex-col')}
                                    role="tabpanel"
                                    id={sectionPanelId}
                                    aria-labelledby={getDawTabId(sectionTabIdPrefix, section)}
                                    tabIndex={0}
                                >
                                    <MacroReachContext value={fermenterMacroReach(patch, chosenMacro)}>
                                        <SectionContent
                                            section={section}
                                            deviceId={deviceId}
                                            remountKey={remountKey}
                                            patch={patch}
                                            onParam={onParam}
                                            onSelectFlowSection={(nextSection) => {
                                                setSection(nextSection);
                                                document
                                                    .getElementById(getDawTabId(sectionTabIdPrefix, nextSection))
                                                    ?.focus();
                                            }}
                                        />
                                    </MacroReachContext>
                                    <div hidden={section !== 'scene'}>
                                        <TransformPad key={deviceId} deviceId={deviceId} />
                                    </div>
                                </div>
                            </section>

                            {/* Stays mounted while closed, so search text, category and tag survive. */}
                            <aside
                                id={presetsId}
                                ref={presetsRef}
                                aria-label="Preset bench"
                                tabIndex={-1}
                                hidden={!presetsOpen}
                                onKeyDown={handlePresetsKeyDown}
                                className="relative min-w-0 scroll-my-2"
                            >
                                <Row align="center" className="h-6">
                                    <h3 className="text-xs font-semibold text-foreground">Preset bench</h3>
                                </Row>
                                <PresetBrowser
                                    currentPresetId={currentPresetId}
                                    userPatches={userPatches}
                                    presets={FERMENTER_PRESETS}
                                    filter={presetList.filter}
                                    onLoadPreset={loadPreset}
                                />
                                {/* Sits in the heading row, but follows the browser so the first Tab reaches search. */}
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="Close presets"
                                    className="absolute top-0.5 right-0"
                                    onClick={closePresets}
                                >
                                    <X aria-hidden="true" className="size-3" />
                                </Button>
                            </aside>
                        </div>

                        <div
                            aria-hidden="true"
                            className="daw-groove-x h-0.5 @min-[56rem]/editor:daw-groove-y @min-[56rem]/editor:-mx-px @min-[56rem]/editor:h-auto"
                        />

                        <Stack as="aside" aria-label="Macro rig" gap={2.5} className="min-w-0">
                            <h3 className="sr-only">Macro rig</h3>
                            {/* The pad holds every swipe that starts on it, so an editor lower than the pad keeps
                                a strip beside it for a finger to scroll by. */}
                            <div className="[@container_editor_(height<200px)]:pr-8">
                                <XYPad
                                    name="Motion and Bright pad"
                                    description="Pointer control. The Brightness and Motion knobs set the same values."
                                    key={`${deviceId}:${patchOwner}`}
                                    xValue={macroGesture.macros[0]}
                                    yValue={macroGesture.macros[1]}
                                    xLabel="Bright"
                                    yLabel="Motion"
                                    onGestureStart={macroGesture.start}
                                    onPointerChange={macroGesture.move}
                                    onGestureEnd={macroGesture.commit}
                                    onGestureCancel={macroGesture.cancel}
                                />
                            </div>
                            <MacroRig
                                macros={macroGesture.macros}
                                draggedMacros={macroGesture.draggedMacros}
                                mappings={patch.macroMappings}
                                chosenMacro={chosenMacro}
                                onChooseMacro={setChosenMacro}
                                onMacroChange={setMacro}
                                onMappingsChange={setMacroMappings}
                                revealKey={modified}
                            />
                        </Stack>
                    </div>
                </div>
            </Stack>
        </Stack>
    );
};
