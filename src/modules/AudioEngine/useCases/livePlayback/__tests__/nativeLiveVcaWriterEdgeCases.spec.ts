import { beforeEach, describe, expect, it, vi } from 'vitest';

import { soloModeStore, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { DEFAULT_TEMPO_BPM, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { createWebAudioOfflineBackend } from '../../offlineRender/createWebAudioOfflineBackend';
import { describeSubgraphPrintInput } from '../../offlineRender/describeSubgraphPrintInput';
import { projectVcaAutomationWrites } from '../../offlineRender/projectVcaAutomationWrites';
import { resolvePrintReachability } from '../../offlineRender/resolvePrintReachability';
import { scheduleOfflineVcaAutomation } from '../../offlineRender/scheduleOfflineVcaAutomation';
import { selectSubgraphPrintInput, type SubgraphPrintInputSource } from '../../offlineRender/selectSubgraphPrintInput';
import { armNativeLiveAutomationWriter } from '../armNativeLiveAutomationWriter';
import { carryQueuedStamps } from '../carryQueuedStamps';
import { changedStripControls } from '../changedStripControls';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import { nativeLiveAutomationWriter, type LiveAutomationWriterTarget } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { pumpNativeLiveAutomationWriter } from '../pumpNativeLiveAutomationWriter';

function makeRecordingBackend(): { backend: AudioGraphBackend; batches: AudioGraphCommandBatch[] } {
    const batches: AudioGraphCommandBatch[] = [];
    const backend: AudioGraphBackend = {
        backendId: 'test-native-live',
        apply: vi.fn(async (batch: AudioGraphCommandBatch): Promise<AudioGraphApplyResult> => {
            batches.push(batch);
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

function makeFakeOfflineContext(): OfflineAudioContext {
    function makeGainNode() {
        const gain = {
            value: 1,
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            setTargetAtTime: vi.fn(),
            cancelScheduledValues: vi.fn(),
        };
        return { gain, connect: vi.fn(), disconnect: vi.fn() };
    }
    return {
        sampleRate: 48_000,
        destination: { connect: vi.fn(), disconnect: vi.fn() },
        createGain: vi.fn(() => makeGainNode()),
        createStereoPanner: vi.fn(() => ({
            pan: {
                value: 0,
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
                setTargetAtTime: vi.fn(),
                cancelScheduledValues: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        })),
        createChannelSplitter: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        createChannelMerger: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
    } as unknown as OfflineAudioContext;
}

describe('Native live VCA writer & offline VCA edge cases', () => {
    beforeEach(() => {
        disarmNativeLiveAutomationWriter();
        nativeLiveGraphSession.backend = null;
        trackStore.set({ tracks: [], selectedTrackId: null });
        soloModeStore.set({ soloMode: 'sip' });
        automationStore.set({ lanes: [] });
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...transportStore.value!, tempo: DEFAULT_TEMPO_BPM });
        offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, defaultTempo, sampleRate }) => {
            const secPerBeat = 60 / defaultTempo;
            const startSeconds = startPpq * secPerBeat;
            const endSeconds = endPpq * secPerBeat;
            const startSamples = Math.round(startSeconds * sampleRate);
            const endSamples = Math.round(endSeconds * sampleRate);
            return {
                startSamples,
                endSamples,
                durationSamples: endSamples - startSamples,
                startSeconds,
                endSeconds,
                durationSeconds: endSeconds - startSeconds,
            };
        };
    });

    it('preserves separate queued stamps for multiple automated VCAs across carryQueuedStamps', () => {
        const outgoing: LiveAutomationWriterTarget[] = [
            {
                target: { kind: 'vca-fader', vcaId: 'vca-1' },
                writes: [],
                cursor: 0,
                queued: [{ startFrame: 100, landFrame: 100, admittedBatch: 1, seamAnchor: null }],
            },
            {
                target: { kind: 'vca-fader', vcaId: 'vca-2' },
                writes: [],
                cursor: 0,
                queued: [{ startFrame: 200, landFrame: 200, admittedBatch: 2, seamAnchor: null }],
            },
        ];
        const incoming: LiveAutomationWriterTarget[] = [
            { target: { kind: 'vca-fader', vcaId: 'vca-1' }, writes: [], cursor: 0, queued: [] },
            { target: { kind: 'vca-fader', vcaId: 'vca-2' }, writes: [], cursor: 0, queued: [] },
        ];

        carryQueuedStamps(outgoing, incoming, null);

        expect(incoming[0]?.queued.map((stamp) => stamp.startFrame)).toEqual([100]);
        expect(incoming[1]?.queued.map((stamp) => stamp.startFrame)).toEqual([200]);
    });

    it('emits no vca-fader Hold when removing/disabling an automated VCA mid-roll', async () => {
        const { backend, batches } = makeRecordingBackend();
        nativeLiveGraphSession.backend = backend;
        const vca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.8 });
        const kick = normalizeTrack({ id: 'kick', name: 'Kick', kind: 'audio', gain: 0.7, vcaGroupId: 'vca-1' });
        trackStore.set({ tracks: [vca, kick], selectedTrackId: null });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-vca',
                    trackId: 'vca-1',
                    parameterId: 'gain',
                    parameterName: 'Volume',
                    minValue: 0,
                    maxValue: 1,
                    enabled: true,
                    objects: [],
                    visible: true,
                    collapsed: false,
                    points: [
                        { id: 'p1', beat: 0, value: 0.5, curve: 'linear', tension: 0 },
                        { id: 'p2', beat: 4, value: 1, curve: 'linear', tension: 0 },
                    ],
                },
            ],
        });

        armNativeLiveAutomationWriter({
            stripTracks: [kick],
            sampleRate: 48_000,
            positionSeconds: 0,
            programmeEndSeconds: 4,
            seek: false,
            provenAfterBatch: null,
        });
        await vi.waitFor(() => expect(batches.length).toBeGreaterThanOrEqual(1));
        const epoch = nativeLiveAutomationWriter.epoch;

        // Disable the VCA mid-roll so `remove-vca-track` is emitted.
        trackStore.set({
            tracks: [
                { ...vca, disabled: true },
                { ...kick, vcaGroupId: null },
            ],
            selectedTrackId: null,
        });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.05,
            loopWraps: null,
            batchesApplied: batches.length,
            writerEpoch: epoch,
        });

        const refreshBatch = batches.at(-1)!;
        expect(refreshBatch.commands.some((cmd) => cmd.kind === 'remove-vca-track' && cmd.vcaId === 'vca-1')).toBe(
            true
        );
        const vcaWrites = refreshBatch.commands.filter(
            (cmd) => cmd.kind === 'write-parameter' && cmd.target.kind === 'vca-fader' && cmd.target.vcaId === 'vca-1'
        );
        expect(vcaWrites).toEqual([]);
    });

    it('clears stale vca-fader queue and replays active curve after set-vca-multiplier', async () => {
        const { backend, batches } = makeRecordingBackend();
        nativeLiveGraphSession.backend = backend;
        const vca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.8 });
        const kick = normalizeTrack({ id: 'kick', name: 'Kick', kind: 'audio', gain: 0.7, vcaGroupId: 'vca-1' });
        trackStore.set({ tracks: [vca, kick], selectedTrackId: null });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-vca',
                    trackId: 'vca-1',
                    parameterId: 'gain',
                    parameterName: 'Volume',
                    minValue: 0,
                    maxValue: 1,
                    enabled: true,
                    objects: [],
                    visible: true,
                    collapsed: false,
                    points: [
                        { id: 'p1', beat: 0, value: 0.5, curve: 'linear', tension: 0 },
                        { id: 'p2', beat: 4, value: 1, curve: 'linear', tension: 0 },
                    ],
                },
            ],
        });

        armNativeLiveAutomationWriter({
            stripTracks: [kick],
            sampleRate: 48_000,
            positionSeconds: 0,
            programmeEndSeconds: 4,
            seek: false,
            provenAfterBatch: null,
        });
        await vi.waitFor(() => expect(batches.length).toBeGreaterThanOrEqual(1));
        const epoch = nativeLiveAutomationWriter.epoch;

        // Change VCA static gain while automation is active.
        trackStore.set({ tracks: [{ ...vca, gain: 0.4 }, kick], selectedTrackId: null });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.05,
            loopWraps: null,
            batchesApplied: batches.length,
            writerEpoch: epoch,
        });

        const refreshBatch = batches.at(-1)!;
        const setMultiplierIdx = refreshBatch.commands.findIndex(
            (cmd) => cmd.kind === 'set-vca-multiplier' && cmd.vcaId === 'vca-1'
        );
        const replayedVcaWriteIdx = refreshBatch.commands.findIndex(
            (cmd) =>
                cmd.kind === 'write-parameter' &&
                cmd.target.kind === 'vca-fader' &&
                cmd.target.vcaId === 'vca-1' &&
                cmd.write.shape !== 'hold'
        );
        const holdWrites = refreshBatch.commands.filter(
            (cmd) =>
                cmd.kind === 'write-parameter' &&
                cmd.target.kind === 'vca-fader' &&
                cmd.target.vcaId === 'vca-1' &&
                cmd.write.shape === 'hold'
        );
        expect(setMultiplierIdx).toBeGreaterThanOrEqual(0);
        expect(replayedVcaWriteIdx).toBeGreaterThan(setMultiplierIdx);
        expect(holdWrites).toEqual([]);
        const vcaSlot = nativeLiveAutomationWriter.pass?.targets.find(
            (slot) => slot.target.kind === 'vca-fader' && slot.target.vcaId === 'vca-1'
        );
        expect(vcaSlot?.queued.every((stamp) => stamp.admittedBatch === batches.length)).toBe(true);
    });

    it('reconciles unanswered VCA create/remove/re-enable lifecycle batches across re-arms without VcaExists or UnknownVca', async () => {
        const makeDeferredBackend = () => {
            const batches: AudioGraphCommandBatch[] = [];
            let gate: ((result: AudioGraphApplyResult) => void) | null = null;
            let holdNext = false;
            const backend: AudioGraphBackend = {
                backendId: 'test-deferred-native-live',
                apply: vi.fn((batch: AudioGraphCommandBatch): Promise<AudioGraphApplyResult> => {
                    batches.push(batch);
                    const applied: AudioGraphApplyResult = {
                        acceptance: 'accepted',
                        application: 'applied',
                        runtimeRevision: batches.length,
                        admittedBatch: batches.length,
                        reports: [],
                    };
                    if (holdNext) {
                        holdNext = false;
                        return new Promise<AudioGraphApplyResult>((resolve) => {
                            gate = resolve;
                        });
                    }
                    return Promise.resolve(applied);
                }),
                dispose: vi.fn(),
            };
            return {
                backend,
                batches,
                holdNextApply: () => {
                    holdNext = true;
                },
                resolveHeld: (application: 'applied' | 'not-applied' = 'applied') => {
                    const settle = gate;
                    gate = null;
                    if (!settle) {
                        return;
                    }
                    if (application === 'applied') {
                        settle({
                            acceptance: 'accepted',
                            application: 'applied',
                            runtimeRevision: batches.length,
                            admittedBatch: batches.length,
                            reports: [],
                        });
                        return;
                    }
                    settle({ acceptance: 'rejected', application: 'not-applied', reason: 'test refusal' });
                },
            };
        };

        const kick = normalizeTrack({ id: 'kick', name: 'Kick', kind: 'audio', gain: 0.7 });
        const vca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.5 });

        // Case 1: Pass 1 submits `create-vca-track(vca-1)` -> re-arm before answer -> Pass 1 resolves `applied` -> Pass 2 emits NO duplicate `create-vca-track`.
        {
            disarmNativeLiveAutomationWriter();
            const harness = makeDeferredBackend();
            nativeLiveGraphSession.backend = harness.backend;
            trackStore.set({ tracks: [kick], selectedTrackId: null });
            armNativeLiveAutomationWriter({
                stripTracks: [kick],
                sampleRate: 48_000,
                positionSeconds: 0,
                programmeEndSeconds: 4,
                seek: false,
                provenAfterBatch: null,
            });
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
            const epoch1 = nativeLiveAutomationWriter.epoch;

            harness.holdNextApply();
            trackStore.set({ tracks: [vca, { ...kick, vcaGroupId: 'vca-1' }], selectedTrackId: null });
            const pump1 = pumpNativeLiveAutomationWriter({
                positionSeconds: 0.05,
                loopWraps: null,
                batchesApplied: 0,
                writerEpoch: epoch1,
            });
            await vi.waitFor(() => expect(harness.batches.length).toBe(1));
            expect(harness.batches[0]?.commands.some((c) => c.kind === 'create-vca-track' && c.vcaId === 'vca-1')).toBe(
                true
            );

            // Re-arm Pass 2 while Pass 1 is still unanswered.
            armNativeLiveAutomationWriter({
                stripTracks: [kick],
                sampleRate: 48_000,
                positionSeconds: 0.05,
                programmeEndSeconds: 4,
                seek: false,
                provenAfterBatch: null,
            });
            harness.resolveHeld('applied');
            await pump1;
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());

            const pass2Commands = harness.batches.slice(1).flatMap((batch) => batch.commands);
            expect(pass2Commands.filter((c) => c.kind === 'create-vca-track')).toEqual([]);
        }

        // Case 2: Pass 1 submits `remove-vca-track(vca-1)` -> re-arm before answer -> Pass 1 resolves `applied` -> Pass 2 emits NO duplicate `remove-vca-track`.
        {
            disarmNativeLiveAutomationWriter();
            const harness = makeDeferredBackend();
            nativeLiveGraphSession.backend = harness.backend;
            trackStore.set({ tracks: [vca, { ...kick, vcaGroupId: 'vca-1' }], selectedTrackId: null });
            armNativeLiveAutomationWriter({
                stripTracks: [kick],
                sampleRate: 48_000,
                positionSeconds: 0,
                programmeEndSeconds: 4,
                seek: false,
                provenAfterBatch: null,
            });
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
            const epoch1 = nativeLiveAutomationWriter.epoch;

            harness.holdNextApply();
            trackStore.set({
                tracks: [
                    { ...vca, disabled: true },
                    { ...kick, vcaGroupId: null },
                ],
                selectedTrackId: null,
            });
            const pump1 = pumpNativeLiveAutomationWriter({
                positionSeconds: 0.05,
                loopWraps: null,
                batchesApplied: 0,
                writerEpoch: epoch1,
            });
            await vi.waitFor(() => expect(harness.batches.length).toBe(1));
            expect(harness.batches[0]?.commands.some((c) => c.kind === 'remove-vca-track' && c.vcaId === 'vca-1')).toBe(
                true
            );

            armNativeLiveAutomationWriter({
                stripTracks: [kick],
                sampleRate: 48_000,
                positionSeconds: 0.05,
                programmeEndSeconds: 4,
                seek: false,
                provenAfterBatch: null,
            });
            harness.resolveHeld('applied');
            await pump1;
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());

            const pass2Commands = harness.batches.slice(1).flatMap((batch) => batch.commands);
            expect(pass2Commands.filter((c) => c.kind === 'remove-vca-track')).toEqual([]);
        }

        // Case 3: Pass 1 submits `remove-vca-track(vca-1)` -> user re-enables `vca-1` and re-arms before answer -> Pass 1 resolves `applied` -> Pass 2 emits `create-vca-track(vca-1)` BEFORE `set-strip-vca-assignment(kick, 'vca-1')`.
        {
            disarmNativeLiveAutomationWriter();
            const harness = makeDeferredBackend();
            nativeLiveGraphSession.backend = harness.backend;
            trackStore.set({ tracks: [vca, { ...kick, vcaGroupId: 'vca-1' }], selectedTrackId: null });
            armNativeLiveAutomationWriter({
                stripTracks: [kick],
                sampleRate: 48_000,
                positionSeconds: 0,
                programmeEndSeconds: 4,
                seek: false,
                provenAfterBatch: null,
            });
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
            const epoch1 = nativeLiveAutomationWriter.epoch;

            harness.holdNextApply();
            trackStore.set({
                tracks: [
                    { ...vca, disabled: true },
                    { ...kick, vcaGroupId: null },
                ],
                selectedTrackId: null,
            });
            const pump1 = pumpNativeLiveAutomationWriter({
                positionSeconds: 0.05,
                loopWraps: null,
                batchesApplied: 0,
                writerEpoch: epoch1,
            });
            await vi.waitFor(() => expect(harness.batches.length).toBe(1));

            // User re-enables VCA & re-assigns kick before Pass 1 settles, then re-arms Pass 2.
            trackStore.set({ tracks: [vca, { ...kick, vcaGroupId: 'vca-1' }], selectedTrackId: null });
            armNativeLiveAutomationWriter({
                stripTracks: [kick],
                sampleRate: 48_000,
                positionSeconds: 0.05,
                programmeEndSeconds: 4,
                seek: false,
                provenAfterBatch: null,
            });
            harness.resolveHeld('applied');
            await pump1;
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());

            const pass2Commands = harness.batches.slice(1).flatMap((batch) => batch.commands);
            const createIdx = pass2Commands.findIndex((c) => c.kind === 'create-vca-track' && c.vcaId === 'vca-1');
            const assignIdx = pass2Commands.findIndex(
                (c) => c.kind === 'set-strip-vca-assignment' && c.trackId === 'kick' && c.vcaId === 'vca-1'
            );
            expect(createIdx).toBeGreaterThanOrEqual(0);
            expect(assignIdx).toBeGreaterThan(createIdx);
        }
    });

    it('flips VCA soloed to false when its sole member is disabled mid-roll (both strip-soloed and VCA-only-soloed) and replays inherited VCA controls', async () => {
        const { backend, batches } = makeRecordingBackend();
        nativeLiveGraphSession.backend = backend;
        const vca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.8, soloed: true });
        const kick = normalizeTrack({
            id: 'kick',
            name: 'Kick',
            kind: 'audio',
            gain: 0.7,
            soloed: true,
            vcaGroupId: 'vca-1',
        });
        trackStore.set({ tracks: [vca, kick], selectedTrackId: null });

        armNativeLiveAutomationWriter({
            stripTracks: [kick],
            sampleRate: 48_000,
            positionSeconds: 0,
            programmeEndSeconds: 4,
            seek: false,
            provenAfterBatch: null,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        const epoch = nativeLiveAutomationWriter.epoch;

        // Disable the sole member mid-roll.
        trackStore.set({ tracks: [vca, { ...kick, disabled: true }], selectedTrackId: null });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.05,
            loopWraps: null,
            batchesApplied: batches.length,
            writerEpoch: epoch,
        });

        const commands = batches.flatMap((batch) => batch.commands);
        expect(commands).toContainEqual({ kind: 'set-vca-solo', vcaId: 'vca-1', soloed: false });
        expect(commands).toContainEqual({ kind: 'set-strip-solo', trackId: 'kick', soloed: false });

        // VCA-only-solo case (`kick.soloed: false`): disabling sole member also flips `vca.soloed` to `false`.
        disarmNativeLiveAutomationWriter();
        const vcaOnly = makeRecordingBackend();
        nativeLiveGraphSession.backend = vcaOnly.backend;
        const kickUnsoloed = { ...kick, soloed: false };
        trackStore.set({ tracks: [vca, kickUnsoloed], selectedTrackId: null });
        armNativeLiveAutomationWriter({
            stripTracks: [kickUnsoloed],
            sampleRate: 48_000,
            positionSeconds: 0,
            programmeEndSeconds: 4,
            seek: false,
            provenAfterBatch: null,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        const vcaOnlyEpoch = nativeLiveAutomationWriter.epoch;
        trackStore.set({ tracks: [vca, { ...kickUnsoloed, disabled: true }], selectedTrackId: null });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.05,
            loopWraps: null,
            batchesApplied: vcaOnly.batches.length,
            writerEpoch: vcaOnlyEpoch,
        });
        expect(vcaOnly.batches.flatMap((batch) => batch.commands)).toContainEqual({
            kind: 'set-vca-solo',
            vcaId: 'vca-1',
            soloed: false,
        });

        // Unanswered VCA control recovery: even when beforeVcas === afterVcas, inheritedVcaControls replays it.
        const vcas = new Map([['vca-1', { name: 'Drums VCA', gain: 0.8, muted: false, soloed: false }]]);
        const recovered = changedStripControls({
            before: new Map(),
            after: new Map(),
            beforeVcas: vcas,
            afterVcas: vcas,
            inherited: [],
            inheritedVcaControls: [
                { vcaId: 'vca-1', control: 'gain' },
                { vcaId: 'vca-1', control: 'muted' },
            ],
            positionSeconds: 0.1,
        });
        expect(recovered.controls).toEqual([
            { kind: 'set-vca-multiplier', vcaId: 'vca-1', multiplier: 0.8 },
            { kind: 'set-vca-mute', vcaId: 'vca-1', muted: false },
        ]);
    });

    it('ignores non-gain lanes on a VCA track without crashing in offline VCA automation helpers', () => {
        const vca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.8 });
        const kick = normalizeTrack({ id: 'kick', name: 'Kick', kind: 'audio', gain: 0.7, vcaGroupId: 'vca-1' });
        const panLane = {
            id: 'lane-pan',
            trackId: 'vca-1',
            parameterId: 'pan',
            parameterName: 'Pan',
            minValue: -1,
            maxValue: 1,
            enabled: true,
            points: [
                { id: 'p1', beat: 0, value: -0.5, curve: 'linear' as const, tension: 0 },
                { id: 'p2', beat: 2, value: 0.5, curve: 'linear' as const, tension: 0 },
            ],
        };

        const projected = projectVcaAutomationWrites({
            vcaTracks: [vca],
            lanes: [panLane],
            regionStartSeconds: 0,
            durationSeconds: 2,
            changes: [],
            projectBeatToSeconds: (beat) => beat * 0.5,
            sampleRate: 48_000,
            slewTickSeconds: 0.01,
            resolveLaneCeiling: () => 2,
        });
        expect(projected).toEqual({ outcome: 'converted', entries: [] });

        const fakeStrip = {
            vcaGainNode: {
                gain: {
                    value: 1,
                    setValueAtTime: vi.fn(),
                    linearRampToValueAtTime: vi.fn(),
                    setTargetAtTime: vi.fn(),
                    cancelScheduledValues: vi.fn(),
                },
            },
        } as unknown as Parameters<typeof scheduleOfflineVcaAutomation>[0]['targetStrips'][number]['strip'];
        expect(() =>
            scheduleOfflineVcaAutomation({
                projectTracks: [vca, kick],
                targetStrips: [{ track: kick, strip: fakeStrip, compensationDelaySec: 0 }],
                lanes: [panLane],
                durationSeconds: 2,
                changes: [],
                projectBeatToSeconds: (beat) => beat * 0.5,
                sampleRate: 48_000,
            })
        ).not.toThrow();
    });

    it('detects canonical VCA gain and automation changes in subgraph freeze print input & digest', () => {
        const vca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.5 });
        const contributor = normalizeTrack({ id: 'kick', name: 'Kick', kind: 'audio', gain: 0.8, vcaGroupId: 'vca-1' });
        const target = normalizeTrack({ id: 'bus-1', name: 'Drum Bus', kind: 'bus', gain: 1 });
        const makeSource = (vcaGain: number, laneValue: number): SubgraphPrintInputSource => ({
            tracks: { tracks: [{ ...vca, gain: vcaGain }, contributor, target], selectedTrackId: null },
            midi: null,
            automationLanes: [
                {
                    id: 'lane-vca-gain',
                    trackId: 'vca-1',
                    parameterId: 'gain',
                    parameterName: 'Volume',
                    minValue: 0,
                    maxValue: 1,
                    enabled: true,
                    objects: [],
                    visible: true,
                    collapsed: false,
                    points: [{ id: 'p1', beat: 0, value: laneValue, curve: 'linear', tension: 0 }],
                },
            ],
            sidechainRoutes: [],
            takeLanes: null,
            gainEnvelopes: {},
            adjustmentLayers: [],
            modulators: [],
        });

        const first = selectSubgraphPrintInput({
            targetTrackId: 'bus-1',
            renderTracks: [contributor, target],
            source: makeSource(0.5, 0.4),
        });
        const second = selectSubgraphPrintInput({
            targetTrackId: 'bus-1',
            renderTracks: [contributor, target],
            source: makeSource(0.8, 0.4),
        });
        const third = selectSubgraphPrintInput({
            targetTrackId: 'bus-1',
            renderTracks: [contributor, target],
            source: makeSource(0.5, 0.9),
        });

        expect(first.vcaTracks.map((t) => t.id)).toEqual(['vca-1']);
        expect(first.automationLanes.map((l) => l.id)).toEqual(['lane-vca-gain']);
        expect(describeSubgraphPrintInput(first, () => null)).not.toEqual(
            describeSubgraphPrintInput(second, () => null)
        );
        expect(describeSubgraphPrintInput(first, () => null)).not.toEqual(
            describeSubgraphPrintInput(third, () => null)
        );
    });

    it('enforces VCA solo cascade, empty-VCA-solo guard, remove-vca-track, and mute-preserving vcaGainNode on WebAudioOfflineBackend', async () => {
        const context = makeFakeOfflineContext();
        const backend = createWebAudioOfflineBackend({ context, masterNode: context.destination });

        const commands: AudioGraphCommand[] = [
            { kind: 'create-vca-track', vcaId: 'vca-1', name: 'Drums', gain: 0.5, muted: false, soloed: false },
            { kind: 'create-vca-track', vcaId: 'vca-empty', name: 'Empty', gain: 1, muted: false, soloed: true },
            {
                kind: 'create-track-strip',
                trackId: 'kick',
                name: 'Kick',
                state: { gain: 0.8, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1, vcaId: 'vca-1' },
                devices: [],
                honorMuted: true,
                contributesAudio: true,
            },
            {
                kind: 'create-track-strip',
                trackId: 'bass',
                name: 'Bass',
                state: { gain: 0.9, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                devices: [],
                honorMuted: true,
                contributesAudio: true,
            },
        ];
        await backend.apply({ schemaVersion: 1, commands });

        const kick = backend.getTrackStrip('kick')!;
        const bass = backend.getTrackStrip('bass')!;

        // Empty soloed VCA leaves mix audible!
        expect(kick.preFaderTap.gain.value).toBe(1);
        expect(bass.preFaderTap.gain.value).toBe(1);

        // Soloing vca-1 gates non-member bass while keeping member kick open.
        await backend.apply({ schemaVersion: 1, commands: [{ kind: 'set-vca-solo', vcaId: 'vca-1', soloed: true }] });
        expect(kick.preFaderTap.gain.value).toBe(1);
        expect(bass.preFaderTap.gain.value).toBe(0);

        // Toggling VCA mute does NOT clobber vcaGainNode's current value.
        kick.vcaGainNode.gain.value = 0.25;
        await backend.apply({ schemaVersion: 1, commands: [{ kind: 'set-vca-mute', vcaId: 'vca-1', muted: true }] });
        expect(kick.postFaderGain.gain.value).toBe(0);
        expect(kick.vcaGainNode.gain.value).toBe(0.25);

        // Removing vca-1 resets kick's vcaGainNode to 1, unmutes, and opens bass solo gate.
        await backend.apply({ schemaVersion: 1, commands: [{ kind: 'remove-vca-track', vcaId: 'vca-1' }] });
        expect(kick.vcaGainNode.gain.value).toBe(1);
        expect(kick.postFaderGain.gain.value).toBe(1);
        expect(bass.preFaderTap.gain.value).toBe(1);
    });

    it('treats a VCA-muted sidechain key source as muted in print reachability and freeze digest', () => {
        const vca = normalizeTrack({ id: 'vca-1', name: 'Key VCA', kind: 'vca', gain: 1, muted: true });
        const keyTrack = normalizeTrack({
            id: 'key',
            name: 'Kick Key',
            kind: 'audio',
            gain: 1,
            muted: false,
            vcaGroupId: 'vca-1',
        });
        const compDevice = {
            id: 'comp-1',
            name: 'Sidechain Compressor',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
            parameterValues: {},
        };
        const target = normalizeTrack({
            id: 'pad',
            name: 'Pad',
            kind: 'audio',
            gain: 1,
            devices: [compDevice],
        });
        const route = {
            id: 'sc-1',
            sourceTrackId: 'key',
            targetTrackId: 'pad',
            targetDeviceId: 'comp-1',
            targetParameterId: 'threshold',
            gain: 1,
            tap: 'post-fader' as const,
        };
        const projectTracks = [vca, keyTrack, target];
        const reachable = resolvePrintReachability({
            tracks: [keyTrack, target],
            honorMuted: (trackId) => trackId === 'key',
            isMuted: (track) =>
                track.muted || Boolean(projectTracks.find((t) => t.kind === 'vca' && t.id === track.vcaGroupId)?.muted),
            sendsRendered: () => true,
            detectorRoutes: [
                { sourceTrackId: 'key', targetTrackId: 'pad', targetDevice: compDevice, tap: 'post-fader' },
            ],
            resolveOutputRoute: (track) => (track.id === 'pad' ? { kind: 'prints' } : { kind: 'outside-render' }),
        });
        expect(reachable.has('key')).toBe(false);

        const makeSource = (muted: boolean): SubgraphPrintInputSource => ({
            tracks: { tracks: [{ ...vca, muted }, keyTrack, target], selectedTrackId: null },
            midi: null,
            automationLanes: [],
            sidechainRoutes: [route],
            takeLanes: null,
            gainEnvelopes: {},
            adjustmentLayers: [],
            modulators: [],
        });
        const unmutedDigest = describeSubgraphPrintInput(
            selectSubgraphPrintInput({
                targetTrackId: 'pad',
                renderTracks: [keyTrack, target],
                source: makeSource(false),
            }),
            () => null
        );
        const mutedDigest = describeSubgraphPrintInput(
            selectSubgraphPrintInput({
                targetTrackId: 'pad',
                renderTracks: [keyTrack, target],
                source: makeSource(true),
            }),
            () => null
        );
        expect(unmutedDigest).not.toEqual(mutedDigest);
    });

    it('preserves preFaderTap on tracks routed into a directly soloed bus or VCA-soloed bus while gating unrouted siblings', async () => {
        const context = makeFakeOfflineContext();
        const backend = createWebAudioOfflineBackend({ context, masterNode: context.destination });

        const commands: AudioGraphCommand[] = [
            { kind: 'create-vca-track', vcaId: 'vca-bus', name: 'Bus VCA', gain: 1, muted: false, soloed: false },
            {
                kind: 'create-bus-strip',
                busId: 'bus-drums',
                name: 'Drum Bus',
                state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1, soloed: true },
                devices: [],
                honorMuted: true,
                contributesAudio: true,
            },
            {
                kind: 'create-track-strip',
                trackId: 'kick',
                name: 'Kick',
                state: { gain: 0.8, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                devices: [],
                honorMuted: true,
                contributesAudio: true,
            },
            {
                kind: 'create-track-strip',
                trackId: 'synth',
                name: 'Synth',
                state: { gain: 0.8, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                devices: [],
                honorMuted: true,
                contributesAudio: true,
            },
            { kind: 'set-track-output', trackId: 'kick', target: { kind: 'bus', busId: 'bus-drums' } },
            { kind: 'set-track-output', trackId: 'synth', target: { kind: 'master' } },
        ];
        await backend.apply({ schemaVersion: 1, commands });

        const kick = backend.getTrackStrip('kick')!;
        const synth = backend.getTrackStrip('synth')!;
        const drumBus = backend.getTrackStrip('bus-drums')!;

        // (a) Directly soloed bus: routed kick stays audible, unrouted synth is silenced.
        expect(drumBus.preFaderTap.gain.value).toBe(1);
        expect(kick.preFaderTap.gain.value).toBe(1);
        expect(synth.preFaderTap.gain.value).toBe(0);

        // (b) VCA-soloed bus: unsolo bus directly, assign bus to vca-bus, solo vca-bus.
        await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'set-strip-solo', trackId: 'bus-drums', soloed: false },
                { kind: 'set-strip-vca-assignment', trackId: 'bus-drums', vcaId: 'vca-bus' },
                { kind: 'set-vca-solo', vcaId: 'vca-bus', soloed: true },
            ],
        });
        expect(drumBus.preFaderTap.gain.value).toBe(1);
        expect(kick.preFaderTap.gain.value).toBe(1);
        expect(synth.preFaderTap.gain.value).toBe(0);

        // Re-routing kick away from the soloed bus immediately gates kick.
        await backend.apply({
            schemaVersion: 1,
            commands: [{ kind: 'set-track-output', trackId: 'kick', target: { kind: 'master' } }],
        });
        expect(kick.preFaderTap.gain.value).toBe(0);
    });

    it('never emits set-strip-solo-safe false for a master strip when VCA solo or master.soloSafe toggles', async () => {
        const { backend, batches } = makeRecordingBackend();
        nativeLiveGraphSession.backend = backend;
        const master = normalizeTrack({
            id: 'master',
            name: 'Master',
            kind: 'master',
            outputId: 'hw_out',
            soloSafe: false,
        });
        const vca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 1, soloed: false });
        const kick = normalizeTrack({
            id: 'kick',
            name: 'Kick',
            kind: 'audio',
            gain: 0.8,
            soloSafe: false,
            vcaGroupId: 'vca-1',
        });
        trackStore.set({ tracks: [master, vca, kick], selectedTrackId: null });

        armNativeLiveAutomationWriter({
            stripTracks: [master, kick],
            sampleRate: 48_000,
            positionSeconds: 0,
            programmeEndSeconds: 4,
            seek: false,
            provenAfterBatch: null,
        });
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        const epoch = nativeLiveAutomationWriter.epoch;

        trackStore.set({ tracks: [master, { ...vca, soloed: true }, kick], selectedTrackId: null });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.05,
            loopWraps: null,
            batchesApplied: batches.length,
            writerEpoch: epoch,
        });

        trackStore.set({
            tracks: [
                { ...master, soloSafe: true },
                { ...vca, soloed: true },
                { ...kick, soloSafe: true },
            ],
            selectedTrackId: null,
        });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.1,
            loopWraps: null,
            batchesApplied: batches.length,
            writerEpoch: epoch,
        });

        trackStore.set({
            tracks: [
                { ...master, soloSafe: false },
                { ...vca, soloed: true },
                { ...kick, soloSafe: false },
            ],
            selectedTrackId: null,
        });
        await pumpNativeLiveAutomationWriter({
            positionSeconds: 0.15,
            loopWraps: null,
            batchesApplied: batches.length,
            writerEpoch: epoch,
        });

        const commands = batches.flatMap((batch) => batch.commands);
        expect(commands).toContainEqual({ kind: 'set-vca-solo', vcaId: 'vca-1', soloed: true });
        expect(commands).toContainEqual({ kind: 'set-strip-solo-safe', trackId: 'kick', soloSafe: true });
        expect(commands).toContainEqual({ kind: 'set-strip-solo-safe', trackId: 'kick', soloSafe: false });
        expect(commands).not.toContainEqual({ kind: 'set-strip-solo-safe', trackId: 'master', soloSafe: false });
        expect(commands).not.toContainEqual({ kind: 'set-strip-solo-safe', trackId: 'master', soloSafe: true });
    });
});
