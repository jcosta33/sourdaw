import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { soloModeStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { DEFAULT_TEMPO_BPM, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import {
    type AudioGraphAddSendCommand,
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { type NativeGraphTransport } from '../../../repositories/nativeGraph/nativeGraphTransport';
import { nativeTimelineMaterialLeases } from '../../../repositories/nativeGraph/nativeTimelineMaterialLeases';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { armNativeLiveAutomationWriter } from '../armNativeLiveAutomationWriter';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import { nativeLiveAutomationWriter } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { prepareNativeSessionStart } from '../prepareNativeSessionStart';
import { pumpNativeLiveAutomationWriter } from '../pumpNativeLiveAutomationWriter';
import { rearmNativeLiveAutomationWriterInPlace } from '../rearmNativeLiveAutomationWriterInPlace';

const SAMPLE_RATE = 48_000;

registerDeviceEnginePorts();

function makeStubTransport(): NativeGraphTransport {
    return {
        registerTimelineSample: vi.fn(async () => undefined),
        beginLevainBank: vi.fn(async () => undefined),
        registerLevainSample: vi.fn(async () => undefined),
        commitLevainBank: vi.fn(async () => undefined),
        releaseLevainBank: vi.fn(async () => undefined),
        renderGraphOffline: vi.fn(async () => new Uint8Array()),
        beginGraphOffline: vi.fn(async () => undefined),
        nextGraphOfflineSection: vi.fn(async () => new Uint8Array()),
        applyGraphCommands: vi.fn(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
        })),
        mapGraphBatch: vi.fn(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
        })),
    };
}

function makeRecordingBackend(applyImpl?: (batch: AudioGraphCommandBatch) => Promise<AudioGraphApplyResult>): {
    backend: AudioGraphBackend;
    batches: AudioGraphCommandBatch[];
} {
    const batches: AudioGraphCommandBatch[] = [];
    const backend: AudioGraphBackend = {
        backendId: 'test-native-live',
        apply: vi.fn(async (batch: AudioGraphCommandBatch): Promise<AudioGraphApplyResult> => {
            batches.push(batch);
            if (applyImpl) {
                return applyImpl(batch);
            }
            return {
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: batches.length,
                admittedBatch: batches.length,
                reports: [],
            };
        }),
        dispose: vi.fn(),
    };
    return { backend, batches };
}

function stripCommand(commands: readonly AudioGraphCommand[], id: string) {
    return commands.find(
        (command) =>
            (command.kind === 'create-track-strip' && command.trackId === id) ||
            (command.kind === 'create-bus-strip' && command.busId === id)
    );
}

async function pumpAt(positionSeconds: number, batchesApplied: number | null = 1): Promise<void> {
    await pumpNativeLiveAutomationWriter({
        positionSeconds,
        loopWraps: null,
        batchesApplied,
        writerEpoch: nativeLiveAutomationWriter.epoch,
    });
}

