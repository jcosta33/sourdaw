import {
    LEGATO_DYNAMIC_IDS,
    LEGATO_TRANSITION_TYPE_IDS,
    PARAM_MAP,
    type LevainAddLegatoTransitionMsg,
    type LevainBankMessage,
    type LevainInboundMessage,
    type LevainSampleStagingMessage,
    type LevainVoiceMessage,
    type LevainZoneStagingMessage,
    type LevainZoneTableChunkMsg,
} from './levainProcessorMessages';
import { registerZoneDescriptor, validateZoneDescriptorChunk } from './levainZoneDescriptorChunk';

import type { LevainInstance } from '../wasm/daw_dsp.js';
import type { LevainUploadWindow } from './levainUploadWindow';

export type LevainMessageDispatchHost = {
    readonly port: MessagePort;
    _instance: LevainInstance | null;
    _memory: WebAssembly.Memory | null;
    _uploadWindow: LevainUploadWindow;
    _bypassed: boolean;
    _bankLoadToken: number | null;
    _nextZoneDescriptor: number;
    _ownsUpload(loadToken: number): boolean;
    _discardQueuedNotes(): void;
    _discardQueuedStoredControllers(): void;
    _beginSampleBank(bankKey: string, instrumentId: string, loadToken: number): void;
    _rejectBankLoad(error: unknown, ownerEnded?: boolean): void;
    _commitSampleBank(): void;
    _releaseRetiredBank(inst: LevainInstance, loadToken: number): void;
    _dispose(): void;
};

function isVoiceMessage(msg: LevainInboundMessage): msg is LevainVoiceMessage {
    return (
        msg.type === 'init' ||
        msg.type === 'noteOn' ||
        msg.type === 'noteOff' ||
        msg.type === 'noteExpression' ||
        msg.type === 'allNotesOff' ||
        msg.type === 'param' ||
        msg.type === 'cc' ||
        msg.type === 'discardStoredCc' ||
        msg.type === 'bypass'
    );
}

function isSampleStagingMessage(msg: LevainInboundMessage): msg is LevainSampleStagingMessage {
    return msg.type === 'beginSample' || msg.type === 'sampleChunk' || msg.type === 'sealSample';
}

function isZoneStagingMessage(msg: LevainInboundMessage): msg is LevainZoneStagingMessage {
    return (
        msg.type === 'zoneDescriptorChunk' ||
        msg.type === 'addLegatoTransition' ||
        msg.type === 'reserveZoneTables' ||
        msg.type === 'zoneTableChunk' ||
        msg.type === 'sealZoneTables'
    );
}

function isBankMessage(msg: LevainInboundMessage): msg is LevainBankMessage {
    return (
        msg.type === 'beginSampleBank' ||
        msg.type === 'abortSampleBank' ||
        msg.type === 'commitSampleBank' ||
        msg.type === 'releaseRetiredBank' ||
        msg.type === 'releaseDisposedBanks' ||
        msg.type === 'dispose'
    );
}

export function dispatchLevainMessage(host: LevainMessageDispatchHost, msg: LevainInboundMessage): void {
    const inst = host._instance;
    if (!inst) {
        return;
    }
    if (isVoiceMessage(msg)) {
        dispatchVoiceMessage(host, msg, inst);
        return;
    }
    if (isSampleStagingMessage(msg)) {
        dispatchSampleStagingMessage(host, msg, inst);
        return;
    }
    if (isZoneStagingMessage(msg)) {
        dispatchZoneStagingMessage(host, msg, inst);
        return;
    }
    if (isBankMessage(msg)) {
        dispatchBankMessage(host, msg, inst);
    }
}

function dispatchNoteOn(inst: LevainInstance, msg: Extract<LevainVoiceMessage, { type: 'noteOn' }>): void {
    if (msg.articulationId === undefined) {
        inst.note_on_with_channel(msg.note, msg.velocity, msg.channel ?? 0);
        return;
    }
    inst.note_on_with_channel_and_articulation(msg.note, msg.velocity, msg.channel ?? 0, msg.articulationId);
}

