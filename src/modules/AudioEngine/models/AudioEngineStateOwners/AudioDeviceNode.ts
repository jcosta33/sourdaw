import type { BuiltinLufsMeterReader } from '../BuiltinLufsMeterReader';
import type {
    CrumbsNoteOnOptions,
    LevainNoteOnOptions,
    NoteExpressionRequest,
    ToasterNoteOnOptions,
} from '../NoteInputRequests';
import type { RuntimeGrinderPresetInput } from '../RuntimeGrinderPreset';
import type { AudioProcessorLifecycleState } from './AudioEngineStatus';

type ToasterScheduledPadParam = {
    name: string;
    value: number;
};

type ToasterScheduledHit = {
    pad: number;
    velocity: number;
    midiNote?: number;
    sampleFrame: number;
    padParams: ToasterScheduledPadParam[];
    fillCondition?: 'fill' | 'not-fill';
};

export type DeviceController = {
    ready?: boolean;
    setParam(name: string, value: number, sampleFrame?: number): void;
    scheduleParam?(name: string, value: number, time: number): void;
    setPatch?(patch: Record<string, unknown>): void;
    applyGrinderPreset?(input: RuntimeGrinderPresetInput): Promise<void>;
    setBypass?(bypassed: boolean): void;
    destroy?(): void;

    // Optional device-specific methods (Shims/Extensions)
    noteOn?(note: number, velocity: number, sampleFrame?: number): void;
    noteOff?(note: number, sampleFrame?: number): void;
    allNotesOff?(): void;
    reset?(): void;
    handleCc?(cc: number, value: number, sampleFrame?: number): void;
    setPadParam?(pad: number, name: string, value: number): void;
    setSustain?(position: number, sampleFrame?: number): void;
    setUnaCorda?(engaged: boolean, sampleFrame?: number): void;
    setSostenuto?(engaged: boolean, sampleFrame?: number): void;
    noteOnMidi2?(midiNote: number, velocity16bit: number, pitchOffsetQ24: number): void;
    setTemperament?(index: number): void;
    updateState?(clips: Record<string, unknown>): void;
    keyOn?(channel: number, pitch: number, velocity: number, time?: number): void;
    keyOff?(channel: number, pitch: number, velocity: number, time?: number): void;
};

