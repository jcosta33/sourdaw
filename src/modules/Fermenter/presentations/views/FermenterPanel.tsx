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
import { RotateCcw, Save, Shuffle, X } from 'lucide-react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { Slider } from '#/components/ui/slider';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';
import { MidiLearnRotaryKnob } from '#/modules/ControlSurface/presentations/views';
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
import { selectFermenterFilterChoice } from '../../useCases/selectFermenterFilterChoice';
import { selectFermenterOscillatorEngine } from '../../useCases/selectFermenterOscillatorEngine';
import { subscribeToFermenterPatchOwner } from '../../useCases/subscribeToFermenterPatchOwner';
import { loadUserPatches } from '../../useCases/user-patches/load-user-patches';
import { saveUserPatch } from '../../useCases/user-patches/save-user-patch';
import { AdditiveSection } from '../components/AdditiveSection';
import { CrumbsSection } from '../components/CrumbsSection';
import { EffectsSection } from '../components/EffectsSection';
import { EnvelopeSection } from '../components/EnvelopeSection';
import { FilterSection } from '../components/FilterSection';
import { FmSection } from '../components/FmSection';
import { GranularSection } from '../components/GranularSection';
import { KarplusSection } from '../components/KarplusSection';
import { LayerStack } from '../components/LayerStack';
import { LfoSection } from '../components/LfoSection';
import { MacroMatrixEditor } from '../components/MacroMatrixEditor';
import { MacroStrip } from '../components/MacroStrip';
import { ModulationSection } from '../components/ModulationSection';
import { NoiseSection } from '../components/NoiseSection';
import { OscillatorSection } from '../components/OscillatorSection';
import { Oscilloscope } from '../components/Oscilloscope';
import { OutputMeter } from '../components/OutputMeter';
import { PresetBrowser } from '../components/PresetBrowser';
import { SectionNav, type FermenterSection } from '../components/SectionNav';
import { SignalFlowView } from '../components/SignalFlowView';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';
import { UnisonSection } from '../components/UnisonSection';
import { WarpSection } from '../components/WarpSection';
import { XYPad } from '../components/XYPad';
import { useFermenterMacroGesture } from '../hooks/useFermenterMacroGesture';
import { useFermenterActiveVoiceCount } from '../hooks/useFermenterTelemetry';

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

function renderEngineControls(patch: FermenterPatch, onParam: (key: string, value: number) => void): ReactElement {
    if (patch.oscEngine === 2) {
        return (
            <FmSection
                rotaryKnob={MidiLearnRotaryKnob}
                algorithm={patch.fmAlgorithm}
                ratios={[patch.fmRatio1, patch.fmRatio2, patch.fmRatio3, patch.fmRatio4]}
                levels={[patch.fmLevel1, patch.fmLevel2, patch.fmLevel3, patch.fmLevel4]}
                feedback={patch.fmFeedback}
                modAmount={patch.fmModAmount}
                onParam={onParam}
            />
        );
    }

    if (patch.oscEngine === 3) {
        return (
            <KarplusSection
                damping={patch.ksDamping}
                brightness={patch.ksBrightness}
                onDampingChange={(value) => onParam('ksDamping', value)}
                onBrightnessChange={(value) => onParam('ksBrightness', value)}
            />
        );
    }

    if (patch.oscEngine === 4) {
        return (
            <GranularSection
                density={patch.grainDensity}
                size={patch.grainSize}
                position={patch.grainPosition}
                spray={patch.grainSpray}
                pitchVar={patch.grainPitchVar}
                panSpread={patch.grainPanSpread}
                onParam={onParam}
            />
        );
    }

    if (patch.oscEngine === 5) {
        return (
            <AdditiveSection
                partials={patch.additivePartials}
                tilt={patch.additiveTilt}
                oddEmphasis={patch.additiveOdd}
                inharmonicity={patch.additiveInharm}
                onParam={onParam}
            />
        );
    }

    if (patch.oscEngine === 6) {
        return (
            <CrumbsSection
                mode={patch.samplerMode}
                start={patch.samplerStart}
                end={patch.samplerEnd}
                onParam={onParam}
            />
        );
    }

    return (
        <UnisonSection
            rotaryKnob={MidiLearnRotaryKnob}
            voices={patch.unisonVoices}
            detune={patch.unisonDetune}
            spread={patch.unisonSpread}
            onVoicesChange={(value) => onParam('unisonVoices', value)}
            onDetuneChange={(value) => onParam('unisonDetune', value)}
            onSpreadChange={(value) => onParam('unisonSpread', value)}
        />
    );
}

