import { type ModulationStoreState } from '#/modules/Automation/stores';

import {
    type DeviceControllerRequest,
    type DeviceNoteExpressionRequest,
} from '../../repositories/deviceStrategy/AudioDeviceStrategy';
import { type DeviceNodeEntry } from '../buildDeviceChain';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';
import { type projectNoteExpressionCurves } from '../noteExpression/projectNoteExpressionCurves';

import { type RenderLockHolder } from './exportCancellationState';

/** One MIDI note resolved into the render's sample endpoints and stored expression facts. */
export type ScheduledMidiNote = {
    id: string;
    pitch: number;
    velocity: number;
    startSamples: number;
    endSamples: number;
    toasterPadIndex: number;
    articulationId?: number;
    channel?: number;
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    pitchBendRangeSemitones?: number;
    /** The note's projected start, from which its recorded expression curves are placed. */
    startBeat: number;
    /** The note's projected end as written, past any cut the render region makes. */
    endBeat: number;
    /** How far into the note `startBeat` is when a clip cut took its head off; the curves count from the note's start. */
    beatsIntoNote?: number;
    recordedOwnBendBeat?: number;
    expression?: NonNullable<Parameters<typeof projectNoteExpressionCurves>[0]['note']['expression']>;
    clipGain: number;
};

type PendingWorkletEventAddress = {
    /** Seconds into the render at which the event applies. */
    time: number;
    pitch: number;
};

/** A pending note-on or note-off for a worklet instrument. */
export type PendingNoteWorkletEvent = PendingWorkletEventAddress & {
    type: 'on' | 'off';
    velocity: number;
    instrumentControls: NonNullable<DeviceNodeEntry['instrumentControls']>;
    isToaster: boolean;
    /** For Toaster child tracks: fixed pad index (0-15). -1 means derive from pitch. */
    toasterPadIndex: number;
    /**
     * MPE member channel the note was recorded on, carried on the note-off as
     * well as the note-on. Live playback passes it to both; a bounce that
     * dropped it released every voice at that pitch, so an overlapping unison
     * on two member channels collapsed in the export but not in the session.
     */
    channel?: number;
    /** Levain-only per-note voice articulation, resolved from MIDI project truth. */
    articulationId?: number;
};

/**
 * A pending MPE expression update for a worklet instrument, in engine units.
 *
 * It carries its own dispatcher rather than reusing `instrumentControls`, which
 * only ever exposed `noteOn`/`noteOff`. Expression reaches a device through the
 * strategy's optional expression surface, so an event of this kind exists only
 * for an instrument that genuinely voices it.
 *
 * `channel` is required here, unlike on a note: expression is addressed per note
 * *instance*, and an engine matches it against a voice still held on that member
 * channel. There is no "any channel" reading of an expression update.
 */
export type PendingExpressionWorkletEvent = PendingWorkletEventAddress & {
    type: 'expression';
    channel: number;
    dispatch: (request: DeviceNoteExpressionRequest) => void;
    bendSemitones: number;
    pressure: number;
    slide: number;
};

/**
 * A pending stored controller move (a pedal, a mod wheel) for a worklet
 * instrument whose engine honours one. It carries its own dispatcher for the
 * reason expression does: a controller reaches a device through the strategy's
 * optional surface, so an event of this kind exists only for an instrument that
 * takes it. It has no pitch: a controller is addressed to the device, not a voice.
 */
export type PendingControlWorkletEvent = {
    /** Seconds into the render at which the move applies. */
    time: number;
    /**
     * `closing-control` for a move of a clip at the time its closing-line move plays, which
     * applies, in the clip's own order, ahead of other clips' controllers there.
     */
    type: 'control' | 'closing-control';
    controller: number;
    /** The 7-bit wire value the recording carries. */
    value: number;
    dispatch: (request: DeviceControllerRequest) => void;
};

/**
 * A pending event for a worklet instrument. Collected across all tracks, then
 * dispatched frame-addressed on the OfflineAudioContext as a single ordered
 * pass.
 */
export type PendingWorkletEvent = PendingNoteWorkletEvent | PendingExpressionWorkletEvent | PendingControlWorkletEvent;

/**
 * What a render actually put into the graph, accumulated as it schedules.
 *
 * An *observation*, deliberately not a prediction. Whether a clip contributes
 * sound is decided by a long chain — comping, region trimming, loop iteration,
 * groove projection dropping notes past the clip's own length, probability
 * rolls, missing buffers, zero-length windows — and any second implementation
 * of that chain is a source of truth that agrees today and drifts tomorrow.
 * Counting what survived it cannot drift, because it is the same code.
 *
 * Consumed by the freeze/bounce silence guard: "nothing was scheduled" is
 * legitimate silence whatever the reason, and the reasons never have to be
 * enumerated.
 */
