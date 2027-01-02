/**
 * The live backend's one job: read `apply_graph_commands` and invent nothing.
 *
 * The command answers three outcomes and no others, and each one means
 * something different to a caller deciding whether the native engine took the
 * session. The cases below pin every one of them, plus the two shapes that are
 * *not* outcomes — a transport failure, which is a refusal, and a malformed
 * answer, which is a seam defect and must throw rather than pass as a result a
 * caller would act on.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AudioGraphCommandBatch } from '../../../models/AudioGraphBackend';
import { createNativeLiveGraphBackend } from '../createNativeLiveGraphBackend';
import { type NativeGraphTransport } from '../nativeGraphTransport';
import {
    claimedNativeSampleBankKeysByBackend,
    inFlightNativeSampleBankShipments,
    registeredNativeSampleBankKeys,
} from '../registeredNativeSampleBankKeys';
import { type AcquireNativeSampleBank, registerNativeSampleBanks } from '../registerNativeSampleBanks';

import { withNativeTimelineMaterialTransport } from './withNativeTimelineMaterialTransport';

const BATCH: AudioGraphCommandBatch = {
    schemaVersion: 1,
    commands: [
        {
            kind: 'create-track-strip',
            trackId: 'audio-1',
            name: 'Track 1',
            state: { gain: 0.8, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
            devices: [],
            honorMuted: true,
            contributesAudio: false,
        },
        { kind: 'set-transport', playing: true, positionSeconds: 0 },
    ],
};

/**
 * Every method rejects except `applyGraphCommands`: the live backend must reach
 * the engine through that one command, so a backend that started probing or
 * registering material would fail here rather than pass on a permissive stub.
 */
function stubTransport(applyGraphCommands: NativeGraphTransport['applyGraphCommands']): NativeGraphTransport {
    const unexpected = (name: string) => () => Promise.reject(new Error(`the live backend must not call ${name}`));
    return withNativeTimelineMaterialTransport({
        applyGraphCommands,
        registerTimelineSample: unexpected('register_timeline_sample'),
        beginLevainBank: unexpected('begin_levain_bank'),
        registerLevainSample: unexpected('register_levain_sample'),
        commitLevainBank: unexpected('commit_levain_bank'),
        releaseLevainBank: unexpected('release_levain_bank'),
        renderGraphOffline: unexpected('render_graph_offline'),
        beginGraphOffline: unexpected('begin_graph_offline'),
        nextGraphOfflineSection: unexpected('next_graph_offline_section'),
        mapGraphBatch: unexpected('map_graph_batch'),
    });
}

