import { readSoloWithheldPadTrackIds } from '#/modules/Arrangement/stores';
import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';
import { type MidiStoreState, resolveFrozenMidiControllerPasses } from '#/modules/MIDI/stores';

import {
    forgetStoredControllersClipMuteWithheld,
    forgetStoredControllersTrackMuteWithheld,
    hasStoredControllersTrackMuteWithheld,
    noteStoredControllersClipMuteWithheld,
    noteStoredControllersTrackMuteWithheld,
    readStoredControllersClipMuteWithheld,
    storedControllerDeviceKey,
} from '../../services/storedControllerEngagement';

import { type MidiWindowClock } from './createMidiWindowClock';
import { frozenBufferIdOf } from './frozenBufferIdOf';
import { collectPreFaderSidechainSourceIds } from './hasActivePreFaderSidechainFeed';
import { listMutedMidiClips } from './listMutedMidiClips';
import { releaseUnrestoredStoredControllers } from './releaseUnrestoredStoredControllers';
import { type SchedulerTrack, type StoredControllerTarget } from './resolveMidiTrackPlayback';
import { resolveRoutedStoredControllerClips } from './resolveRoutedStoredControllerClips';
import { restoreStoredControllers } from './restoreStoredControllers';
import { createSameFramePostQueue, type SameFramePostQueue } from './sameFramePostQueue';
import { scheduleStoredControllers } from './scheduleStoredControllers';

import type { resolveMidiWindowClips } from './resolveMidiWindowClips';

type MidiWindowClip = ReturnType<typeof resolveMidiWindowClips>[number];
type SchedulerClip = SchedulerTrack['clips'][number];

export type MidiStoredControllerWindowInput = {
    midiState: MidiStoreState;
    tracks: readonly SchedulerTrack[];
    fromBeat: number;
    toBeat: number;
    busTrackIds: ReadonlySet<string>;
    preFaderSidechainSourceIds?: ReadonlySet<string>;
    opensAtRelocation: boolean;
    clock: MidiWindowClock;
    isCurrent: () => boolean;
    postHeldNoteExpression: (
        track: SchedulerTrack,
        instrumentTrackId: string,
        posts: SameFramePostQueue,
        resumesAfterMute: boolean
    ) => void;
};

export type ScheduleClipControllersRequest = {
    trackId: string;
    target: StoredControllerTarget | null;
    clip: MidiWindowClip;
    queue: SameFramePostQueue;
};

export type SettleGapWindowRequest = {
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    target: StoredControllerTarget | null;
    resumesAfterMute: boolean;
};

export type RestoreAfterTrackRequest = {
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    target: StoredControllerTarget | null;
    resumesAfterMute: boolean;
    queue: SameFramePostQueue;
};

export type MidiStoredControllerWindow = {
    withholdTrack(track: SchedulerTrack): boolean;
    withholdRoutedTrack(source: SchedulerTrack, destination: SchedulerTrack): boolean;
    takeResumeAfterMute(track: SchedulerTrack): boolean;
    scheduleClipControllers(request: ScheduleClipControllersRequest): void;
    settleGapWindow(request: SettleGapWindowRequest): void;
    restoreAfterTrack(request: RestoreAfterTrackRequest): void;
    releaseUnrestored(): void;
};

type StoredWindowState = MidiStoredControllerWindowInput & {
    preFaderSidechainSourceIds: ReadonlySet<string>;
    restoredStoredControllerDevices: Set<string>;
    withheldPadTrackIds: ReadonlySet<string>;
};

function shouldWithholdTrackMidi(
    track: SchedulerTrack,
    busTrackIds: ReadonlySet<string>,
    withheldPadTrackIds: ReadonlySet<string>,
    preFaderSidechainSourceIds: ReadonlySet<string>
): boolean {
    if (track.disabled) {
        return true;
    }
    if (withheldPadTrackIds.has(track.id) && !frozenBufferIdOf(track)) {
        return true;
    }
    return (
        track.muted &&
        !track.sends.some((send) => send.preFader && busTrackIds.has(send.busId)) &&
        !preFaderSidechainSourceIds.has(track.id)
    );
}

function withholdTrackUnit(state: StoredWindowState, track: SchedulerTrack): boolean {
    if (
        !shouldWithholdTrackMidi(
            track,
            state.busTrackIds,
            state.withheldPadTrackIds,
            state.preFaderSidechainSourceIds
        )
    ) {
        return false;
    }
    noteStoredControllersTrackMuteWithheld(track.id);
    return true;
}

