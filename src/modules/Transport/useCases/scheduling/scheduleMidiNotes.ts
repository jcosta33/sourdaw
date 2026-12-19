import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { getSynthParamsForTrack } from '#/modules/Arrangement/useCases';
import {
    applyNoteExpression,
    builtinSynthVoice,
    type classifyNoteReceivingDevice,
    ensureTrackStrip,
    findMidiTransformDevice,
    findPadOutputHost,
    getAudioContext,
    getCompensationDelay,
    getCurrentTime,
    getDefaultBendRangeSemitones,
    getNoteExpressionDimensions,
    hostsPadOutputs,
    hostsStoredControllers,
    isBypassedNoteReceiver,
    isMidiTransformDevice,
    registerScheduledSource,
    resolveDrumKitBy,
    resolveDrumKitOutputGain,
    resolveLiveNoteControls,
    scheduleFaustNote,
    startNoteExpression,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat, isRecordingAutomation } from '#/modules/Automation/useCases';
import {
    frozenMidiTakeRepeats,
    midiStore,
    projectFrozenMidiTakeWindow,
    resolveFrozenMidiControllerPasses,
    selectMidiNotesForRecordingPass,
} from '#/modules/MIDI/stores';
import {
    getChordAtBeat,
    projectChannelBend,
    projectClipMidiEvents,
    projectCommittedGroove,
    resolveMidiNoteArticulationId,
    shouldPlayMidiEvent,
    transposeForChordTrack,
} from '#/modules/MIDI/useCases';
import { isBeatInClipLoopWindow, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { MAX_MIDI_DATA_7BIT, PITCH_BEND_MAX, PITCH_BEND_MIN } from '#/utils/midiData';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';
import { resolveToasterPadIndex, TOASTER_NEUTRAL_MIDI_NOTE } from '#/utils/toasterNoteProjection';
import { getToasterSwingOffsetBeats } from '#/utils/toasterSwingProjection';

import { BEAT_EPSILON, beatToSamples, samplesToBeat } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { lowerBoundMidiNoteStart } from '../../services/midiNoteBounds';
import {
    getScheduledIterationRange,
    getSourceOccurrenceOffset,
    MAX_GROOVE_STAGE_DISPLACEMENT_BEATS,
} from '../../services/midiSchedulerWindowGeometry';
import {
    forgetStoredControllersClipMuteWithheld,
    forgetStoredControllersTrackMuteWithheld,
    hasStoredControllersTrackMuteWithheld,
    noteStoredControllersClipMuteWithheld,
    noteStoredControllersTrackMuteWithheld,
    readStoredControllersClipMuteWithheld,
    storedControllerDeviceKey,
} from '../../services/storedControllerEngagement';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { schedulerSession } from '../playheadScheduler/schedulerSession';

import { detachSoundingNoteExpression } from './detachSoundingNoteExpression';
import { getScheduledMidiNoteIndex, type ScheduledMidiNote } from './getScheduledMidiNoteIndex';
import { holdNoteExpression } from './holdNoteExpression';
import { keepHeldNoteExpressionOnReceiver } from './keepHeldNoteExpressionOnReceiver';
import { kitSwing } from './kitSwing';
import { listMutedMidiClips } from './listMutedMidiClips';
import { prepareYeastTrackNotes, type PreparedYeastTrackNotes } from './prepareYeastTrackNotes';
import { releaseUnrestoredStoredControllers } from './releaseUnrestoredStoredControllers';
import { relocateHeldNoteExpression } from './relocateHeldNoteExpression';
import { resolveChannelBendClips } from './resolveChannelBendClips';
import { resolveDrumKit } from './resolveDrumKit';
import { resolveMidiWindowClips } from './resolveMidiWindowClips';
import { resolvePlaybackNoteReceiver } from './resolvePlaybackNoteReceiver';
import { resolveStoredControllerClips } from './resolveStoredControllerClips';
import { restoreStoredControllers } from './restoreStoredControllers';
import { createSameFramePostQueue, type SameFramePostQueue } from './sameFramePostQueue';
import { scheduleFrozenTrack } from './scheduleFrozenTrack';
import { scheduleStoredControllers } from './scheduleStoredControllers';
import { selectMidiNotesForLoopWindow } from './selectMidiNotesForLoopWindow';
import { takeHeldNoteExpression } from './takeHeldNoteExpression';
import { trackMidiFxWindow } from './trackMidiFxPassCache';

import type { PreparedInitialMidiWindow } from './prepareInitialMidiWindow';
import type { LiveYeastNote } from './processLiveYeastTrackBlock';
import type { SchedulerCancellation } from './schedulerCancellation';

type NoteReceivingInstrumentKind = NonNullable<ReturnType<typeof classifyNoteReceivingDevice>>;

function collectEnabledBusIds(tracks: readonly Track[]): ReadonlySet<string> {
    return new Set(
        tracks.filter((candidate) => candidate.kind === 'bus' && !candidate.disabled).map((candidate) => candidate.id)
    );
}

function shouldWithholdTrackMidi(track: Track, busTrackIds: ReadonlySet<string>): boolean {
    if (track.disabled) {
        return true;
    }
    return track.muted && !track.sends.some((send) => send.preFader && busTrackIds.has(send.busId));
}

// A Toaster child's notes go to its parent's kit, whatever else the parent's
// chain holds; only this parent arm looks for a toaster outside the receiver.
function findToasterDevice<TDevice extends { type: string }>(devices: readonly TDevice[]): TDevice | undefined {
    return findPadOutputHost(devices);
}

// The receiver of a track's own notes when it is of one family, else undefined.
// The note loop and `resolveNoteVoicingDevice` both read the one receiver
// `resolvePlaybackNoteReceiver` chooses, so they cannot name different devices.
function findReceiverOfKind<TDevice extends { type: string }>(
    devices: readonly TDevice[],
    kind: NoteReceivingInstrumentKind
): TDevice | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    return receiver?.kind === kind ? receiver.device : undefined;
}

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];
type SchedulerTrackStrip = ReturnType<typeof ensureTrackStrip>;

/** The instrument that plays a track's notes now, undefined when it is bypassed or the track has none. */
function resolvePlaybackReceiverId(devices: SchedulerTrack['devices']): string | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    return isBypassedNoteReceiver(receiver) ? undefined : receiver?.device.id;
}

/** The buffer a frozen track plays in place of its instrument, undefined when the instrument plays. */
function frozenBufferIdOf(track: SchedulerTrack): string | undefined {
    return track.freezeState.status === 'frozen' ? track.freezeState.frozenBufferId : undefined;
}

/**
 * The toaster a track's notes are dispatched to, when one has live controls: the
 * track's own when it is the track's receiving instrument, or its parent's when the
 * parent carries one (a child is a pad of the parent's kit, numbered among the
 * parent's children).
 */
function resolveToasterTarget(
    track: SchedulerTrack,
    tracks: readonly SchedulerTrack[],
    strip: SchedulerTrackStrip
): {
    ownerTrack: SchedulerTrack;
    device: SchedulerTrack['devices'][number];
    pad: number;
    controls: ToasterControls;
} | null {
    let ownerTrack = track;
    let device = findReceiverOfKind(track.devices, 'toaster');
    let pad = -1;
    const parentTrack = track.parentId ? tracks.find((candidate) => candidate.id === track.parentId) : undefined;
    const parentDevice = parentTrack ? findToasterDevice(parentTrack.devices) : undefined;
    if (parentTrack && parentDevice) {
        ownerTrack = parentTrack;
        device = parentDevice;
        pad = tracks.filter((candidate) => candidate.parentId === parentTrack.id).findIndex((c) => c.id === track.id);
    }
    if (!device) {
        return null;
    }
    const toasterDevice = device;
    const ownerStrip = ownerTrack.id === track.id ? strip : ensureTrackStrip(ownerTrack.id);
    const node = ownerStrip.deviceNodes.find(
        (data) => data.deviceId === toasterDevice.id || hostsPadOutputs(data.type)
    );
    return node?.toasterControls ? { ownerTrack, device: toasterDevice, pad, controls: node.toasterControls } : null;
}

/**
 * The device and node a track's stored controllers are posted to, or null when the
 * window would post them nowhere. The one decision the window and a relocation's
 * restore (inside a clip or across a gap) share: only the instruments that honour
 * stored controllers take any, and only through the note path's own dispatch, so a
 * Yeast-routed, drum-kit or Toaster track, or one whose instrument has no node,
 * sends its notes elsewhere and its controllers nowhere.
 */