describe('createNativeLiveGraphBackend', () => {
    it('retains material on an admitted phase batch and marks only typed no-push capacity', async () => {
        const identity = 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:1';
        const applyGraphCommands = vi.fn().mockResolvedValue({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 2,
            admittedBatch: 7,
            engineIncarnation: identity,
            loopEnabled: true,
            authoredLoopFramesMatch: true,
            phaseContinuityQualified: true,
            reports: [],
        });
        const transport = stubTransport(applyGraphCommands);
        const timelineSampleLifecycle = vi.fn(transport.timelineSampleLifecycle);
        const backend = createNativeLiveGraphBackend({ transport: { ...transport, timelineSampleLifecycle } });
        const previousLoopRegion = {
            enabled: true,
            startSeconds: 0,
            endSeconds: 4,
            authoredBounds: { startBeat: 0, endBeat: 8 },
        };
        const batch: AudioGraphCommandBatch = {
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-transport-maps',
                    maps: {
                        tempo: [{ startSeconds: 0, beatsPerMinute: 140 }],
                        timeSignature: [{ startSeconds: 0, numerator: 4, denominator: 4 }],
                        loopRegion: { ...previousLoopRegion, endSeconds: (8 * 60) / 140 },
                    },
                    phaseContinuity: { previousLoopRegion, engineIncarnation: identity },
                },
                { kind: 'clear-clips', trackId: 'audio-1' },
            ],
        };
        await expect(backend.apply(batch)).resolves.toMatchObject({
            application: 'applied',
            admittedBatch: 7,
            authoredLoopFramesMatch: true,
            phaseContinuityQualified: true,
        });
        const acceptedLease = applyGraphCommands.mock.calls[0]?.[0].batch.timelineLease;
        expect(timelineSampleLifecycle.mock.calls.filter(([request]) => request.action === 'release')).toEqual([]);

        applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'capacity',
            phaseFallback: 'capacity',
            phaseFallbackFence: 6,
        });
        await expect(backend.apply(batch)).resolves.toMatchObject({
            application: 'not-applied',
            phaseFallback: 'capacity',
            phaseFallbackFence: 6,
        });
        const declinedLease = applyGraphCommands.mock.calls[1]?.[0].batch.timelineLease;
        expect(declinedLease).not.toBe(acceptedLease);
        expect(timelineSampleLifecycle.mock.calls.filter(([request]) => request.action === 'release')).toContainEqual([
            { action: 'release', lease: declinedLease },
        ]);

        for (const reply of [
            { acceptance: 'rejected', application: 'applied' },
            { acceptance: 'rejected', application: 'not-applied', admittedBatch: 8 },
            { acceptance: 'rejected', application: 'not-applied', admittedBatch: null },
            { acceptance: 'rejected', application: 'not-applied', engineIncarnation: identity },
            { acceptance: 'rejected', application: 'not-applied', loopEnabled: true },
            { acceptance: 'rejected', application: 'not-applied', phaseContinuityQualified: true },
            { acceptance: 'rejected', application: 'not-applied', phaseFallback: 'capacity', admissionUnknown: true },
            { acceptance: 'rejected', application: 'not-applied', phaseFallback: 'capacity' },
            { acceptance: 'rejected', application: 'not-applied', phaseFallback: 'capacity', phaseFallbackFence: -1 },
            { acceptance: 'rejected', application: 'not-applied', phaseFallbackFence: 6 },
            { acceptance: 'rejected', application: 'not-applied', phaseFallback: 'other' },
        ]) {
            applyGraphCommands.mockResolvedValueOnce(reply);
            await expect(backend.apply(batch)).rejects.toThrow('contradictory refusal');
        }

        applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 3,
            admittedBatch: 8,
            engineIncarnation: identity,
            loopEnabled: true,
            phaseContinuityQualified: 'malformed',
            reports: [],
        });
        const accepted = await backend.apply(batch);
        expect(accepted).toMatchObject({ application: 'applied', admittedBatch: 8 });
        expect(accepted).not.toHaveProperty('phaseContinuityQualified');
        const acceptedUnknownLease = applyGraphCommands.mock.calls.at(-1)?.[0].batch.timelineLease;
        expect(
            timelineSampleLifecycle.mock.calls.filter(([request]) => request.action === 'release')
        ).not.toContainEqual([{ action: 'release', lease: acceptedUnknownLease }]);
        applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 4,
            admittedBatch: 9,
            engineIncarnation: identity,
            loopEnabled: true,
            phaseContinuityQualified: false,
            phaseFallbackFence: 6,
            reports: [],
        });
        const contradictory = await backend.apply(batch);
        expect(contradictory).toMatchObject({ application: 'applied', admittedBatch: 9 });
        expect(contradictory).not.toHaveProperty('phaseContinuityQualified');
        backend.dispose();
    });

    it('releases a refused final roll lease and never reuses its admission callback', async () => {
        const applyGraphCommands = vi.fn().mockResolvedValue({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
        });
        const transport = stubTransport(applyGraphCommands);
        const timelineSampleLifecycle = vi.fn(transport.timelineSampleLifecycle);
        const backend = createNativeLiveGraphBackend({ transport: { ...transport, timelineSampleLifecycle } });
        const finalize = vi.fn(() => {
            throw new Error('retired NAM start');
        });
        await expect(backend.rollAtFinalAdmission(2.5, finalize)).resolves.toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'retired NAM start',
            attachedCrumbs: [],
        });
        expect(finalize).toHaveBeenCalledTimes(1);
        expect(applyGraphCommands).not.toHaveBeenCalled();
        expect(timelineSampleLifecycle.mock.calls.filter(([request]) => request.action === 'release')).toEqual([
            [{ action: 'release', lease: expect.any(String) }],
        ]);
        await expect(backend.apply(BATCH)).resolves.toMatchObject({ acceptance: 'accepted', application: 'applied' });
        expect(finalize).toHaveBeenCalledTimes(1);
        expect(applyGraphCommands).toHaveBeenCalledTimes(1);
        backend.dispose();
    });

    it('sends a monitor-shadowed roll as the shadow, then the transport, then the roll’s chase', async () => {
        const applyGraphCommands = vi.fn<NativeGraphTransport['applyGraphCommands']>().mockResolvedValue({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
        });
        const backend = createNativeLiveGraphBackend({ transport: stubTransport(applyGraphCommands) });

        await backend.rollAtFinalAdmission(2.5, () => ({
            positionSeconds: 2.5,
            monitorShadowed: true,
            followingCommands: [
                {
                    kind: 'chase-midi-channel',
                    target: { trackId: 'midi-1', deviceId: 'device-i-midi' },
                    channel: 0,
                    message: { kind: 'control-change', controller: 64, value: 127 },
                },
            ],
        }));

        const sent = applyGraphCommands.mock.calls[0]?.[0];
        if (!sent) {
            throw new Error('the roll sent no batch');
        }
        expect(sent.batch.commands.map((command) => command.kind)).toEqual([
            'set-monitor-shadow',
            'set-transport',
            'chase-midi-channel',
        ]);
        backend.dispose();
    });

    it('requires a matching callback placement for a hosted Touch instead of promoting ring admission', async () => {
        const touch = {
            kind: 'hosted-parameter-touch',
            target: { kind: 'device-parameter', trackId: 'track', deviceId: 'device', parameterId: '4' },
            instanceId: 'instance',
            generation: 55,
            gesture: 1,
            operation: 'acquire',
            value: 0.7,
        } as const;
        const receipt = {
            instanceId: 'instance',
            generation: 55,
            gesture: 1,
            operation: 'acquire',
            disposition: 'applied',
            frame: 36_000,
            loopWraps: 2,
            beat: 7,
            sampleRate: 48_000,
        } as const;
        const response = {
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
            admittedBatch: 4,
        };
        const applyGraphCommands = vi.fn().mockResolvedValue({ ...response, hostedParameterTouches: [receipt] });
        const backend = createNativeLiveGraphBackend({ transport: stubTransport(applyGraphCommands) });
        await expect(backend.apply({ schemaVersion: 1, commands: [touch] })).resolves.toMatchObject({
            hostedParameterTouches: [receipt],
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
            admittedBatch: 4,
        });
        expect(applyGraphCommands.mock.calls[0]?.[0].batch.commands).toEqual([touch]);
        applyGraphCommands.mockResolvedValue(response);
        await expect(backend.apply({ schemaVersion: 1, commands: [touch] })).rejects.toThrow(
            'matching callback result'
        );
        applyGraphCommands.mockResolvedValue({ ...response, hostedParameterTouches: [{ ...receipt, gesture: 2 }] });
        await expect(backend.apply({ schemaVersion: 1, commands: [touch] })).rejects.toThrow('different request');
        backend.dispose();
    });

    it('applies the serialized batch through apply_graph_commands', async () => {
        const applyGraphCommands = vi.fn().mockResolvedValue({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
        });

        await createNativeLiveGraphBackend({ transport: stubTransport(applyGraphCommands) }).apply(BATCH);

        expect(applyGraphCommands).toHaveBeenCalledWith({
            batch: {
                schemaVersion: 1,
                timelineLease: expect.any(String),
                commands: [
                    {
                        kind: 'create-track-strip',
                        trackId: 'audio-1',
                        name: 'Track 1',
                        state: { gain: 0.8, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                        devices: [],
                        honorMuted: true,
                        contributesAudio: false,
                    },
                    { kind: 'set-transport', playing: true, positionSeconds: 0 },
                ],
            },
        });
    });

    it('reads an applied answer with its revision and its strip reports', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 4,
                // The fence this batch drained at: what a pass dates its
                // snapshots against. Optional on the wire, but carried verbatim
                // whenever the native side reports one.
                admittedBatch: 6,
                reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['device-a'] }],
            })
        );

        const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        expect(result).toEqual({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 4,
            admittedBatch: 6,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['device-a'] }],
            // A batch that attached no dormant instance says so, rather than
            // leaving the caller to tell "attached none" from "did not answer".
            // Both populations answer, because both decide a carrier.
            attachedPlugins: [],
            attachedCrumbs: [],
        });
    });

    it('reads a live Grand Boule generation and sends addressed preview strikes on the graph wire', async () => {
        const applyGraphCommands = vi
            .fn<NativeGraphTransport['applyGraphCommands']>()
            .mockResolvedValueOnce({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 1,
                reports: [
                    {
                        kind: 'track',
                        id: 'audio-1',
                        deviceIds: ['piano', 'effect'],
                        grandBoulePreviewTargets: [{ deviceId: 'piano', generation: 'body-from-native' }],
                    },
                ],
            })
            .mockResolvedValue({ acceptance: 'accepted', application: 'applied', runtimeRevision: 2, reports: [] });
        const backend = createNativeLiveGraphBackend({ transport: stubTransport(applyGraphCommands) });
        const topology = await backend.apply(BATCH);
        expect(topology).toMatchObject({
            reports: [
                {
                    kind: 'track',
                    id: 'audio-1',
                    deviceIds: ['piano', 'effect'],
                    grandBoulePreviewTargets: [{ deviceId: 'piano', generation: 'body-from-native' }],
                },
            ],
        });
        const generation =
            topology.application === 'applied'
                ? topology.reports[0]?.grandBoulePreviewTargets?.[0]?.generation
                : undefined;
        if (generation === undefined) {
            throw new Error('live topology did not report a Grand Boule generation');
        }
        const target = { trackId: 'audio-1', deviceId: 'piano' };
        await expect(
            backend.apply({
                schemaVersion: 1,
                commands: [
                    { kind: 'start-grand-boule-preview', target, generation, strikeId: 14, note: 61, velocity: 0.42 },
                ],
            })
        ).resolves.toMatchObject({ acceptance: 'accepted', application: 'applied' });
        await expect(
            backend.apply({
                schemaVersion: 1,
                commands: [{ kind: 'release-grand-boule-preview', target, generation, strikeId: 14 }],
            })
        ).resolves.toMatchObject({ acceptance: 'accepted', application: 'applied' });

        expect(applyGraphCommands.mock.calls.slice(1).map(([request]) => request.batch.commands)).toEqual([
            [
                {
                    kind: 'start-grand-boule-preview',
                    trackId: 'audio-1',
                    deviceId: 'piano',
                    generation: 'body-from-native',
                    strikeId: 14,
                    note: 61,
                    velocity: 0.42,
                },
            ],
            [
                {
                    kind: 'release-grand-boule-preview',
                    trackId: 'audio-1',
                    deviceId: 'piano',
                    generation: 'body-from-native',
                    strikeId: 14,
                },
            ],
        ]);
        backend.dispose();
    });

    it.each([
        { targets: null },
        { targets: [{ deviceId: 'piano', generation: 1 }] },
        { targets: [{ deviceId: 'piano', generation: '' }] },
        { targets: [{ deviceId: 'elsewhere', generation: 'body' }] },
        {
            targets: [
                { deviceId: 'piano', generation: 'body' },
                { deviceId: 'piano', generation: 'duplicate' },
            ],
        },
    ])('refuses malformed Grand Boule preview readback ($targets)', async ({ targets }) => {
        const transport = stubTransport(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['piano'], grandBoulePreviewTargets: targets }],
        }));
        const backend = createNativeLiveGraphBackend({ transport });
        await expect(backend.apply(BATCH)).rejects.toThrow(
            'apply_graph_commands answered malformed Grand Boule preview targets'
        );
        backend.dispose();
    });

    it('carries only a canonical live incarnation with the actual admitted fence', async () => {
        const identity = 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:9007199254740993';
        for (const wireIdentity of [identity, undefined, null, 'engine:6']) {
            const transport = stubTransport(async () => ({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 4,
                admittedBatch: 6,
                engineIncarnation: wireIdentity,
                reports: [],
            }));
            const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);
            expect(result).toMatchObject({ application: 'applied', admittedBatch: 6 });
            if (wireIdentity === identity) {
                expect(result).toHaveProperty('engineIncarnation', identity);
            } else {
                expect(result).not.toHaveProperty('engineIncarnation');
            }
        }
    });

    // The list exists because the load that created these instances already
    // told their devices there was no engine, and nothing else ever revises
    // that. A payload without the field attached nothing — it is not a defect
    // the way an unreadable outcome is — and an entry that does not name an
    // instance is dropped rather than guessed at, because a substituted id
    // would mark an instance attached that the engine never took.
    it('reads the instances an engine start took over, and drops an entry it cannot read', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 4,
                reports: [],
                attachedPlugins: [
                    { instanceId: 'inst-1' },
                    { instanceId: 'inst-2' },
                    {},
                    { instanceId: 7 },
                    { instanceId: null },
                ],
            })
        );

        const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        expect(result).toMatchObject({
            attachedPlugins: [{ instanceId: 'inst-1' }, { instanceId: 'inst-2' }],
        });
    });

    // Same rule, second population (#4204): a Crumbs instance is named by its
    // device's own id, and marking one the engine never took builds a topology
    // the mapper refuses whole.
    it('reads the Crumbs instances a batch took over, and drops an entry it cannot read', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 4,
                reports: [],
                attachedCrumbs: [{ instanceId: 'd-crumbs' }, {}, { instanceId: 7 }, { instanceId: null }],
            })
        );

        const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        expect(result).toMatchObject({ attachedCrumbs: [{ instanceId: 'd-crumbs' }] });
    });

    it('echoes a correlation back only when the batch carried one', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({ acceptance: 'accepted', application: 'applied', runtimeRevision: 1, reports: [] })
        );
        const correlation = { appRevision: 2, projectRevision: 'rev-9' };

        const carried = await createNativeLiveGraphBackend({ transport }).apply({ ...BATCH, correlation });
        const uncorrelated = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        expect(carried).toMatchObject({ correlation });
        expect(uncorrelated).not.toHaveProperty('correlation');
    });

    describe('onBatchApplied', () => {
        const APPLIED_ANSWER = { acceptance: 'accepted', application: 'applied', runtimeRevision: 1, reports: [] };
        const CONTINUING_BATCH: AudioGraphCommandBatch = {
            schemaVersion: 1,
            commands: [{ kind: 'set-transport', playing: true, positionSeconds: 0 }],
        };

        it('is told once after each batch the engine applied', async () => {
            const onBatchApplied = vi.fn();
            const backend = createNativeLiveGraphBackend({
                transport: stubTransport(() => Promise.resolve(APPLIED_ANSWER)),
                onBatchApplied,
            });

            await backend.apply(CONTINUING_BATCH);
            await backend.rollAtFinalAdmission(1, () => ({ positionSeconds: 1 }));

            expect(onBatchApplied).toHaveBeenCalledTimes(2);
            backend.dispose();
        });

        it('is not told of a refused batch', async () => {
            const onBatchApplied = vi.fn();
            const backend = createNativeLiveGraphBackend({
                transport: stubTransport(() =>
                    Promise.resolve({ acceptance: 'rejected', application: 'not-applied', reason: 'refused' })
                ),
                onBatchApplied,
            });

            await backend.apply(CONTINUING_BATCH);

            expect(onBatchApplied).not.toHaveBeenCalled();
            backend.dispose();
        });

        it('is not told of a whole-topology replacement, which starts a session', async () => {
            const onBatchApplied = vi.fn();
            const backend = createNativeLiveGraphBackend({
                transport: stubTransport(() => Promise.resolve(APPLIED_ANSWER)),
                onBatchApplied,
            });

            await backend.apply({ ...BATCH, replaceTopology: true });

            expect(onBatchApplied).not.toHaveBeenCalled();
            backend.dispose();
        });
    });

    it('carries a refusal through with the reason the native side gave', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'engine-not-running: no default output device',
            })
        );

        const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'engine-not-running: no default output device',
            attachedCrumbs: [],
        });
    });

    // The attach runs before the batch is mapped, so a refusal can report one.
    // Dropping it here would leave a sampler the engine is now rendering on Web
    // Audio for the rest of the session — and a refusal is exactly when the
    // producer resends the topology that would have claimed it.
    it('keeps the Crumbs instances a refused answer attached before refusing', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'the engine refused command 2 of 5',
                attachedCrumbs: [{ instanceId: 'd-crumbs' }, { instanceId: 7 }],
            })
        );

        const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'the engine refused command 2 of 5',
            attachedCrumbs: [{ instanceId: 'd-crumbs' }],
        });
    });

    it('carries a partial application as needs-reconcile, never as applied', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'not-attempted',
                reason: 'the engine refused command 2 of 5',
                runtimeRevision: 7,
                reports: [{ kind: 'bus', id: 'bus-1', deviceIds: [] }],
            })
        );

        const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        expect(result).toEqual({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'not-attempted',
            reason: 'the engine refused command 2 of 5',
            runtimeRevision: 7,
            reports: [{ kind: 'bus', id: 'bus-1', deviceIds: [] }],
            attachedCrumbs: [],
        });
    });

    it('keeps lost IPC distinct from the native refusal of an exact live return removal', async () => {
        const command = {
            kind: 'disconnect-clap-aux-return',
            busId: 'return',
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
            connectedBatch: 6,
        } as const;
        const applyGraphCommands = vi.fn().mockRejectedValueOnce(new Error('IPC closed')).mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'native queue is busy',
        });
        const backend = createNativeLiveGraphBackend({ transport: stubTransport(applyGraphCommands) });
        await expect(backend.apply({ schemaVersion: 1, commands: [command] })).rejects.toThrow('IPC closed');
        await expect(backend.apply({ schemaVersion: 1, commands: [command] })).resolves.toMatchObject({
            application: 'not-applied',
            reason: 'native queue is busy',
        });
        expect(applyGraphCommands).toHaveBeenCalledWith({
            batch: expect.objectContaining({ commands: [{ ...command, kind: 'disconnect-live-clap-aux-return' }] }),
        });
        backend.dispose();
    });

    it('keeps lost IPC distinct from the native refusal of an exact live VST3 return removal', async () => {
        const command = {
            kind: 'disconnect-vst3-aux-return',
            busId: 'return',
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
            connectedBatch: 6,
        } as const;
        const applyGraphCommands = vi.fn().mockRejectedValueOnce(new Error('IPC closed')).mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'native queue is busy',
        });
        const backend = createNativeLiveGraphBackend({ transport: stubTransport(applyGraphCommands) });
        await expect(backend.apply({ schemaVersion: 1, commands: [command] })).rejects.toThrow('IPC closed');
        await expect(backend.apply({ schemaVersion: 1, commands: [command] })).resolves.toMatchObject({
            application: 'not-applied',
            reason: 'native queue is busy',
        });
        expect(applyGraphCommands).toHaveBeenCalledWith({
            batch: expect.objectContaining({ commands: [{ ...command, kind: 'disconnect-live-vst3-aux-return' }] }),
        });
        backend.dispose();
    });

    it('turns a transport failure into a refusal, so a caller reads one failure vocabulary', async () => {
        const transport = stubTransport(() => Promise.reject(new Error('bridge command not exposed')));

        const result = await createNativeLiveGraphBackend({ transport }).apply(BATCH);

        // The transport was invoked, so a missing reply cannot prove non-admission.
        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            admissionUnknown: true,
            reason: 'bridge command not exposed',
            attachedCrumbs: [],
        });
    });

    it('marks an unreadable reply after invocation when its consumer closes, and releases its lease', async () => {
        const entered = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<unknown>();
        let admittedLease: string | undefined;
        const transport = stubTransport(({ batch }) => {
            admittedLease = batch.timelineLease;
            entered.resolve();
            return reply.promise;
        });
        const timelineSampleLifecycle = vi.fn(transport.timelineSampleLifecycle);
        const backend = createNativeLiveGraphBackend({ transport: { ...transport, timelineSampleLifecycle } });
        const pending = backend.apply(BATCH);
        await entered.promise;
        backend.dispose();
        reply.resolve({ acceptance: 'accepted', application: 'maybe' });
        await expect(pending).resolves.toMatchObject({
            acceptance: 'rejected',
            application: 'not-applied',
            admissionUnknown: true,
        });
        expect(admittedLease).toEqual(expect.any(String));
        expect(timelineSampleLifecycle.mock.calls.filter(([request]) => request.action === 'release')).toEqual([
            [{ action: 'release', lease: admittedLease }],
        ]);
    });

    it('throws on an answer that is no outcome at all, rather than passing it as a result', async () => {
        const transport = stubTransport(() => Promise.resolve({ acceptance: 'accepted', application: 'maybe' }));

        await expect(createNativeLiveGraphBackend({ transport }).apply(BATCH)).rejects.toThrow(/unknown outcome/u);
    });

    it('throws on a malformed strip report, which is the only channel that says what a strip built', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 1,
                reports: [{ kind: 'track', id: 'audio-1', deviceIds: [7] }],
            })
        );

        await expect(createNativeLiveGraphBackend({ transport }).apply(BATCH)).rejects.toThrow(
            /malformed strip report/u
        );
    });

    it('throws on an applied answer carrying no runtime revision', async () => {
        const transport = stubTransport(() =>
            Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] })
        );

        await expect(createNativeLiveGraphBackend({ transport }).apply(BATCH)).rejects.toThrow(
            /malformed runtimeRevision/u
        );
    });

    it('refuses every batch after disposal without touching the transport', async () => {
        const applyGraphCommands = vi.fn().mockResolvedValue({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
        });
        const backend = createNativeLiveGraphBackend({ transport: stubTransport(applyGraphCommands) });

        backend.dispose();
        const result = await backend.apply(BATCH);

        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'backend disposed',
            attachedCrumbs: [],
        });
        expect(applyGraphCommands).not.toHaveBeenCalled();
    });

    describe('sample banks', () => {
        beforeEach(() => {
            registeredNativeSampleBankKeys.clear();
            inFlightNativeSampleBankShipments.clear();
        });

        const BANK_BATCH: AudioGraphCommandBatch = {
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'audio-1',
                    name: 'Track 1',
                    state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                    devices: [
                        {
                            id: 'device-a',
                            name: 'Levain',
                            type: 'levain',
                            bypassed: false,
                            parameterValues: {},
                            sampleBankKey: 'levain:violin-1',
                        },
                    ],
                    honorMuted: true,
                    contributesAudio: true,
                },
            ],
        };

        function bankTransport(calls: string[]): NativeGraphTransport {
            return withNativeTimelineMaterialTransport({
                applyGraphCommands: () => {
                    calls.push('apply_graph_commands');
                    return Promise.resolve({
                        acceptance: 'accepted',
                        application: 'applied',
                        runtimeRevision: 1,
                        reports: [],
                    });
                },
                beginLevainBank: () => {
                    calls.push('begin_levain_bank');
                    return Promise.resolve(null);
                },
                registerLevainSample: () => {
                    calls.push('register_levain_sample');
                    return Promise.resolve(null);
                },
                commitLevainBank: () => {
                    calls.push('commit_levain_bank');
                    return Promise.resolve(null);
                },
                releaseLevainBank: () => Promise.reject(new Error('unexpected release_levain_bank')),
                registerTimelineSample: () => Promise.reject(new Error('unexpected register_timeline_sample')),
                renderGraphOffline: () => Promise.reject(new Error('unexpected render_graph_offline')),
                beginGraphOffline: () => Promise.reject(new Error('unexpected begin_graph_offline')),
                nextGraphOfflineSection: () => Promise.reject(new Error('unexpected next_graph_offline_section')),
                mapGraphBatch: () => Promise.reject(new Error('unexpected map_graph_batch')),
            });
        }

        // The engine refuses a Levain device whose bank is not committed yet,
        // and that refusal takes the whole batch — every other strip in the
        // play with it. So the stage is not merely present, it is *before*.
        it('commits a device bank before the batch that maps the device', async () => {
            const calls: string[] = [];

            const result = await createNativeLiveGraphBackend({
                transport: bankTransport(calls),
                acquireNativeSampleBank: () =>
                    Promise.resolve({
                        bank: {
                            instrumentId: 'violin-1',
                            numArticulations: 1,
                            numMics: 1,
                            zones: [],
                            legatoTransitions: [],
                            samples: [
                                {
                                    sampleId: '0',
                                    sampleRate: 48_000,
                                    channels: 1,
                                    frameCount: 1,
                                    pcm: new Uint8Array([1, 2, 3, 4]),
                                },
                            ],
                        },
                        release: vi.fn(),
                    }),
            }).apply(BANK_BATCH);

            expect(result).toMatchObject({ acceptance: 'accepted', application: 'applied' });
            expect(calls).toEqual([
                'begin_levain_bank',
                'register_levain_sample',
                'commit_levain_bank',
                'apply_graph_commands',
            ]);
        });

        it('still applies the batch when a bank could not be staged', async () => {
            const calls: string[] = [];

            const result = await createNativeLiveGraphBackend({
                transport: bankTransport(calls),
                acquireNativeSampleBank: () => Promise.reject(new Error('manifest 404')),
            }).apply(BANK_BATCH);

            // One instrument that did not load is one device the engine refuses
            // by name, not a play gesture that refused the whole project.
            expect(calls).toEqual(['apply_graph_commands']);
            expect(result.acceptance).toBe('accepted');
            expect(result.application).toBe('applied');
        });

        it('stages nothing when the caller registered no bank door', async () => {
            const calls: string[] = [];

            const result = await createNativeLiveGraphBackend({ transport: bankTransport(calls) }).apply(BANK_BATCH);

            expect(result).toMatchObject({ acceptance: 'accepted', application: 'applied' });
            expect(calls).toEqual(['apply_graph_commands']);
        });
    });
});

