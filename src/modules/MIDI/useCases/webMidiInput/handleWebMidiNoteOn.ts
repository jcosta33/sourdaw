import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';

import { MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { createWebMidiNoteKey, type ActiveNoteData } from '../../models/WebMidiTypes';
import { type AdmittedChannelWheels } from '../../repositories/webMidi/captureAdmittedWheels';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { allocateLiveVoiceId } from '../../repositories/webMidi/liveVoiceIdentity';
import { memberExpressionGeneration } from '../../repositories/webMidi/memberExpressionGeneration';
import { memberExpressionState } from '../../repositories/webMidi/memberExpressionState';
import { pendingMemberAdmission } from '../../repositories/webMidi/pendingMemberAdmission';
import { activeNotes, channelToNote } from '../../repositories/webMidi/state';

import { handleWebMidiNoteOff } from './handleWebMidiNoteOff';
import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { recordHeldNoteExpression } from './recordHeldNoteExpression';
import { resolveAdmittedEventPosition } from './resolveAdmittedEventPosition';
import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { resolveInputDispatchFrame } from './resolveInputDispatchFrame';
import { resolveInputEventTime, type CapturedInputEventTime } from './resolveInputEventTime';
import { resolveLiveNoteOnTarget } from './resolveLiveNoteOnTarget';
import { resolveLiveYeastOwner } from './resolveLiveYeastOwner';
import { resolveNativeNoteSink } from './resolveNativeNoteSink';
import { resolveOpeningNoteExpression } from './resolveOpeningNoteExpression';
import { calibrateNativeLiveVelocity } from './velocityCalibration';
import { voiceLiveNoteOn } from './voiceLiveNoteOn';
import { voiceLiveYeastNoteOn } from './voiceLiveYeastNoteOn';

let nextNoteInstanceSerial = 0;

export const handleWebMidiNoteOn = inject({
    ...midiMessageHandlerDependencies,
    handleWebMidiNoteOff,
})(
    ({ handleWebMidiNoteOff, ...deps }) =>
        async function handleWebMidiNoteOn(
            channel: number,
            note: number,
            velocity: number,
            timeStamp?: number | CapturedInputEventTime,
            admittedWheels?: AdmittedChannelWheels
        ): Promise<void> {
            if (velocity === 0) {
                await handleWebMidiNoteOff(channel, note, 0, timeStamp);
                return;
            }

            const generation = memberExpressionGeneration.current;
            const eventTime = resolveInputEventTime({ timeStamp });
            const admittedPosition = resolveAdmittedEventPosition({ timeStamp, eventTime });

            const noteKey = createWebMidiNoteKey(channel, note);
            const mpeEnabled = getMpeEnabled();
            const isMember = mpeEnabled && channel >= MPE_FIRST_MEMBER_CHANNEL;
            const memberExpression = isMember ? memberExpressionState.get(channel) : undefined;
            const initialPitchBend =
                memberExpression?.pitchBend !== undefined && memberExpression.pitchBend !== 0
                    ? memberExpression.pitchBend
                    : undefined;
            let initialBendRangeSemitones: number | undefined;
            if (initialPitchBend !== undefined) {
                initialBendRangeSemitones = resolveBendRangeSemitones({ channel, mpeEnabled });
            }
            const memberAdmission = isMember ? pendingMemberAdmission.begin(channel) : undefined;
            const channelNoteKey = isMember ? channelToNote.get(channel) : undefined;
            const noteToRelease =
                activeNotes.get(noteKey) ??
                (channelNoteKey === undefined ? undefined : activeNotes.get(channelNoteKey));
            let admittedChanges: ReturnType<typeof pendingMemberAdmission.take>;
            try {
                if (noteToRelease) {
                    await handleWebMidiNoteOff(noteToRelease.channel, noteToRelease.note, 0, timeStamp);
                } else if (channelNoteKey !== undefined) {
                    channelToNote.delete(channel);
                }
            } finally {
                admittedChanges = pendingMemberAdmission.take(memberAdmission);
            }
            if (generation !== memberExpressionGeneration.current) {
                return;
            }

            deps.stepRecordNoteOn(note, velocity);

            const targetTrackId = getTargetTrackId();
            if (!targetTrackId) {
                logger.warn('[MIDI] No target track set — select a MIDI track first');
                return;
            }

            const noteTarget = resolveLiveNoteOnTarget(deps.getTrackStoreState(), targetTrackId);
            if (!noteTarget) {
                return;
            }
            const { targetTrack, instrumentTrack, instrumentTrackId, toasterChildPad } = noteTarget;

            const transport = deps.getTransportStoreValue();
            let recordingClipId: string | undefined;
            if (transport?.isRecording) {
                recordingClipId = targetTrack?.clips.find(
                    (clip) => clip.type === 'midi' && activeRecordingRef.current.includes(clip.id)
                )?.id;
            }
            const engine = readAudioEngine();
            // When the key was struck, not when this handler got its turn on
            // the main thread (audit MD-1). Everything downstream — the voice
            // dispatch frame and the recorded note length — is measured from
            // this instant instead of the clock reading at handler-run time.
            const dispatchFrame = resolveInputDispatchFrame({ eventTime });
            const noteInstanceId = `${targetTrackId}:${channel}:${note}:${Math.round(eventTime * engine.context.sampleRate)}:${++nextNoteInstanceSerial}`;
            const pitchBendRangeSemitones = initialBendRangeSemitones;

            const noteData: ActiveNoteData = {
                startTime: eventTime,
                startBeat: transport ? admittedPosition.beat : 0,
                recordingPassIndex: transport ? admittedPosition.passIndex : undefined,
                recordingAdmissionId:
                    typeof timeStamp === 'object' && timeStamp !== null ? timeStamp.recordingAdmissionId : undefined,
                recordingExcluded:
                    typeof timeStamp === 'object' && timeStamp !== null ? timeStamp.recordingExcluded : undefined,
                channel,
                note,
                velocity,
                trackId: targetTrackId,
                recordingClipId,
                instrumentTrackId,
                toasterChildPad,
                voiceId: allocateLiveVoiceId(),
                noteInstanceId,
                pressure: memberExpression?.pressure,
                slide: memberExpression?.slide,
                pitchBend: initialPitchBend,
                pitchBendRangeSemitones,
            };
            for (const change of admittedChanges) {
                recordHeldNoteExpression(noteData, change);
                noteData[change.dimension] = change.value;
                if (change.dimension === 'pitchBend') {
                    noteData.pitchBendRangeSemitones = change.bendRangeSemitones;
                }
            }
            activeNotes.set(noteKey, noteData);

            if (isMember) {
                channelToNote.set(channel, noteKey);
            }

            // The note remains registered so its recording and its future
            // note-off survive a withheld route; only voicing on the routed
            // destination is withheld while the source is muted or disabled,
            // or the destination itself is disabled.
            if (isRoutedLiveInputWithheld(deps.getTrackStoreState(), targetTrackId)) {
                return;
            }

            // A note starts under the bend and MPE expression in force at onset.
            // The engines reset a voice's expression at its note-on, so opening
            // expression is posted behind the note-on on the same frame, and
            // skipped only when all expression dimensions are absent.
            const openingDetuneCents = resolveOpeningNoteExpression({
                noteData,
                channel,
                mpeEnabled,
                admittedWheels,
            });

            const strip = engine.ensureTrackStrip(instrumentTrackId);

            const yeastOwner = resolveLiveYeastOwner(targetTrack, instrumentTrack);
            const yeastDevice = yeastOwner?.device;
            const yeastOwnerTrackId = yeastOwner?.track.id ?? targetTrackId;
            if (instrumentTrack && yeastDevice) {
                await voiceLiveYeastNoteOn({
                    noteData,
                    targetTrack,
                    instrumentTrack,
                    instrumentTrackId,
                    toasterChildPad,
                    yeastDevice,
                    yeastOwnerTrackId,
                    targetTrackId,
                    generation,
                    channel,
                    note,
                    velocity,
                    dispatchFrame,
                    engine,
                    strip,
                    deps,
                });
                return;
            }

            // The native body precedes every built-in branch below: a device the
            // engine is carrying is silent on Web Audio, so a carried device must
            // never fall into a built-in branch that would voice it there instead.
            const rawNativeSink = instrumentTrack ? resolveNativeNoteSink(instrumentTrack, deps) : null;
            let nativeSink = rawNativeSink;
            if (rawNativeSink?.externalInstanceId !== undefined) {
                nativeSink = resolveHostedLiveSink(instrumentTrack, deps, targetTrack);
            }
            if (nativeSink) {
                let nativeVelocity = velocity;
                if (nativeSink.type === 'grand-boule' && nativeSink.externalInstanceId === undefined) {
                    nativeVelocity = calibrateNativeLiveVelocity(nativeSink.id, velocity);
                }

                noteData.nativeDeviceId = nativeSink.id;
                const usesVoiceIdentity = nativeSink.type === 'builtin-crumbs' || nativeSink.type === 'toaster';
                if (usesVoiceIdentity) {
                    noteData.nativeVoiceId = noteData.voiceId;
                }
                let nativeNote: Parameters<typeof deps.sendNativeLiveMidiNote>[0] = {
                    trackId: instrumentTrackId,
                    deviceId: nativeSink.id,
                    note,
                    velocity: nativeVelocity,
                    channel,
                    isNoteOn: true,
                };
                if (noteData.nativeVoiceId !== undefined) {
                    nativeNote = { ...nativeNote, voiceId: noteData.nativeVoiceId };
                }
                void deps.sendNativeLiveMidiNote(nativeNote);
                return;
            }

            voiceLiveNoteOn({
                noteData,
                instrumentTrack,
                instrumentTrackId,
                toasterChildPad,
                channel,
                note,
                velocity,
                dispatchFrame,
                openingDetuneCents,
                transport,
                engine,
                strip,
                deps,
            });
        }
);