function resolveStoredControllerDevice(
    sourceTrack: SchedulerTrack,
    instrumentTrack: SchedulerTrack,
    tracks: readonly SchedulerTrack[]
): { device: SchedulerTrack['devices'][number]; node: SchedulerTrackStrip['deviceNodes'][number] } | null {
    if (
        sourceTrack.devices.some((candidate) => isMidiTransformDevice(candidate.type)) ||
        instrumentTrack.devices.some((candidate) => isMidiTransformDevice(candidate.type))
    ) {
        return null;
    }
    const strip = ensureTrackStrip(instrumentTrack.id);
    if (resolveToasterTarget(instrumentTrack, tracks, strip)) {
        return null;
    }
    const device = findReceiverOfKind(instrumentTrack.devices, 'worklet-synth');
    if (!device || !hostsStoredControllers(device.type)) {
        return null;
    }
    const node = strip.deviceNodes.find((candidate) => candidate.deviceId === device.id);
    return node ? { device, node } : null;
}

/**
 * The node-backed device on this rack that would voice the track's notes.
 *
 * It is the track's receiving instrument (`resolvePlaybackNoteReceiver`, the
 * first note-accepting instrument in chain order) when that instrument needs a
 * node: a Toaster, a worklet synth or a Faust instrument. A device further back
 * is never in the note's signal path, so it must not answer questions about the
 * device it does not stand in for.
 *
 * Effects never answer. A MIDI track whose rack holds only effects is *supposed*
 * to reach the builtin fallback synth, so letting an effect answer would invent
 * a new defect rather than fix one — the same MD-4 shape `acceptsNotes` prevents
 * offline.
 *
 * A drum kit or built-in synth receiver answers nothing: both are voiced without
 * a node, so admission of a node never decides whether they sound. Whether
 * admission should gate sample kits at all is a separate question about a
 * separate mechanism.
 *
 * Resolved without consulting `strip.deviceNodes`, which is what keeps this
 * answerable for a device that has no node. When the receiver's node is missing
 * for an environment reason, the note loop reaches the fallback synth, which is
 * the behaviour we intend to keep.
 */
function resolveNoteVoicingDevice<TDevice extends { type: string }>(devices: readonly TDevice[]): TDevice | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    if (!receiver || receiver.kind === 'drum' || receiver.kind === 'builtin-synth') {
        return undefined;
    }
    return receiver.device;
}

type NoteVoicingLookupTrack = {
    id: string;
    parentId?: string | null;
    devices: readonly { type: string }[];
};

/**
 * The device that would voice this track's notes, when the build refuses to
 * provide it.
 *
 * Asked of release admission rather than of `strip.deviceNodes`, and the
 * difference is the whole point. A node can be missing because the device is
 * withheld or because it failed to construct for an environment reason — a
 * missing wasm asset, an unavailable worklet — and those two must not share an
 * outcome. A runtime failure keeps the behaviour it has always had, including
 * the fallback synth, because the device was supposed to work and the user can
 * fix it. A withheld device is never going to work in this build, so voicing
 * its part on a sawtooth misrepresents the project every time it is played.
 *
 * It takes the track rather than a device list because for one topology the
 * voicing device is not on the track at all. A toaster child's notes are
 * dispatched to the *parent's* toaster device — the note loop reassigns
 * `toasterOwnerTrack` to `track.parentId` — so a lookup over `track.devices`
 * alone would answer "nothing withheld" for a child under a withheld toaster
 * and hand its part straight to the fallback synth. That is the defect this
 * whole guard exists to close, so it must not survive in a corner of it.
 *
 * The track's own devices are asked first, and the parent only if they answer
 * nothing.
 *
 * **A result here is not a claim that the track is silent.** It names the
 * withheld device the track would otherwise have been voiced on, and its only
 * sanctioned use is the terminal fallback branch: suppressing the builtin synth
 * and the `getSynthParamsForTrack` call that configures it. Do not read it as
 * audibility anywhere else, because for one topology the track sounds with this
 * set — a child whose own rack holds a withheld instrument, under a parent
 * carrying an *admitted* toaster with a live node. The own arm returns the
 * child's device, but the dispatch gives the parent's toaster precedence over
 * the child's whole rack: the parent branch reassigns `toasterDevice`, and both
 * the worklet and Faust categories are gated on `!toasterRoute`. So the notes
 * audibly reach the toaster while this reports a withheld device.
 *
 * That is the right sound — the toaster is what the dispatch selects — and it is
 * harmless today only because both consumers sit on a branch the toaster route
 * preempts. A second consumer that treats this as "the track is silent", a
 * warning or a freeze refusal, would be wrong about exactly that track. Such a
 * consumer needs the dispatch's precedence, not this flag.
 */
function findWithheldNoteVoicingDevice(
    track: NoteVoicingLookupTrack,
    tracks: readonly NoteVoicingLookupTrack[]
): { type: string } | undefined {
    // The device the dispatch would actually select — not whichever withheld
    // device happens to be findable. Asking the second question suppresses the
    // fallback over a device that was never going to be reached, which takes an
    // admitted instrument that merely failed to construct and strips it of the
    // fallback this guard exists to preserve for it.
    const own = resolveNoteVoicingDevice(track.devices);
    if (own && !isDeviceReleaseAdmitted(own.type)) {
        return own;
    }
    if (!track.parentId) {
        return undefined;
    }
    // Mirrors the note loop's own parent resolution: a parent counts as the
    // owner only when it actually carries a toaster device.
    const parentTrack = tracks.find((candidate) => candidate.id === track.parentId);
    const parentToaster = parentTrack ? findToasterDevice(parentTrack.devices) : undefined;
    if (!parentToaster || isDeviceReleaseAdmitted(parentToaster.type)) {
        return undefined;
    }
    return parentToaster;
}

/** Toaster parent-device note controls shape (local — cross-module model isolation). */
type ToasterControls = {
    noteOn: (pad: number, velocity: number, pitchNote: number, sampleFrame?: number) => void;
};

/** Local view of the built-in synth's MPE params (cross-module model isolation). */
type ScheduledMpeParams = {
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    pitchBendRangeSemitones?: number;
};

type SelectMidiNotesForSchedulerWindowInput = {
    notes: readonly ScheduledMidiNote[];
    iterationStartBeat: number;
    midiOffsetBeats: number;
    fromBeat: number;
    toBeat: number;
};
// Clip and sequencer groove each move a note by at most 0.25 beats, so one beat
// is twice their combined legal displacement and cannot discard a note that
// either groove stage could move into the current scheduler grain.
const MIDI_NOTE_GROOVE_LOOKAROUND_BEATS = 1;
function selectMidiNotesForSchedulerWindow({
    notes,
    iterationStartBeat,
    midiOffsetBeats,
    fromBeat,
    toBeat,
}: SelectMidiNotesForSchedulerWindowInput): readonly ScheduledMidiNote[] {
    const { maxDurationBeats, orderByNote, sortedNotes } = getScheduledMidiNoteIndex(notes);
    const schedulesClipBoundary = iterationStartBeat >= fromBeat && iterationStartBeat < toBeat;
    const leadingIntervalLookbehindBeats = schedulesClipBoundary ? maxDurationBeats : 0;
    const sourceStartBeat =
        fromBeat -
        iterationStartBeat +
        midiOffsetBeats -
        MIDI_NOTE_GROOVE_LOOKAROUND_BEATS -
        leadingIntervalLookbehindBeats;
    const sourceEndBeat = toBeat - iterationStartBeat + midiOffsetBeats + MIDI_NOTE_GROOVE_LOOKAROUND_BEATS;
    const startIndex = lowerBoundMidiNoteStart(sortedNotes, sourceStartBeat);
    const endIndex = lowerBoundMidiNoteStart(sortedNotes, sourceEndBeat);
    const candidates = sortedNotes.slice(startIndex, endIndex);
    candidates.sort((left, right) => orderByNote.get(left)! - orderByNote.get(right)!);
    return candidates;
}

/**
 * The built-in synth's MPE params for a scheduled note, or `undefined` when the
 * note carries no expression at all.
 *
 * The bend range rides along only when there is a bend to interpret. A range on
 * a note that never bent describes nothing, the synth never reads it, and
 * emitting it anyway makes every exact-shape assertion downstream pin a
 * fallback instead of a decision (audit MD-8).
 */
function clampOptional(value: number | undefined, min: number, max: number): number | undefined {
    return value === undefined ? undefined : Math.min(max, Math.max(min, value));
}