/** A replaceTopology batch naming one bank on one device, for the claim cases below. */
function claimBatch(bankKey: string): AudioGraphCommandBatch {
    return {
        schemaVersion: 1,
        replaceTopology: true,
        commands: [
            {
                kind: 'create-track-strip',
                trackId: 'audio-1',
                name: 'Track 1',
                state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                devices: [
                    {
                        id: 'device-a',
                        name: 'Levain',
                        type: 'levain',
                        bypassed: false,
                        parameterValues: {},
                        sampleBankKey: bankKey,
                    },
                ],
                honorMuted: true,
                contributesAudio: true,
            },
        ],
    };
}

function claimTransport(calls: string[]): NativeGraphTransport {
    return withNativeTimelineMaterialTransport({
        applyGraphCommands: () => {
            calls.push('apply_graph_commands');
            return Promise.resolve({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 1,
                reports: [],
            });
        },
        beginLevainBank: ({ bankKey }) => {
            calls.push(`begin:${bankKey}`);
            return Promise.resolve(null);
        },
        registerLevainSample: ({ bankKey, sampleId }) => {
            calls.push(`sample:${bankKey}:${sampleId}`);
            return Promise.resolve(null);
        },
        commitLevainBank: ({ bankKey }) => {
            calls.push(`commit:${bankKey}`);
            return Promise.resolve(null);
        },
        releaseLevainBank: ({ bankKey }) => {
            calls.push(`release:${bankKey}`);
            return Promise.resolve(null);
        },
        registerTimelineSample: () => Promise.reject(new Error('unexpected register_timeline_sample')),
        renderGraphOffline: () => Promise.reject(new Error('unexpected render_graph_offline')),
        beginGraphOffline: () => Promise.reject(new Error('unexpected begin_graph_offline')),
        nextGraphOfflineSection: () => Promise.reject(new Error('unexpected next_graph_offline_section')),
        mapGraphBatch: () => Promise.reject(new Error('unexpected map_graph_batch')),
    });
}

