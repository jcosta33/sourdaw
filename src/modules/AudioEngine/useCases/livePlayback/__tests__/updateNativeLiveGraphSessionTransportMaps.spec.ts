import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { gainEnvelopeStore, type Track } from '#/modules/Arrangement/stores';

const mocks = vi.hoisted(() => ({
    setEngineTransportMaps: vi.fn(),
    readBuffer: vi.fn(),
    readLiveMidiProgramme: vi.fn(),
    rearmAutomation: vi.fn(),
    warn: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: mocks.warn, info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../offlineRender/admitNativeClipExpansion', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../offlineRender/admitNativeClipExpansion')>()),
    MAX_NATIVE_TRACK_CLIPS: 8,
}));
vi.mock('../../../repositories/engineTransport/setEngineTransportMaps', () => ({
    setEngineTransportMaps: mocks.setEngineTransportMaps,
}));
vi.mock('../readLiveMidiProgramme', () => ({
    readLiveMidiProgramme: mocks.readLiveMidiProgramme,
}));
vi.mock('../rearmNativeLiveAutomationWriterInPlace', () => ({
    rearmNativeLiveAutomationWriterInPlace: mocks.rearmAutomation,
}));
vi.mock('../../../stores/audioBufferCache', () => ({
    audioBufferCache: { get: mocks.readBuffer },
}));

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../../models/EngineTransportPosition';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { applyMidiBatch } from '../applyMidiBatch';
import { armNativeLiveMidiWriter } from '../armNativeLiveMidiWriter';
import { disarmNativeLiveMidiWriter } from '../disarmNativeLiveMidiWriter';
import { nativeEnginePlayheadFeed } from '../nativeEnginePlayheadFeedState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from '../nativeLiveMidiWriterState';
import { pumpNativeLiveMidiWriter } from '../pumpNativeLiveMidiWriter';
import { updateNativeLiveGraphSessionTransportMaps } from '../updateNativeLiveGraphSessionTransportMaps';

registerDeviceEnginePorts();

const SAMPLE_RATE = 48_000;
const LOOP: EngineLoopRegion = { enabled: true, startSeconds: 2, endSeconds: 4 };
const DELAY = 0.5;

function appliedResult(extra?: { loopEnabled?: boolean; admittedBatch?: number }): AudioGraphApplyResult {
    return {
        acceptance: 'accepted',
        application: 'applied',
        runtimeRevision: 1,
        reports: [],
        ...extra,
    };
}

function rejectedResult(reason: string): AudioGraphApplyResult {
    return {
        acceptance: 'rejected',
        application: 'not-applied',
        reason,
    };
}