function resolveScheduledMpeParams(note: ScheduledMpeParams): ScheduledMpeParams | undefined {
    const hasExpression = note.pressure !== undefined || note.slide !== undefined || note.pitchBend !== undefined;
    if (!hasExpression) {
        return undefined;
    }

    const params: ScheduledMpeParams = {
        pressure: clampOptional(note.pressure, 0, MAX_MIDI_DATA_7BIT),
        slide: clampOptional(note.slide, 0, MAX_MIDI_DATA_7BIT),
        pitchBend: clampOptional(note.pitchBend, PITCH_BEND_MIN, PITCH_BEND_MAX),
    };
    if (note.pitchBend !== undefined) {
        params.pitchBendRangeSemitones = clampOptional(
            note.pitchBendRangeSemitones ?? getDefaultBendRangeSemitones(),
            0,
            127
        );
    }
    return params;
}

type PostNoteExpressionInput = {
    posts: SameFramePostQueue;
    trackId: string;
    pitch: number;
    channel: number;
    sampleFrame: number;
    expression: ScheduledMpeParams | undefined;
};

/**
 * Queue one expression update for a held note, in the window's same-frame order
 * (after the note-on at its frame). It carries the bend range the bend was
 * recorded under, and only when there is a bend, as the start event always has.
 */
function postNoteExpression({
    posts,
    trackId,
    pitch,
    channel,
    sampleFrame,
    expression,
}: PostNoteExpressionInput): void {
    posts.add('expression', sampleFrame, () =>
        applyNoteExpression({
            trackId,
            note: pitch,
            channel,
            expression: {
                pressure: expression?.pressure,
                slide: expression?.slide,
                pitchBend: expression?.pitchBend,
            },
            sampleFrame,
            bendRangeSemitones: expression?.pitchBendRangeSemitones,
        })
    );
}

type PlaceSamplesOnClockInput = {
    startSamples: number;
    accumulatedSamples: number;
    sampleRate: number;
    compensation: number;
    /**
     * The audio-clock time `accumulatedSamples` stands for. The context's clock when absent; a note that is
     * moved on by later windows passes the time it started at, so its changes stay on the clock its release
     * was placed on instead of sliding with the playhead.
     */
    currentTime?: number;
};

/**
 * The audio-clock time and sample frame an event `startSamples` into the
 * timeline is posted at. Notes and stored controllers both place themselves
 * through this, so a controller and a note on one beat get the same frame.
 */
function placeSamplesOnClock({
    startSamples,
    accumulatedSamples,
    sampleRate,
    compensation,
    currentTime = getCurrentTime(),
}: PlaceSamplesOnClockInput): { time: number; sampleFrame: number } {
    const time = currentTime + (startSamples - accumulatedSamples) / sampleRate + compensation;
    return { time, sampleFrame: Math.round(time * sampleRate) };
}

/**
 * Emit every MIDI event whose start beat falls in the half-open window
 * `[fromBeat, toBeat)`.
 *
 * `fromBeat` is the scheduler's monotonic high-water mark: the transport passes
 * `schedulerSession.lastScheduledBeat`, which is exactly where the previous
 * window ended, so a note already emitted can never be emitted twice.
 *
 * `opensAtRelocation` marks a window whose `fromBeat` is where already-rolling
 * playback was just relocated to (a loop wrap, a follow-action jump), not the
 * continuation of the previous window. It additionally restores every stored
 * controller to the value in force at `fromBeat` and lifts those left engaged
 * that nothing is in force for there, at the frame `fromBeat` lands on.
 *
 * `eventSchedulingAnchor` is the time `accumulatedPosition` stands for, retained
 * across buffer preparation and MIDI awaits. It is separate from the initial-only
 * buffer anchor so rolling frozen sources keep their existing head and floor clocks.
 *
 * A transport start or a user seek is not a relocation in this sense. A track that
 * schedules again after a track or clip mute withheld its stored controllers gets
 * the same restore in that window.
 */