const acquireViolinBank: AcquireNativeSampleBank = () => {
    return Promise.resolve({
        bank: {
            instrumentId: 'violin-1',
            numArticulations: 1,
            numMics: 1,
            zones: [],
            legatoTransitions: [],
            samples: [
                { sampleId: '0', sampleRate: 48_000, channels: 1, frameCount: 1, pcm: new Uint8Array([1, 2, 3, 4]) },
            ],
        },
        release: vi.fn(),
    });
};

describe('createNativeLiveGraphBackend — claims scoped per instance (#4203)', () => {
    beforeEach(() => {
        registeredNativeSampleBankKeys.clear();
        inFlightNativeSampleBankShipments.clear();
        claimedNativeSampleBankKeysByBackend.clear();
    });

    // A held instrument can swap live backends mid-roll (#4203): two
    // instances of this same implementation can be staging and disposing
    // concurrently. Claiming under the shared `NATIVE_LIVE_BACKEND_ID` would
    // let one instance's dispose erase every instance's claim, including one
    // a sibling instance still relies on to keep its bank alive.
    it('keeps a bank claimed by a second live instance alive after the first disposes', async () => {
        const calls: string[] = [];
        const transport = claimTransport(calls);

        const backendA = createNativeLiveGraphBackend({ transport, acquireNativeSampleBank: acquireViolinBank });
        await expect(backendA.apply(claimBatch('levain:violin-1'))).resolves.toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });

        const backendB = createNativeLiveGraphBackend({ transport, acquireNativeSampleBank: acquireViolinBank });
        await expect(backendB.apply(claimBatch('levain:violin-1'))).resolves.toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });

        backendA.dispose();

        // A foreign backend's replaceTopology naming nothing runs the release
        // pass: it must still find the bank claimed by backend B.
        await registerNativeSampleBanks({
            transport,
            commands: [],
            acquire: acquireViolinBank,
            replaceTopology: true,
            backendId: 'foreign',
        });

        expect(calls.filter((call) => call.startsWith('release:'))).not.toContain('release:levain:violin-1');
        expect(registeredNativeSampleBankKeys.has('levain:violin-1')).toBe(true);
    });
});