export type BuiltinDeviceNode = {
    deviceId: string;
    type: string;
    /** Native-host instance identity, retained so the runtime can reject ABA replacement. */
    externalInstanceId?: string;
    /** Immutable project-declared control schema captured with a topology delta. */
    parameterIds?: readonly string[];
    nodes: AudioNode[];
    inputNode: AudioNode;
    outputNode: AudioNode;
    /** Dedicated Worker instances owned by this loaded device, separate from AudioWorklet processors. */
    workerInstances?: number;
    /** Treat a stable proxy as a source even though GainNode accepts input. */
    isGenerator?: boolean;
    bypassed?: boolean;
    /** Stop oscillators and release resources when the device is removed. */
    dispose?: () => void;
    /** Loudness read surface carried by analyzer devices that expose one. */
    lufsMeter?: BuiltinLufsMeterReader;
    /** Current processor-owned lifecycle state when this device has adopted the shared contract. */
    processorLifecycle?: () => AudioProcessorLifecycleState | null;
    /** Unified controller for all device types */
    controller?: DeviceController;
    /** Controls for native Rust/WASM DSP devices (param updates via MessagePort) */
    nativeDspControls?: {
        setParam: (name: string, value: number) => void;
        setBypass: (bypassed: boolean) => void;
    };
    /** Controls for the Fermenter synthesizer (MIDI + param updates via MessagePort) */
    fermenterControls?: {
        ready: boolean;
        /** `channel` is the MPE member channel that owns the note; 0 is non-MPE. */
        noteOn: (note: number, velocity: number, sampleFrame?: number, channel?: number) => void;
        /** Omitting `channel` releases every voice at that pitch, as before. */
        noteOff: (note: number, sampleFrame?: number, channel?: number) => void;
        /**
         * MPE per-note expression in engine units — bend in semitones, pressure
         * 0..1, timbre/CC74 slide -1..1 (audit MD-2). Addressed by (channel,
         * note) so a ringing release tail or a second member channel at the
         * same pitch is left alone. Reached only through
         * `applyNoteExpression`, which owns the wire-unit conversion for both
         * the live and the scheduled path.
         */
        noteExpression: (request: NoteExpressionRequest) => void;
        allNotesOff: () => void;
        setParam: (name: string, value: number | number[], sampleFrame?: number) => void;
        setPatch?: (patch: Record<string, unknown>) => void;
        setBypass: (bypassed: boolean) => void;
        destroy: () => void;
    };
    /** Controls for the Toaster drum machine (MIDI + param updates via MessagePort) */
    toasterControls?: {
        ready: boolean;
        noteOn: (
            pad: number,
            velocity: number,
            midiNote?: number,
            sampleFrameOrOptions?: number | ToasterNoteOnOptions
        ) => void;
        noteOff: (pad: number, sampleFrame?: number, channel?: number, voiceId?: number) => void;
        scheduleHit: (hit: ToasterScheduledHit) => void;
        cancelScheduled: () => void;
        allNotesOff: () => void;
        setFillActive: (active: boolean) => void;
        setParam: (name: string, value: number) => void;
        setPadParam: (pad: number, name: string, value: number) => void;
        setPadDryRouted: (pad: number, routed: boolean) => void;
        setBypass: (bypassed: boolean) => void;
        connectPadOutput?: (pad: number, dest: AudioNode) => void;
        disconnectPadOutput?: (pad: number, dest: AudioNode) => void;
        destroy: () => void;
    };
    /** Controls for the Grand Boule piano (MIDI + pedals + param updates via MessagePort) */
    grandBouleControls?: {
        ready: boolean;
        /** Aborted when this particular live body is retired. */
        retirement?: AbortSignal;
        noteOn: (midiNote: number, velocity: number, sampleFrame?: number, channel?: number) => void;
        /**
         * Release the note. `releaseVelocity` is the normalized (0..1) MIDI
         * note-off velocity; it is threaded to the engine worker so the release
         * dynamic is not dropped at the control boundary. Defaults to 0 (no
         * release dynamic) when the controller omits it. `sampleFrame` stays the
         * second positional arg so the shared worklet-synth scheduling path
         * (`scheduleMidiNotes`) can call `noteOff(note, sampleFrame)` uniformly
         * across fermenter / grand-boule / levain.
         */
        noteOff: (midiNote: number, sampleFrame?: number, releaseVelocity?: number, channel?: number) => void;
        /**
         * MPE per-note expression (audit MD-2). Grand Boule sounds bend only —
         * pressure and slide are dropped at the engine, and its registry entry
         * advertises pitch bend alone so the editor never offers those lanes.
         */
        noteExpression: (request: NoteExpressionRequest) => void;
        setParam: (name: string, value: number, sampleFrame?: number) => void;
        /** `stored` marks a move stored clip playback posts, so `discardStoredPedals` can drop it while it is queued. */
        setSustain: (position: number, sampleFrame?: number, stored?: boolean) => void;
        setUnaCorda: (engaged: boolean, sampleFrame?: number, stored?: boolean) => void;
        setSostenuto: (engaged: boolean, sampleFrame?: number, stored?: boolean) => void;
        /** Drop every queued pedal move stored playback posted; a performer's queued moves stay. */
        discardStoredPedals?: () => void;
        noteOnMidi2: (midiNote: number, velocity16bit: number, pitchOffsetQ24: number) => void;
        setTemperament: (index: number) => void;
        allNotesOff: () => void;
        startPreviewNote: (midiNote: number, velocity: number) => (() => void) | undefined;
        setBypass: (bypassed: boolean) => void;
        destroy: () => void;
    };
    /**
     * Controls for the Crumbs sampler/slicer (MIDI + param updates via
     * MessagePort).
     *
     * No `noteExpression`: `CrumbsEngine` has no per-note bend, pressure or
     * timbre path, so Crumbs sounds no expression in `LiveNoteControlsByDeviceType` and the
     * editor never offers those lanes for it. `channel` scopes scheduled
     * notes by their MIDI channel, and `voiceId` scopes a live source-owned
     * voice at the same pitch and channel; a release without either keeps the
     * legacy pitch-wide behaviour.
     */
    crumbsControls?: {
        ready: boolean;
        startPadAudition: (note: number, velocity: number) => (() => void) | undefined;
        noteOn: (
            note: number,
            velocity: number,
            sampleFrame?: number,
            channelOrOptions?: number | CrumbsNoteOnOptions
        ) => void;
        noteOff: (note: number, sampleFrame?: number, channel?: number, voiceId?: number) => void;
        allNotesOff: () => void;
        setParam: (name: string, value: number) => void;
        setMode: (mode: string) => void;
        refreshSample?: () => void;
        setBypass: (bypassed: boolean) => void;
        destroy: () => void;
    };
    /** Controls for the Levain suite (MIDI + CC + param updates via MessagePort) */
    levainControls?: {
        ready: boolean;
        noteOn: (
            note: number,
            velocity: number,
            sampleFrame?: number,
            channelOrOptions?: number | LevainNoteOnOptions
        ) => void;
        noteOff: (note: number, sampleFrame?: number, channel?: number) => void;
        /** MPE per-note expression in engine units — see `fermenterControls.noteExpression`. */
        noteExpression: (request: NoteExpressionRequest) => void;
        allNotesOff: () => void;
        /** `stored` marks a move stored clip playback posts, so `discardStoredCc` can drop it while it is queued. */
        handleCc: (cc: number, value: number, sampleFrame?: number, stored?: boolean) => void;
        /** Drop every queued controller move stored playback posted; a performer's queued moves stay. */
        discardStoredCc?: () => void;
        setParam: (name: string, value: number) => void;
        setBypass: (bypassed: boolean) => void;
        destroy: () => void;
    };
    /** Controls for the Knead pitch processor (blob sync + param updates via MessagePort) */
    kneadControls?: {
        ready: boolean;
        updateState: (clips: Record<string, unknown>) => void;
        setParam: (name: string, value: number | number[]) => void;
        setBypass: (bypassed: boolean) => void;
        destroy: () => void;
    };
    /** Controls for the Scoring tuner (microtonal scale import via MessagePort) */
    scoringControls?: {
        importScala: (text: string) => Promise<{ ok: boolean; name?: string }>;
        importTun: (text: string) => Promise<{ ok: boolean; name?: string }>;
    };
};

/**
 * The Toaster drum machine's runtime control surface, as attached to a loaded
 * device node. Exposed as a named port so foreign modules (e.g. Toaster) can
 * receive it from an AudioEngine use case without reaching into strip internals.
 */
export type ToasterDeviceControls = NonNullable<BuiltinDeviceNode['toasterControls']>;

export type MidiFxNode = {
    id: string;
    type: 'arp' | 'velocity' | 'probability';
    bypassed: boolean;
    parameterValues: Record<string, number>;
};