/**
 * A routed source is withheld by its own mute or disable until its destination is
 * audible: a muted source with a pre-fader send no longer plays its own strip, and
 * the destination's own mute and solo rules decide whether its instrument sounds.
 */
function withholdRoutedTrackUnit(
    state: StoredWindowState,
    source: SchedulerTrack,
    destination: SchedulerTrack
): boolean {
    const destinationWithheld = shouldWithholdTrackMidi(
        destination,
        state.busTrackIds,
        state.withheldPadTrackIds,
        state.preFaderSidechainSourceIds
    );
    if (!source.disabled && !source.muted && !destinationWithheld) {
        return false;
    }
    noteStoredControllersTrackMuteWithheld(source.id);
    if (source.id !== destination.id && destinationWithheld) {
        noteStoredControllersTrackMuteWithheld(destination.id);
    }
    return true;
}

// Whether this muted clip carries a stored lane that overlaps the window. A muted
// track with a stored lane posts nothing, not even a release, so the scheduler
// records what the mute withheld.
function withholdsStoredControllers(state: StoredWindowState, mutedClip: SchedulerClip): boolean {
    if (mutedClip.startBeat >= state.toBeat || mutedClip.endBeat <= state.fromBeat) {
        return false;
    }
    return (
        (state.midiState.ccByClipId[mutedClip.id]?.length ?? 0) > 0 ||
        (state.midiState.pitchBendByClipId[mutedClip.id]?.length ?? 0) > 0
    );
}

function stillWithholds(state: StoredWindowState, mutedClips: readonly SchedulerClip[], clipId: string): boolean {
    for (const mutedClip of mutedClips) {
        if (mutedClip.id === clipId) {
            return withholdsStoredControllers(state, mutedClip);
        }
    }
    return false;
}

// Whether this window is the one a track schedules again in after a mute kept its
// stored controllers from earlier windows of this playback: the device still holds
// what it last received, so the window restores the value in force at its start,
// the chase a relocation runs. A track mute ends here whatever muted clips overlap
// the window, because the restore leaves muted clips out. A clip mute ends for each
// recorded clip on its own, in the first window that clip no longer withholds
// (unmuted, ended, moved away or removed), whatever other clips stay muted. A
// record is forgotten as the window decides, because the restore it queues is the
// chase that mute owed.
function takeResumeAfterMuteUnit(state: StoredWindowState, track: SchedulerTrack): boolean {
    const mutedClips = listMutedMidiClips(track.clips);
    let resumes = hasStoredControllersTrackMuteWithheld(track.id);
    if (resumes) {
        forgetStoredControllersTrackMuteWithheld(track.id);
    }
    const withheldClipIds = readStoredControllersClipMuteWithheld(track.id);
    if (withheldClipIds) {
        for (const clipId of withheldClipIds) {
            if (!stillWithholds(state, mutedClips, clipId)) {
                forgetStoredControllersClipMuteWithheld(track.id, clipId);
                resumes = true;
            }
        }
    }
    for (const mutedClip of mutedClips) {
        if (withholdsStoredControllers(state, mutedClip)) {
            noteStoredControllersClipMuteWithheld(track.id, mutedClip.id);
        }
    }
    return resumes;
}

function restoreStoredControllersOnTrack(
    state: StoredWindowState,
    instrumentTrack: SchedulerTrack,
    target: StoredControllerTarget,
    queue: SameFramePostQueue
): void {
    restoreStoredControllers({
        trackId: instrumentTrack.id,
        device: target.device,
        node: target.node,
        clips: resolveRoutedStoredControllerClips({
            instrumentTrack,
            tracks: state.tracks,
            busTrackIds: state.busTrackIds,
            preFaderSidechainSourceIds: state.preFaderSidechainSourceIds,
            ccByClipId: state.midiState.ccByClipId,
        }),
        atBeat: state.fromBeat,
        windowToBeat: state.toBeat,
        sampleFrameAtBeat: state.clock.sampleFrameAtBeatOnTrack(instrumentTrack.id),
        queue,
    });
    state.restoredStoredControllerDevices.add(storedControllerDeviceKey(instrumentTrack.id, target.device.id));
}