export async function scheduleMidiNotes(
    fromBeat: number,
    toBeat: number,
    accumulatedPosition: number,
    scheduledFrozenTracks: Set<string>,
    activeAudioSources: AudioBufferSourceNode[],
    transport: TransportState,
    currentTempo: number,
    cancellation?: SchedulerCancellation,
    opensAtRelocation = false,
    preparedInitialWindow?: PreparedInitialMidiWindow,
    initialSchedulingAnchor?: number,
    eventSchedulingAnchor = initialSchedulingAnchor,
    onTrackComplete?: (trackId: string) => void
): Promise<void> {
    const midiFxWindow = trackMidiFxWindow(fromBeat, toBeat);
    const isCurrent = () => (cancellation?.isCurrent() ?? true) && (preparedInitialWindow?.isCurrent() ?? true);
    if (preparedInitialWindow && !isCurrent()) {
        return;
    }
    if (
        preparedInitialWindow &&
        (preparedInitialWindow.fromBeat !== fromBeat || preparedInitialWindow.toBeat !== toBeat)
    ) {
        throw new Error('Prepared MIDI window does not match the initial emission');
    }
    // A relocation is not a continuation: the changes a note's own curves parked belong to the pass it
    // leaves, and must not bend the notes the next pass starts at their pitch. A relocation that silences
    // the notes (a late wrap, a jump, an edit) has forgotten the registry before this window; the
    // scheduled seam leaves them sounding, so the ones that follow the channel bend are carried into the
    // pass this window opens (`carrySoundingNotes`), on every track whatever its window does.
    const soundingAtRelocation = opensAtRelocation ? detachSoundingNoteExpression() : undefined;
    const tracks = trackStore.value?.tracks;
    const midiState = midiStore.value;
    if (!tracks || !midiState) {
        return;
    }
    const voice = builtinSynthVoice.read('scheduleMidiNotes');

    // The frozen path's window floor (#4784) binds on the same emissions the
    // audio-clip twin's does — a wrap handover or a landing, where the window
    // opens at a boundary the playhead stands at or behind — never on a
    // steady-state window, whose first beat sits a look-ahead ahead of the
    // playhead and would hold a late join silent. A frozen track first becoming
    // schedulable mid-handover floors too: the playhead sits below loopStart
    // while a seam is pending or just recorded.
    const floorsToWindowStart =
        fromBeat <= accumulatedPosition ||
        (transport.isLooping === true && fromBeat === transport.loopStart) ||
        (transport.isLooping === true &&
            accumulatedPosition < transport.loopStart &&
            (schedulerSession.pendingSeam !== null || schedulerSession.lastLoopSeamAudioTime !== null));
    const changes = tempoMapStore.value?.changes ?? [];
    const automationLanes = automationStore.value?.lanes ?? [];
    // #4924 — a segment re-anchored behind its owning window is stale when its
    // audible onset, not its raw beat, is behind the event clock. Positive
    // compensation can put that onset in the future even when the raw beat has
    // passed; the per-note gate below compares both on the same compensated
    // clock as the actual emission. `BEAT_EPSILON` absorbs the wrap re-anchor's
    // modulo round-trip noise, so a landing on the clock reads as due.
    //
    // A continuing window the scheduler admitted overdue opens behind the
    // clock and still plays what it owns late; only content landing behind the
    // window start is stale there. A relocation opens at its destination, so
    // the clock alone decides. The independent raw floor still drops material
    // beyond the clip/groove ownership reach.
    const clockFloorBeat = opensAtRelocation ? accumulatedPosition : Math.min(accumulatedPosition, fromBeat);
    const rawSegmentFloorBeat = fromBeat - MAX_GROOVE_STAGE_DISPLACEMENT_BEATS - BEAT_EPSILON;
    // #4591 — the MIDI twin of scheduleAudioClips' cue-send rule: the strip's
    // mute sits downstream of the pre-fader tap, so a muted MIDI track still
    // feeds its pre-fader (cue) sends, and the offline mixdown schedules those
    // tracks (`resolveOfflineMixAudibility`). Skipping every muted track here
    // left its bus silent live while the export played the return. A
    // post-fader send dies with the mute and a send to a bus that no longer
    // exists reaches nothing, so both stay skipped, as the audio twin skips
    // them.
    const busTrackIds = collectEnabledBusIds(tracks);
    // The devices a relocating window restored, so the sweep after the tracks
    // lifts only what no track restored.
    const restoredStoredControllerDevices = new Set<string>();
    // The sample frame a beat is posted at on one track's clock, for the window's own moves and for
    // a relocation's restore alike. A caller that keeps the clock past this window freezes the time it
    // stands for (`currentTime`), as a started note does.
    const sampleFrameAtBeatOnTrack =
        (trackId: string, currentTime = eventSchedulingAnchor) =>
        (beat: number) => {
            const { sampleRate } = getAudioContext();
            return placeSamplesOnClock({
                startSamples: beatToSamples(changes, beat, transport.tempo, sampleRate),
                accumulatedSamples: beatToSamples(changes, accumulatedPosition, transport.tempo, sampleRate),
                sampleRate,
                compensation: getCompensationDelay(trackId),
                currentTime,
            }).sampleFrame;
        };
    // The beat `sampleFrameAtBeatOnTrack` places on a frame: where a note released on that frame ends in
    // this window's beats.
    const beatAtFrameOnTrack = (trackId: string, currentTime: number) => (frame: number) => {
        const { sampleRate } = getAudioContext();
        const accumulatedSamples = beatToSamples(changes, accumulatedPosition, transport.tempo, sampleRate);
        const compensation = getCompensationDelay(trackId);
        return samplesToBeat(
            changes,
            accumulatedSamples + frame - (currentTime + compensation) * sampleRate,
            transport.tempo,
            sampleRate
        );
    };
    // What a relocation's restore sends for one routed destination device, from every active track routed to it:
    // a destination inside a clip and one across a gap run the same restore.
    const resolveStoredControllerClipsForDestination = (instrumentTrack: SchedulerTrack) => {
        if (shouldWithholdTrackMidi(instrumentTrack, busTrackIds)) {
            return [];
        }
        const clips = [];
        for (const candidate of tracks) {
            let candidateWithheld = candidate.muted;
            if (candidate.id === instrumentTrack.id) {
                candidateWithheld = shouldWithholdTrackMidi(candidate, busTrackIds);
            }
            if (
                candidate.kind !== 'midi' ||
                candidate.disabled ||
                candidateWithheld ||
                frozenBufferIdOf(candidate) ||
                candidate.devices.some((device) => isMidiTransformDevice(device.type))
            ) {
                continue;
            }
            if (resolveMidiOutputDestinationTrack(tracks, candidate)?.id !== instrumentTrack.id) {
                continue;
            }
            clips.push(
                ...resolveStoredControllerClips({
                    trackId: candidate.id,
                    clips: candidate.clips,
                    ccByClipId: midiState.ccByClipId,
                })
            );
        }
        return clips;
    };
    const restoreStoredControllersOnTrack = (
        instrumentTrack: SchedulerTrack,
        target: NonNullable<ReturnType<typeof resolveStoredControllerDevice>>,
        queue: ReturnType<typeof createSameFramePostQueue>
    ): void => {
        const key = storedControllerDeviceKey(instrumentTrack.id, target.device.id);
        if (restoredStoredControllerDevices.has(key)) {
            return;
        }
        restoreStoredControllers({
            trackId: instrumentTrack.id,
            device: target.device,
            node: target.node,
            clips: resolveStoredControllerClipsForDestination(instrumentTrack),
            atBeat: fromBeat,
            windowToBeat: toBeat,
            sampleFrameAtBeat: sampleFrameAtBeatOnTrack(instrumentTrack.id),
            queue,
        });
        restoredStoredControllerDevices.add(key);
    };
    // A relocation that lands where a track has no clip playing still carries what its earlier clips
    // left, as continuous playback does, on the device the window would route stored controllers to; a
    // posted device the scheduler no longer routes to is left to the release sweep. A track resuming
    // after a mute is owed the same restore wherever it resumes, and so is each note it left sounding:
    // the window that ends the mute gives it the bend in force then, whether or not a clip plays in it.
    const settleGapWindow = (
        track: SchedulerTrack,
        instrumentTrack: SchedulerTrack,
        resumesAfterMute: boolean
    ): void => {
        let target: ReturnType<typeof resolveStoredControllerDevice> = null;
        if (opensAtRelocation || resumesAfterMute) {
            target = resolveStoredControllerDevice(track, instrumentTrack, tracks);
        }
        if (!target && !resumesAfterMute) {
            return;
        }
        const queue = createSameFramePostQueue();
        if (resumesAfterMute) {
            postHeldNoteExpression(track, instrumentTrack, queue, resumesAfterMute);
        }
        if (target) {
            restoreStoredControllersOnTrack(instrumentTrack, target, queue);
        }
        queue.flush(isCurrent);
    };
    // Whether this window is the one a track schedules again in after a mute kept its stored controllers
    // from earlier windows of this playback: the device still holds what it last received, so the window
    // restores the value in force at its start, the chase a relocation runs. A track mute ends here
    // whatever muted clips overlap the window, because the restore leaves muted clips out. A clip mute ends
    // for each recorded clip on its own, in the first window that clip no longer withholds (unmuted, ended,
    // moved away or removed), whatever other clips stay muted. A record is forgotten as the window decides,
    // because the restore it queues is the chase that mute owed.
    const withholdsStoredControllers = (mutedClip: SchedulerTrack['clips'][number]): boolean =>
        mutedClip.startBeat < toBeat &&
        mutedClip.endBeat > fromBeat &&
        ((midiState.ccByClipId[mutedClip.id]?.length ?? 0) > 0 ||
            (midiState.pitchBendByClipId[mutedClip.id]?.length ?? 0) > 0);
    const stillWithholds = (mutedClips: readonly SchedulerTrack['clips'][number][], clipId: string): boolean => {
        for (const mutedClip of mutedClips) {
            if (mutedClip.id === clipId) {
                return withholdsStoredControllers(mutedClip);
            }
        }
        return false;
    };
    const takeResumeAfterMute = (track: SchedulerTrack): boolean => {
        const mutedClips = listMutedMidiClips(track.clips);
        let resumes = hasStoredControllersTrackMuteWithheld(track.id);
        if (resumes) {
            forgetStoredControllersTrackMuteWithheld(track.id);
        }
        const withheldClipIds = readStoredControllersClipMuteWithheld(track.id);
        if (withheldClipIds) {
            for (const clipId of withheldClipIds) {
                if (!stillWithholds(mutedClips, clipId)) {
                    forgetStoredControllersClipMuteWithheld(track.id, clipId);
                    resumes = true;
                }
            }
        }
        for (const mutedClip of mutedClips) {
            if (withholdsStoredControllers(mutedClip)) {
                noteStoredControllersClipMuteWithheld(track.id, mutedClip.id);
            }
        }
        return resumes;
    };
    // The track's channel pitch bend, which the clips hold as they are now: a bend in force when a note
    // starts, and each move while it sounds, reach the voice as its expression, because the engines bend
    // a held voice and carry no channel bend of their own, so there is nothing to reset.
    const resolveChannelBendClipsOnTrack = (track: SchedulerTrack) =>
        resolveChannelBendClips({
            trackId: track.id,
            clips: track.clips,
            ccByClipId: midiState.ccByClipId,
            pitchBendByClipId: midiState.pitchBendByClipId,
        });
    const createChannelBendReader = (track: SchedulerTrack, instrumentTrackId: string) => {
        let channelBend: ReturnType<typeof projectChannelBend> | undefined;
        return () => {
            channelBend ??= projectChannelBend({
                clips: resolveChannelBendClipsOnTrack(track),
                frameAtBeat: sampleFrameAtBeatOnTrack(instrumentTrackId),
            });
            return channelBend;
        };
    };
    // What the sounding notes of the track do in this window, the notes it started included: their own
    // curve points, the channel bend moves, and, after a mute, the expression in force when it opens. A
    // window that resumes the track or a clip after a mute lists the moves from the start of the timeline,
    // because the instrument was told none of what the mute kept from it, and a note still sounding is given
    // the bend in force.
    const postHeldNoteExpression = (
        track: SchedulerTrack,
        instrumentTrack: SchedulerTrack,
        posts: ReturnType<typeof createSameFramePostQueue>,
        resumesAfterMute: boolean
    ): void => {
        for (const { pitch, channel, change } of takeHeldNoteExpression({
            trackId: track.id,
            fromBeat,
            toBeat,
            fromFrame: sampleFrameAtBeatOnTrack(instrumentTrack.id)(fromBeat),
            readChannelBend: () =>
                projectChannelBend({
                    clips: resolveChannelBendClipsOnTrack(track),
                    frameAtBeat: sampleFrameAtBeatOnTrack(instrumentTrack.id),
                    fromBeat: resumesAfterMute ? Number.NEGATIVE_INFINITY : fromBeat,
                    toBeat,
                }),
        })) {
            postNoteExpression({
                posts,
                trackId: instrumentTrack.id,
                pitch,
                channel,
                sampleFrame: change.frame,
                expression: change.expression,
            });
        }
    };
    // The notes a relocation left sounding take the bend in force at its destination, on every track whose
    // instrument still voices them and before any track's window starts a note, whatever else that window
    // does or skips: a track muted, in a gap, or with every clip at the destination muted still has its
    // notes ringing in the instrument, and a bend left on them would be stale for as long as they ring.
    // A muted track's notes stay registered, so the chase that ends the mute reaches them. A frozen track
    // plays its buffer, not its instrument, so its notes are not carried; the instrument that voiced a
    // note and no longer does (a swap, a bypass) keeps none, and a Yeast track has none to carry.
    const carrySoundingNotes = (): void => {
        if (!soundingAtRelocation || !isCurrent()) {
            return;
        }
        const relocationClockTime = eventSchedulingAnchor ?? getCurrentTime();
        for (const track of tracks) {
            const soundingNotes = soundingAtRelocation.get(track.id);
            if (!soundingNotes || frozenBufferIdOf(track)) {
                continue;
            }
            const destinationTrack = resolveMidiOutputDestinationTrack(tracks, track);
            if (
                !destinationTrack ||
                destinationTrack.disabled ||
                (track.id !== destinationTrack.id && frozenBufferIdOf(destinationTrack))
            ) {
                continue;
            }
            const instrumentTrack = destinationTrack;
            const atFrame = sampleFrameAtBeatOnTrack(instrumentTrack.id)(fromBeat);
            const posts = createSameFramePostQueue();
            for (const { pitch, channel, expression } of relocateHeldNoteExpression({
                trackId: track.id,
                notes: soundingNotes,
                receiverId: resolvePlaybackReceiverId(instrumentTrack.devices),
                atFrame,
                frameAtBeat: sampleFrameAtBeatOnTrack(instrumentTrack.id, relocationClockTime),
                beatAtFrame: beatAtFrameOnTrack(instrumentTrack.id, relocationClockTime),
                readChannelBend: createChannelBendReader(track, instrumentTrack.id),
            })) {
                postNoteExpression({
                    posts,
                    trackId: instrumentTrack.id,
                    pitch,
                    channel,
                    sampleFrame: atFrame,
                    expression,
                });
            }
            posts.flush(isCurrent);
        }
    };
    carrySoundingNotes();
    for (const track of tracks) {
        if (!isCurrent()) {
            return;
        }
        if (track.kind !== 'midi') {
            continue;
        }
        const completeTrack = () => {
            if (isCurrent()) {
                onTrackComplete?.(track.id);
            }
        };
        const frozenBufferId = frozenBufferIdOf(track);
        if (frozenBufferId) {
            keepHeldNoteExpressionOnReceiver(track.id, undefined);
            if (shouldWithholdTrackMidi(track, busTrackIds)) {
                noteStoredControllersTrackMuteWithheld(track.id);
                completeTrack();
                continue;
            }
            // Dedup per session (same contract as scheduleAudioClips): the
            // whole frozen buffer is scheduled in a single shot anchored to the
            // absolute start time, so without the guard every 10 ms tick would
            // layer another copy of the track on top of the previous ones.
            // The key includes the frozenBufferId so an unfreeze → refreeze
            // (same track.id, new buffer) invalidates the dedup entry and the
            // refrozen render is scheduled instead of staying silent for the
            // rest of the session.
            const frozenKey = `${track.id}:${frozenBufferId}`;
            if (!scheduledFrozenTracks.has(frozenKey)) {
                const scheduled = scheduleFrozenTrack(
                    track,
                    accumulatedPosition,
                    activeAudioSources,
                    currentTempo,
                    floorsToWindowStart ? fromBeat : null,
                    initialSchedulingAnchor
                );
                if (scheduled) {
                    scheduledFrozenTracks.add(frozenKey);
                }
            }
            completeTrack();
            continue;
        }
        const destinationTrack = resolveMidiOutputDestinationTrack(tracks, track);
        if (
            !destinationTrack ||
            destinationTrack.disabled ||
            (track.id !== destinationTrack.id && frozenBufferIdOf(destinationTrack))
        ) {
            keepHeldNoteExpressionOnReceiver(track.id, undefined);
            completeTrack();
            continue;
        }
        const instrumentTrack = destinationTrack;
        // A bypass or a swap panics the notes the instrument was voicing outside the transport teardown, so
        // what a muted or gapped window left parked for them must not post to the voice that is gone, or to
        // the next note the instrument starts on that pitch.
        const playbackReceiverId = resolvePlaybackReceiverId(instrumentTrack.devices);
        keepHeldNoteExpressionOnReceiver(track.id, playbackReceiverId);
        const destinationWithheld = shouldWithholdTrackMidi(destinationTrack, busTrackIds);
        let trackWithheld = destinationWithheld;
        if (track.id !== destinationTrack.id) {
            trackWithheld = track.disabled || track.muted || destinationWithheld;
        }
        if (trackWithheld) {
            noteStoredControllersTrackMuteWithheld(track.id);
            if (track.id !== destinationTrack.id && destinationWithheld) {
                noteStoredControllersTrackMuteWithheld(destinationTrack.id);
            }
            completeTrack();
            continue;
        }

        const resumesAfterMute = takeResumeAfterMute(track);
        const activeMidiClips = resolveMidiWindowClips(track, fromBeat, toBeat);
        if (activeMidiClips.length === 0) {
            settleGapWindow(track, instrumentTrack, resumesAfterMute);
            completeTrack();
            continue;
        }

        // A kit voices the track only when a drum device is its receiving
        // instrument; the first drum device on the chain is then that receiver.
        const receivesOnDrumKit = findReceiverOfKind(instrumentTrack.devices, 'drum') !== undefined;
        let drumKitDef: ReturnType<typeof resolveDrumKitBy> = null;
        if (receivesOnDrumKit) {
            drumKitDef = resolveDrumKitBy(instrumentTrack.devices, voice.getDrumKitDefByIndex);
        }
        const drumKit = receivesOnDrumKit && !drumKitDef ? resolveDrumKit(instrumentTrack.devices) : null;
        const drumKitGain = resolveDrumKitOutputGain(instrumentTrack.devices);
        const withheldNoteVoicingDevice = findWithheldNoteVoicingDevice(instrumentTrack, tracks);
        const yeastDevice = findMidiTransformDevice(track.devices) ?? findMidiTransformDevice(instrumentTrack.devices);
        let yeastNotes: PreparedYeastTrackNotes | null | undefined;
        if (preparedInitialWindow) {
            yeastNotes = preparedInitialWindow.yeastByTrack.get(track.id);
        } else if (yeastDevice) {
            yeastNotes = await prepareYeastTrackNotes(
                track,
                activeMidiClips,
                midiState,
                fromBeat,
                toBeat,
                changes,
                transport,
                cancellation,
                yeastDevice
            );
        }
        if (yeastDevice && !yeastNotes) {
            return;
        }
        const liveYeastNotesByRoute = yeastNotes?.liveYeastNotesByRoute ?? new Map<string, LiveYeastNote[]>();
        const trackScopedYeastNoteIds = yeastNotes?.trackScopedYeastNoteIds ?? new Set<string>();

        // Every clip of this track posts through one queue, so the order a
        // frame's events reach the instrument does not depend on the clip order.
        const posts = createSameFramePostQueue();
        const storedControllerTarget = resolveStoredControllerDevice(track, instrumentTrack, tracks);
        // The whole timeline, read when the first note that can bend starts: the bend in force at its start
        // is the last move of any earlier clip.
        const readChannelBend = createChannelBendReader(track, instrumentTrack.id);
        for (const clip of activeMidiClips) {
            // A clip with no note list plays no notes; its stored controllers still play.
            const frozenSource = clip.midiTakeSource;
            const notes = frozenSource
                ? []
                : selectMidiNotesForRecordingPass(
                      midiState.notesByClipId[clip.id] ?? [],
                      clip.midiTakeRecordingPassIndex
                  );

            const clipMidiOffset = frozenSource ? 0 : (clip.midiOffsetBeats ?? 0);
            const synthParams =
                drumKit || drumKitDef || withheldNoteVoicingDevice ? null : getSynthParamsForTrack(instrumentTrack.id);
            const compensation = getCompensationDelay(instrumentTrack.id);
            const clipVisualLength = clip.endBeat - clip.startBeat;
            const loopProjection = projectClipLoopExpansion({
                clipDurationBeats: clipVisualLength,
                configuredLoopLengthBeats: clip.loopLength,
                loopEnabled: clip.loopEnabled ?? false,
            });
            const loopLen = loopProjection.loopLengthBeats;
            // A frozen take repeats on its own grid; every other looping clip
            // passes on the seams its loop anchor laid down.
            const loopPassGrid = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: !frozenSource && (clip.loopEnabled ?? false),
                loopLengthBeats: loopLen,
                iterationCount: loopProjection.iterationCount,
            });
            const frozenRepeats = frozenSource
                ? frozenMidiTakeRepeats(
                      frozenSource,
                      clip,
                      fromBeat - MIDI_NOTE_GROOVE_LOOKAROUND_BEATS,
                      Math.min(clip.endBeat, toBeat + MIDI_NOTE_GROOVE_LOOKAROUND_BEATS)
                  )
                : [];
            const firstFrozenRepeatIndex = frozenRepeats[0]?.absoluteOccurrenceIndex ?? 0;
            const scheduledIterationRange = frozenSource
                ? { startIndex: firstFrozenRepeatIndex, endIndex: firstFrozenRepeatIndex + frozenRepeats.length }
                : getScheduledIterationRange({
                      clipStartBeat: loopPassGrid.firstPassStartBeat,
                      fromBeat,
                      iterationCount: loopPassGrid.passCount,
                      loopEnabled: clip.loopEnabled ?? false,
                      loopLengthBeats: loopLen,
                      toBeat,
                  });
            const sourceOccurrenceOffset =
                getSourceOccurrenceOffset({
                    sourceStartBeat: clip.sourceStartBeat,
                    segmentStartBeat: clip.startBeat,
                    loopLength: loopLen,
                    loopEnabled: clip.loopEnabled ?? false,
                }) + loopPassGrid.passesAheadOfAnchor;
            const strip = ensureTrackStrip(instrumentTrack.id);
            const ctx = getAudioContext();
            const sr = ctx.sampleRate;
            const accumulatedSamples = beatToSamples(changes, accumulatedPosition, transport.tempo, sr);
            const clockFloorFrame = placeSamplesOnClock({
                startSamples: beatToSamples(changes, clockFloorBeat - BEAT_EPSILON, transport.tempo, sr),
                accumulatedSamples,
                sampleRate: sr,
                compensation: 0,
                currentTime: eventSchedulingAnchor,
            }).sampleFrame;

            // §154.2 — Hoist parent-track + sibling-pad resolution out of the
            // per-note loop. These are functions of (track, tracks) only and
            // never change while we iterate notes.
            // §154.3 — Pre-resolve the per-track dispatch decision so the
            // note loop is a single switch instead of 4+ device array scans
            // per note (drumKitDef | drumKit | toasterChild | workletSynth |
            // faust | default synth).
            const toasterTarget = resolveToasterTarget(instrumentTrack, tracks, strip);
            const toasterRoute = toasterTarget
                ? {
                      controls: toasterTarget.controls,
                      pad: toasterTarget.pad,
                      getSwingOffsetBeats: (noteStartBeat: number) =>
                          getToasterSwingOffsetBeats({
                              parentTrackId: toasterTarget.ownerTrack.id,
                              toasterDeviceId: toasterTarget.device.id,
                              automationMode: toasterTarget.ownerTrack.automationMode,
                              devices: toasterTarget.ownerTrack.devices,
                              lanes: automationLanes,
                              noteStartBeat,
                              evaluateAutomationValue: getAutomationValueAtBeat,
                              isAutomationRecording: isRecordingAutomation,
                              getCurrentSwingValue: (deviceId) =>
                                  kitSwing.read('scheduleMidiNotes').currentSwing(deviceId) ??
                                  toasterTarget.device.parameterValues.swing ??
                                  0,
                          }),
                  }
                : null;
            // A bypassed receiver plays none of the track's notes, as the export
            // renders none: the toaster a child's pads reach is that child's
            // receiver, and the track's own receiver otherwise.
            const receiverBypassed = toasterTarget
                ? toasterTarget.device.bypassed
                : isBypassedNoteReceiver(resolvePlaybackNoteReceiver(instrumentTrack.devices));

            const workletSynthDevice = toasterRoute
                ? null
                : (findReceiverOfKind(instrumentTrack.devices, 'worklet-synth') ?? null);
            const workletSynthEntry = workletSynthDevice ? resolveLiveNoteControls(workletSynthDevice.type) : null;
            const workletSynthNode = workletSynthDevice
                ? (strip.deviceNodes.find((data) => data.deviceId === workletSynthDevice.id) ?? null)
                : null;
            const workletSynthControls =
                workletSynthEntry && workletSynthNode
                    ? (workletSynthNode[workletSynthEntry.controlsKey] ?? null)
                    : null;

            // The `faust-` prefix is carried by every Faust module, effect or
            // instrument, so matching it took a MIDI track's notes into the
            // first Faust *effect* in the rack — freq/gain/gate written into a
            // reverb voice nothing. Because the branch below is an `else if`,
            // taking it also skipped the builtin-synth fallback, so such a
            // track was silent live while the export rendered the fallback:
            // offline picks its note target from `instrumentControls`, which
            // `buildDeviceChain` only attaches when the strategy declares
            // `acceptsNotes` — and `FaustDeviceStrategy` takes that from
            // `isFaustInstrumentModule`. The shared receiver asks the same
            // question, which is what keeps the two runtimes on the same device.
            const faustDevice =
                toasterRoute || drumKitDef || drumKit || workletSynthControls
                    ? null
                    : (findReceiverOfKind(instrumentTrack.devices, 'faust') ?? null);

            // Stored controllers join the window's queue, which posts them ahead
            // of the note-ons of their frame (so a note struck there sounds under
            // the pedal or controller it was recorded with) and behind the
            // note-offs (so a pedal does not catch a note released there). Only
            // the instruments that honour them take any, and only through the
            // note path's own dispatch: a Yeast-routed, drum-kit or Toaster track
            // sends its notes elsewhere and its controllers nowhere.
            const storedControllers =
                storedControllerTarget && !frozenSource ? midiState.ccByClipId[clip.id] : undefined;
            if (storedControllerTarget && storedControllers) {
                scheduleStoredControllers({
                    trackId: instrumentTrack.id,
                    device: storedControllerTarget.device,
                    node: storedControllerTarget.node,
                    controlChanges: storedControllers,
                    clip,
                    fromBeat,
                    toBeat,
                    sampleFrameAtBeat: sampleFrameAtBeatOnTrack(instrumentTrack.id),
                    queue: posts,
                });
            }
            if (storedControllerTarget && frozenSource) {
                for (const pass of resolveFrozenMidiControllerPasses(clip)) {
                    if (pass.controlChanges.length === 0) {
                        continue;
                    }
                    scheduleStoredControllers({
                        trackId: instrumentTrack.id,
                        device: storedControllerTarget.device,
                        node: storedControllerTarget.node,
                        controlChanges: pass.controlChanges,
                        clip: pass.clip,
                        fromBeat,
                        toBeat,
                        sampleFrameAtBeat: sampleFrameAtBeatOnTrack(instrumentTrack.id),
                        queue: posts,
                    });
                }
            }

            for (let iter = scheduledIterationRange.startIndex; iter < scheduledIterationRange.endIndex; iter++) {
                if (!isCurrent()) {
                    return;
                }
                // A frozen take counts its occurrences on its own grid, as live does.
                const absoluteOccurrenceIndex = sourceOccurrenceOffset + iter;
                const frozenRepeat = frozenRepeats[iter - firstFrozenRepeatIndex];
                if (frozenSource && !frozenRepeat) {
                    throw new Error('Invalid frozen MIDI take repeat');
                }
                const iterationStart = frozenRepeat
                    ? frozenRepeat.startBeat
                    : loopPassGrid.firstPassStartBeat + iter * loopLen;
                const yeastRouteId = `live-yeast:${track.id}:${clip.id}:${absoluteOccurrenceIndex}`;
                const applyPassMidiFx = (passNotes: readonly ScheduledMidiNote[]) =>
                    midiFxWindow({
                        track,
                        clip,
                        midiState,
                        notes: passNotes,
                        absoluteOccurrenceIndex,
                        relativeOccurrenceIndex: frozenSource ? iter : undefined,
                    });
                let iterNotes: readonly (LiveYeastNote &
                    Pick<ScheduledMidiNote, 'expression'> & { recordedOwnBendBeat?: number })[];
                if (yeastDevice) {
                    iterNotes = liveYeastNotesByRoute.get(yeastRouteId) ?? [];
                } else if (frozenSource) {
                    const window = projectFrozenMidiTakeWindow({
                        source: frozenSource,
                        fragment: clip,
                        recordingPassIndex: clip.midiTakeRecordingPassIndex,
                        absoluteOccurrenceIndex: iter,
                        fromBeat: clip.startBeat,
                        toBeat: clip.endBeat,
                    });
                    if (!window) {
                        throw new Error('Invalid frozen MIDI take window');
                    }
                    iterNotes = applyPassMidiFx(window.notes).flatMap((note) =>
                        projectCommittedGroove({
                            events: [note],
                            consumerType: 'clip',
                            consumerId: frozenSource.sourceClipId,
                        }).filter(
                            (grooved) =>
                                grooved.startBeat >= fromBeat - MIDI_NOTE_GROOVE_LOOKAROUND_BEATS &&
                                grooved.startBeat < toBeat + MIDI_NOTE_GROOVE_LOOKAROUND_BEATS
                        )
                    );
                } else if (clip.loopEnabled) {
                    iterNotes = selectMidiNotesForLoopWindow({
                        notes: applyPassMidiFx(notes),
                        iterationStartBeat: iterationStart,
                        loopLengthBeats: loopLen,
                        midiOffsetBeats: clipMidiOffset,
                        fromBeat,
                        toBeat,
                        // The window start IS the high-water mark here; the loop
                        // selector keeps the two separate for its own callers.
                        lastScheduledBeat: fromBeat,
                        grooveLookaroundBeats: MIDI_NOTE_GROOVE_LOOKAROUND_BEATS,
                        // The same anchored window the per-note admission below
                        // tests: a leftward trim lifts the window ceiling above
                        // the loop length, and the generator must still offer
                        // that material (#5198).
                        clipStartBeat: clip.startBeat,
                        loopOriginBeat: clip.loopOriginBeat,
                        loopEnabled: true,
                        // The admission reads the clip's committed groove, the
                        // same figure the projection windows on (#5198 review).
                        clipId: clip.id,
                    });
                } else {
                    iterNotes = selectMidiNotesForSchedulerWindow({
                        notes: applyPassMidiFx(notes),
                        iterationStartBeat: iterationStart,
                        midiOffsetBeats: clipMidiOffset,
                        fromBeat,
                        toBeat,
                    });
                }
                const notesAreAbsolute = yeastDevice !== undefined || frozenSource !== undefined;

                for (const note of iterNotes) {
                    if (!isCurrent()) {
                        return;
                    }
                    const isTrackScopedYeastNote = trackScopedYeastNoteIds.has(note.id);
                    // #5198 — the per-note admission reads the same grooved
                    // figure the projection below windows on: the committed
                    // clip groove displaces the stored start BEFORE the loop
                    // window is tested (`getGrooveProjection`'s order), so a
                    // groove carrying a note across a bound flips it on the
                    // live and offline twins together. The row handed on
                    // stays the stored note — the projection applies the
                    // groove itself; this test never displaces it.
                    if (!notesAreAbsolute) {
                        const [groovedNote] = projectCommittedGroove({
                            events: [note],
                            consumerType: 'clip',
                            consumerId: clip.id,
                        });
                        if (
                            !groovedNote ||
                            !isBeatInClipLoopWindow({
                                relativeBeat: groovedNote.startBeat - clipMidiOffset,
                                startBeat: clip.startBeat,
                                loopOriginBeat: clip.loopOriginBeat,
                                loopLengthBeats: loopLen,
                                loopEnabled: clip.loopEnabled ?? false,
                            })
                        ) {
                            continue;
                        }
                    }
                    // #4910 — a live Yeast source note is owned once, by
                    // processLiveYeastTrackBlock's block windows, at its audible
                    // beat before the sequencer groove displaces it. Re-testing
                    // the projected start dropped notes ownership had already
                    // admitted whenever the displacement crossed a window edge —
                    // or a looped iteration head, which the projection re-anchors
                    // a full loop away — so this population is admitted on the
                    // owned coordinate and the displaced start schedules where it
                    // lands, the same post-admission treatment swing gets. Every
                    // other path's selector only pre-selects groove-slack
                    // candidates; the projected-start test is their real
                    // ownership and keeps the exact window semantics.
                    const admittedOnOwnedBeat =
                        yeastDevice !== undefined && notesAreAbsolute && !isTrackScopedYeastNote;
                    if (admittedOnOwnedBeat && (note.startBeat < fromBeat || note.startBeat >= toBeat)) {
                        continue;
                    }

                    let projectedNotes: readonly (LiveYeastNote & { beatsIntoNote?: number })[];
                    if (isTrackScopedYeastNote) {
                        projectedNotes = [note];
                    } else {
                        projectedNotes = projectClipMidiEvents({
                            events: [note],
                            clipId: frozenSource?.sourceClipId ?? clip.id,
                            clipStartBeat: clip.startBeat,
                            clipEndBeat: frozenRepeat ? Math.min(clip.endBeat, frozenRepeat.endBeat) : clip.endBeat,
                            iterationStartBeat: iterationStart,
                            loopLengthBeats: frozenRepeat ? frozenRepeat.strideBeats : loopLen,
                            midiOffsetBeats: clipMidiOffset,
                            loopEnabled: frozenSource ? false : (clip.loopEnabled ?? false),
                            loopOriginBeat: clip.loopOriginBeat,
                            clipGrooveAlreadyApplied: notesAreAbsolute,
                            eventsAreAbsolute: notesAreAbsolute,
                        });
                    }

                    for (const projectedNote of projectedNotes) {
                        const unswungStartBeat = projectedNote.startBeat;
                        const swingOffsetBeats = toasterRoute?.getSwingOffsetBeats(unswungStartBeat) ?? 0;
                        const noteStartBeat = unswungStartBeat + swingOffsetBeats;
                        // Keep clip/groove ownership on raw beats, but decide
                        // staleness on the actual swung, compensated audible clock.
                        // An exactly-due frame is admitted (#4924).
                        if (unswungStartBeat < rawSegmentFloorBeat) {
                            continue;
                        }
                        const audibleOnsetFrame = placeSamplesOnClock({
                            startSamples: beatToSamples(changes, noteStartBeat, transport.tempo, sr),
                            accumulatedSamples,
                            sampleRate: sr,
                            compensation,
                            currentTime: eventSchedulingAnchor,
                        }).sampleFrame;
                        if (audibleOnsetFrame < clockFloorFrame) {
                            continue;
                        }
                        // #4910 admitted the note on its owned coordinate, so its
                        // segments schedule where the projection lands them — a
                        // groove displacement past `toBeat` included. Every other
                        // note belongs to this window's own half-open beat range.
                        if (!admittedOnOwnedBeat && (unswungStartBeat < fromBeat || unswungStartBeat >= toBeat)) {
                            continue;
                        }
                        if (!isCurrent()) {
                            return;
                        }
                        if (!yeastDevice) {
                            const shouldPlay = shouldPlayMidiEvent({
                                projectProbabilitySeed: midiState.probabilitySeed,
                                clipId: frozenSource?.sourceClipId ?? clip.id,
                                eventId: note.id,
                                absoluteOccurrenceIndex,
                                probabilityPercent: note.probability ?? 100,
                            });
                            if (!shouldPlay) {
                                continue;
                            }
                        }

                        let pitch = note.pitch;
                        if (track.followChordTrack && !drumKitDef && !drumKit && !toasterRoute) {
                            const refChord = getChordAtBeat(clip.startBeat);
                            const targetChord = getChordAtBeat(noteStartBeat);
                            pitch = transposeForChordTrack(pitch, refChord, targetChord);
                        }

                        const iterationEndBeat = Math.min(
                            frozenRepeat ? frozenRepeat.endBeat : iterationStart + loopLen,
                            clip.endBeat
                        );
                        const unswungEndBeat = isTrackScopedYeastNote
                            ? Math.min(unswungStartBeat + projectedNote.duration, iterationEndBeat)
                            : unswungStartBeat + projectedNote.duration;
                        const noteEndBeat = unswungEndBeat + swingOffsetBeats;
                        const noteStartSamples = beatToSamples(changes, noteStartBeat, transport.tempo, sr);
                        const noteEndSamples = beatToSamples(changes, noteEndBeat, transport.tempo, sr);
                        const { time, sampleFrame } = placeSamplesOnClock({
                            startSamples: noteStartSamples,
                            accumulatedSamples,
                            sampleRate: sr,
                            compensation,
                            currentTime: eventSchedulingAnchor,
                        });
                        const durationSamples = noteEndSamples - noteStartSamples;
                        const duration = durationSamples / sr;
                        // The release is placed on the clock exactly as the start
                        // and a stored controller are, not as the start frame plus
                        // a length: rounding the start and adding the length can
                        // land a frame away from rounding the end, and a pedal on
                        // the beat a note ends would then miss its own release.
                        const endSampleFrame = placeSamplesOnClock({
                            startSamples: noteEndSamples,
                            accumulatedSamples,
                            sampleRate: sr,
                            compensation,
                            currentTime: eventSchedulingAnchor,
                        }).sampleFrame;
                        const noteGain = isTrackScopedYeastNote ? 1 : clip.gain;

                        if (receiverBypassed) {
                            continue;
                        }
                        if (toasterRoute) {
                            const pad = toasterRoute.pad >= 0 ? toasterRoute.pad : resolveToasterPadIndex(pitch);
                            if (pad !== null) {
                                const safeVelocity = projectedNote.velocity;
                                toasterRoute.controls.noteOn(pad, safeVelocity, TOASTER_NEUTRAL_MIDI_NOTE, sampleFrame);
                            }
                        } else if (drumKitDef) {
                            voice.scheduleDrumKitNote(
                                ctx,
                                strip.gainNode,
                                drumKitDef,
                                pitch,
                                time,
                                projectedNote.velocity,
                                noteGain,
                                drumKitGain
                            );
                        } else if (drumKit) {
                            const kitVoice = voice.scheduleKitNote(
                                ctx,
                                strip.gainNode,
                                drumKit,
                                pitch,
                                time,
                                duration,
                                projectedNote.velocity,
                                noteGain,
                                drumKitGain
                            );
                            if (kitVoice) {
                                registerScheduledSource(kitVoice);
                            }
                        } else if (workletSynthControls && workletSynthEntry) {
                            // A note of no samples is not played, as the export skips a
                            // note of no duration. Posting it would put its release on
                            // its own start frame, where it would cut a different note
                            // of the same pitch struck there; the sliver a looped
                            // clip's pass wrap re-anchors onto a pass head is the usual
                            // case. Only this path is skipped: its release is a message
                            // that can collide, while a built-in synth voice or a drum
                            // hit of no length has nothing to cut.
                            if (durationSamples <= 0) {
                                continue;
                            }
                            const rawVel = projectedNote.velocity;
                            const vel = workletSynthEntry.scaleVelocity(rawVel);
                            const noteChannel = note.channel ?? 0;
                            const articulationId = workletSynthDevice
                                ? resolveMidiNoteArticulationId({
                                      deviceType: workletSynthDevice.type,
                                      articulation: projectedNote.articulation,
                                  })
                                : null;
                            // The note's posts wait for the window's queue: a
                            // frame's events must reach the engine release,
                            // controller, note-on, expression whichever clip or
                            // window the note came from.
                            if (
                                workletSynthEntry.controlsKey === 'levainControls' &&
                                workletSynthNode?.levainControls
                            ) {
                                const levainControls = workletSynthNode.levainControls;
                                posts.add('on', sampleFrame, () =>
                                    levainControls.noteOn(
                                        pitch,
                                        vel,
                                        sampleFrame,
                                        noteChannel,
                                        articulationId ?? undefined
                                    )
                                );
                            } else {
                                posts.add('on', sampleFrame, () =>
                                    workletSynthControls.noteOn(pitch, vel, sampleFrame, noteChannel)
                                );
                            }
                            // The depth the bend was recorded at, and only when
                            // there is a bend. Absent on notes captured before
                            // RPN 0 was decoded, which resolves to the MPE
                            // member default — the range they were actually
                            // performed under (audit MD-8).
                            const mpe = resolveScheduledMpeParams(note);
                            // The recorded curves are placed through the
                            // clock the note's own start and release used,
                            // from the note's uncut start, so a curve keeps
                            // its place in a moved or cut note. The note is
                            // kept (`holdNoteExpression`) and the window
                            // posts the changes that fall in it once its
                            // notes are all started; later windows post the
                            // rest.
                            //
                            // The track's channel bend moves the note too:
                            // the instrument is told what a live channel
                            // bend tells it, and only when it sounds a bend
                            // at all. A note struck under a bend starts with
                            // the one in force; the moves that follow come
                            // from the clips as they stand in the window
                            // that plays them.
                            const trackBend =
                                workletSynthDevice &&
                                !yeastDevice &&
                                getNoteExpressionDimensions(workletSynthDevice.type).includes('pitchBend')
                                    ? readChannelBend()
                                    : undefined;
                            // Later windows place its changes through this
                            // same clock, frozen at the time it started.
                            const noteClockTime = eventSchedulingAnchor ?? getCurrentTime();
                            const expression =
                                note.expression || trackBend
                                    ? startNoteExpression({
                                          note,
                                          channelBend: trackBend,
                                          startBeat: noteStartBeat,
                                          beatsIntoNote: projectedNote.beatsIntoNote,
                                          recordedOwnBendBeat: note.recordedOwnBendBeat,
                                          releaseFrame: endSampleFrame,
                                          frameAtBeat: (beat) =>
                                              placeSamplesOnClock({
                                                  startSamples: beatToSamples(changes, beat, transport.tempo, sr),
                                                  accumulatedSamples,
                                                  sampleRate: sr,
                                                  compensation,
                                                  currentTime: noteClockTime,
                                              }).sampleFrame,
                                      })
                                    : undefined;
                            // MPE per-note expression (audit MD-2). Same
                            // surface the live Web MIDI handlers call, at the
                            // note's own start frame so the worklet applies it
                            // to the voice this noteOn just started.
                            postNoteExpression({
                                posts,
                                trackId: instrumentTrack.id,
                                pitch,
                                channel: noteChannel,
                                sampleFrame,
                                expression: expression?.atStart ?? mpe,
                            });
                            if (expression) {
                                holdNoteExpression({
                                    trackId: track.id,
                                    pitch,
                                    channel: noteChannel,
                                    receiverId: playbackReceiverId,
                                    releaseBeat: noteEndBeat,
                                    followsChannelBend: trackBend !== undefined,
                                    timeline: expression.timeline,
                                });
                            }
                            // Grand Boule is the one worklet synth whose
                            // `noteOff` reads a release velocity in slot 3 and
                            // its member channel in slot 4; Fermenter, Levain
                            // and Crumbs take the channel in slot 3. The shared
                            // three-argument call put the channel index where
                            // the release dynamic goes and left the release
                            // unaddressed, so it silenced every voice at that
                            // pitch instead of the one held on that channel.
                            // All four control types accept three numbers, so
                            // the compiler had nothing to object to.
                            if (
                                workletSynthEntry.controlsKey === 'grandBouleControls' &&
                                workletSynthNode?.grandBouleControls
                            ) {
                                const grandBouleControls = workletSynthNode.grandBouleControls;
                                posts.add('off', endSampleFrame, () =>
                                    grandBouleControls.noteOff(pitch, endSampleFrame, undefined, noteChannel)
                                );
                            } else {
                                posts.add('off', endSampleFrame, () =>
                                    workletSynthControls.noteOff(pitch, endSampleFrame, noteChannel)
                                );
                            }
                        } else if (faustDevice) {
                            scheduleFaustNote(
                                instrumentTrack.id,
                                faustDevice.id,
                                pitch,
                                time,
                                duration,
                                projectedNote.velocity,
                                noteGain
                            );
                        } else if (!withheldNoteVoicingDevice) {
                            // The built-in synth holds no range of its own; it
                            // bends by the depth the note was recorded at
                            // (audit MD-8).
                            const mpe = resolveScheduledMpeParams(note);
                            const synthVoice = voice.scheduleNote(
                                ctx,
                                strip.gainNode,
                                pitch,
                                time,
                                duration,
                                projectedNote.velocity,
                                synthParams!,
                                mpe,
                                noteGain
                            );
                            // Built-in synth and kit voices are bare
                            // oscillators; nothing else holds their handle, so
                            // without this a stop or a panic leaves them ringing
                            // for the rest of their programmed duration (MD-6).
                            registerScheduledSource(synthVoice);
                        }
                    }
                }
            }
        }
        postHeldNoteExpression(track, instrumentTrack, posts, resumesAfterMute);
        if ((opensAtRelocation || resumesAfterMute) && storedControllerTarget) {
            restoreStoredControllersOnTrack(instrumentTrack, storedControllerTarget, posts);
        }
        posts.flush(isCurrent);
        completeTrack();
    }
    if (opensAtRelocation && isCurrent()) {
        const { sampleRate } = getAudioContext();
        const accumulatedSamples = beatToSamples(changes, accumulatedPosition, transport.tempo, sampleRate);
        const destinationSamples = beatToSamples(changes, fromBeat, transport.tempo, sampleRate);
        releaseUnrestoredStoredControllers({
            restored: restoredStoredControllerDevices,
            sampleFrameOnTrack: (trackId) =>
                placeSamplesOnClock({
                    startSamples: destinationSamples,
                    accumulatedSamples,
                    sampleRate,
                    compensation: getCompensationDelay(trackId),
                    currentTime: eventSchedulingAnchor,
                }).sampleFrame,
        });
    }
}