function ResponsiveOutputTrace({ deviceId }: { deviceId: string }): ReactElement {
    const containerRef = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(360);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) {
            return undefined;
        }
        const observer = new ResizeObserver(([entry]) => {
            const measuredWidth = Math.floor(entry?.contentRect.width ?? 0);
            if (measuredWidth > 0) {
                setWidth(Math.min(measuredWidth, 1200));
            }
        });
        observer.observe(container);
        return () => observer.disconnect();
    }, []);

    return (
        <div ref={containerRef} className="min-w-0 [&>canvas]:max-w-full">
            <Oscilloscope deviceId={deviceId} width={width} height={96} />
        </div>
    );
}

function SectionContent({
    section,
    deviceId,
    patch,
    onParam,
    onSelectFlowSection,
}: {
    section: FermenterSection;
    deviceId: string;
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
        return (
            <div className="grid min-w-0 grid-cols-1 gap-3 @min-[32rem]/inspector:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
                <OscillatorSection
                    rotaryKnob={MidiLearnRotaryKnob}
                    activeLayer={patch.activeLayer}
                    numLayers={patch.numLayers}
                    engine={patch.oscEngine}
                    waveform={patch.oscWaveform}
                    level={patch.oscLevel}
                    coarse={patch.oscCoarse}
                    fine={patch.oscFine}
                    pulseWidth={patch.pulseWidth}
                    onEngineChange={(value) => onParam('oscEngine', value)}
                    onWaveformChange={(value) => onParam('oscWaveform', value)}
                    onLevelChange={(value) => onParam('oscLevel', value)}
                    onCoarseChange={(value) => onParam('oscCoarse', value)}
                    onFineChange={(value) => onParam('oscFine', value)}
                    onPulseWidthChange={(value) => onParam('pulseWidth', value)}
                />
                <Stack gap={2} className="min-w-0 border-t border-border/15 pt-2">
                    {renderEngineControls(patch, onParam)}
                    <NoiseSection
                        rotaryKnob={MidiLearnRotaryKnob}
                        noiseLevel={patch.noiseLevel}
                        noiseColor={patch.noiseColor}
                        onNoiseLevelChange={(value) => onParam('noiseLevel', value)}
                        onNoiseColorChange={(value) => onParam('noiseColor', value)}
                    />
                </Stack>
                <div className="min-w-0 border-t border-border/15 pt-2 @min-[32rem]/inspector:col-span-2">
                    <WarpSection
                        warpMode={patch.warpMode}
                        warpAmount={patch.warpAmount}
                        audioModRate={patch.audioModRate}
                        audioModDepth={patch.audioModDepth}
                        audioModTarget={patch.audioModTarget}
                        onParam={onParam}
                    />
                </div>
            </div>
        );
    }

    if (section === 'filter') {
        return (
            <FilterSection
                rotaryKnob={MidiLearnRotaryKnob}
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
                    rotaryKnob={MidiLearnRotaryKnob}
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
                        rotaryKnob={MidiLearnRotaryKnob}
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
            rotaryKnob={MidiLearnRotaryKnob}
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

function ActiveVoiceCount({ deviceId }: { deviceId: string }) {
    const count = useFermenterActiveVoiceCount(deviceId);
    return (
        <span className="text-[11px] text-text-tertiary">
            {count === undefined ? 'Voices unavailable' : `${count} ${count === 1 ? 'voice' : 'voices'}`}
        </span>
    );
}

export const FermenterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const projectDevice = useStoreSelector(trackStore, (state) =>
        (state?.tracks ?? []).flatMap((track) => track.devices).find((device) => device.id === deviceId)
    );
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;
    const patchOwner = useSyncExternalStore(subscribeToFermenterPatchOwner, () => readFermenterPatchOwner(deviceId));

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
    const sectionId = useId();
    const sectionTabIdPrefix = `fermenter-${sectionId}-section`;
    const sectionPanelId = `fermenter-${sectionId}-panel`;
    const presetsId = useId();
    const presetsRef = useRef<HTMLElement>(null);
    const editorRef = useRef<HTMLElement>(null);
    const presetsKeyRef = useRef<HTMLButtonElement>(null);
    const [leftView, setLeftView] = useState<'section' | 'presets'>('section');
    const presetsOpen = leftView === 'presets';
    const [showSave, setShowSave] = useState(false);
    const [saveName, setSaveName] = useState('');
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

    function closePresets(): void {
        setLeftView('section');
        presetsKeyRef.current?.focus();
    }

    function handlePresetsKeyDown(event: KeyboardEvent<HTMLElement>): void {
        if (!isPlainEscapePress(event.nativeEvent)) {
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

    function claimMacroGestureWrite(next: FermenterPatch): (committed: boolean) => void {
        const operation = ++patchOperationRef.current;
        localCommitRef.current = toFermenterDeviceState(next);
        observedLocalCommitRef.current = false;
        return (committed) => {
            if (!committed && patchOperationRef.current === operation) {
                localCommitRef.current = null;
                observedLocalCommitRef.current = false;
            }
        };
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

    function handleSave(): void {
        if (!saveName.trim()) {
            return;
        }

        if (!saveUserPatch({ name: saveName.trim(), patch })) {
            return;
        }
        setSaveName('');
        setShowSave(false);
        void queryClient.invalidateQueries({ queryKey: USER_PATCHES_QUERY_KEY });
    }

    return (
        <Stack className="fermenter-faceplate h-full min-h-0 min-w-0">
            <Row
                role="group"
                aria-label="Current patch"
                align="center"
                wrap
                gap={1}
                shrink={false}
                className="border-b border-border/30 bg-surface-inset px-2 py-1"
            >
                <div className="min-w-12 flex-1">
                    <div className="truncate text-xs font-semibold text-foreground" title={patch.name}>
                        {patch.name}
                    </div>
                    {modified ? (
                        <div className="text-[length:var(--text-nano)] text-[var(--color-accent-peach)]">Modified</div>
                    ) : null}
                </div>
                <Row align="center" gap={0.5} shrink={false}>
                    {showSave ? (
                        <>
                            <Input
                                type="text"
                                value={saveName}
                                onChange={(event) => setSaveName(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                        handleSave();
                                    }
                                    if (event.key === 'Escape') {
                                        setShowSave(false);
                                    }
                                }}
                                placeholder="Name…"
                                className="fermenter-window h-6 w-24 min-w-0 px-2 text-[10px] outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70"
                                autoFocus
                            />
                            <Button variant="ghost" size="icon-sm" onClick={handleSave} aria-label="Save preset">
                                <Save className="size-3" />
                            </Button>
                        </>
                    ) : (
                        <>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                onClick={() => {
                                    setSaveName(patch.name === 'Init' ? '' : patch.name);
                                    setShowSave(true);
                                }}
                                aria-label="Open save preset dialog"
                            >
                                <Save className="size-3" />
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                onClick={initPatch}
                                aria-label="Reset patch to default"
                            >
                                <RotateCcw className="size-3" />
                            </Button>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                onClick={applyRandomPatch}
                                aria-label="Randomize patch"
                            >
                                <Shuffle className="size-3" />
                            </Button>
                        </>
                    )}
                </Row>
                <Row role="group" aria-label="Compare patches" align="center" gap={0.5} shrink={false}>
                    {(['a', 'b'] as const).map((slot) => (
                        <Button
                            key={slot}
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Show patch ${slot.toUpperCase()}`}
                            aria-pressed={auditionSession?.active === slot}
                            disabled={!auditionSession}
                            className="h-6 min-w-6 px-1 text-xs aria-pressed:bg-surface-raised aria-pressed:text-foreground"
                            onClick={() => showAuditionSlot(slot)}
                        >
                            {slot.toUpperCase()}
                        </Button>
                    ))}
                </Row>
                <Button
                    ref={presetsKeyRef}
                    type="button"
                    variant="default"
                    size="xs"
                    aria-controls={presetsId}
                    aria-expanded={presetsOpen}
                    onClick={() => {
                        if (presetsOpen) {
                            closePresets();
                            return;
                        }
                        setLeftView('presets');
                    }}
                >
                    Presets
                </Button>
            </Row>

            <Stack
                ref={editorRef}
                as="section"
                aria-label="Fermenter editor controls"
                tabIndex={0}
                className="@container/editor flex flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-border-focus"
            >
                <Row
                    align="center"
                    wrap
                    shrink={false}
                    className="min-h-9 gap-x-4 px-2 @min-[56rem]/editor:min-h-[35px] @min-[56rem]/editor:pr-4"
                >
                    <SectionNav
                        active={section}
                        onChange={showSection}
                        idPrefix={sectionTabIdPrefix}
                        panelId={sectionPanelId}
                    />
                    <Row align="center" gap={2} shrink={false} className="ml-auto min-h-6">
                        <ActiveVoiceCount deviceId={deviceId} />
                        <OutputMeter deviceId={deviceId} />
                    </Row>
                </Row>
                {/* The groove's light line lies over the body's first pixel, so it takes no room. */}
                <div aria-hidden="true" className="daw-groove-x -mb-px h-0.5 shrink-0" />

                {/* The divider's track is empty: its 2px straddle it, leaving 18px to each column. */}
                <div className="grid shrink-0 grow grid-cols-1 content-start gap-x-[18px] gap-y-3.5 px-4 pt-3.5 pb-4 @min-[56rem]/editor:grid-cols-[minmax(0,1fr)_0px_364px] @min-[56rem]/editor:content-stretch">
                    <div className="min-w-0">
                        <section
                            aria-label="Fermenter inspector"
                            hidden={presetsOpen}
                            className="@container/inspector min-w-0"
                        >
                            <div
                                role="tabpanel"
                                id={sectionPanelId}
                                aria-labelledby={getDawTabId(sectionTabIdPrefix, section)}
                                tabIndex={0}
                            >
                                <SectionContent
                                    section={section}
                                    deviceId={deviceId}
                                    patch={patch}
                                    onParam={onParam}
                                    onSelectFlowSection={(nextSection) => {
                                        setSection(nextSection);
                                        document.getElementById(getDawTabId(sectionTabIdPrefix, nextSection))?.focus();
                                    }}
                                />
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
                                onLoadPreset={loadPreset}
                                onStepPreset={loadPreset}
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

                    <Stack as="aside" aria-label="Macro rig" gap={2} className="min-w-0">
                        <h3 className="sr-only">Macro rig</h3>
                        <Stack gap={2.5}>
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
                                onGestureEnd={() => macroGesture.commit(claimMacroGestureWrite)}
                                onGestureCancel={macroGesture.cancel}
                            />
                            <MacroStrip compact values={macroGesture.macros} onChange={setMacro} revealKey={modified} />
                            <MacroMatrixEditor mappings={patch.macroMappings} onChange={setMacroMappings} />
                        </Stack>
                    </Stack>
                </div>
            </Stack>
        </Stack>
    );
};
