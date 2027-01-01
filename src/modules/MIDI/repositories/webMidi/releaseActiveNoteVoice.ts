import { logger } from '#/infra/logger/appLogger';

import { pendingYeastRelease } from './pendingYeastRelease';
import { releaseActiveToasterNote } from './releaseActiveToasterNote';

import type { ActiveNoteData } from '../../models/WebMidiTypes';
import type { GetWebMidiTrackStrip, ReleaseNativeLiveNote, WebMidiInstrumentStrip } from './engineStripAccess';

export type ActiveNoteReleaseInput = {
    /**
     * Audio-context clock for the oscillator fade. Optional: the teardown path
     * has no engine handle, and omitting it schedules the fade and stop in the
     * past, which the Web Audio API applies immediately — the abrupt stop
     * teardown already did.
     */
    getCurrentTime?: () => number;
    getTrackStrip: GetWebMidiTrackStrip;
    /**
     * Required, not optional: an optional callback lets a caller drift the way
     * a native-carried voice is released, exactly the way the Fermenter /
     * Grand Boule / Levain lists once drifted before this became the one
     * release core (audit MD-6).
     */
    releaseNativeNote: ReleaseNativeLiveNote;
};

export type ActiveNoteReleaseScope = 'all-voices' | 'source-voice';

/** Fade applied to a raw oscillator voice before it is stopped, in seconds. */
const OSCILLATOR_FADE_SECONDS = 0.005;
/** Stop offset after the fade, so the ramp completes before the node ends. */
const OSCILLATOR_STOP_DELAY_SECONDS = 0.02;

function findDeviceNode(strip: WebMidiInstrumentStrip | undefined, deviceId: string) {
    return strip?.deviceNodes.find((candidate) => candidate.deviceId === deviceId);
}

function releaseYeastVoices(noteData: ActiveNoteData): void {
    for (const release of noteData.yeastVoiceReleases?.values() ?? []) {
        release();
    }
    if (noteData.yeastDeviceId) {
        // The source's mute/disable transition ends the note's voicing session:
        // its idle pump must not voice another drained batch, and its key-up
        // still needs the device identity to send the rack its note-off.
        noteData.yeastSessionEnded = true;
        for (const voice of noteData.yeastGeneratedVoices ?? []) {
            pendingYeastRelease.releaseEvent({
                routeId: `${noteData.instrumentTrackId}:${noteData.yeastDeviceId}`,
                trackId: noteData.instrumentTrackId,
                noteInstanceId: voice.noteInstanceId,
                channel: voice.channel,
                pitch: voice.pitch,
                sampleFrame: 0,
            });
        }
    }
}

function releaseFermenterVoice(
    noteData: ActiveNoteData,
    input: ActiveNoteReleaseInput,
    scope: ActiveNoteReleaseScope
): void {
    if (!noteData.fermenterDeviceId) {
        return;
    }
    const strip = input.getTrackStrip(noteData.instrumentTrackId);
    const controls = findDeviceNode(strip, noteData.fermenterDeviceId)?.fermenterControls;
    if (!controls) {
        return;
    }
    if (scope === 'source-voice') {
        controls.noteOff(noteData.note, undefined, noteData.channel);
    } else {
        controls.noteOff(noteData.note);
    }
}

function releaseGrandBouleVoice(
    noteData: ActiveNoteData,
    input: ActiveNoteReleaseInput,
    scope: ActiveNoteReleaseScope
): void {
    if (!noteData.grandBouleDeviceId) {
        return;
    }
    const strip = input.getTrackStrip(noteData.instrumentTrackId);
    const controls = findDeviceNode(strip, noteData.grandBouleDeviceId)?.grandBouleControls;
    if (!controls) {
        return;
    }
    if (scope === 'source-voice') {
        controls.noteOff(noteData.note, undefined, undefined, noteData.channel);
    } else {
        controls.noteOff(noteData.note);
    }
}

