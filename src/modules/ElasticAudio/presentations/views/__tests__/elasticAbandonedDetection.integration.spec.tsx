import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createEventBus } from '#/infra/events/createEventBus';
import { logger } from '#/infra/logger/appLogger';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clipSelectionStore, defaultClipSelectionState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { resetPreferences } from '#/modules/Preferences/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type runTransientOnsetWorker } from '../../../repositories/transientOnsetWorkerClient';
import { defaultElasticAudioState, elasticAudioStore } from '../../../stores/elasticAudio';
import { detectTransientsFromCommand } from '../../../useCases/elasticAudio/detectTransientsFromCommand';
import { setElasticSensitivityRootIdentityCapture } from '../../../useCases/elasticAudio/elasticSensitivityDependencies';
import { setElasticRootIdentityProvider } from '../../../useCases/elasticAudio/setElasticRootIdentityProvider';
import { setElasticSensitivity } from '../../../useCases/elasticAudio/setElasticSensitivity';
import { ElasticEditorPanel } from '../ElasticEditorPanel';

type Worker = typeof runTransientOnsetWorker;

const worker = vi.hoisted(() => vi.fn<(input: Parameters<Worker>[0]) => ReturnType<Worker>>());
vi.mock('../../../repositories/transientOnsetWorkerClient', () => ({ runTransientOnsetWorker: worker }));

type Clip = ReturnType<typeof createTrack>['clips'][number];

const CLIP: Clip = {
    id: 'clip-1',
    trackId: 'audio-track',
    name: 'Loop',
    type: 'audio',
    audioBufferId: 'loop',
    startBeat: 0,
    endBeat: 4,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#123456',
    locked: false,
    muted: false,
};

let notices: NotifyPayload[] = [];

/** A worker run that ends only when it is aborted or the test finishes it. */
function holdWorker() {
    const held = Promise.withResolvers<Awaited<ReturnType<Worker>>>();
    worker.mockImplementationOnce(({ signal }) => {
        signal?.addEventListener('abort', () => held.resolve({ status: 'failed', code: 'cancelled' }));
        return held.promise;
    });
    return held;
}

async function startSensitivityRun(): Promise<{ run: Promise<void> }> {
    const run = setElasticSensitivity(0.8);
    await vi.waitFor(() => expect(worker).toHaveBeenCalledOnce());
    return { run };
}

describe('Detect runs the user has moved past', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        resetPreferences();
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        setNotificationEventBus(bus);
        injectDependencies(notifyUser, { eventBus: bus });
        notices = [];
        bus.on('ui.notify', (payload) => {
            notices.push(payload);
        });
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        configureAutomergeStoragePort(null);
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setElasticRootIdentityProvider(captureProjectRootIdentity);
        setElasticSensitivityRootIdentityCapture(captureProjectRootIdentity);
        projectStore.set({ ...defaultProjectStoreState, initialized: true, loading: false });
        worker.mockReset().mockResolvedValue({ status: 'complete', hits: [] });
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        const track = createTrack({ id: 'audio-track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ tracks: [{ ...track, clips: [CLIP] }], selectedTrackId: track.id });
        elasticAudioStore.set(defaultElasticAudioState);
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: 'clip-1' });
        const samples = new Float32Array(4_800);
        vi.spyOn(audioBufferCache, 'get').mockReturnValue({
            sampleRate: 48_000,
            length: samples.length,
            numberOfChannels: 1,
            duration: 0.1,
            getChannelData: () => samples,
            copyFromChannel: () => undefined,
            copyToChannel: () => undefined,
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        resetPreferences();
        clearHandlerRegistry();
        setElasticRootIdentityProvider(null);
        setElasticSensitivityRootIdentityCapture(null);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        transportStore.set(defaultTransportState);
        elasticAudioStore.set(defaultElasticAudioState);
        clipSelectionStore.set(defaultClipSelectionState);
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('says nothing when the pane closes during a sensitivity run', async () => {
        holdWorker();
        const pane = render(<ElasticEditorPanel />);
        const { run } = await startSensitivityRun();

        pane.unmount();
        await run;

        expect(notices).toEqual([]);
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('adds nothing when a newer Detect takes over a sensitivity run', async () => {
        holdWorker();
        const { run } = await startSensitivityRun();

        await detectTransientsFromCommand('clip-1');
        await run;

        expect(notices.map(({ level }) => level)).toEqual(['success']);
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('says nothing when the tempo changes during a sensitivity run', async () => {
        const held = holdWorker();
        const { run } = await startSensitivityRun();

        transportStore.set({ ...defaultTransportState, tempo: 90 });
        held.resolve({ status: 'complete', hits: [] });
        await run;

        expect(notices).toEqual([]);
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('still reports an analysis that fails during a sensitivity run', async () => {
        worker.mockResolvedValue({ status: 'failed', code: 'analysis-failed' });

        await setElasticSensitivity(0.8);

        expect(notices.map(({ message }) => message)).toEqual([
            "Transient detection can't finish: the audio analysis failed. Try again.",
        ]);
        expect(logger.error).toHaveBeenCalledOnce();
    });

    it('tells the palette that a clip outside the active alternative cannot be detected', async () => {
        const track = createTrack({ id: 'audio-track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [{ ...track, clips: [], alternatives: [{ id: 'alt', name: 'Other take', clips: [CLIP] }] }],
            selectedTrackId: track.id,
        });

        await detectTransientsFromCommand('clip-1');

        expect(notices.map(({ message, level }) => ({ message, level }))).toEqual([
            {
                message:
                    "Detect transients was refused: this clip is not on its track's active alternative. " +
                    'Switch to that alternative, then detect again.',
                level: 'warning',
            },
        ]);
    });
});
