/**
 * The renderer's one route for letting go what the player holds on a hosted
 * instrument when input stops reaching it (#7685).
 *
 * What decides it: the engine is asked in a `release-live-holds` command that
 * names only what to release; a release the engine did not apply stays owed per
 * channel and holds, and is paid ahead of the next live message in the same
 * batch or after the next batch the engine applies, so it can never land behind
 * a re-press issued after it.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { type AudioGraphApplyResult, type AudioGraphBackend } from '../../../models/AudioGraphBackend';
import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import { createNativeLiveGraphBackend } from '../../../repositories/nativeGraph/createNativeLiveGraphBackend';
import { type NativeGraphTransport } from '../../../repositories/nativeGraph/nativeGraphTransport';
import { clearPendingLiveHoldReleases } from '../clearPendingLiveHoldReleases';
import { discardNativeLiveHoldReleases } from '../discardNativeLiveHoldReleases';
import { flushPendingLiveHoldReleases } from '../flushPendingLiveHoldReleases';
import { flushPendingLiveHoldReleasesAfterApply } from '../flushPendingLiveHoldReleasesAfterApply';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { pendingLiveHoldMasks } from '../pendingLiveHoldReleaseState';
import { releaseNativeLiveHolds } from '../releaseNativeLiveHolds';
import { sendNativeLiveMidiChannel } from '../sendNativeLiveMidiChannel';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

const REFUSED: AudioGraphApplyResult = {
    acceptance: 'rejected',
    application: 'not-applied',
    reason: 'engine-not-running',
};

const PEDAL_DOWN = {
    trackId: 'track-1',
    deviceId: 'device-a',
    channel: 2,
    message: { kind: 'control-change', controller: 64, value: 127 },
} as const;

const NOTHING_OWED = Array.from({ length: 16 }, () => 0);

/** Every method rejects except `applyGraphCommands`, so a stray native call fails loudly. */
function nativeTransport(applyGraphCommands: NativeGraphTransport['applyGraphCommands']): NativeGraphTransport {
    const unexpected = (name: string) => () => Promise.reject(new Error(`unexpected native call: ${name}`));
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

function armedSession(): Mock<AudioGraphBackend['apply']> {
    const apply = vi.fn<AudioGraphBackend['apply']>(async () => APPLIED);
    nativeLiveGraphSession.backend = { backendId: 'stub-backend', apply, dispose: () => {} };
    return apply;
}

function owed(): number[] {
    return Array.from(pendingLiveHoldMasks);
}

function commandKindsPerBatch(apply: Mock<AudioGraphBackend['apply']>): string[][] {
    return apply.mock.calls.map(([batch]) => batch.commands.map((command) => command.kind));
}

describe('releaseNativeLiveHolds', () => {
    beforeEach(() => {
        vi.mocked(logger.warn).mockClear();
        clearPendingLiveHoldReleases();
    });

    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.pending = Promise.resolve();
        clearPendingLiveHoldReleases();
    });

    it('sends one channel-less command naming nothing for a release of every hold on every channel', async () => {
        const apply = armedSession();

        await releaseNativeLiveHolds({});

        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledWith({ schemaVersion: 1, commands: [{ kind: 'release-live-holds' }] });
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('names the channel and the holds it was asked for, and no others', async () => {
        const apply = armedSession();

        await releaseNativeLiveHolds({ channel: 5, holds: ['sustain', 'wheel'] });

        expect(apply).toHaveBeenCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 5, holds: ['sustain', 'wheel'] }],
        });
    });

    it('unions two releases on one channel into one command carrying both holds', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 3, holds: ['sustain'] });
        await releaseNativeLiveHolds({ channel: 3, holds: ['soft'] });

        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 3, holds: ['sustain', 'soft'] }],
        });
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('keeps a refused release owed, and pays it with the next one', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 1, holds: ['sostenuto'] });

        expect(owed()[1]).toBe(2);

        await releaseNativeLiveHolds({ channel: 4, holds: ['wheel'] });

        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [
                { kind: 'release-live-holds', channel: 1, holds: ['sostenuto'] },
                { kind: 'release-live-holds', channel: 4, holds: ['wheel'] },
            ],
        });
        expect(owed()).toEqual(NOTHING_OWED);
    });

    /**
     * The #8008 race: a release the engine refused as a whole, then the player
     * presses the same pedal again. The press must not be undone by the release
     * arriving after it, so the press's own batch carries the owed release first.
     */
    it('rides a refused release ahead of the re-press in the same batch, so the pedal ends down', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 2, holds: ['sustain'] });
        await expect(sendNativeLiveMidiChannel(PEDAL_DOWN)).resolves.toBe(true);

        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [
                { kind: 'release-live-holds', channel: 2, holds: ['sustain'] },
                {
                    kind: 'send-midi-channel',
                    target: { trackId: 'track-1', deviceId: 'device-a' },
                    channel: 2,
                    message: { kind: 'control-change', controller: 64, value: 127 },
                },
            ],
        });
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('keeps a release owed when the batch carrying it with a message is refused', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 2, holds: ['sustain'] });
        await expect(sendNativeLiveMidiChannel(PEDAL_DOWN)).resolves.toBe(false);

        expect(owed()[2]).toBe(1);
    });

    /**
     * A lift the engine refuses while a re-press is already queued behind it: the
     * lift's own turn on the chain owes the release, so the press's batch carries
     * it ahead of the press and the pedal the player holds is never lifted after.
     */
    it('owes a refused lift inside its own turn, so a press queued behind it carries the release first', async () => {
        const apply = armedSession();
        const lift = Promise.withResolvers<AudioGraphApplyResult>();
        apply.mockImplementationOnce(() => lift.promise);
        const letsGoSustain = { holds: ['sustain'] } as const;

        const lifted = sendNativeLiveMidiChannel({
            ...PEDAL_DOWN,
            message: { kind: 'control-change', controller: 64, value: 0 },
            letsGo: letsGoSustain,
        });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
        const pressed = sendNativeLiveMidiChannel(PEDAL_DOWN);
        lift.resolve(REFUSED);
        await expect(lifted).resolves.toBe(false);
        await expect(pressed).resolves.toBe(true);

        const kinds = commandKindsPerBatch(apply).flat();
        const press = kinds.lastIndexOf('send-midi-channel');
        expect(kinds.slice(0, press)).toContain('release-live-holds');
        expect(kinds.slice(press + 1)).not.toContain('release-live-holds');
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('rides the owed release ahead of the press when the flush after the refused lift is refused too', async () => {
        const apply = armedSession();
        const lift = Promise.withResolvers<AudioGraphApplyResult>();
        apply.mockImplementationOnce(() => lift.promise);
        apply.mockResolvedValueOnce(REFUSED);

        const lifted = sendNativeLiveMidiChannel({
            ...PEDAL_DOWN,
            message: { kind: 'control-change', controller: 64, value: 0 },
            letsGo: { holds: ['sustain'] },
        });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
        const pressed = sendNativeLiveMidiChannel(PEDAL_DOWN);
        lift.resolve(REFUSED);
        await Promise.all([lifted, pressed]);

        expect(commandKindsPerBatch(apply).at(-1)).toEqual(['release-live-holds', 'send-midi-channel']);
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('owes a lift whose send threw, rethrows, and pays it ahead of the next message', async () => {
        const apply = armedSession();
        apply.mockRejectedValueOnce(new Error('bridge closed'));

        await expect(
            sendNativeLiveMidiChannel({
                ...PEDAL_DOWN,
                message: { kind: 'control-change', controller: 64, value: 0 },
                letsGo: { holds: ['sustain'] },
            })
        ).rejects.toThrow('bridge closed');
        expect(apply).toHaveBeenCalledTimes(1);
        expect(owed()[2]).toBe(1);

        await sendNativeLiveMidiChannel(PEDAL_DOWN);

        expect(commandKindsPerBatch(apply).at(-1)).toEqual(['release-live-holds', 'send-midi-channel']);
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('owes nothing for a lift the engine took, nor for a refused message that lets nothing go', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await sendNativeLiveMidiChannel(PEDAL_DOWN);

        expect(owed()).toEqual(NOTHING_OWED);
        expect(apply).toHaveBeenCalledTimes(1);
    });

    it('keeps a release unioned while an earlier one is in flight', async () => {
        const apply = armedSession();
        const inFlight = Promise.withResolvers<AudioGraphApplyResult>();
        apply.mockImplementationOnce(() => inFlight.promise);

        const first = releaseNativeLiveHolds({ channel: 0, holds: ['sustain'] });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
        const second = releaseNativeLiveHolds({ channel: 0, holds: ['wheel'] });
        inFlight.resolve(APPLIED);
        await first;
        await second;

        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 0, holds: ['wheel'] }],
        });
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('clears only the bits it sent when a bit is written into the owed mask during the send', async () => {
        const apply = armedSession();
        apply.mockImplementationOnce(async () => {
            pendingLiveHoldMasks[0] = (pendingLiveHoldMasks[0] ?? 0) | 8;
            return APPLIED;
        });

        await releaseNativeLiveHolds({ channel: 0, holds: ['sustain'] });

        expect(owed()[0]).toBe(8);
    });

    it('pays a refused release once with the next accepted batch and owes nothing after', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 4, holds: ['sustain'] });
        await sendNativeLiveMidiChannel({
            ...PEDAL_DOWN,
            channel: 4,
            message: { kind: 'control-change', controller: 1, value: 40 },
        });

        const appliedReleases = apply.mock.calls
            .slice(1)
            .flatMap(([batch]) => batch.commands)
            .filter((command) => command.kind === 'release-live-holds');
        expect(appliedReleases).toEqual([{ kind: 'release-live-holds', channel: 4, holds: ['sustain'] }]);
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('sends a press queued before a release ahead of it', async () => {
        const apply = armedSession();
        const gate = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        const held = queueOnNativeLiveGraphSession(() => {
            started.resolve();
            return gate.promise;
        });
        await started.promise;

        const press = sendNativeLiveMidiChannel({ ...PEDAL_DOWN, channel: 0 });
        const release = releaseNativeLiveHolds({ channel: 0, holds: ['sustain'] });
        gate.resolve();
        await Promise.all([held, press, release]);

        expect(commandKindsPerBatch(apply).flat()).toEqual(['send-midi-channel', 'release-live-holds']);
    });

    it('still sends a release asked again after a press while the first is in flight', async () => {
        const apply = armedSession();

        await Promise.all([
            releaseNativeLiveHolds({ channel: 0, holds: ['sustain'] }),
            sendNativeLiveMidiChannel({ ...PEDAL_DOWN, channel: 0 }),
            releaseNativeLiveHolds({ channel: 0, holds: ['sustain'] }),
        ]);

        expect(commandKindsPerBatch(apply)).toEqual([
            ['release-live-holds'],
            ['send-midi-channel'],
            ['release-live-holds'],
        ]);
    });

    it('pays what a refused batch left owed after the next batch another source gets applied', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        await releaseNativeLiveHolds({ channel: 7, holds: ['soft'] });

        flushPendingLiveHoldReleasesAfterApply();
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));

        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 7, holds: ['soft'] }],
        });
        await vi.waitFor(() => expect(owed()).toEqual(NOTHING_OWED));
    });

    it('logs a flush after an applied batch that fails, keeps the release owed and leaves the chain usable', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        await releaseNativeLiveHolds({ channel: 7, holds: ['soft'] });
        const failure = new Error('native transport closed');
        apply.mockRejectedValueOnce(failure);

        flushPendingLiveHoldReleasesAfterApply();
        await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(1));

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[AudioEngine]'), failure);
        expect(owed()).not.toEqual(NOTHING_OWED);
        const later = vi.fn(() => Promise.resolve());
        await queueOnNativeLiveGraphSession(later);
        // Vitest fails the run on an unhandled rejection, so an unhandled
        // flush failure would fail this test's file.
        expect(later).toHaveBeenCalledTimes(1);
    });

    it('sends nothing after a batch when nothing is owed', async () => {
        const apply = armedSession();

        flushPendingLiveHoldReleasesAfterApply();
        await nativeLiveGraphSession.pending;

        expect(apply).not.toHaveBeenCalled();
    });

    it('queues nothing and sends one native call per applied batch while nothing is owed', async () => {
        const applyGraphCommands = vi.fn<NativeGraphTransport['applyGraphCommands']>(() =>
            Promise.resolve({ acceptance: 'accepted', application: 'applied', runtimeRevision: 1, reports: [] })
        );
        const backend = createNativeLiveGraphBackend({
            transport: nativeTransport(applyGraphCommands),
            onBatchApplied: flushPendingLiveHoldReleasesAfterApply,
        });
        nativeLiveGraphSession.backend = backend;
        const chainBefore = nativeLiveGraphSession.pending;

        for (let batch = 1; batch <= 4; batch += 1) {
            await backend.apply({
                schemaVersion: 1,
                commands: [{ kind: 'set-transport', playing: true, positionSeconds: batch }],
            });
            expect(applyGraphCommands).toHaveBeenCalledTimes(batch);
        }

        expect(nativeLiveGraphSession.pending).toBe(chainBefore);
        backend.dispose();
    });

    it('sends nothing and forgets the release when no session is armed', async () => {
        const apply = armedSession();
        nativeLiveGraphSession.backend = null;

        await releaseNativeLiveHolds({});

        expect(apply).not.toHaveBeenCalled();
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('is discarded, never resent, once the input is torn down', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        await releaseNativeLiveHolds({ channel: 2, holds: ['sustain'] });

        await discardNativeLiveHoldReleases();
        await sendNativeLiveMidiChannel(PEDAL_DOWN);

        expect(owed()).toEqual(NOTHING_OWED);
        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [expect.objectContaining({ kind: 'send-midi-channel' })],
        });
    });

    it('is discarded after the release attempt queued ahead of it, not before', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        void releaseNativeLiveHolds({ channel: 9, holds: ['sustain'] });
        await discardNativeLiveHoldReleases();

        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 9, holds: ['sustain'] }],
        });
        expect(owed()).toEqual(NOTHING_OWED);
    });

    it('queues nothing on the session chain after an applied batch while nothing is owed', async () => {
        const apply = armedSession();
        await sendNativeLiveMidiChannel(PEDAL_DOWN);
        const chainBefore = nativeLiveGraphSession.pending;

        flushPendingLiveHoldReleasesAfterApply();
        await nativeLiveGraphSession.pending;

        expect(nativeLiveGraphSession.pending).toBe(chainBefore);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(commandKindsPerBatch(apply).flat()).not.toContain('release-live-holds');
    });

    it('sends no batch when a flush finds nothing owed on an armed session', async () => {
        const apply = armedSession();

        await flushPendingLiveHoldReleases();

        expect(apply).not.toHaveBeenCalled();
    });
});