function releaseLevainVoice(
    noteData: ActiveNoteData,
    input: ActiveNoteReleaseInput,
    scope: ActiveNoteReleaseScope
): void {
    if (!noteData.levainDeviceId) {
        return;
    }
    const strip = input.getTrackStrip(noteData.instrumentTrackId);
    const controls = findDeviceNode(strip, noteData.levainDeviceId)?.levainControls;
    if (!controls) {
        return;
    }
    if (scope === 'source-voice') {
        controls.noteOff(noteData.note, undefined, noteData.channel);
    } else {
        controls.noteOff(noteData.note);
    }
}

function releaseCrumbsVoice(
    noteData: ActiveNoteData,
    input: ActiveNoteReleaseInput,
    scope: ActiveNoteReleaseScope
): void {
    if (!noteData.crumbsDeviceId) {
        return;
    }
    const strip = input.getTrackStrip(noteData.instrumentTrackId);
    const controls = findDeviceNode(strip, noteData.crumbsDeviceId)?.crumbsControls;
    if (!controls) {
        return;
    }
    if (scope === 'source-voice') {
        controls.noteOff(noteData.note, undefined, noteData.channel, noteData.voiceId);
    } else {
        controls.noteOff(noteData.note);
    }
}

function releaseFaustAndNativeVoices(
    noteData: ActiveNoteData,
    input: ActiveNoteReleaseInput,
    scope: ActiveNoteReleaseScope
): void {
    if (noteData.faustRelease) {
        noteData.faustRelease();
    }

    if (noteData.nativeDeviceId) {
        input.releaseNativeNote({
            trackId: noteData.instrumentTrackId,
            deviceId: noteData.nativeDeviceId,
            note: noteData.note,
            channel: noteData.channel,
            voiceId: scope === 'source-voice' ? noteData.nativeVoiceId : 0,
        });
    }
}

function releaseOscillatorVoice(noteData: ActiveNoteData, input: ActiveNoteReleaseInput): void {
    if (!noteData.osc) {
        return;
    }
    const now = input.getCurrentTime?.() ?? 0;
    noteData.monitoredSynthVoice?.retire(now);
    if (noteData.osc._env) {
        noteData.osc._env.gain.setTargetAtTime(0, now, OSCILLATOR_FADE_SECONDS);
    }
    try {
        noteData.osc.stop(now + OSCILLATOR_STOP_DELAY_SECONDS);
    } catch (error) {
        // An oscillator that has already ended rejects a second stop.
        logger.debug('[MIDI] Stopping an already-ended live oscillator:', error);
    }
}

function forgetReleasedVoices(noteData: ActiveNoteData): void {
    // The held entry keeps its recording identity and beats so the eventual
    // key-up still writes the take, but it cannot release the same voice again.
    delete noteData.osc;
    delete noteData.fermenterDeviceId;
    delete noteData.grandBouleDeviceId;
    delete noteData.levainDeviceId;
    delete noteData.crumbsDeviceId;
    delete noteData.nativeDeviceId;
    delete noteData.nativeVoiceId;
    delete noteData.faustRelease;
    delete noteData.yeastVoiceReleases;
    delete noteData.yeastGeneratedVoices;
    // Keep yeastDeviceId: the key-up still sends the rack its release even
    // though the voices these lists owned are already stopped.
}

/**
 * Stop every voice one held note owns, without forgetting the note itself.
 * The caller decides whether the note's holding entry (used for recording and
 * for the later key-up) is cleared as part of the release. Panic and teardown
 * release every voice at the pitch; a source's mute, route move or cleanup
 * addresses the source-owned voice so another source's same-pitch voice
 * survives.
 */
export function releaseActiveNoteVoice(
    noteData: ActiveNoteData,
    input: ActiveNoteReleaseInput,
    scope: ActiveNoteReleaseScope = 'all-voices'
): void {
    releaseActiveToasterNote(
        noteData,
        input.getTrackStrip,
        scope === 'source-voice' ? noteData.channel : undefined,
        scope === 'source-voice' ? noteData.voiceId : undefined
    );
    releaseYeastVoices(noteData);
    releaseFermenterVoice(noteData, input, scope);
    releaseGrandBouleVoice(noteData, input, scope);
    releaseLevainVoice(noteData, input, scope);
    releaseCrumbsVoice(noteData, input, scope);
    releaseFaustAndNativeVoices(noteData, input, scope);
    releaseOscillatorVoice(noteData, input);
    forgetReleasedVoices(noteData);
}