export type OfflineScheduleTally = {
    /** MIDI notes handed to an instrument, after every filter the scheduler applies. */
    scheduledNotes: number;
    /**
     * Source buffers actually started — audio clips and frozen-track playback.
     * The buffers themselves, not a count: a caller that has to distinguish a
     * silent take from a broken render needs to read them, and it can do that
     * lazily rather than making every render pay for a peak scan.
     */
    scheduledBuffers: AudioBuffer[];
    /**
     * Device types release admission refused, which this render therefore
     * replaced with a silent stand-in.
     *
     * Required rather than optional, so a new caller cannot omit it and quietly
     * reopen the hole it closes: a silent-bake guard that cannot see this
     * treats a withheld instrument's silence as an ordinary silent render, and
     * `classifyRenderSilence` then abstains for any track carrying one enabled
     * automation lane. Freeze reports success, and `flattenTrack` sets
     * `devices: []` — deleting the very device reference withholding exists to
     * preserve. A withheld verdict is a fact about the build, not a guess about
     * the audio, so it must not sit behind an abstention meant for curves the
     * guard cannot model.
     */
    withheldDeviceTypes: string[];
    /**
     * The device latencies a subgraph render aligned its strips by, latent built-ins resolved from
     * their own parameters, so a caller that pins compensation for its print reads the same figures.
     */
    compensationInput?: LatencyCompensationInput;
    /**
     * The delay a subgraph render's print carries, in seconds, that it rendered as extra frames
     * (`cropPrintedLatency` or `extendByPrintedLatency`), from the same figures; 0 when it rendered none.
     */
    printedLatencySeconds?: number;
};

export type OfflineTrackStrip = {
    /**
     * The track this strip was built for.
     *
     * The live `TrackChannelStrip` has always carried it; the offline strip was
     * the one strip in the codebase that did not know which track it belonged
     * to, so every caller kept a side map to answer the question. Carrying it
     * means a strip and its id cannot be paired up wrongly by a caller.
     */
    trackId: string;
    inputNode: GainNode;
    preFaderTap: GainNode;
    faderNode: GainNode;
    vcaGainNode: GainNode;
    postFaderGain: GainNode;
    panNode: StereoPannerNode;
    panLawGain: GainNode;
    outputNode: GainNode;
    deviceEntries: DeviceNodeEntry[];
};

export type OfflineBusStrip = {
    gainNode: GainNode;
};

export type OfflineRenderOptions = {
    /** Rack captured for this render; absent reads the live rack once after acquiring the render lock. */
    modulators?: readonly ModulationStoreState['modulators'][number][];
    /** Consumed under the render lock; no cropped AudioBuffer is allocated on this route. */
    onRendered?: (
        source: Pick<AudioBuffer, 'length' | 'numberOfChannels' | 'sampleRate' | 'getChannelData'>
    ) => Promise<void>;
    /**
     * Stable eligible order and the shape of each delivered stem, before any stem render or output
     * begins. Awaited, so a consumer can refuse the export here.
     */
    onStemPlan?: (
        trackIds: readonly string[],
        shape: { frameCount: number; channelCount: number }
    ) => void | Promise<void>;
    /** Awaited before the next stem render. The borrowed PCM must not escape this call. */
    onStem?: (
        trackId: string,
        source: Pick<AudioBuffer, 'length' | 'numberOfChannels' | 'sampleRate' | 'getChannelData'>,
        index: number,
        total: number
    ) => Promise<void>;
    durationBeats: number;
    sampleRate?: number;
    /** Single-rate browser WAV mixdown prepares unity-playback clip PCM at the render rate. */
    bandLimitUnityAudioClips?: boolean;
    /** Beat at which the render starts (project beat 0 by default). */
    startBeat?: number;
    /** Extra seconds rendered after the region end so reverb/delay tails can ring out. */
    tailSeconds?: number;
    onProgress?: (fraction: number) => void;
    /** Called when a non-fatal issue is detected (e.g. missing audio buffer). */
    onWarning?: (message: string) => void;
    /**
     * Stops this render alone. Unlike `cancelExport`, it never raises the process-wide cancel flag,
     * so a freeze or bounce running beside this render is not failed by it.
     */
    abortSignal?: AbortSignal;
    /**
     * Who the render holds the process-wide render lock for. Defaults to a musician's export, which
     * refuses a second render; an agent render, a measurement or a section render, yields the lock
     * to a musician's export, which stops it with a `RenderBusy` error (#4768, #5036).
     */
    lockHolder?: RenderLockHolder;
};