describe('native Grinder model receipt parser', () => {
    it.each(['applied', 'needs-reconcile'] as const)(
        'preserves the native %s admission fact when disposed while IPC is pending',
        async (application) => {
            const receipt = {
                trackId: 't',
                deviceId: 'd',
                engineId: '9007199254740993',
                targetGeneration: '9',
                requestId: 'r',
                contentHash: 'a'.repeat(64),
            };
            let entered!: () => void;
            const admitted = new Promise<void>((resolve) => {
                entered = resolve;
            });
            let release!: (value: unknown) => void;
            const answer = new Promise<unknown>((resolve) => {
                release = resolve;
            });
            let admittedLease: string | undefined;
            const applyGraphCommands = vi.fn<NativeGraphTransport['applyGraphCommands']>(({ batch }) => {
                admittedLease = batch.timelineLease;
                expect(batch.schemaVersion).toBe(2);
                entered();
                return answer;
            });
            const transport = stubTransport(applyGraphCommands);
            const timelineSampleLifecycle = vi.fn(transport.timelineSampleLifecycle);
            const backend = createNativeLiveGraphBackend({ transport: { ...transport, timelineSampleLifecycle } });
            const pending = backend.apply({
                schemaVersion: 1,
                commands: [
                    {
                        kind: 'set-grinder-model',
                        target: { trackId: 't', deviceId: 'd' },
                        modelJson: null,
                        requestId: 'r',
                        values: {},
                    },
                ],
            });
            await admitted;
            backend.dispose();
            expect(backend.disposed).toBe(true);
            release({
                acceptance: 'accepted',
                application,
                runtimeRevision: 4,
                admittedBatch: 7,
                engineId: receipt.engineId,
                grinderModels: [receipt],
                reports: [],
                reason: 'native partial admission',
                compensation: 'not-attempted',
            });
            await expect(pending).resolves.toMatchObject({ acceptance: 'accepted', application, runtimeRevision: 4 });
            expect(admittedLease).toEqual(expect.any(String));
            expect(timelineSampleLifecycle.mock.calls.filter(([request]) => request.action === 'release')).toEqual([
                [{ action: 'release', lease: admittedLease }],
            ]);
            await expect(backend.apply(BATCH)).resolves.toMatchObject({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'backend disposed',
            });
            expect(applyGraphCommands).toHaveBeenCalledTimes(1);
        }
    );

    it('refuses old-native silent model omission and an unsafe fence', async () => {
        for (const payload of [
            { acceptance: 'accepted', application: 'applied', runtimeRevision: 1, admittedBatch: 3, reports: [] },
            {
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 1,
                admittedBatch: Number.MAX_SAFE_INTEGER + 1,
                engineId: '1',
                grinderModels: [],
                reports: [],
            },
        ]) {
            const backend = createNativeLiveGraphBackend({ transport: stubTransport(async () => payload) });
            await expect(
                backend.apply({
                    schemaVersion: 1,
                    commands: [
                        {
                            kind: 'set-grinder-model',
                            target: { trackId: 't', deviceId: 'd' },
                            modelJson: null,
                            requestId: 'r',
                            values: {},
                        },
                    ],
                })
            ).rejects.toThrow(/NAM/);
            backend.dispose();
        }
    });

    it('preserves real native model identity without rounding the engine id', async () => {
        const receipt = {
            trackId: 't',
            deviceId: 'd',
            engineId: '9007199254740993',
            targetGeneration: '9',
            requestId: 'r',
            contentHash: 'a'.repeat(64),
        };
        const backend = createNativeLiveGraphBackend({
            transport: stubTransport(async () => ({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 1,
                admittedBatch: 3,
                engineId: receipt.engineId,
                grinderModels: [receipt],
                reports: [],
            })),
        });
        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-grinder-model',
                    target: { trackId: 't', deviceId: 'd' },
                    modelJson: null,
                    requestId: 'r',
                    values: {},
                },
            ],
        });
        expect(result).toMatchObject({ engineId: receipt.engineId, grinderModels: [receipt], admittedBatch: 3 });
        backend.dispose();
    });

    const MAPS_BATCH: AudioGraphCommandBatch = {
        schemaVersion: 1,
        commands: [
            {
                kind: 'set-transport-maps',
                maps: {
                    tempo: [{ startSeconds: 0, beatsPerMinute: 120 }],
                    timeSignature: [{ startSeconds: 0, numerator: 4, denominator: 4 }],
                    loopRegion: { enabled: true, startSeconds: 2, endSeconds: 4 },
                },
            },
        ],
    };

    it.each([true, false])('copies boolean loopEnabled (%s) from apply_graph_commands', async (wireLoopEnabled) => {
        const backend = createNativeLiveGraphBackend({
            transport: stubTransport(async () => ({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 1,
                admittedBatch: 4,
                loopEnabled: wireLoopEnabled,
                reports: [],
            })),
        });
        const result = await backend.apply(MAPS_BATCH);
        expect(result).toMatchObject({ acceptance: 'accepted', application: 'applied', admittedBatch: 4 });
        expect(result).toHaveProperty('loopEnabled', wireLoopEnabled);
        backend.dispose();
    });

    it.each([undefined, 'true'])('omits absent or non-boolean loopEnabled (%s)', async (wireLoopEnabled) => {
        const backend = createNativeLiveGraphBackend({
            transport: stubTransport(async () => ({
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 1,
                admittedBatch: 4,
                loopEnabled: wireLoopEnabled,
                reports: [],
            })),
        });
        const result = await backend.apply(MAPS_BATCH);
        expect(result).toMatchObject({ acceptance: 'accepted', application: 'applied', admittedBatch: 4 });
        expect(result).not.toHaveProperty('loopEnabled');
        backend.dispose();
    });
});
