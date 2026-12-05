/**
 * A loop edit under a running play places its clips again (#7610).
 *
 * The engine holds each compensated clip cut at the seam of the region the play
 * started with. Moving the region, or turning looping on or off, has to replace
 * those parts in one batch — a clear and the programme cut for the new seam —
 * on exactly the strips that hold clips, at the compensation the play started
 * with. A maps write that leaves the region alone sends no clip batch at all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gainEnvelopeStore, type Track } from '#/modules/Arrangement/stores';

const mocks = vi.hoisted(() => ({
    setEngineTransportMaps: vi.fn(),
    readBuffer: vi.fn(),
    warn: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: mocks.warn, info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../repositories/engineTransport/setEngineTransportMaps', () => ({
    setEngineTransportMaps: mocks.setEngineTransportMaps,
}));
vi.mock('../rearmNativeLiveAutomationWriterInPlace', () => ({
    rearmNativeLiveAutomationWriterInPlace: vi.fn(),
}));
vi.mock('../rearmNativeLiveMidiWriterInPlace', () => ({
    rearmNativeLiveMidiWriterInPlace: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../../stores/audioBufferCache', () => ({
    audioBufferCache: { get: mocks.readBuffer },
}));

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../../models/EngineTransportPosition';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { updateNativeLiveGraphSessionTransportMaps } from '../updateNativeLiveGraphSessionTransportMaps';

const SAMPLE_RATE = 48_000;
/** Beats 4 to 8 at 120 BPM. */
const LOOP: EngineLoopRegion = { enabled: true, startSeconds: 2, endSeconds: 4 };
const DELAY = 0.5;

const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

function createTrack(id: string, clips: Track['clips']): Track {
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

function audioClip(trackId: string, startBeat: number, endBeat: number): Track['clips'][number] {
    return {
        id: `${trackId}-clip`,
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

function appliedMaps(loopEnabled: boolean): unknown {
    return {
        outcome: 'applied',
        applied: { sampleRate: SAMPLE_RATE, tempoSegments: 1, timeSignatureSegments: 1, loopEnabled, admittedBatch: 3 },
    };
}

const applied: AudioGraphCommandBatch[] = [];

function installSession(scheduledStripIds: readonly string[]): void {
    const backend: AudioGraphBackend = {
        backendId: 'native/live',
        apply: (batch) => {
            applied.push(batch);
            return Promise.resolve(APPLIED);
        },
        dispose: () => undefined,
    };
    nativeLiveGraphSession.backend = backend;
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map([
        ['compensated', DELAY],
        ['web-voiced', DELAY],
    ]);
    nativeLiveGraphSession.clipProgrammeSource = {
        // The clip at beat 7.5 sounds from 4.25 s once delayed, past a seam at
        // 4 s. The second strip holds the same clip but was left to Web Audio.
        stripTracks: [
            createTrack('compensated', [audioClip('compensated', 7.5, 8)]),
            createTrack('web-voiced', [audioClip('web-voiced', 7.5, 8)]),
        ],
        sampleRate: SAMPLE_RATE,
        scheduledStripIds: new Set(scheduledStripIds),
    };
}

beforeEach(() => {
    applied.length = 0;
    mocks.warn.mockClear();
    gainEnvelopeStore.set({ envelopes: {} });
    mocks.readBuffer.mockReturnValue({ duration: 10, length: 480_000, sampleRate: SAMPLE_RATE, numberOfChannels: 2 });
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
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.clipProgrammeSource = null;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    offlinePpqEndpointProjectorState.project = null;
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
});

/** A clip command by where and on which passes it sounds; any other command whole. */
function commandShape(command: AudioGraphCommand): unknown {
    if (command.kind !== 'schedule-clip') {
        return command;
    }
    const { trackId, startTime, passScope } = command.playback;
    return { kind: command.kind, trackId, startTime, passScope };
}

function clipBatchShape(batch: AudioGraphCommandBatch | undefined): unknown[] | undefined {
    return batch?.commands.map(commandShape);
}

describe('re-placing the clip programme when the loop region moves', () => {
    it('clears and re-cuts the scheduled strips for the region the engine now loops', async () => {
        installSession(['compensated']);
        mocks.setEngineTransportMaps.mockResolvedValueOnce(appliedMaps(true));

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(applied).toHaveLength(1);
        expect(clipBatchShape(applied[0])).toEqual([
            { kind: 'clear-clips', trackId: 'compensated' },
            { kind: 'schedule-clip', trackId: 'compensated', startTime: 4.25, passScope: 'every-pass' },
            { kind: 'schedule-clip', trackId: 'compensated', startTime: 2.25, passScope: 'after-wrap' },
        ]);
    });

    it('places the clips whole again when looping turns off', async () => {
        installSession(['compensated']);
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;
        mocks.setEngineTransportMaps.mockResolvedValueOnce(appliedMaps(false));

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith({ ...LOOP, enabled: false }) });

        expect(clipBatchShape(applied[0])).toEqual([
            { kind: 'clear-clips', trackId: 'compensated' },
            { kind: 'schedule-clip', trackId: 'compensated', startTime: 4.25, passScope: undefined },
        ]);
    });

    it('sends no clip batch when the maps write leaves the region where it was', async () => {
        installSession(['compensated']);
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;
        mocks.setEngineTransportMaps.mockResolvedValueOnce(appliedMaps(true));

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(applied).toEqual([]);
    });

    it('sends no clip batch for a play that scheduled no clips', async () => {
        installSession([]);
        mocks.setEngineTransportMaps.mockResolvedValueOnce(appliedMaps(true));

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(applied).toEqual([]);
    });

    it('leaves out and names a clip the re-read cannot carry, as session start does', async () => {
        installSession(['compensated']);
        // The take left the buffer cache after the play started: the producer
        // drops the clip rather than send a sample the pool does not hold.
        mocks.readBuffer.mockReturnValue(undefined);
        mocks.setEngineTransportMaps.mockResolvedValueOnce(appliedMaps(true));

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(clipBatchShape(applied[0])).toEqual([{ kind: 'clear-clips', trackId: 'compensated' }]);
        // Only the strip this batch replaces is named; the Web Audio one was
        // never the native engine's to drop.
        expect(mocks.warn.mock.calls).toEqual([
            [
                '[AudioEngine] live programme excluded compensated-clip on strip compensated: ' +
                    'clip "clip" has no decoded material to register',
            ],
        ]);
    });
});
