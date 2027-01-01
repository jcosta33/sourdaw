import { inject } from '#/infra/di/inject';
import { readAudioEngine, resolveStoredControllerHosting } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import {
    CC_ALL_NOTES_OFF,
    CC_ALL_SOUND_OFF,
    isControllerCc,
    isDataEntryCc,
    MPE_FIRST_MEMBER_CHANNEL,
} from '../../models/MidiControllerState';
import { type MidiCC } from '../../models/MidiNote';
import { MPE_SLIDE_CC } from '../../models/WebMidiTypes';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { ingestChannelControlChange } from '../../repositories/webMidi/ingestChannelControlChange';
import { memberExpressionState, setMemberExpression } from '../../repositories/webMidi/memberExpressionState';
import { pendingMemberAdmission } from '../../repositories/webMidi/pendingMemberAdmission';
import { activeNotes, channelToNote } from '../../repositories/webMidi/state';
import { isRegisteredParameterController } from '../../services/registeredParameterState';
import { readLiveRegisteredStateRows } from '../recordedControllerTake/readLiveRegisteredStateRows';

import { applyHeldNoteExpression } from './applyHeldNoteExpression';
import { forwardLiveChannelMessageToHostedSink } from './forwardLiveChannelMessageToHostedSink';
import { isCapturedByMidiLearn, type MidiLearnSnapshot } from './isCapturedByMidiLearn';
import { isOwnedByMidiMapping } from './isOwnedByMidiMapping';
import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { readPedalLift } from './readPedalLift';
import { recordChannelEvent } from './recordChannelEvent';
import { admitsRecordedControlChange } from './recordedControlChangeAdmission';
import { recordHeldNoteExpression } from './recordHeldNoteExpression';
import { releaseLiveHoldsReportingFailure, type LiveHoldReleaseDependencies } from './releaseLiveHoldsReportingFailure';
import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { resolveDeviceNode } from './resolveDeviceNode';
import { resolveInputDispatchFrame } from './resolveInputDispatchFrame';
import {
    resolveInputEventTime,
    type AdmittedControlChange,
    type CapturedInputEventTime,
} from './resolveInputEventTime';
import { resolveInstrumentTrack } from './resolveInstrumentTrack';
import { routePedalToBodies } from './routePedalToBodies';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

const CC_CHANNEL_VOLUME = 7;
const CC_PAN = 10;
const PAN_RANGE = 50;

function isTrackControlCc(cc: number): boolean {
    return cc === CC_CHANNEL_VOLUME || cc === CC_PAN;
}

/**
 * Track controls follow the resolved final destination TRACK strip when
 * routed, including a Toaster child, never the instrument-bearing parent.
 * Unrouted input, or a route with no live destination (broken, disabled or
 * cyclic), keeps the selected target track.
 */
function resolveTrackControlTrackId(trackState: TrackStoreState | null, targetTrackId: string): string {
    const targetTrack = trackState?.tracks.find((track) => track.id === targetTrackId);
    if (!trackState || !targetTrack) {
        return targetTrackId;
    }
    return resolveMidiOutputDestinationTrack(trackState.tracks, targetTrack)?.id ?? targetTrackId;
}

/**
 * Whether the raw controller also goes through to the hosted instrument (MIDI
 * thru). The decoder's verdict comes first: an RPN select and a data entry are
 * consumed there, and the instrument reads them as the keyboard sent them. A
 * controller something here acts on instead stays here, by the resolved number
 * an LSB reports: Channel Volume and Pan are track controls that follow the
 * resolved destination strip when routed, never the instrument, and a
 * controller a MIDI Learn mapping owns drives its mapped parameter. Sending
 * either on as well would apply the move twice. A pedal the instrument already
 * holds stays down when its controller stops going through, until a lift or
 * Reset All Controllers reaches it, so a lift that is withheld asks the engine
 * to release that pedal on its channel instead ({@link releaseWithheldPedalLift}).
 */
function passesThroughToHostedSink(
    learnState: MidiLearnSnapshot,
    channel: number,
    cc: number,
    controlChange: Readonly<{ consumed: boolean; cc: number }>
): boolean {
    if (controlChange.consumed || !isControllerCc(cc)) {
        return true;
    }
    if (isTrackControlCc(controlChange.cc)) {
        return false;
    }
    return !isOwnedByMidiMapping(learnState, channel, controlChange.cc);
}

/**
 * A pedal lift that MIDI Learn or a mapping keeps from the hosted instrument
 * would leave the pedal the instrument holds down, so the engine is asked to
 * release that pedal on its channel. A press, or a controller that is no pedal,
 * asks for nothing.
 */
function releaseWithheldPedalLift(
    deps: LiveHoldReleaseDependencies,
    input: Readonly<{ channel: number; cc: number; value: number }>
): void {
    const lift = readPedalLift(input.cc, input.value);
    if (lift) {
        void releaseLiveHoldsReportingFailure(deps, { channel: input.channel, ...lift });
    }
}