// Stored controllers join the window's queue, which posts them ahead of the
// note-ons of their frame (so a note struck there sounds under the pedal or
// controller it was recorded with) and behind the note-offs (so a pedal does not
// catch a note released there). Only the instruments that honour them take any,
// and only through the note path's own dispatch: a Yeast-routed, drum-kit or
// Toaster track sends its notes elsewhere and its controllers nowhere.
function scheduleClipControllersUnit(state: StoredWindowState, request: ScheduleClipControllersRequest): void {
    const target = request.target;
    if (!target) {
        return;
    }
    const frozenSource = request.clip.midiTakeSource;
    if (!frozenSource) {
        const storedControllers = state.midiState.ccByClipId[request.clip.id];
        if (storedControllers) {
            scheduleStoredControllers({
                trackId: request.trackId,
                device: target.device,
                node: target.node,
                controlChanges: storedControllers,
                clip: request.clip,
                fromBeat: state.fromBeat,
                toBeat: state.toBeat,
                sampleFrameAtBeat: state.clock.sampleFrameAtBeatOnTrack(request.trackId),
                queue: request.queue,
            });
        }
        return;
    }
    for (const pass of resolveFrozenMidiControllerPasses(request.clip)) {
        if (pass.controlChanges.length === 0) {
            continue;
        }
        scheduleStoredControllers({
            trackId: request.trackId,
            device: target.device,
            node: target.node,
            controlChanges: pass.controlChanges,
            clip: pass.clip,
            fromBeat: state.fromBeat,
            toBeat: state.toBeat,
            sampleFrameAtBeat: state.clock.sampleFrameAtBeatOnTrack(request.trackId),
            queue: request.queue,
        });
    }
}

// A relocation that lands where a track has no clip playing still carries what its
// earlier clips left, as continuous playback does, on the device the window would
// route stored controllers to; a posted device the scheduler no longer routes to is
// left to the release sweep. A track resuming after a mute is owed the same restore
// wherever it resumes, and so is each note it left sounding: the window that ends
// the mute gives it the bend in force then, whether or not a clip plays in it.
function settleGapWindowUnit(state: StoredWindowState, request: SettleGapWindowRequest): void {
    const target = request.target;
    if (!target && !request.resumesAfterMute) {
        return;
    }
    const queue = createSameFramePostQueue();
    if (request.resumesAfterMute) {
        state.postHeldNoteExpression(request.track, request.instrumentTrack.id, queue, request.resumesAfterMute);
    }
    if (target) {
        restoreStoredControllersOnTrack(state, request.instrumentTrack, target, queue);
    }
    queue.flush(state.isCurrent);
}

function restoreAfterTrackUnit(state: StoredWindowState, request: RestoreAfterTrackRequest): void {
    if (!state.opensAtRelocation && !request.resumesAfterMute) {
        return;
    }
    const target = request.target;
    if (!target) {
        return;
    }
    restoreStoredControllersOnTrack(state, request.instrumentTrack, target, request.queue);
}

function releaseUnrestoredUnit(state: StoredWindowState): void {
    if (!state.opensAtRelocation || !state.isCurrent()) {
        return;
    }
    releaseUnrestoredStoredControllers({
        restored: state.restoredStoredControllerDevices,
        sampleFrameOnTrack: (trackId) => state.clock.sampleFrameAtBeatOnTrack(trackId)(state.fromBeat),
    });
}

/**
 * Owns one scheduler window's stored controllers: the per-call set of devices it
 * restored, clip scheduling, the relocation and mute-resume chase, the gap settle
 * and the final release sweep. It consumes the route's stored-controller target
 * and never re-decides which device the window routes to.
 */
export function createMidiStoredControllerWindow(input: MidiStoredControllerWindowInput): MidiStoredControllerWindow {
    const state: StoredWindowState = {
        ...input,
        preFaderSidechainSourceIds:
            input.preFaderSidechainSourceIds ?? collectPreFaderSidechainSourceIds(input.tracks),
        restoredStoredControllerDevices: new Set<string>(),
        withheldPadTrackIds: readSoloWithheldPadTrackIds(hostsPadOutputs),
    };
    return {
        withholdTrack(track) {
            return withholdTrackUnit(state, track);
        },
        withholdRoutedTrack(source, destination) {
            return withholdRoutedTrackUnit(state, source, destination);
        },
        takeResumeAfterMute(track) {
            return takeResumeAfterMuteUnit(state, track);
        },
        scheduleClipControllers(request) {
            scheduleClipControllersUnit(state, request);
        },
        settleGapWindow(request) {
            settleGapWindowUnit(state, request);
        },
        restoreAfterTrack(request) {
            restoreAfterTrackUnit(state, request);
        },
        releaseUnrestored() {
            releaseUnrestoredUnit(state);
        },
    };
}