function createAudioTrack(id: string, clips: Track['clips']): Track {
    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips,
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function audioClip(
    trackId: string,
    startBeat: number,
    endBeat: number,
    id = `${trackId}-clip`
): Track['clips'][number] {
    return {
        id,
        trackId,
        name: 'clip',
        startBeat,
        endBeat,
        type: 'audio',
        audioBufferId: 'take',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
    };
}

function mapsWith(loopRegion: EngineLoopRegion | null): EngineTransportMaps {
    return { tempo: [{ startSeconds: 0, beatsPerMinute: 120 }], timeSignature: [], loopRegion };
}

function installAudioAndMidiSession(apply: AudioGraphBackend['apply'], clips?: Track['clips']): void {
    const audioTrack = createAudioTrack('audio-1', clips ?? [audioClip('audio-1', 7.5, 8)]);
    nativeLiveGraphSession.backend = { backendId: 'native/live', apply, dispose: () => undefined };
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map([['audio-1', DELAY]]);
    nativeLiveGraphSession.clipProgrammeSource = {
        stripTracks: [audioTrack],
        sampleRate: SAMPLE_RATE,
        scheduledStripIds: new Set(['audio-1']),
        installedClipCounts: new Map([['audio-1', 1]]),
        flatTempoBpm: 120,
        capacityExcludedClipIds: new Set(),
    };
    nativeLiveMidiWriter.epoch = 1;
    nativeLiveMidiWriter.inFlightEpoch = null;
    nativeLiveMidiWriter.pendingRearm = false;
    nativeLiveMidiWriter.owedClears = new Map();
    nativeLiveMidiWriter.pass = {
        stripTracks: [audioTrack],
        carriedStripIds: new Set(['audio-1']),
        sampleRate: SAMPLE_RATE,
        probabilitySeed: 7,
        entrySeconds: 0,
        looping: false,
        loopRegion: null,
        lastLoopWraps: null,
        entryLoopWraps: null,
        observedLoopWraps: null,
        lastClearedBeforeSeconds: 0,
        openingPending: false,
        refusalReported: false,
        targets: [
            {
                target: { trackId: 'midi-1', deviceId: 'dev-1' },
                deviceName: 'Synth',
                trackName: 'MIDI 1',
                events: [],
                cursor: 0,
                held: 0,
                saturationReported: false,
            },
        ],
    };
    nativeEnginePlayheadFeed.reading = {
        running: true,
        playing: true,
        positionSeconds: 1,
        playheadFrame: 48_000,
        loopWraps: 2,
        batchesApplied: 1,
        tempo: 120,
        timeSigNum: 4,
        timeSigDenom: 4,
        masterPeak: 0,
        stripPeaks: {},
        tunerTelemetry: {},
    };
}

function defaultMidiProgramme() {
    return {
        probabilitySeed: 7,
        exclusions: [],
        nativeVoicedStripIds: new Set<string>(),
        targets: [
            {
                target: { trackId: 'midi-1', deviceId: 'dev-1' },
                events: [
                    { time: 2.25, note: 60, velocity: 100, channel: 0, isNoteOn: true },
                    { time: 2.75, note: 60, velocity: 0, channel: 0, isNoteOn: false },
                ],
            },
        ],
    };
}

beforeEach(() => {
    mocks.setEngineTransportMaps.mockReset();
    mocks.rearmAutomation.mockReset();
    mocks.warn.mockReset();
    mocks.notifyUser.mockReset();
    mocks.readBuffer.mockReturnValue({ duration: 10, length: 480_000, sampleRate: SAMPLE_RATE, numberOfChannels: 2 });
    mocks.readLiveMidiProgramme.mockReset();
    mocks.readLiveMidiProgramme.mockReturnValue(defaultMidiProgramme());
    gainEnvelopeStore.set({ envelopes: {} });
    offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, sampleRate }) => ({
        startSamples: startPpq * 0.5 * sampleRate,
        endSamples: endPpq * 0.5 * sampleRate,
        durationSamples: (endPpq - startPpq) * 0.5 * sampleRate,
        startSeconds: startPpq * 0.5,
        endSeconds: endPpq * 0.5,
        durationSeconds: (endPpq - startPpq) * 0.5,
    });
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
});

afterEach(() => {
    disarmNativeLiveMidiWriter();
    nativeLiveMidiWriter.loopBatchInFlight = false;
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.clipProgrammeSource = null;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    nativeLiveGraphSession.nativeChainByStripId = new Map();
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeEnginePlayheadFeed.reading = null;
    offlinePpqEndpointProjectorState.project = null;
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
});