function dispatchNoteOff(inst: LevainInstance, msg: Extract<LevainVoiceMessage, { type: 'noteOff' }>): void {
    // Without a channel every voice at the pitch is released —
    // the historical behaviour channel-unaware callers rely on.
    if (msg.channel === undefined) {
        inst.note_off(msg.note);
        return;
    }
    inst.note_off_on_channel(msg.note, msg.channel);
}

function dispatchParam(inst: LevainInstance, msg: Extract<LevainVoiceMessage, { type: 'param' }>): void {
    const rustName = PARAM_MAP[msg.name] ?? msg.name;
    inst.set_param(rustName, msg.value);
}

function dispatchVoiceMessage(host: LevainMessageDispatchHost, msg: LevainVoiceMessage, inst: LevainInstance): void {
    switch (msg.type) {
        case 'init':
            return;
        case 'noteOn':
            dispatchNoteOn(inst, msg);
            return;
        case 'noteOff':
            dispatchNoteOff(inst, msg);
            return;
        case 'noteExpression':
            // MPE per-note expression (audit MD-2). Scheduled expression
            // carries the note's own start frame and is enqueued behind the
            // noteOn at that frame, so the voice exists before it is bent.
            inst.note_expression(msg.note, msg.channel, msg.bendSemitones, msg.pressure, msg.slide);
            return;
        case 'allNotesOff':
            // Drop any not-yet-dispatched scheduled notes first so a queued
            // future noteOn cannot retrigger after the release, nor a stale
            // queued noteOff cut the next take short (#4631). Queued
            // controllers stay: a controller change is state, not a note,
            // and a dropped pedal-up would leave the pedal down. Compacting
            // in place allocates nothing on the audio thread.
            host._discardQueuedNotes();
            inst.all_notes_off();
            return;
        case 'param':
            dispatchParam(inst, msg);
            return;
        case 'cc':
            // Reached with a frame when a queued controller falls due, and
            // without one for a controller that has no frame to wait for.
            inst.handle_cc(msg.cc, msg.value);
            return;
        case 'discardStoredCc':
            // Queue-only: a controller already applied keeps its value, so a
            // stop never changes where CC1, CC7 or CC11 currently stand.
            host._discardQueuedStoredControllers();
            return;
        case 'bypass':
            host._bypassed = msg.bypassed;
            return;
    }
}

function dispatchSampleStagingMessage(
    host: LevainMessageDispatchHost,
    msg: LevainSampleStagingMessage,
    inst: LevainInstance
): void {
    switch (msg.type) {
        case 'beginSample': {
            if (!host._ownsUpload(msg.loadToken)) {
                return;
            }
            const sampleId = inst.begin_sample(msg.frameCount, msg.channels, msg.sampleRate);
            if (sampleId === undefined || sampleId !== msg.sampleId) {
                throw new Error('Levain DSP rejected sample-bank mutation or sample ordering');
            }
            return;
        }
        case 'sampleChunk':
            if (host._ownsUpload(msg.loadToken)) {
                host._uploadWindow.writeSampleChunk(inst, msg, host._memory);
            }
            return;
        case 'sealSample':
            if (!host._ownsUpload(msg.loadToken)) {
                return;
            }
            if (!inst.seal_sample(msg.sampleId)) {
                throw new Error('Levain DSP could not seal a sample whose PCM is incomplete');
            }
            return;
    }
}

