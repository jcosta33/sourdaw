/**
 * AudioEngineState — the engine's type-only state and contract surface.
 *
 * The engine contract and its control-room and adjustment-layer inputs are
 * declared here; the remaining shapes are re-exported from their owners so
 * consumers keep importing from this path.
 */

import type { PanLawDb } from '#/utils/audioLevelLaw';
import type { ToasterDeviceControls } from './AudioEngineStateOwners/AudioDeviceNode';
import type {
    AudioDeviceWaitResult,
    AudioEngineDeviceReadinessDiagnostics,
    AudioEngineDiagnostics,
    AudioEngineHealth,
    AudioEngineState,
} from './AudioEngineStateOwners/AudioEngineStatus';
import type { BusStrip, TrackChannelStrip, TrackSoloGateOptions } from './AudioEngineStateOwners/AudioGraphStrip';
import type { AudioPreviewIntent } from './AudioPreviewIntent';
import type { BuiltinLufsMeterReading } from './BuiltinLufsMeterReader';
import type { EngineUseCaseCollaborators } from './EngineDeviceCollaborators';
import type {
    RuntimeGraphDeltaResult,
    RuntimeGraphProjectRevisionValidator,
    RuntimeGraphTopologyValidator,
} from './RuntimeGraphDelta';
import type { RuntimeGrinderPresetInput } from './RuntimeGrinderPreset';

export type {
    AudioEngineState,
    AudioEngineDropoutStats,
    AudioEngineHealth,
    AudioEnginePlaybackStats,
    AudioEngineDeviceReadinessDiagnostics,
    AudioDeviceWaitResult,
    AudioProcessorLifecycleState,
    AudioEngineDiagnostics,
} from './AudioEngineStateOwners/AudioEngineStatus';

export type {
    DeviceController,
    BuiltinDeviceNode,
    ToasterDeviceControls,
    MidiFxNode,
} from './AudioEngineStateOwners/AudioDeviceNode';

export type {
    TrackChannelStrip,
    BusStrip,
    SendNode,
    TrackSoloGateOptions,
} from './AudioEngineStateOwners/AudioGraphStrip';

/**
 * Control-room monitoring state as the listening path consumes it: the two
 * gestures that shape what the musician hears without ever entering the
 * programme. The dim level arrives already folded to a linear multiplier —
 * the engine applies gains, it does not read monitoring state.
 */
export type ControlRoomMonitoring = {
    /** Fold the listening channels to mono, (L+R)/2 onto each output channel. */
    monoActive: boolean;
    /** Linear attenuation of the listening feed; 1 is off. */
    dimGain: number;
};