describe('updateNativeLiveGraphSessionTransportMaps single engine batch (#7741)', () => {
    it('retains exact authored proof for an unchanged flat-clock programme', async () => {
        const identity = 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:1';
        installAudioAndMidiSession(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
            loopEnabled: true,
            admittedBatch: 9,
            engineIncarnation: identity,
            authoredLoopFramesMatch: true,
        }));
        const region = { ...LOOP, authoredBounds: { startBeat: 4, endBeat: 8 } };
        nativeLiveGraphSession.loopRegion = region;
        nativeLiveGraphSession.loopEnabled = true;
        nativeLiveGraphSession.loopProjection = 'unqualified';
        const reading = nativeEnginePlayheadFeed.reading;
        if (!reading) {
            throw new Error('the session fixture must publish a native reading');
        }
        nativeEnginePlayheadFeed.reading = { ...reading, engineIncarnation: identity };
        const source = nativeLiveGraphSession.clipProgrammeSource;
        expect((await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(region) })).outcome).toBe(
            'updated'
        );
        expect(nativeLiveGraphSession.clipProgrammeSource).toBe(source);
        expect(nativeLiveGraphSession.loopProjection).toBe('exact');
        expect(nativeLiveGraphSession.loopFence).toBe(9);
    });

    it.each([undefined, false])(
        'keeps an unchanged programme unqualified without a true authored receipt (%s)',
        async (proof) => {
            const identity = 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:1';
            installAudioAndMidiSession(async () => {
                const result = {
                    acceptance: 'accepted' as const,
                    application: 'applied' as const,
                    runtimeRevision: 1,
                    reports: [],
                    loopEnabled: true,
                    admittedBatch: 9,
                    engineIncarnation: identity,
                };
                if (proof === false) {
                    return { ...result, authoredLoopFramesMatch: false };
                }
                return result;
            });
            const region = { ...LOOP, authoredBounds: { startBeat: 4, endBeat: 8 } };
            nativeLiveGraphSession.loopRegion = region;
            nativeLiveGraphSession.loopEnabled = true;
            nativeLiveGraphSession.loopProjection = 'exact';
            const reading = nativeEnginePlayheadFeed.reading;
            if (!reading) {
                throw new Error('the session fixture must publish a native reading');
            }
            nativeEnginePlayheadFeed.reading = { ...reading, engineIncarnation: identity };
            expect((await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(region) })).outcome).toBe(
                'updated'
            );
            expect(nativeLiveGraphSession.loopProjection).toBe('unqualified');
        }
    );

    it('sends set-transport-maps, clip re-cut, and MIDI re-arm in one backend.apply batch', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            return Promise.resolve(appliedResult({ loopEnabled: true, admittedBatch: 9 }));
        });

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result).toEqual({ outcome: 'updated' });
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        expect(batches).toHaveLength(1);
        const kinds = batches[0]?.commands.map((command) => command.kind) ?? [];
        expect(kinds[0]).toBe('set-transport-maps');
        expect(kinds).toContain('clear-clips');
        expect(kinds).toContain('schedule-clip');
        expect(kinds).toContain('clear-midi');
        expect(kinds).toContain('schedule-midi');
        expect(kinds.indexOf('set-transport-maps')).toBeLessThan(kinds.indexOf('clear-clips'));
        expect(kinds.indexOf('set-transport-maps')).toBeLessThan(kinds.indexOf('clear-midi'));
        expect(mocks.readLiveMidiProgramme).toHaveBeenCalledWith(expect.objectContaining({ loopRegion: LOOP }));
        expect(nativeLiveGraphSession.loopRegion).toEqual(LOOP);
        expect(nativeLiveGraphSession.loopEnabled).toBe(true);
        expect(nativeLiveMidiWriter.pass?.loopRegion).toEqual(LOOP);
        expect(nativeLiveMidiWriter.pass?.entryLoopWraps).toBeNull();
        expect(nativeLiveMidiWriter.pass?.observedLoopWraps).toBeNull();
    });

    it('still installs the loop region and re-cuts clips when MIDI preparation throws', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            return Promise.resolve(appliedResult({ loopEnabled: true, admittedBatch: 10 }));
        });
        mocks.readLiveMidiProgramme.mockImplementationOnce(() => {
            throw new Error('midi prep boom');
        });

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result).toEqual({ outcome: 'updated' });
        expect(batches).toHaveLength(1);
        const kinds = batches[0]?.commands.map((command) => command.kind) ?? [];
        expect(kinds[0]).toBe('set-transport-maps');
        expect(kinds).toContain('clear-clips');
        expect(kinds).toContain('schedule-clip');
        expect(kinds).not.toContain('clear-midi');
        expect(kinds).not.toContain('schedule-midi');
        expect(nativeLiveGraphSession.loopRegion).toEqual(LOOP);
        expect(nativeLiveGraphSession.loopEnabled).toBe(true);
        expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
        expect(nativeLiveMidiWriter.pass?.loopRegion).toBeNull();
    });

    it('still installs the loop region and re-arms MIDI when clip capacity refuses', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        const seamClip = audioClip('audio-1', 3, 5, 'seam-clip');
        const farClip = audioClip('audio-1', 40, 41, 'far-0');
        installAudioAndMidiSession(
            (batch) => {
                batches.push(batch);
                return Promise.resolve(appliedResult({ loopEnabled: true, admittedBatch: 11 }));
            },
            [seamClip, farClip]
        );
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;
        mocks.readLiveMidiProgramme.mockReturnValueOnce({
            probabilitySeed: 7,
            exclusions: [],
            nativeVoicedStripIds: new Set<string>(),
            targets: [
                {
                    target: { trackId: 'midi-1', deviceId: 'dev-1' },
                    events: [
                        { time: 2.02, note: 60, velocity: 100, channel: 0, isNoteOn: true },
                        { time: 2.06, note: 60, velocity: 0, channel: 0, isNoteOn: false },
                    ],
                },
            ],
        });

        const shortLoop: EngineLoopRegion = { enabled: true, startSeconds: 2, endSeconds: 2.1 };
        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(shortLoop) });

        expect(result).toEqual({ outcome: 'updated' });
        expect(batches).toHaveLength(1);
        const kinds = batches[0]?.commands.map((command) => command.kind) ?? [];
        expect(kinds[0]).toBe('set-transport-maps');
        expect(kinds).not.toContain('clear-clips');
        expect(kinds).not.toContain('schedule-clip');
        expect(kinds).toContain('clear-midi');
        expect(kinds).toContain('schedule-midi');
        expect(nativeLiveGraphSession.loopRegion).toEqual(shortLoop);
        expect(nativeLiveGraphSession.loopEnabled).toBe(true);
        expect(nativeLiveGraphSession.clipProgrammeSource?.flatTempoBpm).toBeNull();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('keeps region and MIDI when the combined batch is cleanly refused for clips', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            if (batch.commands.some((command) => command.kind === 'clear-clips')) {
                return Promise.resolve(rejectedResult('clip slot refused'));
            }
            return Promise.resolve(appliedResult({ loopEnabled: true, admittedBatch: 12 }));
        });

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result).toEqual({ outcome: 'updated' });
        expect(batches.map((batch) => batch.commands.map((command) => command.kind))).toEqual([
            ['set-transport-maps', 'clear-clips', 'schedule-clip', 'schedule-clip', 'clear-midi', 'schedule-midi'],
            ['set-transport-maps', 'clear-clips', 'schedule-clip', 'schedule-clip'],
            ['set-transport-maps', 'clear-midi', 'schedule-midi'],
        ]);
        expect(nativeLiveGraphSession.loopRegion).toEqual(LOOP);
        expect(nativeLiveGraphSession.loopEnabled).toBe(true);
        expect(nativeLiveGraphSession.clipProgrammeSource?.flatTempoBpm).toBeNull();
        expect(nativeLiveMidiWriter.pass?.loopRegion).toEqual(LOOP);
        expect(mocks.warn).toHaveBeenCalledWith(
            '[nativeLiveGraph] clip re-placement for the new loop region did not apply',
            expect.objectContaining({ reason: 'clip slot refused' })
        );
    });

    it('keeps region and clips when the combined batch is cleanly refused for MIDI', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            if (batch.commands.some((command) => command.kind === 'clear-midi')) {
                return Promise.resolve(rejectedResult('midi target refused'));
            }
            return Promise.resolve(appliedResult({ loopEnabled: true, admittedBatch: 13 }));
        });

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result).toEqual({ outcome: 'updated' });
        expect(batches.map((batch) => batch.commands.map((command) => command.kind))).toEqual([
            ['set-transport-maps', 'clear-clips', 'schedule-clip', 'schedule-clip', 'clear-midi', 'schedule-midi'],
            ['set-transport-maps', 'clear-clips', 'schedule-clip', 'schedule-clip'],
        ]);
        expect(nativeLiveGraphSession.loopRegion).toEqual(LOOP);
        expect(nativeLiveGraphSession.loopEnabled).toBe(true);
        expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
        expect(nativeLiveMidiWriter.pass?.loopRegion).toBeNull();
    });

    it('preserves pendingRearm set while the loop-update batch is in flight', async () => {
        const applyStarted = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<AudioGraphApplyResult>();
        installAudioAndMidiSession(() => {
            applyStarted.resolve();
            return reply.promise;
        });

        const update = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        await applyStarted.promise;
        // Simulate a note edit arriving while backend.apply is suspended.
        nativeLiveMidiWriter.pendingRearm = true;
        reply.resolve(appliedResult({ loopEnabled: true, admittedBatch: 14 }));

        const result = await update;
        expect(result).toEqual({ outcome: 'updated' });
        expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
        expect(nativeLiveMidiWriter.pass?.loopRegion).toEqual(LOOP);
    });

    it('commits a 0-command MIDI pass and settles abandoned target clears when the loop batch applies', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            return Promise.resolve(appliedResult({ loopEnabled: true, admittedBatch: 15 }));
        });
        nativeLiveGraphSession.nativeChainByStripId = new Map([['midi-1', ['dev-1']]]);
        mocks.readLiveMidiProgramme.mockReturnValueOnce({
            probabilitySeed: 7,
            exclusions: [],
            nativeVoicedStripIds: new Set<string>(),
            targets: [],
        });

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result).toEqual({ outcome: 'updated' });
        expect(nativeLiveMidiWriter.pass?.loopRegion).toEqual(LOOP);
        expect(nativeLiveMidiWriter.pass?.looping).toBe(true);
        expect(nativeLiveMidiWriter.pass?.targets).toEqual([]);
        expect(
            batches.some((batch) =>
                batch.commands.some(
                    (command) =>
                        command.kind === 'clear-midi' &&
                        command.target.trackId === 'midi-1' &&
                        command.target.deviceId === 'dev-1'
                )
            )
        ).toBe(true);
        expect(nativeLiveMidiWriter.owedClears.size).toBe(0);
    });

    it('preserves a pre-existing inFlightEpoch claim when the loop batch is cleanly declined', async () => {
        installAudioAndMidiSession(() => Promise.resolve(rejectedResult('loop refused')));
        // Pre-existing claim owned by an earlier MIDI pump send.
        nativeLiveMidiWriter.inFlightEpoch = nativeLiveMidiWriter.epoch;

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result).toEqual({ outcome: 'declined', reason: 'loop refused' });
        expect(nativeLiveMidiWriter.inFlightEpoch).toBe(nativeLiveMidiWriter.epoch);
    });

    it('clears inFlightEpoch after a 0-command armNativeLiveMidiWriter', async () => {
        installAudioAndMidiSession(() => Promise.resolve(appliedResult()));
        mocks.readLiveMidiProgramme.mockReturnValueOnce({
            probabilitySeed: 7,
            exclusions: [],
            nativeVoicedStripIds: new Set<string>(),
            targets: [],
        });

        await armNativeLiveMidiWriter({
            stripTracks: [],
            attachedInstanceIds: new Set(),
            carriedStripIds: new Set(),
            sampleRate: SAMPLE_RATE,
            positionSeconds: 0,
        });

        expect(nativeLiveMidiWriter.inFlightEpoch).toBeNull();
    });

    it('blocks pumpNativeLiveMidiWriter while loopBatchInFlight is held even after applyMidiBatch clears inFlightEpoch', async () => {
        const pumpReply = Promise.withResolvers<AudioGraphApplyResult>();
        const loopStarted = Promise.withResolvers<void>();
        const loopReply = Promise.withResolvers<AudioGraphApplyResult>();
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            if (batch.commands[0]?.kind === 'set-transport-maps') {
                loopStarted.resolve();
                return loopReply.promise;
            }
            return pumpReply.promise;
        });
        const pass = nativeLiveMidiWriter.pass!;
        const initialEpoch = nativeLiveMidiWriter.epoch;
        const staleBatch = {
            commands: [
                {
                    kind: 'clear-midi' as const,
                    target: { trackId: 'midi-1', deviceId: 'dev-1' },
                    fromTime: 0,
                    toTime: null,
                },
            ],
            admissions: [],
        };
        const inFlightPump = applyMidiBatch({ pass, batch: staleBatch, epoch: initialEpoch });
        const update = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        await loopStarted.promise;
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(true);

        pumpReply.resolve(appliedResult({ admittedBatch: 1 }));
        await inFlightPump;
        expect(nativeLiveMidiWriter.inFlightEpoch).toBeNull();
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(true);

        const batchesBeforeStalePump = batches.length;
        await pumpNativeLiveMidiWriter({ positionSeconds: 1, loopWraps: 0, writerEpoch: initialEpoch });
        expect(batches).toHaveLength(batchesBeforeStalePump);

        loopReply.resolve(appliedResult({ loopEnabled: true, admittedBatch: 2 }));
        await update;
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
    });

    it.each(['needs-reconcile', 'admission-unknown'] as const)(
        'marks pendingRearm when an uncertain MIDI-carrying attempt returns %s',
        async (mode) => {
            installAudioAndMidiSession((batch) => {
                if (!batch.commands.some((command) => command.kind === 'clear-midi')) {
                    return Promise.resolve(appliedResult({ loopEnabled: true }));
                }
                if (mode === 'admission-unknown') {
                    return Promise.resolve({
                        acceptance: 'rejected' as const,
                        application: 'not-applied' as const,
                        admissionUnknown: true as const,
                        reason: 'reply lost',
                    });
                }
                return Promise.resolve({
                    acceptance: 'accepted' as const,
                    application: 'needs-reconcile' as const,
                    compensation: 'not-attempted' as const,
                    reason: 'partial',
                    runtimeRevision: 1,
                    reports: [],
                });
            });
            nativeLiveMidiWriter.pendingRearm = false;

            const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
            expect(result.outcome).toBe('declined');
            expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
            expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
        }
    );

    it('marks pendingRearm when an uncertain MIDI-carrying attempt throws', async () => {
        installAudioAndMidiSession((batch) => {
            if (!batch.commands.some((command) => command.kind === 'clear-midi')) {
                return Promise.resolve(appliedResult({ loopEnabled: true }));
            }
            return Promise.reject(new Error('ipc lost'));
        });
        nativeLiveMidiWriter.pendingRearm = false;

        await expect(updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) })).rejects.toThrow(
            'ipc lost'
        );
        expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
    });

    it('leaves session loop state and pendingRearm untouched when abandoned and disarmed mid-flight', async () => {
        const applyStarted = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<AudioGraphApplyResult>();
        installAudioAndMidiSession(() => {
            applyStarted.resolve();
            return reply.promise;
        });
        nativeLiveMidiWriter.pendingRearm = true;

        const update = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        await applyStarted.promise;
        nativeLiveGraphSession.backend = null;
        disarmNativeLiveMidiWriter();
        reply.resolve(appliedResult({ loopEnabled: true, admittedBatch: 20 }));

        const result = await update;
        expect(result.outcome).toBe('declined');
        expect(nativeLiveGraphSession.loopRegion).toBeNull();
        expect(nativeLiveGraphSession.loopEnabled).toBe(false);
        expect(nativeLiveMidiWriter.pass).toBeNull();
        expect(nativeLiveMidiWriter.pendingRearm).toBe(false);
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
    });

    it('sends only set-transport-maps when moving disabled loop locators', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            return Promise.resolve(appliedResult({ loopEnabled: false, admittedBatch: 21 }));
        });
        nativeLiveGraphSession.loopRegion = { enabled: false, startSeconds: 1, endSeconds: 2 };
        nativeLiveGraphSession.loopEnabled = false;
        const movedDisabled: EngineLoopRegion = { enabled: false, startSeconds: 3, endSeconds: 5 };

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(movedDisabled) });

        expect(result).toEqual({ outcome: 'updated' });
        expect(batches.map((batch) => batch.commands.map((command) => command.kind))).toEqual([['set-transport-maps']]);
        expect(nativeLiveGraphSession.loopRegion).toEqual(movedDisabled);
        expect(nativeLiveGraphSession.loopEnabled).toBe(false);
    });

    it('declines unchanged-loop updates when abandoned and replaced mid-flight', async () => {
        const applyStarted = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<AudioGraphApplyResult>();
        installAudioAndMidiSession(() => {
            applyStarted.resolve();
            return reply.promise;
        });
        const replacementBackend: AudioGraphBackend = {
            backendId: 'native/live',
            apply: vi.fn(() => Promise.resolve(appliedResult({ loopEnabled: true }))),
            dispose: () => undefined,
        };
        const replacementRegion: EngineLoopRegion = { enabled: true, startSeconds: 4, endSeconds: 6 };
        nativeLiveGraphSession.loopRegion = { enabled: false, startSeconds: 1, endSeconds: 2 };
        nativeLiveGraphSession.loopEnabled = false;

        const update = updateNativeLiveGraphSessionTransportMaps({
            transportMaps: mapsWith({ enabled: false, startSeconds: 3, endSeconds: 5 }),
        });
        await applyStarted.promise;
        nativeLiveGraphSession.backend = replacementBackend;
        nativeLiveGraphSession.loopRegion = replacementRegion;
        nativeLiveGraphSession.loopEnabled = true;
        reply.resolve(appliedResult({ loopEnabled: false, admittedBatch: 22 }));

        const result = await update;
        expect(result.outcome).toBe('declined');
        expect(nativeLiveGraphSession.loopRegion).toEqual(replacementRegion);
        expect(nativeLiveGraphSession.loopEnabled).toBe(true);
        expect(mocks.rearmAutomation).not.toHaveBeenCalled();
    });

    it('marks pendingRearm when a clean MIDI refusal is followed by an uncertain non-MIDI fallback', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            if (batches.length === 1) {
                return Promise.resolve({
                    acceptance: 'rejected',
                    application: 'not-applied',
                    reason: 'midi refused',
                });
            }
            return Promise.resolve({
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'not-attempted',
                reason: 'partial',
                runtimeRevision: 1,
                reports: [],
            });
        });
        nativeLiveMidiWriter.pendingRearm = false;

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result.outcome).toBe('declined');
        expect(batches).toHaveLength(2);
        expect(batches[0]?.commands.some((command) => command.kind === 'clear-midi')).toBe(true);
        expect(batches[1]?.commands.some((command) => command.kind === 'clear-midi')).toBe(false);
        expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
    });

    it('marks pendingRearm when a 0-command MIDI re-arm hits an uncertain outcome', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            return Promise.resolve({
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'not-attempted',
                reason: 'partial',
                runtimeRevision: 1,
                reports: [],
            });
        });
        mocks.readLiveMidiProgramme.mockReturnValueOnce({
            probabilitySeed: 7,
            exclusions: [],
            nativeVoicedStripIds: new Set<string>(),
            targets: [],
        });
        nativeLiveMidiWriter.pendingRearm = false;

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(result.outcome).toBe('declined');
        expect(batches).toHaveLength(1);
        expect(batches[0]?.commands.some((command) => command.kind === 'clear-midi')).toBe(false);
        expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
    });

    it('skips sending a stale opening batch when an owed clear resolves during an applied loop batch', async () => {
        const owedClearStarted = Promise.withResolvers<void>();
        const owedClearReply = Promise.withResolvers<AudioGraphApplyResult>();
        const loopStarted = Promise.withResolvers<void>();
        const loopReply = Promise.withResolvers<AudioGraphApplyResult>();
        const batches: AudioGraphCommandBatch[] = [];

        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            if (batch.commands.some((command) => command.kind === 'set-transport-maps')) {
                loopStarted.resolve();
                return loopReply.promise;
            }
            if (batch.commands.some((command) => command.kind === 'clear-midi')) {
                owedClearStarted.resolve();
                return owedClearReply.promise;
            }
            return Promise.resolve(appliedResult());
        });
        nativeLiveGraphSession.nativeChainByStripId = new Map([['old-midi', ['old-dev']]]);
        nativeLiveMidiWriter.owedClears = new Map([
            ['old-midi\0old-dev', { trackId: 'old-midi', deviceId: 'old-dev' }],
        ]);

        const armPromise = armNativeLiveMidiWriter({
            stripTracks: [],
            attachedInstanceIds: new Set(['inst-1']),
            carriedStripIds: new Set(['midi-1']),
            sampleRate: SAMPLE_RATE,
            positionSeconds: 1,
        });
        await owedClearStarted.promise;

        const updatePromise = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        await loopStarted.promise;
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(true);

        owedClearReply.resolve(appliedResult({ admittedBatch: 1 }));
        await armPromise;
        // Only the owed clear and the loop batch may have been sent — no stale opening batch behind the loop batch.
        expect(batches.map((batch) => batch.commands.some((command) => command.kind === 'set-transport-maps'))).toEqual(
            [false, true]
        );

        loopReply.resolve(appliedResult({ loopEnabled: true, admittedBatch: 2 }));
        const result = await updatePromise;
        expect(result).toEqual({ outcome: 'updated' });
        expect(nativeLiveMidiWriter.pass?.loopRegion).toEqual(LOOP);
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
        expect(batches).toHaveLength(2);
    });

    it('keeps openingPending true when an owed clear resolves during a cleanly declined loop batch', async () => {
        const owedClearStarted = Promise.withResolvers<void>();
        const owedClearReply = Promise.withResolvers<AudioGraphApplyResult>();
        const loopStarted = Promise.withResolvers<void>();
        const loopReply = Promise.withResolvers<AudioGraphApplyResult>();
        const batches: AudioGraphCommandBatch[] = [];

        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            if (batch.commands.some((command) => command.kind === 'set-transport-maps')) {
                loopStarted.resolve();
                return loopReply.promise;
            }
            if (batch.commands.some((command) => command.kind === 'clear-midi')) {
                owedClearStarted.resolve();
                return owedClearReply.promise;
            }
            return Promise.resolve(appliedResult());
        });
        nativeLiveGraphSession.nativeChainByStripId = new Map([['old-midi', ['old-dev']]]);
        nativeLiveMidiWriter.owedClears = new Map([
            ['old-midi\0old-dev', { trackId: 'old-midi', deviceId: 'old-dev' }],
        ]);

        const armPromise = armNativeLiveMidiWriter({
            stripTracks: [],
            attachedInstanceIds: new Set(['inst-1']),
            carriedStripIds: new Set(['midi-1']),
            sampleRate: SAMPLE_RATE,
            positionSeconds: 1,
        });
        await owedClearStarted.promise;

        const updatePromise = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        await loopStarted.promise;
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(true);

        owedClearReply.resolve(appliedResult({ admittedBatch: 1 }));
        await armPromise;
        expect(batches).toHaveLength(2);

        loopReply.resolve({ acceptance: 'rejected', application: 'not-applied', reason: 'refused' });
        const result = await updatePromise;
        expect(result).toEqual({ outcome: 'declined', reason: 'refused' });
        expect(nativeLiveMidiWriter.pass?.openingPending).toBe(true);
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
    });

    it('stops sending fallback attempts after a clean refusal when abandoned mid-flight', async () => {
        const applyStarted = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<AudioGraphApplyResult>();
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            applyStarted.resolve();
            return reply.promise;
        });
        nativeLiveMidiWriter.pendingRearm = true;

        const update = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        await applyStarted.promise;
        nativeLiveGraphSession.backend = null;
        disarmNativeLiveMidiWriter();
        reply.resolve({ acceptance: 'rejected', application: 'not-applied', reason: 'midi refused' });

        const result = await update;
        expect(result).toEqual({
            outcome: 'declined',
            reason: 'session abandoned while loop update was in flight',
        });
        expect(batches).toHaveLength(1);
        expect(nativeLiveMidiWriter.pendingRearm).toBe(false);
        expect(nativeLiveMidiWriter.loopBatchInFlight).toBe(false);
    });
});