function dispatchZoneDescriptorChunk(
    host: LevainMessageDispatchHost,
    msg: Extract<LevainZoneStagingMessage, { type: 'zoneDescriptorChunk' }>,
    inst: LevainInstance
): void {
    if (msg.loadToken !== host._bankLoadToken) {
        return;
    }
    if (msg.start !== host._nextZoneDescriptor) {
        throw new Error('Invalid Levain zone descriptor chunk');
    }
    validateZoneDescriptorChunk(msg.descriptors, host._nextZoneDescriptor);
    for (const zone of msg.descriptors) {
        registerZoneDescriptor(inst, zone);
    }
    host._nextZoneDescriptor += msg.descriptors.length;
    host.port.postMessage({
        type: 'zoneDescriptorChunkWritten',
        loadToken: msg.loadToken,
        start: msg.start,
    });
}

function dispatchLegatoTransition(
    host: LevainMessageDispatchHost,
    msg: LevainAddLegatoTransitionMsg,
    inst: LevainInstance
): void {
    if (msg.loadToken !== host._bankLoadToken) {
        return;
    }
    inst.add_legato_transition(
        msg.interval,
        LEGATO_TRANSITION_TYPE_IDS[msg.transitionType] ?? 0,
        LEGATO_DYNAMIC_IDS[msg.dynamic] ?? 0,
        msg.sampleId,
        msg.crossfadeOutMs,
        msg.micId
    );
}

function dispatchReserveZoneTables(
    host: LevainMessageDispatchHost,
    msg: Extract<LevainZoneStagingMessage, { type: 'reserveZoneTables' }>,
    inst: LevainInstance
): void {
    if (msg.loadToken !== host._bankLoadToken) {
        return;
    }
    if (!inst.reserve_zone_tables(msg.numArticulations, msg.numMics, msg.lutEntries, msg.arenaEntries)) {
        throw new Error('Levain DSP refused the zone-table reservation');
    }
}

function dispatchZoneTableChunk(
    host: LevainMessageDispatchHost,
    msg: LevainZoneTableChunkMsg,
    inst: LevainInstance
): void {
    if (msg.loadToken === host._bankLoadToken) {
        host._uploadWindow.writeZoneTableChunk(inst, msg, host._memory);
    }
}

function dispatchSealZoneTables(
    host: LevainMessageDispatchHost,
    msg: Extract<LevainZoneStagingMessage, { type: 'sealZoneTables' }>,
    inst: LevainInstance
): void {
    if (msg.loadToken !== host._bankLoadToken) {
        return;
    }
    if (!inst.seal_zone_tables()) {
        throw new Error('Levain DSP could not seal zone tables that are incomplete');
    }
}

function dispatchZoneStagingMessage(
    host: LevainMessageDispatchHost,
    msg: LevainZoneStagingMessage,
    inst: LevainInstance
): void {
    switch (msg.type) {
        case 'zoneDescriptorChunk':
            dispatchZoneDescriptorChunk(host, msg, inst);
            return;
        case 'addLegatoTransition':
            dispatchLegatoTransition(host, msg, inst);
            return;
        case 'reserveZoneTables':
            dispatchReserveZoneTables(host, msg, inst);
            return;
        case 'zoneTableChunk':
            dispatchZoneTableChunk(host, msg, inst);
            return;
        case 'sealZoneTables':
            dispatchSealZoneTables(host, msg, inst);
            return;
    }
}

function dispatchBankMessage(host: LevainMessageDispatchHost, msg: LevainBankMessage, inst: LevainInstance): void {
    switch (msg.type) {
        case 'beginSampleBank':
            host._beginSampleBank(msg.bankKey, msg.instrumentId, msg.loadToken);
            return;
        case 'abortSampleBank':
            if (msg.loadToken === host._bankLoadToken) {
                host._rejectBankLoad(new Error('Levain sample bank load was aborted'));
            }
            return;
        case 'commitSampleBank':
            if (msg.loadToken === host._bankLoadToken) {
                host._commitSampleBank();
            }
            return;
        case 'releaseRetiredBank':
            host._releaseRetiredBank(inst, msg.loadToken);
            return;
        case 'releaseDisposedBanks':
            // Answered by the port handler before dispatch.
            return;
        case 'dispose':
            host._dispose();
            return;
    }
}