export type AudioEngine = {
    readonly context: AudioContext;
    readonly masterGainNode: GainNode;
    readonly masterAnalyser: AnalyserNode;
    /**
     * Left/right halves of a genuine stereo analysis tap, branched off
     * {@link masterAnalyser}'s (pass-through) output through a
     * `ChannelSplitterNode(2)`. `masterAnalyser`'s own time-domain data is
     * always down-mixed to mono per the Web Audio spec, so it cannot answer a
     * stereo question — the goniometer and phase-correlation meter read these
     * two nodes instead.
     */
    readonly masterAnalyserLeft: AnalyserNode;
    readonly masterAnalyserRight: AnalyserNode;
    /** Dedicated high-resolution FFT tap for spectral displays (4096-point / 2048 bins). */
    readonly masterSpectrumAnalyser: AnalyserNode;
    initialize(): Promise<void>;
    resume(): Promise<void>;
    suspend(): Promise<void>;
    setMasterGain(value: number): void;
    getMasterGain(): number;
    setPanLaw(panLawDb: PanLawDb): void;
    /** Apply control-room monitoring to the listening path only; never the programme. */
    setControlRoomMonitoring(monitoring: ControlRoomMonitoring): void;
    getState(): AudioEngineState;
    getHealth(): AudioEngineHealth;
    getDiagnostics(): AudioEngineDiagnostics;
    getDeviceReadinessDiagnostics(): AudioEngineDeviceReadinessDiagnostics;
    /**
     * False when the engine runs on its silent fallback shim. Every node it hands
     * out is structurally real there, so a caller that inspects a node instead —
     * connecting to it, reading its context state — cannot tell a dead graph from
     * a live one and reports silence as a measurement.
     */
    isAudioAvailable(): boolean;
    /** Start a new latency min/average/max measurement window when playback statistics are available. */
    resetPlaybackLatencyStats(): void;
    dispose(): Promise<void>;
    resetGraph(): void;
    /** Main-thread cancellation ownership; currentness alone does not certify listening isolation. */
    beginAudioPreviewIntent(): AudioPreviewIntent;
    beginExclusiveAudioPreviewIntent(): AudioPreviewIntent;
    readonly auditionMainOutput: AudioNode;
    getCueAvailability(): 'available' | 'stereo' | 'native' | 'unavailable';
    subscribeCueAvailability(listener: () => void): () => void;
    admitCuePreview(intent: AudioPreviewIntent): boolean;
    resolveCuePreview(intent: AudioPreviewIntent): AudioNode | null;
    isCuePreviewCurrent(intent: AudioPreviewIntent): boolean;
    invalidateCueOutput(): void;
    refreshCueOutput(): void;
    beginCueOutputSwitch(): boolean;
    endCueOutputSwitch(): void;
    setCueNativeOwned(owned: boolean): void;
    /** Retained audition enters the same mono/dim listening insert as programme. */
    readonly audioPreviewOutput: AudioNode;
    setAudioPreviewProgrammeSuppressed(suppressed: boolean): void;
    holdAudioPreviewRestoration(restoration: Promise<void>): void;
    playAudioPreviewTone(
        frequency: number,
        durationSeconds: number,
        intent: AudioPreviewIntent
    ): { stop: () => void; ready: Promise<void> } | null;
    /** Monotonic live-graph revision used to reject stale compiled deltas. */
    getRuntimeGraphRevision(): number;
    /** Composition-owned freshness authority; AudioEngine never reads project state directly. */
    setRuntimeGraphProjectRevisionValidator(validator: RuntimeGraphProjectRevisionValidator | null): void;
    /** Composition-owned exact topology authority; AudioEngine never reads project state directly. */
    setRuntimeGraphTopologyValidator(validator: RuntimeGraphTopologyValidator | null): void;
    /** Composition-owned use-case collaborators the live graph writes through; null unwires them. */
    setUseCaseDeviceCollaborators(collaborators: EngineUseCaseCollaborators | null): void;
    /** Validated, immutable graph command applied only at the main-thread graph boundary. */
    applyRuntimeGraphDelta(delta: unknown): RuntimeGraphDeltaResult;
    /** Rehydration-only baseline; validates one complete strip before publishing it. */
    initializeTrackStripFromSnapshot(snapshot: unknown): RuntimeGraphDeltaResult;
    retireCrumbsWorkletsForRootReplacement(): { token: symbol; trackIds: string[]; diagnostics: string[] };
    initializeRetiredCrumbsFromSnapshot(
        snapshot: unknown,
        token: symbol
    ): import('./RuntimeGraphDelta').RetiredCrumbsInitializationResult;
    ensureTrackStrip(trackId: string): TrackChannelStrip;
    /** Tears down the strip of a track that left the project; each device it held leaves with it. */
    removeTrackStrip(trackId: string): void;
    /** Tears down a strip whose track stays in the project without one; its devices stay too. */
    deactivateTrackStrip(trackId: string): void;
    getTrackStrip(trackId: string): TrackChannelStrip | undefined;
    /** Lazily attached high-resolution FFT tap for one track, or `null` when the strip is absent. */
    getTrackSpectrumAnalyser(trackId: string): AnalyserNode | null;
    findToasterControls(deviceId: string): ToasterDeviceControls | undefined;
    /** Live reading of the builtin LUFS meter with this device id, or null while it has no loaded node. */
    findLufsMeterReading(deviceId: string): BuiltinLufsMeterReading | null;
    /**
     * The loaded device's own graph output, wherever it sits (track or bus —
     * bus devices live on the paired TrackNode). `null` says the device has no
     * loaded node in the graph yet: WASM worklets load asynchronously, so a
     * just-inserted device is legitimately absent until its load resolves.
     */
    findDeviceOutputNode(deviceId: string): AudioNode | null;
    setTrackGain(trackId: string, gain: number): void;
    setTrackVcaMultiplier(trackId: string, multiplier: number): void;
    setTrackPan(trackId: string, pan: number): void;
    /** RT-5: PDC-aligned, a-rate automation write to the fader gain AudioParam.
     *  `time` is the absolute context time (compensation already folded in). */
    scheduleTrackGain(trackId: string, gain: number, time: number): void;
    /** PDC-aligned, a-rate automation write to the post-fader VCA gain AudioParam. */
    scheduleTrackVcaMultiplier(trackId: string, multiplier: number, time: number): void;
    /** RT-5 companion for the panner. `pan` is the canonical −50..50 range. */
    scheduleTrackPan(trackId: string, pan: number, time: number): void;
    /** RT-5: on transport stop, hold every track's fader gain/pan and drop any
     *  pending automation ramp so none lands after playback ends. */
    cancelTrackAutomationRamps(): void;
    setTrackMute(trackId: string, muted: boolean): void;
    /**
     * Name the exact set of tracks the native engine currently carries audibly.
     * Every listed strip is silenced at its Web Audio exits — destination and
     * both send taps — while every other strip is reopened, so one call is the
     * whole truth rather than a delta. Strips created afterwards inherit their
     * membership, and the set is dropped with the rest of the graph on reset.
     */
    setNativeCarriedTracks(trackIds: ReadonlySet<string>): void;
    /** FX-8: solo-in-place gating, applied at the pre-fader tap so a non-soloed
     *  track stops feeding return buses too. Separate from `setTrackMute`.
     *  Optional `options` allow auditioning a send-fed return without silencing
     *  its upstream feeder sends while muting its direct output and sends
     *  outside the feeder subgraph. */
    setTrackSoloGate(trackId: string, gated: boolean, options?: TrackSoloGateOptions): void;
    getTrackPeakLevel(trackId: string): number;
    /** Linear master peak, or `null` when no meter tap is wired — see the
     *  implementation for why "unavailable" must not collapse into `0`. */
    getMasterPeakLevel(): number | null;
    getBusPeakLevel(busId: string): number;
    updateDeviceParam(trackId: string, deviceId: string, paramId: string, value: number): void;
    updateDevicePatch(trackId: string, deviceId: string, patch: Record<string, unknown>): void;
    applyGrinderPreset(trackId: string, deviceId: string, input: RuntimeGrinderPresetInput): Promise<void>;
    scheduleDeviceParam(trackId: string, deviceId: string, paramId: string, value: number, time: number): void;
    scheduleDeviceKeyOn(trackId: string, deviceId: string, pitch: number, velocity: number, time?: number): void;
    scheduleDeviceKeyOff(trackId: string, deviceId: string, pitch: number, velocity: number, time?: number): void;
    updateDeviceBypass(trackId: string, deviceId: string, bypassed: boolean): void;
    addMidiFxToStrip(trackId: string, fxId: string, fxType: 'arp' | 'velocity' | 'probability'): void;
    removeMidiFxFromStrip(trackId: string, fxId: string): void;
    updateMidiFxParam(trackId: string, fxId: string, paramId: string, value: number): void;
    updateMidiFxBypass(trackId: string, fxId: string, bypassed: boolean): void;
    syncKneadState(trackId: string, clips: Record<string, unknown>): void;
    ensureBusStrip(busId: string): BusStrip;
    removeBusStrip(busId: string): void;
    setBusGain(busId: string, gain: number): void;
    setSend(sourceTrackId: string, busId: string, level: number, preFader?: boolean): void;
    /** PDC-aligned send automation write. `time` is absolute context time. */
    scheduleSendAutomation(sourceTrackId: string, busId: string, level: number, time: number): void;
    removeSend(sourceTrackId: string, busId: string): void;
    setTrackOutput(
        trackId: string,
        outputId: string,
        padBinding?: { toasterParentTrackId: string; padIndex: number }
    ): void;
    scheduleOscillator(frequency: number, startTime: number, duration: number, gain?: number): void;
    scheduleClick(time: number, accent: boolean, volume?: number): void;
    stopAllScheduled(editCutoff?: number): void;
    /** Track a scheduled source so `stopAllScheduled` can silence it (audit MD-6). */
    registerScheduledSource(node: AudioScheduledSourceNode): void;
    wireSidechainRoute(
        sourceTrackId: string,
        targetTrackId: string,
        targetDeviceId: string,
        tap?: 'pre-fader' | 'post-fader'
    ): void;
    unwireSidechainRoute(sourceTrackId: string, targetDeviceId: string): void;
    /** FX-5 — re-resolve and glide every wired key-alignment delay. The resolver
     *  is supplied by the caller so the engine never reads project state. */
    refreshSidechainAlignment(
        keyDelayFor: (route: { sourceTrackId: string; targetTrackId: string; targetDeviceId: string }) => number
    ): void;
    /** Re-resolve and apply PDC route delays on every live strip output and send edge. */
    refreshRouteDelays?(
        resolve: (params: { sampleRate: number }) => {
            outputDelaySeconds: (trackId: string, nativeCarried: boolean) => number;
            sendDelaySeconds: (sourceTrackId: string, busId: string, nativeCarried: boolean) => number;
            crossfade: boolean;
        }
    ): void;
    waitForDevices(): Promise<AudioDeviceWaitResult>;
    /**
     * Publish the playhead to the worklet readers. `positionSeconds` is the same
     * instant as `beat`, integrated through the tempo map by the caller that
     * owns it — `bpm` is only the tempo in force there and cannot recover it.
     */
    setTransportInfo(
        beat: number,
        positionSeconds: number,
        bpm: number,
        playing: boolean,
        loopStart?: number,
        loopEnd?: number,
        isLooping?: boolean
    ): void;
    applyAdjustmentLayerTick?(records: AdjustmentLayerTickInput[]): void;
    resetAdjustmentLayers?(): void;
    listLiveAdjustmentBusKeys?(): string[];
    listLiveTrackStripIds?(): string[];
    listLiveBusStripIds?(): string[];
    listLiveSendEdges?(): ReadonlyArray<{ sourceTrackId: string; busId: string }>;
    listLiveSidechainEdges?(): ReadonlyArray<{
        sourceTrackId: string;
        targetTrackId: string;
        targetDeviceId: string;
        tap?: 'pre-fader' | 'post-fader';
    }>;
    getToasterPadBinding?(trackId: string): { toasterParentTrackId: string; padIndex: number } | undefined;
};

export type AdjustmentLayerTickInput = {
    trackId: string;
    layerId: string;
    effectType: 'eq' | 'compressor' | 'reverb' | 'delay' | 'saturation' | 'filter' | 'stereo-width' | 'volume' | 'pan';
    parameters: Record<string, number>;
    blend: number;
};
