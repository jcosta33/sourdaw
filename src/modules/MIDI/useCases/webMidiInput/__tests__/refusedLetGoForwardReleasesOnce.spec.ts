/**
 * A forward of a message that lets something go, refused by the engine, asks
 * for its release once and never loops (#7685).
 *
 * The forward and the engine's real send and release seams are wired together
 * over a stub session backend, so the release a refused forward asks for takes
 * the route a production one does: it joins the owed masks on the session
 * chain, stays owed while the engine refuses it and is paid by the next batch
 * the engine accepts.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { type Device, type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { releaseNativeLiveHolds, sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';
import { type AudioGraphApplyResult, type AudioGraphBackend } from '#/modules/AudioEngine/models/AudioGraphBackend';
import { clearPendingLiveHoldReleases } from '#/modules/AudioEngine/useCases/livePlayback/clearPendingLiveHoldReleases';
import { nativeLiveGraphSession } from '#/modules/AudioEngine/useCases/livePlayback/nativeLiveGraphSessionState';

import { forwardLiveChannelMessageToHostedSink } from '../forwardLiveChannelMessageToHostedSink';

const target_track_id = vi.hoisted(() => ({ value: 'track-1' }));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => target_track_id.value,
}));

type ForwardDependencies = Parameters<typeof forwardLiveChannelMessageToHostedSink>[0];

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

function hostedTrack(): Track {
    const plugin: Device = {
        id: 'plugin-1',
        name: 'external-plugin',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalInstanceId: 'i-1',
    };
    return {
        id: 'track-1',
        name: 'track-1',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [plugin],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function realEngineDependencies(): ForwardDependencies {
    const state: TrackStoreState = { tracks: [hostedTrack()], selectedTrackId: 'track-1', ghostClips: [] };
    return {
        getTrackStoreState: () => state,
        isDeviceCarriedByNativeSession: () => true,
        takesCarriedNativeNotes: () => false,
        sendNativeLiveMidiChannel,
        releaseNativeLiveHolds,
    };
}

function armedSession(): Mock<AudioGraphBackend['apply']> {
    const apply = vi.fn<AudioGraphBackend['apply']>(async () => APPLIED);
    nativeLiveGraphSession.backend = { backendId: 'stub-backend', apply, dispose: () => {} };
    return apply;
}

function commandKindsPerBatch(apply: Mock<AudioGraphBackend['apply']>): string[][] {
    return apply.mock.calls.map(([batch]) => batch.commands.map((command) => command.kind));
}

describe('a refused forward of a lift, over the engine seams', () => {
    beforeEach(() => {
        vi.mocked(logger.warn).mockClear();
        target_track_id.value = 'track-1';
        clearPendingLiveHoldReleases();
    });

    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.pending = Promise.resolve();
        clearPendingLiveHoldReleases();
    });

    it('sends the release it asks for once, when the engine next accepts a batch, and logs only the refused forward', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        apply.mockResolvedValueOnce(REFUSED);
        const deps = realEngineDependencies();

        forwardLiveChannelMessageToHostedSink(deps, {
            channel: 4,
            message: { kind: 'control-change', controller: 64, value: 0 },
        });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        await nativeLiveGraphSession.pending;

        forwardLiveChannelMessageToHostedSink(deps, {
            channel: 4,
            message: { kind: 'control-change', controller: 1, value: 40 },
        });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(3));
        await nativeLiveGraphSession.pending;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(commandKindsPerBatch(apply)).toEqual([
            ['send-midi-channel'],
            ['release-live-holds'],
            ['release-live-holds', 'send-midi-channel'],
        ]);
        expect(apply.mock.calls[2]?.[0].commands[0]).toEqual({
            kind: 'release-live-holds',
            channel: 4,
            holds: ['sustain'],
        });
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });
});
