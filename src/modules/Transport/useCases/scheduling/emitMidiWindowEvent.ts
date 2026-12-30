import {
    type builtinSynthVoice,
    getAudioContext,
    registerScheduledSource,
    scheduleFaustNote,
} from '#/modules/AudioEngine/useCases';
import { resolveToasterPadIndex, TOASTER_NEUTRAL_MIDI_NOTE } from '#/utils/toasterNoteProjection';

import { type MidiNoteExpressionWindow } from './createMidiNoteExpressionWindow';
import { type createSynthAutomationWindow } from './createSynthAutomationWindow';
import {
    type PlannedBuiltinNote,
    type PlannedDrumKitDefNote,
    type PlannedDrumKitNote,
    type PlannedFaustNote,
    type PlannedMidiNote,
    type PlannedToasterNote,
    type PlannedWorkletSynthNote,
} from './midiWindowTrackPlanTypes';
import { type SchedulerTrack, type SchedulerTrackStrip, type ToasterControls } from './resolveMidiTrackPlayback';
import { type SameFramePostQueue } from './sameFramePostQueue';

type BuiltinSynthVoicePort = ReturnType<typeof builtinSynthVoice.read>;
type SynthAutomationWindow = ReturnType<typeof createSynthAutomationWindow>;

export type EmitMidiWindowEventInput = {
    event: PlannedMidiNote;
    posts: SameFramePostQueue;
    voice: BuiltinSynthVoicePort;
    synthAutomation: SynthAutomationWindow;
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    expression: MidiNoteExpressionWindow;
    strip: SchedulerTrackStrip;
};

function resolveToasterPad(event: PlannedToasterNote): number | null {
    if (event.toaster.pad >= 0) {
        return event.toaster.pad;
    }
    return resolveToasterPadIndex(event.pitch);
}

function toasterPadIsReady(pad: number | null, controls: ToasterControls): pad is number {
    return pad !== null && controls.ready;
}

function canPlayToasterPad(
    pad: number | null,
    controls: ToasterControls,
    withheldPadIndexes: ReadonlySet<number>
): pad is number {
    return toasterPadIsReady(pad, controls) && !withheldPadIndexes.has(pad);
}

function emitToasterNote(event: PlannedToasterNote): boolean {
    const pad = resolveToasterPad(event);
    if (!canPlayToasterPad(pad, event.toaster.controls, event.toaster.withheldPadIndexes)) {
        return false;
    }
    event.toaster.controls.noteOn(pad, event.velocity, TOASTER_NEUTRAL_MIDI_NOTE, event.sampleFrame);
    return true;
}

function emitDrumKitDefNote(
    event: PlannedDrumKitDefNote,
    voice: BuiltinSynthVoicePort,
    strip: SchedulerTrackStrip
): boolean {
    return voice.scheduleDrumKitNote(
        getAudioContext(),
        strip.gainNode,
        event.kitDef,
        event.pitch,
        event.time,
        event.velocity,
        event.noteGain,
        event.drumKitGain
    );
}

function emitDrumKitNote(event: PlannedDrumKitNote, voice: BuiltinSynthVoicePort, strip: SchedulerTrackStrip): boolean {
    const kitVoice = voice.scheduleKitNote(
        getAudioContext(),
        strip.gainNode,
        event.kit,
        event.pitch,
        event.time,
        event.duration,
        event.velocity,
        event.noteGain,
        event.drumKitGain
    );
    if (!kitVoice) {
        return false;
    }
    registerScheduledSource(kitVoice);
    return true;
}

