import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { gainEnvelopeStore, type Track } from '#/modules/Arrangement/stores';

const mocks = vi.hoisted(() => ({
    setEngineTransportMaps: vi.fn(),
    readBuffer: vi.fn(),
    readLiveMidiProgramme: vi.fn(),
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
import { disarmNativeLiveMidiWriter } from '../disarmNativeLiveMidiWriter';
import { nativeEnginePlayheadFeed } from '../nativeEnginePlayheadFeedState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from '../nativeLiveMidiWriterState';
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
    mocks.setEngineTransportMaps.mockResolvedValue({
        outcome: 'applied',
        applied: {
            sampleRate: SAMPLE_RATE,
            tempoSegments: 1,
            timeSignatureSegments: 1,
            loopEnabled: true,
            admittedBatch: 9,
        },
    });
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
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.clipProgrammeSource = null;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeEnginePlayheadFeed.reading = null;
    offlinePpqEndpointProjectorState.project = null;
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
});

describe('updateNativeLiveGraphSessionTransportMaps single engine batch (#7741)', () => {
    it('sends set-transport-maps, clip re-cut, and MIDI re-arm in one backend.apply batch', async () => {
        const batches: AudioGraphCommandBatch[] = [];
        installAudioAndMidiSession((batch) => {
            batches.push(batch);
            return Promise.resolve(appliedResult({ loopEnabled: true, admittedBatch: 9 }));
        });
        mocks.setEngineTransportMaps.mockResolvedValue({
            outcome: 'applied',
            applied: {
                sampleRate: SAMPLE_RATE,
                tempoSegments: 1,
                timeSignatureSegments: 1,
                loopEnabled: true,
                admittedBatch: 9,
            },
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
        const reply = Promise.withResolvers<AudioGraphApplyResult>();
        installAudioAndMidiSession(() => reply.promise);

        const update = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        await Promise.resolve();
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
});