describe('native live send-audition solo wiring', () => {
    beforeEach(() => {
        disarmNativeLiveAutomationWriter();
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        trackStore.set({ tracks: [], selectedTrackId: null });
        sidechainStore.set({ routes: [] });
        soloModeStore.set({ soloMode: 'sip' });
        automationStore.set({ lanes: [] });
        modulationStore.set({ modulators: [] });
        tempoMapStore.set({ changes: [] });
        if (transportStore.value) {
            transportStore.set({ ...transportStore.value, tempo: DEFAULT_TEMPO_BPM });
        }
    });

    afterEach(() => {
        disarmNativeLiveAutomationWriter();
        sidechainStore.set({ routes: [] });
        nativeLiveGraphSession.backend = null;
    });

    it('emits ungated feeder strip with directOutputMuted and gates sibling sends on prepareNativeSessionStart', () => {
        const source = {
            ...createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true }),
            sends: [
                { busId: 'verb', level: 0.6, preFader: false },
                { busId: 'delay', level: 0.4, preFader: false },
            ],
        };
        const unrelated = createTrack({
            id: 'unrelated',
            name: 'Unrelated',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        const verb = {
            ...createTrack({ id: 'verb', name: 'Verb', kind: 'bus', withoutDefaultDevice: true }),
            soloed: true,
            soloSafe: false,
        };
        const delay = {
            ...createTrack({ id: 'delay', name: 'Delay', kind: 'bus', withoutDefaultDevice: true }),
            soloSafe: false,
        };

        trackStore.set({ tracks: [source, unrelated, verb, delay], selectedTrackId: null });

        const prepared = prepareNativeSessionStart({
            session: { positionSeconds: 0, sampleRate: SAMPLE_RATE, monitor: 'audible' },
            transport: makeStubTransport(),
            defaultMonitor: 'audible',
            materialOwner: nativeTimelineMaterialLeases.captureOwner(),
        });
        expect(prepared.outcome).toBe('prepared');
        if (prepared.outcome !== 'prepared') {
            return;
        }

        const sourceStrip = stripCommand(prepared.firstCommands, 'source');
        expect(sourceStrip?.kind === 'create-track-strip' && sourceStrip.state).toMatchObject({
            soloGated: false,
            soloGateAuthoritative: true,
            directOutputMuted: true,
        });

        const unrelatedStrip = stripCommand(prepared.firstCommands, 'unrelated');
        expect(unrelatedStrip?.kind === 'create-track-strip' && unrelatedStrip.state.soloGated).toBe(true);
        expect(unrelatedStrip?.kind === 'create-track-strip' && unrelatedStrip.state).not.toHaveProperty(
            'directOutputMuted'
        );

        const delayStrip = stripCommand(prepared.firstCommands, 'delay');
        expect(delayStrip?.kind === 'create-bus-strip' && delayStrip.state.soloGated).toBe(true);

        const verbStrip = stripCommand(prepared.firstCommands, 'verb');
        expect(verbStrip?.kind === 'create-bus-strip' && verbStrip.state.soloGated).toBe(false);

        const sends = prepared.firstCommands.filter((command) => command.kind === 'add-send');
        expect(sends).toStrictEqual([
            { kind: 'add-send', trackId: 'source', busId: 'verb', tap: 'post-fader', level: 0.6 },
            { kind: 'add-send', trackId: 'source', busId: 'delay', tap: 'post-fader', level: 0.4, soloGated: true },
        ]);
        prepared.backend.dispose();
    });

    it('preserves startup send-audition state without clobbering and updates gates on mid-playback solo toggles', async () => {
        const source = {
            ...createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true }),
            sends: [
                { busId: 'delay', level: 0.5, preFader: false },
                { busId: 'room', level: 0.3, preFader: false },
            ],
        };
        const delay = {
            ...createTrack({ id: 'delay', name: 'Delay', kind: 'bus', withoutDefaultDevice: true }),
            soloSafe: false,
            sends: [
                { busId: 'verb', level: 0.7, preFader: false },
                { busId: 'room', level: 0.2, preFader: false },
            ],
        };
        const verb = {
            ...createTrack({ id: 'verb', name: 'Verb', kind: 'bus', withoutDefaultDevice: true }),
            soloed: true,
            soloSafe: false,
        };
        const room = {
            ...createTrack({ id: 'room', name: 'Room', kind: 'bus', withoutDefaultDevice: true }),
            soloSafe: false,
        };
        const unrelated = createTrack({
            id: 'unrelated',
            name: 'Unrelated',
            kind: 'audio',
            withoutDefaultDevice: true,
        });

        const tracks = [source, delay, verb, room, unrelated];
        trackStore.set({ tracks, selectedTrackId: null });

        const prepared = prepareNativeSessionStart({
            session: { positionSeconds: 0, sampleRate: SAMPLE_RATE, monitor: 'audible' },
            transport: makeStubTransport(),
            defaultMonitor: 'audible',
            materialOwner: nativeTimelineMaterialLeases.captureOwner(),
        });
        if (prepared.outcome !== 'prepared') {
            throw new Error('Expected prepared session');
        }
        const installedSends = prepared.firstCommands.filter(
            (command): command is AudioGraphAddSendCommand => command.kind === 'add-send'
        );
        prepared.backend.dispose();

        const { backend, batches } = makeRecordingBackend();
        nativeLiveGraphSession.backend = backend;

        armNativeLiveAutomationWriter({
            stripTracks: tracks,
            installedSends,
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 8,
            positionSeconds: 0,
            provenAfterBatch: 1,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(batches).toEqual([]);

        // Unsolo the return bus mid-playback: feeders reopen direct outputs and sibling sends ungate.
        trackStore.set({
            tracks: tracks.map((track) => (track.id === 'verb' ? { ...track, soloed: false } : track)),
            selectedTrackId: null,
        });
        await pumpAt(0.25, 1);

        expect(batches).toHaveLength(1);
        expect(batches[0]?.commands).toEqual(
            expect.arrayContaining([
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-direct-output-gate', trackId: 'source' },
                    write: { shape: 'step', time: 0.25, value: 1 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-direct-output-gate', trackId: 'delay' },
                    write: { shape: 'step', time: 0.25, value: 1 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-solo-gate', trackId: 'room' },
                    write: { shape: 'step', time: 0.25, value: 1 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-solo-gate', trackId: 'unrelated' },
                    write: { shape: 'step', time: 0.25, value: 1 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-send-solo-gate', trackId: 'source', busId: 'room' },
                    write: { shape: 'step', time: 0.25, value: 1 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-send-solo-gate', trackId: 'delay', busId: 'room' },
                    write: { shape: 'step', time: 0.25, value: 1 },
                },
                { kind: 'set-strip-solo', trackId: 'verb', soloed: false },
            ])
        );
        expect(batches[0]?.commands).not.toContainEqual(
            expect.objectContaining({ target: { kind: 'track-send-solo-gate', trackId: 'source', busId: 'delay' } })
        );
        expect(batches[0]?.commands).not.toContainEqual(
            expect.objectContaining({ target: { kind: 'track-send-solo-gate', trackId: 'delay', busId: 'verb' } })
        );

        // Re-solo the return bus mid-playback: feeders mute direct output while staying solo-ungated,
        // non-allowed sibling sends close, and unrelated strips close their solo gate.
        trackStore.set({
            tracks: tracks.map((track) => (track.id === 'verb' ? { ...track, soloed: true } : track)),
            selectedTrackId: null,
        });
        await pumpAt(0.5, 2);

        expect(batches).toHaveLength(2);
        expect(batches[1]?.commands).toEqual(
            expect.arrayContaining([
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-direct-output-gate', trackId: 'source' },
                    write: { shape: 'step', time: 0.5, value: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-direct-output-gate', trackId: 'delay' },
                    write: { shape: 'step', time: 0.5, value: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-solo-gate', trackId: 'room' },
                    write: { shape: 'step', time: 0.5, value: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-solo-gate', trackId: 'unrelated' },
                    write: { shape: 'step', time: 0.5, value: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-send-solo-gate', trackId: 'source', busId: 'room' },
                    write: { shape: 'step', time: 0.5, value: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-send-solo-gate', trackId: 'delay', busId: 'room' },
                    write: { shape: 'step', time: 0.5, value: 0 },
                },
                { kind: 'set-strip-solo', trackId: 'verb', soloed: true },
            ])
        );
        expect(batches[1]?.commands).not.toContainEqual(
            expect.objectContaining({ target: { kind: 'track-solo-gate', trackId: 'source' } })
        );
        expect(batches[1]?.commands).not.toContainEqual(
            expect.objectContaining({ target: { kind: 'track-solo-gate', trackId: 'delay' } })
        );
    });

    it('re-emits send solo gates and direct output gates if project truth reverts during an in-flight re-arm', async () => {
        const source = {
            ...createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true }),
            sends: [
                { busId: 'verb', level: 0.5, preFader: false },
                { busId: 'room', level: 0.3, preFader: false },
            ],
        };
        const verb = {
            ...createTrack({ id: 'verb', name: 'Verb', kind: 'bus', withoutDefaultDevice: true }),
            soloSafe: false,
        };
        const room = {
            ...createTrack({ id: 'room', name: 'Room', kind: 'bus', withoutDefaultDevice: true }),
            soloSafe: false,
        };
        const tracks = [source, verb, room];
        const installedSends: AudioGraphAddSendCommand[] = [
            { kind: 'add-send', trackId: 'source', busId: 'verb', tap: 'post-fader', level: 0.5 },
            { kind: 'add-send', trackId: 'source', busId: 'room', tap: 'post-fader', level: 0.3 },
        ];

        trackStore.set({ tracks, selectedTrackId: null });
        let holdApply = false;
        let resolveHeldApply!: (result: AudioGraphApplyResult) => void;
        let notifyApplySent!: () => void;
        const applySent = new Promise<void>((resolve) => {
            notifyApplySent = resolve;
        });

        const { backend, batches } = makeRecordingBackend(async () => {
            if (holdApply) {
                notifyApplySent();
                return new Promise((resolve) => {
                    resolveHeldApply = resolve;
                });
            }
            return {
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: batches.length,
                admittedBatch: batches.length,
                reports: [],
            };
        });
        nativeLiveGraphSession.backend = backend;

        armNativeLiveAutomationWriter({
            stripTracks: tracks,
            installedSends,
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 8,
            positionSeconds: 0,
            provenAfterBatch: 1,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());

        holdApply = true;
        trackStore.set({
            tracks: tracks.map((track) => (track.id === 'verb' ? { ...track, soloed: true } : track)),
            selectedTrackId: null,
        });
        const inFlight = pumpAt(0.2, 1);
        await applySent;

        // Revert solo before the in-flight batch answers, then re-arm in place.
        trackStore.set({ tracks, selectedTrackId: null });
        rearmNativeLiveAutomationWriterInPlace({ positionSeconds: 0.3, provenAfterBatch: 2 });
        holdApply = false;
        resolveHeldApply({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            admittedBatch: 1,
            reports: [],
        });
        await inFlight;
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());

        // The successor pass must restore open direct output and send solo gates despite reverting.
        expect(batches).toHaveLength(2);
        expect(batches[1]?.commands).toEqual(
            expect.arrayContaining([
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-direct-output-gate', trackId: 'source' },
                    write: { shape: 'step', time: 0.3, value: 1 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-send-solo-gate', trackId: 'source', busId: 'room' },
                    write: { shape: 'step', time: 0.3, value: 1 },
                },
            ])
        );
    });

    it('keeps a sidechain key source ungated with direct output muted and sibling sends gated when destination is soloed', async () => {
        const kick = {
            ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio', withoutDefaultDevice: true }),
            sends: [{ busId: 'room', level: 0.4, preFader: false }],
        };
        const bass = {
            ...createTrack({ id: 'bass', name: 'Bass', kind: 'audio', withoutDefaultDevice: true }),
            soloed: true,
        };
        const room = {
            ...createTrack({ id: 'room', name: 'Room', kind: 'bus', withoutDefaultDevice: true }),
            soloSafe: false,
        };
        const tracks = [kick, bass, room];
        trackStore.set({ tracks, selectedTrackId: null });
        sidechainStore.set({
            routes: [
                {
                    id: 'sc-1',
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });

        const prepared = prepareNativeSessionStart({
            session: { positionSeconds: 0, sampleRate: SAMPLE_RATE, monitor: 'audible' },
            transport: makeStubTransport(),
            defaultMonitor: 'audible',
            materialOwner: nativeTimelineMaterialLeases.captureOwner(),
        });
        expect(prepared.outcome).toBe('prepared');
        if (prepared.outcome !== 'prepared') {
            return;
        }

        const kickStrip = stripCommand(prepared.firstCommands, 'kick');
        expect(kickStrip?.kind === 'create-track-strip' && kickStrip.state).toMatchObject({
            soloGated: false,
            soloGateAuthoritative: true,
            directOutputMuted: true,
        });
        const sends = prepared.firstCommands.filter((command) => command.kind === 'add-send');
        expect(sends).toStrictEqual([
            { kind: 'add-send', trackId: 'kick', busId: 'room', tap: 'post-fader', level: 0.4, soloGated: true },
        ]);

        const installedSends = sends as AudioGraphAddSendCommand[];
        prepared.backend.dispose();

        const { backend, batches } = makeRecordingBackend();
        nativeLiveGraphSession.backend = backend;

        armNativeLiveAutomationWriter({
            stripTracks: tracks,
            installedSends,
            sampleRate: SAMPLE_RATE,
            programmeEndSeconds: 8,
            positionSeconds: 0,
            provenAfterBatch: 1,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        expect(batches).toEqual([]);

        // Removing the sidechain route mid-playback gates the orphaned key source.
        sidechainStore.set({ routes: [] });
        await pumpAt(0.25, 1);

        expect(batches).toHaveLength(1);
        expect(batches[0]?.commands).toEqual(
            expect.arrayContaining([
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-solo-gate', trackId: 'kick' },
                    write: { shape: 'step', time: 0.25, value: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-direct-output-gate', trackId: 'kick' },
                    write: { shape: 'step', time: 0.25, value: 1 },
                },
            ])
        );
    });
});