function emitWorkletNote(event: PlannedWorkletSynthNote, input: EmitMidiWindowEventInput): boolean {
    const worklet = event.worklet;
    if (!worklet.controls.ready) {
        return false;
    }
    const posts = input.posts;
    // The note's posts wait for the window's queue: a frame's events must reach
    // the engine release, controller, note-on, expression whichever clip or
    // window the note came from.
    if (worklet.entry.controlsKey === 'levainControls' && worklet.node.levainControls) {
        const levainControls = worklet.node.levainControls;
        posts.add('on', event.sampleFrame, () =>
            levainControls.noteOn(event.pitch, event.scaledVelocity, event.sampleFrame, {
                channel: event.noteChannel,
                articulationId: event.articulationId ?? undefined,
            })
        );
    } else {
        posts.add('on', event.sampleFrame, () =>
            worklet.controls.noteOn(event.pitch, event.scaledVelocity, event.sampleFrame, event.noteChannel)
        );
    }
    // MPE per-note expression (audit MD-2). Same surface the live Web MIDI
    // handlers call, at the note's own start frame so the worklet applies it to
    // the voice this noteOn just started.
    input.expression.postNoteExpression({
        posts,
        trackId: input.instrumentTrack.id,
        pitch: event.pitch,
        channel: event.noteChannel,
        sampleFrame: event.sampleFrame,
        expression: event.startExpression?.atStart ?? event.mpe,
    });
    if (event.startExpression) {
        input.expression.holdNoteExpression({
            trackId: input.track.id,
            pitch: event.pitch,
            channel: event.noteChannel,
            receiverId: event.receiverId,
            releaseBeat: event.noteEndBeat,
            followsChannelBend: event.followsChannelBend,
            timeline: event.startExpression.timeline,
        });
    }
    // Grand Boule is the one worklet synth whose `noteOff` reads a release
    // velocity in slot 3 and its member channel in slot 4; Fermenter, Levain
    // and Crumbs take the channel in slot 3. The shared three-argument call put
    // the channel index where the release dynamic goes and left the release
    // unaddressed, so it silenced every voice at that pitch instead of the one
    // held on that channel. All four control types accept three numbers, so the
    // compiler had nothing to object to.
    if (worklet.entry.controlsKey === 'grandBouleControls' && worklet.node.grandBouleControls) {
        const grandBouleControls = worklet.node.grandBouleControls;
        posts.add('off', event.endSampleFrame, () =>
            grandBouleControls.noteOff(event.pitch, event.endSampleFrame, undefined, event.noteChannel)
        );
    } else {
        posts.add('off', event.endSampleFrame, () =>
            worklet.controls.noteOff(event.pitch, event.endSampleFrame, event.noteChannel)
        );
    }
    return true;
}

function emitFaustNote(event: PlannedFaustNote, track: SchedulerTrack): boolean {
    scheduleFaustNote(
        track.id,
        event.faustDevice.id,
        event.pitch,
        event.time,
        event.duration,
        event.velocity,
        event.noteGain
    );
    return event.voicesNote;
}

function emitBuiltinNote(event: PlannedBuiltinNote, input: EmitMidiWindowEventInput): boolean {
    const synthVoice = input.synthAutomation.startNote({
        track: input.instrumentTrack,
        startBeat: event.noteStartBeat,
        endBeat: event.noteEndBeat,
        ctx: getAudioContext(),
        destination: input.strip.gainNode,
        pitch: event.pitch,
        startTime: event.time,
        duration: event.duration,
        velocity: event.velocity,
        params: event.synthParams,
        mpe: event.mpe,
        clipGain: event.noteGain,
    });
    // Built-in synth and kit voices are bare oscillators; nothing else holds
    // their handle, so without this a stop or a panic leaves them ringing for
    // the rest of their programmed duration (MD-6).
    registerScheduledSource(synthVoice);
    return true;
}

/**
 * Performs one planned note on the route its plan carries. The plan has already
 * chosen the family, so this never resolves or re-selects an instrument, and it
 * posts worklet notes through the window's queue in the same-frame order.
 */
export function emitMidiWindowEvent(input: EmitMidiWindowEventInput): boolean {
    const event = input.event;
    switch (event.family) {
        case 'toaster':
            return emitToasterNote(event);
        case 'drumKitDef':
            return emitDrumKitDefNote(event, input.voice, input.strip);
        case 'drumKit':
            return emitDrumKitNote(event, input.voice, input.strip);
        case 'workletSynth':
            return emitWorkletNote(event, input);
        case 'faust':
            return emitFaustNote(event, input.instrumentTrack);
        case 'builtin':
            return emitBuiltinNote(event, input);
    }
    const unhandled: never = event;
    throw new Error(`Unhandled MIDI emission family: ${JSON.stringify(unhandled)}`);
}
