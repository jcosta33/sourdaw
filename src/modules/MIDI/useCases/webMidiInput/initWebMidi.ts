import { Container } from '#/infra/di/Container';
import { inject } from '#/infra/di/inject';
import { trackStore } from '#/modules/Arrangement/stores';
import { AudioEngineToken } from '#/modules/AudioEngine/useCases';

import { initWebMidi as initializeWebMidi } from '../../repositories/webMidi/lifecycle/initWebMidi';
import { releaseActiveNoteVoice, type ActiveNoteReleaseInput } from '../../repositories/webMidi/releaseActiveNoteVoice';
import { releaseActiveNotesForSourceTrack } from '../../repositories/webMidi/releaseActiveNotesForSourceTrack';
import { releaseHeldYeastVoices } from '../../repositories/webMidi/releaseHeldYeastVoices';
import { releaseCapturedYeastLifecycleVoices } from '../../repositories/webMidi/routeYeastLifecycleNoteOff';
import { routeYeastNoteOffsForTargetTrack } from '../../repositories/webMidi/routeYeastNoteOff';
import { activeNotes } from '../../repositories/webMidi/state';
import { WebMidiEventBus } from '../../repositories/webMidi/webMidiEventBus';

import { disposeWebMidiSubscriptions } from './disposeWebMidiSubscriptions';
import { getMidiInputTrackOwnerId } from './getMidiInputTrackOwnerId';
import { handleWebMidiMessage } from './handleWebMidiMessage';
import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { releaseNativeLiveNote } from './releaseNativeLiveNote';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { resolveYeastNoteOffReceiver } from './resolveYeastNoteOffReceiver';
import { setMidiInputTrack } from './setMidiInputTrack';
import { subscribeToHostedSinkMove } from './subscribeToHostedSinkMove';
import { subscribeToInputReset } from './subscribeToInputReset';
import { subscribeToRecordedControllerTake } from './subscribeToRecordedControllerTake';
import { type TrackStripEngine } from './TrackStripEngine';
import { webMidiSubscriptionState } from './webMidiSubscriptionState';

type RoutedSourceReleaseEngine = Pick<TrackStripEngine, 'getTrackStrip'> & {
    readonly context: { readonly currentTime: number };
};

function releaseInput(engine: RoutedSourceReleaseEngine): ActiveNoteReleaseInput {
    return {
        getCurrentTime: () => engine.context.currentTime,
        getTrackStrip: (trackId) => engine.getTrackStrip(trackId),
        releaseNativeNote: releaseNativeLiveNote,
    };
}

function releaseVoicesOfWithheldRoutedSources(
    trackState: typeof trackStore.value,
    engine: RoutedSourceReleaseEngine
): void {
    for (const track of trackState?.tracks ?? []) {
        if (!isRoutedLiveInputWithheld(trackState, track.id)) {
            continue;
        }
        releaseActiveNotesForSourceTrack(track.id, releaseInput(engine));
    }
}

/**
 * A source's held note keeps the destination it was voiced on until its key-up.
 * When its route is removed or now resolves to a different instrument or pad,
 * stop that voice now; the held entry stays for recording and key-up, and a
 * different source's voice on the same destination is untouched.
 */
function releaseVoicesWhoseRouteMoved(
    trackState: typeof trackStore.value,
    engine: RoutedSourceReleaseEngine
): void {
    for (const noteData of activeNotes.values()) {
        const sourceTrack = trackState?.tracks.find((track) => track.id === noteData.trackId);
        const resolved =
            sourceTrack?.kind === 'midi' && trackState ? resolveInstrumentTrack(trackState, noteData.trackId) : null;
        if (
            resolved &&
            resolved.instrumentTrack.id === noteData.instrumentTrackId &&
            (resolved.toasterChildPad ?? null) === (noteData.toasterChildPad ?? null)
        ) {
            continue;
        }
        releaseActiveNoteVoice(noteData, releaseInput(engine), 'source-voice');
    }
}