function readAdmittedControlChange(
    timeStamp: number | CapturedInputEventTime | undefined
): AdmittedControlChange | undefined {
    if (typeof timeStamp === 'object') {
        return timeStamp.admittedControlChange;
    }
    return undefined;
}

function readEarlierBendRange(
    input: Readonly<{
        admitted: AdmittedControlChange | undefined;
        mpeEnabled: boolean;
        channel: number;
        cc: number;
        hasActiveBend: boolean;
    }>
): number | undefined {
    if (!input.mpeEnabled || input.channel < MPE_FIRST_MEMBER_CHANNEL || !isDataEntryCc(input.cc)) {
        return undefined;
    }
    if (!input.hasActiveBend) {
        return undefined;
    }
    if (input.admitted) {
        return input.admitted.earlierBendRange;
    }
    return resolveBendRangeSemitones({ channel: input.channel, mpeEnabled: input.mpeEnabled });
}

function readNextBendRange(admitted: AdmittedControlChange | undefined, channel: number, mpeEnabled: boolean): number {
    if (admitted?.bendRangeSemitones !== undefined) {
        return admitted.bendRangeSemitones;
    }
    return resolveBendRangeSemitones({ channel, mpeEnabled });
}

export const handleWebMidiCC = inject(midiMessageHandlerDependencies)(
    (deps) =>
        function handleWebMidiCC(
            channel: number,
            cc: number,
            value: number,
            timeStamp?: number | CapturedInputEventTime
        ): void {
            const learnState = deps.getMidiLearnState();
            if (isCapturedByMidiLearn(learnState)) {
                releaseWithheldPedalLift(deps, { channel, cc, value });
                deps.completeMidiLearn(channel, cc);
                return;
            }

            // Decode the byte against this channel's controller state before
            // anything acts on it: assemble 14-bit MSB/LSB pairs (audit MD-7)
            // and run the RPN state machine that owns pitch-bend sensitivity
            // (audit MD-8). A consumed message is a parameter-number select or
            // a Data Entry write; dispatching it as an ordinary CC as well
            // would let a controller declaring its bend range also move
            // whatever the user mapped to controller 6.
            const mpeEnabled = getMpeEnabled();
            const admitted = readAdmittedControlChange(timeStamp);
            const heldNoteKey = channelToNote.get(channel);
            const heldNote = heldNoteKey === undefined ? undefined : activeNotes.get(heldNoteKey);
            let pendingBend: number | undefined;
            if (pendingMemberAdmission.has(channel)) {
                pendingBend = memberExpressionState.get(channel)?.pitchBend;
            }
            const earlierBendRange = readEarlierBendRange({
                admitted,
                mpeEnabled,
                channel,
                cc,
                hasActiveBend: heldNote?.pitchBend !== undefined || pendingBend !== undefined,
            });
            // Only a message to the RPN/NRPN machine moves the registered-parameter state, and a take's
            // first row into a clip needs the state from before that row's own message.
            let registeredStateBefore: MidiCC[] | undefined;
            if (!admitted && isRegisteredParameterController(cc)) {
                registeredStateBefore = readLiveRegisteredStateRows();
            }
            let controlChange = admitted?.controlChange;
            if (!controlChange) {
                controlChange = ingestChannelControlChange({ channel, cc, value });
            }

            if (passesThroughToHostedSink(learnState, channel, cc, controlChange)) {
                forwardLiveChannelMessageToHostedSink(deps, {
                    channel,
                    message: { kind: 'control-change', controller: cc, value },
                });
            } else {
                releaseWithheldPedalLift(deps, { channel, cc, value });
            }
            if (controlChange.consumed && earlierBendRange !== undefined) {
                const bendRangeSemitones = readNextBendRange(admitted, channel, mpeEnabled);
                if (bendRangeSemitones !== earlierBendRange) {
                    const eventTime = resolveInputEventTime({ timeStamp });
                    if (heldNote?.pitchBend !== undefined) {
                        recordHeldNoteExpression(heldNote, {
                            dimension: 'pitchBend',
                            value: heldNote.pitchBend,
                            eventTime,
                            bendRangeSemitones,
                        });
                        heldNote.pitchBendRangeSemitones = bendRangeSemitones;
                    }
                    if (pendingBend !== undefined) {
                        pendingMemberAdmission.record(channel, {
                            dimension: 'pitchBend',
                            value: pendingBend,
                            eventTime,
                            bendRangeSemitones,
                        });
                    }
                }
            }

            // The raw controller and byte, before anything below consumes them:
            // a replayed RPN/NRPN sequence or pedal needs the wire messages, not
            // the decoded meaning. What the take admits is decided by the one
            // rule the take's starting pedal state is read by as well.
            if (
                !admitted &&
                admitsRecordedControlChange({
                    learnState,
                    mpeEnabled,
                    channel,
                    cc,
                    resolvedCc: controlChange.cc,
                    consumed: controlChange.consumed,
                })
            ) {
                recordChannelEvent(deps, {
                    trackId: getTargetTrackId(),
                    channel,
                    event: { kind: 'controlChange', controller: cc, value, registeredStateBefore },
                    timeStamp,
                });
            }
            if (controlChange.consumed) {
                return;
            }

            const routedInputWithheld = isRoutedLiveInputWithheld(deps.getTrackStoreState(), getTargetTrackId());

            // All Sound Off / All Notes Off are channel-mode messages, not
            // controllers — a controller sends them to recover a note whose
            // note-off it knows it lost. They were parsed as ordinary CCs and
            // dropped, so the one recovery a keyboard offers did nothing
            // (audit MD-6). They never drive a mapped parameter.
            if (controlChange.cc === CC_ALL_SOUND_OFF || controlChange.cc === CC_ALL_NOTES_OFF) {
                // No outbound echo: the device that sent this already knows, and
                // a loopback port feeding our own input would panic forever.
                deps.panicLiveNotes({ notifyOutputs: false });
                return;
            }

            if (getMpeEnabled() && cc === MPE_SLIDE_CC && channel >= MPE_FIRST_MEMBER_CHANNEL) {
                setMemberExpression(channel, { slide: value });
                const eventTime = resolveInputEventTime({ timeStamp });
                pendingMemberAdmission.record(channel, { dimension: 'slide', value, eventTime });
                const noteForChannel = channelToNote.get(channel);
                if (noteForChannel !== undefined) {
                    const noteData = activeNotes.get(noteForChannel);
                    if (noteData) {
                        recordHeldNoteExpression(noteData, { dimension: 'slide', value, eventTime });
                        noteData.slide = value;
                        if (!routedInputWithheld) {
                            // Reach the instrument voice through the one expression
                            // surface the scheduled path also uses (audit MD-2).
                            applyHeldNoteExpression(noteData, resolveInputDispatchFrame({ eventTime }));
                        }
                    }
                }
                return;
            }

            // Mappings and the built-in volume/pan controls address the
            // *resolved* controller (an LSB message reports its MSB's number)
            // and take the resolved position, so a 14-bit fader moves through
            // 16384 steps instead of 128.
            deps.applyMidiMappings(channel, controlChange.cc, controlChange.value, controlChange.normalized);

            const targetTrackId = getTargetTrackId();
            if (!targetTrackId) {
                return;
            }

            if (isTrackControlCc(controlChange.cc)) {
                const controlTrackId = resolveTrackControlTrackId(deps.getTrackStoreState(), targetTrackId);
                if (controlChange.cc === CC_CHANNEL_VOLUME) {
                    readAudioEngine().setTrackGain(controlTrackId, controlChange.normalized);
                } else {
                    readAudioEngine().setTrackPan(controlTrackId, (controlChange.normalized * 2 - 1) * PAN_RANGE);
                }
                return;
            }

            if (routedInputWithheld) {
                return;
            }

            // The frame the notes around this controller are voiced at, so a pedal
            // pressed between two keys lands between them inside the block
            // instead of ahead of both.
            const dispatchFrame = resolveInputDispatchFrame({ eventTime: resolveInputEventTime({ timeStamp }) });

            const trackState = deps.getTrackStoreState();
            const instrumentTrack = resolveInstrumentTrack(trackState, targetTrackId)?.instrumentTrack;
            const grandBouleDevice = instrumentTrack?.devices.find(
                (device) => resolveStoredControllerHosting(device.type)?.moves === 'pedal-positions'
            );
            if (instrumentTrack && grandBouleDevice) {
                routePedalToBodies(
                    {
                        trackId: instrumentTrack.id,
                        deviceId: grandBouleDevice.id,
                        cc: controlChange.cc,
                        value: controlChange.value,
                        normalized: controlChange.normalized,
                        channel,
                        sampleFrame: dispatchFrame,
                    },
                    {
                        sendNativeLiveMidiControl: deps.sendNativeLiveMidiControl,
                        emitPedalCc: (payload) => void deps.eventBus.emit('midi.pedalCc', payload),
                    }
                );
            }

            const levainDevice = instrumentTrack?.devices.find(
                (device) => resolveStoredControllerHosting(device.type)?.moves === 'raw-controllers'
            );
            if (instrumentTrack && levainDevice) {
                const strip = readAudioEngine().getTrackStrip(instrumentTrack.id);
                const deviceNode = resolveDeviceNode(strip, { deviceId: levainDevice.id, type: levainDevice.type });
                if (deviceNode?.levainControls?.ready) {
                    // The raw wire bytes, deliberately: `handleCc` is the
                    // message boundary into the Levain worklet and its Rust
                    // engine reads a controller number and a 7-bit value.
                    deviceNode.levainControls.handleCc(cc, value, dispatchFrame);
                }
                // Both carriers, every time, and unconditionally: the native
                // session carries its own copy of this device, its readiness is
                // nothing the web node's gate can answer for, and the send is
                // silent when no session is carrying the strip. The same raw
                // 7-bit byte, because the engine's own body reads a controller
                // on that scale.
                void deps.sendNativeLiveMidiControl({
                    trackId: instrumentTrack.id,
                    deviceId: levainDevice.id,
                    controller: cc,
                    value,
                    channel,
                });
            }
        }
);