function subscribeToTrackSelection(engine: RoutedSourceReleaseEngine): void {
    if (webMidiSubscriptionState.disposeTrackStoreSubscription) {
        return;
    }

    let previousSelectedId: string | null = null;
    webMidiSubscriptionState.disposeTrackStoreSubscription = trackStore.subscribe((trackState) => {
        // Any state read can be the notification that a routed source became
        // muted or disabled, or that its destination moved. Stop its already
        // sounding voices before handling the selection; the held entries
        // stay for recording and key-up.
        releaseVoicesOfWithheldRoutedSources(trackState, engine);
        releaseVoicesWhoseRouteMoved(trackState, engine);

        const selectedId = trackState?.selectedTrackId ?? null;
        if (selectedId === previousSelectedId) {
            return;
        }
        previousSelectedId = selectedId;
        if (!selectedId) {
            setMidiInputTrack(null);
            return;
        }
        const selectedTrack = trackState?.tracks.find((track) => track.id === selectedId);
        if (selectedTrack?.kind === 'midi') {
            setMidiInputTrack(selectedId);
            return;
        }
        // Selecting an audio track — or a track id that is not in the store —
        // must drop the live input target too. Leaving the previous MIDI track
        // armed keeps the controller playing an instrument the user can no
        // longer see selected, and keeps recording into it.
        //
        // Unless something claimed the route explicitly: `armTrack` passes an
        // owner id, and in every DAW that ships this, record-arm outranks
        // selection. Clearing an armed route because the user clicked an audio
        // track's fader would kill the controller mid-take, and `armTrack`'s
        // `ownsRuntimeRoute` check would no longer recognise the route it set,
        // so un-arming could not tear it down cleanly either.
        if (getMidiInputTrackOwnerId() !== null) {
            return;
        }
        setMidiInputTrack(null);
    });
}

function subscribeToYeastNotesOff(engine: TrackStripEngine): void {
    if (webMidiSubscriptionState.disposeYeastNotesOffSubscription) {
        return;
    }

    const eventBus = Container.get(WebMidiEventBus);
    // A rack topology change ends the notes the rack had sounding on its
    // instrument track (the live route's track id). Each off ends the voices
    // the rack's note-ons started, on the device and pad they sound on;
    // forced offs carry no release-velocity byte and sound at once.
    webMidiSubscriptionState.disposeYeastNotesOffSubscription = eventBus.on(
        'yeast.notesOff',
        ({ trackId, noteOffs }) => {
            // Lifecycle offs name the voice that started them (#4873): release
            // the captured owner first so the ORIGINAL instrument control
            // settles its voice even after the track's instrument changed, and
            // a same-pitch successor on the replacement stays untouched.
            // Only what no captured owner claims falls through to the
            // current-node route.
            const unroutedNoteOffs = releaseCapturedYeastLifecycleVoices(trackId, noteOffs);
            // A held key's own transformed voices live on its active note, not
            // the route registry, so the lifecycle release never sees them;
            // end them at each off's pitch.
            for (const { channel, note } of noteOffs) {
                releaseHeldYeastVoices(trackId, channel, note);
            }
            if (unroutedNoteOffs.length === 0) {
                return;
            }
            const resolvedInstrument = resolveInstrumentTrack(trackStore.value, trackId);
            const instrumentTrack = resolvedInstrument?.instrumentTrack;
            const instrumentSnapshot = instrumentTrack
                ? {
                      id: instrumentTrack.id,
                      receiver: resolveYeastNoteOffReceiver(
                          instrumentTrack.devices,
                          resolvedInstrument.toasterChildPad !== null
                      ),
                  }
                : null;
            routeYeastNoteOffsForTargetTrack(instrumentSnapshot, unroutedNoteOffs, {
                emitGrandBouleEvent: (deviceId, midiNote) => {
                    void eventBus.emit('midi.noteOff', { deviceId, midiNote });
                },
                getTrackStrip: (trackId) => engine.getTrackStrip(trackId),
            });
        }
    );
}

export const initWebMidi = inject({ audioEngine: AudioEngineToken })(
        ({ audioEngine }) =>
        function initWebMidi(): ReturnType<typeof initializeWebMidi> {
            subscribeToTrackSelection(audioEngine);
            subscribeToYeastNotesOff(audioEngine);
            subscribeToRecordedControllerTake();
            subscribeToHostedSinkMove();
            subscribeToInputReset();
            return initializeWebMidi({
                onMidiMessage: (event) => {
                    void handleWebMidiMessage(event);
                },
            });
        }
);

import.meta.hot?.dispose(() => {
    disposeWebMidiSubscriptions();
});
