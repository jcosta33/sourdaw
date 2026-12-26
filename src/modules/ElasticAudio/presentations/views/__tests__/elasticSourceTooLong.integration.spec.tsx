import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { NotificationToast } from '#/infra/dialogService/NotificationToast';
import { onNotification } from '#/infra/dialogService/onNotification';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clipSelectionStore, defaultClipSelectionState, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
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
import { createHandler } from '#/utils/createHandler';
import { type HandlerExecutionResult } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotificationAction,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { defaultElasticAudioState, elasticAudioStore } from '../../../stores/elasticAudio';
import { detectTransientsFromCommand } from '../../../useCases/elasticAudio/detectTransientsFromCommand';
import { setElasticSensitivityRootIdentityCapture } from '../../../useCases/elasticAudio/elasticSensitivityDependencies';
import { setElasticRootIdentityProvider } from '../../../useCases/elasticAudio/setElasticRootIdentityProvider';
import { setElasticSensitivity } from '../../../useCases/elasticAudio/setElasticSensitivity';
import { ElasticEditorPanel } from '../ElasticEditorPanel';

const context = vi.hoisted(() => ({ sampleRate: 48_000 }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => context,
}));

const LEAD =
    "Transient detection can't read this clip: its source recording is 3:18 long and the limit is 2:16, " +
    'however short the clip is.';
const BOUNCE = `${LEAD} Bounce the track to a new track, then detect on the bounced clip.`;
function ownTrackFirst(longest: string): string {
    return (
        `${LEAD} Put the part you need, no longer than ${longest}, on its own track, ` +
        'bounce that track to a new track, then detect on the bounced clip.'
    );
}

const UNMUTE = `${LEAD} A muted clip can't be bounced: unmute it, then detect again.`;
const RAISE_FADER = `${LEAD} The track's fader is at zero, so a bounce can come out silent: raise it, then detect again.`;

let notices: NotifyPayload[] = [];
const bounce = vi.fn<(trackId: string) => HandlerExecutionResult>();

type Clip = ReturnType<typeof createTrack>['clips'][number];

function audioClip(id: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: 'audio-track',
        name: id,
        type: 'audio',
        audioBufferId: 'song',
        startBeat,
        endBeat,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#123456',
        locked: false,
        muted: false,
    };
}

function setClips(clips: Clip[]): void {
    const track = createTrack({ id: 'audio-track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
    trackStore.set({ tracks: [{ ...track, clips }], selectedTrackId: track.id });
}

function compOver(startBeat: number, endBeat: number): void {
    takeLaneStore.set({
        lanes: [
            {
                id: 'lane',
                trackId: 'audio-track',
                // A region naming no take is dropped when the store is re-read from the document.
                takes: [{ id: 'take', clipId: 'clip-1', name: 'Take', startBeat: 0, endBeat: 24, selected: true }],
                activeCompRegions: [{ startBeat, endBeat, takeId: 'take' }],
            },
        ],
    });
}

function pullTrackFaderDown(): void {
    const tracks = trackStore.value?.tracks ?? [];
    trackStore.set({ tracks: tracks.map((track) => ({ ...track, gain: 0 })), selectedTrackId: 'audio-track' });
}

function moveClipToAnotherTrack(): void {
    const track = createTrack({ id: 'second-track', name: 'Second', kind: 'audio', withoutDefaultDevice: true });
    trackStore.set({
        tracks: [{ ...track, clips: [{ ...audioClip('clip-1', 0, 16), trackId: track.id }] }],
        selectedTrackId: track.id,
    });
}

async function detectFromPane(pane: HTMLElement = document.body): Promise<void> {
    await act(async () => {
        fireEvent.click(within(pane).getByTestId('elastic-detect-button'));
    });
    await waitFor(() => expect(within(pane).getByRole('status')).not.toHaveTextContent('Detecting'));
}

async function offeredAction(): Promise<NotificationAction> {
    await setElasticSensitivity(0.8);
    const action = notices[0]?.action;
    if (!action) {
        throw new Error('Expected a bounce offer');
    }
    return action;
}

describe('Elastic editor on a source that is too long to read', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        resetPreferences();
        context.sampleRate = 48_000;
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
        injectDependencies(onNotification, { eventBus: bus });
        configureAutomergeStoragePort(null);
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setElasticRootIdentityProvider(captureProjectRootIdentity);
        setElasticSensitivityRootIdentityCapture(captureProjectRootIdentity);
        projectStore.set({ ...defaultProjectStoreState, initialized: true, loading: false });
        bounce.mockReset().mockReturnValue({ status: 'written' });
        clearHandlerRegistry();
        registerHandlerMap({
            ...getArrangementHandlers(),
            bounceToNewTrack: createHandler<'bounceToNewTrack'>({
                undoable: false,
                describe: () => ({ label: 'Bounce to new track' }),
                previewExecution: 'unsupported-external',
                requiresAbortCompensation: false,
                execute: (action) => bounce(action.payload.trackId),
            }),
        });
        setClips([audioClip('clip-1', 0, 16)]);
        elasticAudioStore.set(defaultElasticAudioState);
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: 'clip-1' });
        vi.spyOn(audioBufferCache, 'get').mockReturnValue({
            sampleRate: 44_100,
            length: Math.round(198.56 * 44_100),
            numberOfChannels: 2,
            duration: 198.56,
            getChannelData: () => {
                throw new Error('A source over the limit must not be read');
            },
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
        elasticAudioStore.set(defaultElasticAudioState);
        clipSelectionStore.set(defaultClipSelectionState);
        trackStore.set({ tracks: [], selectedTrackId: null });
        takeLaneStore.set({ lanes: [] });
    });

    it('shows the reason in the pane, never a retry, with one notice for each press', async () => {
        render(<ElasticEditorPanel />);

        await detectFromPane();
        expect(screen.getByRole('status').textContent).toBe(BOUNCE);
        expect(notices.map((notice) => notice.message)).toEqual([BOUNCE]);

        await detectFromPane();
        expect(screen.getByRole('status').textContent).toBe(BOUNCE);
        expect(notices.map((notice) => notice.message)).toEqual([BOUNCE, BOUNCE]);
    });

    it('gives one notice for a sensitivity change', async () => {
        await setElasticSensitivity(0.8);

        expect(notices.map((notice) => notice.message)).toEqual([BOUNCE]);
    });

    it('dispatches the bounce for the captured track', async () => {
        const action = await offeredAction();

        expect(action.isValid()).toBe(true);
        await expect(Promise.resolve(action.execute())).resolves.toBe(true);
        expect(bounce).toHaveBeenCalledExactlyOnceWith('audio-track');
    });

    it('does not claim success, or notify again, for a bounce that wrote nothing', async () => {
        bounce.mockReturnValue({ status: 'no-write' });
        const action = await offeredAction();

        await expect(Promise.resolve(action.execute())).resolves.toBe(false);
        expect(notices).toHaveLength(1);
    });

    it.each([
        ['the clip is removed', () => setClips([])],
        ['the clip is trimmed', () => setClips([audioClip('clip-1', 0, 8)])],
        ['the clip start is trimmed', () => setClips([audioClip('clip-1', 4, 16)])],
        ['the clip takes another source', () => setClips([{ ...audioClip('clip-1', 0, 16), audioBufferId: 'other' }])],
        ['the track grows past the limit', () => setClips([audioClip('clip-1', 0, 16), audioClip('clip-2', 236, 240)])],
        [
            'the project changes',
            () => projectStore.set({ ...defaultProjectStoreState, initialized: false, loading: true }),
        ],
        ['the clip is muted', () => setClips([{ ...audioClip('clip-1', 0, 16), muted: true }])],
        ['a comp takes over part of the clip', () => compOver(4, 8)],
        ['the track fader is pulled to zero', () => pullTrackFaderDown()],
        ['the clip moves to another track', () => moveClipToAnotherTrack()],
    ])('withdraws the offer once %s', async (_change, apply) => {
        const action = await offeredAction();

        apply();

        expect(action.isValid()).toBe(false);
    });

    // At the 48 kHz a bounce renders, 2:05 fits, and a bounce can add 10 seconds of tail.
    it('offers a bounce while the span and its tail still fit', async () => {
        setClips([audioClip('clip-1', 0, 16), audioClip('clip-2', 226, 230)]);

        await setElasticSensitivity(0.8);

        expect(notices[0]?.message).toBe(BOUNCE);
        expect(notices[0]?.action?.label).toBe('Bounce to new track');
    });

    it.each([
        { rate: 48_000, endBeat: 232, longest: '1:55', state: 'the tail would push the bounce over' },
        { rate: 48_000, endBeat: 400, longest: '1:55', state: 'the track span is over the limit' },
        { rate: 96_000, endBeat: 120, longest: '0:52', state: 'the bounce renders at a higher rate' },
    ])('asks for an own track, with no button, when $state', async ({ rate, endBeat, longest }) => {
        context.sampleRate = rate;
        setClips([audioClip('clip-1', 0, 16), audioClip('clip-2', endBeat - 4, endBeat)]);

        await setElasticSensitivity(0.8);

        expect(notices.map((notice) => notice.message)).toEqual([ownTrackFirst(longest)]);
        expect(notices[0]?.action).toBeUndefined();
    });

    it('asks to unmute a muted clip, which a bounce would leave out', async () => {
        setClips([{ ...audioClip('clip-1', 0, 16), muted: true }]);

        await setElasticSensitivity(0.8);

        expect(notices.map((notice) => notice.message)).toEqual([UNMUTE]);
        expect(notices[0]?.action).toBeUndefined();
    });

    it('asks for an own track when a comp prints another take over the clip', async () => {
        compOver(4, 8);

        await setElasticSensitivity(0.8);

        expect(notices.map((notice) => notice.message)).toEqual([ownTrackFirst('1:55')]);
        expect(notices[0]?.action).toBeUndefined();
    });

    it('asks to raise a fader at zero, which a bounce would print as silence', async () => {
        pullTrackFaderDown();

        await setElasticSensitivity(0.8);

        expect(notices.map((notice) => notice.message)).toEqual([RAISE_FADER]);
        expect(notices[0]?.action).toBeUndefined();
    });

    it('bounces the second clip from the toast after detecting two clips with the same notice', async () => {
        const first = createTrack({ id: 'audio-track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        const second = createTrack({ id: 'second-track', name: 'Second', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [
                { ...first, clips: [audioClip('clip-1', 0, 16)] },
                { ...second, clips: [{ ...audioClip('clip-2', 0, 16), trackId: second.id }] },
            ],
            selectedTrackId: first.id,
        });
        render(<NotificationToast />);
        const pane = render(<ElasticEditorPanel />).container;
        await detectFromPane(pane);
        act(() => {
            clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: 'clip-2' });
        });
        await detectFromPane(pane);
        expect(notices.map((notice) => notice.message)).toEqual([BOUNCE, BOUNCE]);

        const toast = screen.getByTestId('notification-toast');
        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Bounce to new track' }));
        });

        await waitFor(() => expect(bounce).toHaveBeenCalledExactlyOnceWith('second-track'));
    });

    it('still offers a bounce when the comp starts where the clip ends', async () => {
        compOver(16, 20);

        await setElasticSensitivity(0.8);

        expect(notices.map((notice) => notice.message)).toEqual([BOUNCE]);
        expect(notices[0]?.action?.label).toBe('Bounce to new track');
    });

    it('offers no button for a clip that is not on the active lane', async () => {
        const track = createTrack({ id: 'audio-track', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [
                {
                    ...track,
                    clips: [audioClip('clip-2', 0, 16)],
                    alternatives: [{ id: 'alt', name: 'Other take', clips: [audioClip('clip-1', 0, 16)] }],
                },
            ],
            selectedTrackId: track.id,
        });

        // A sensitivity change only targets the active lane, so this clip is detected by command.
        await detectTransientsFromCommand('clip-1');

        expect(notices.map((notice) => notice.message)).toEqual([ownTrackFirst('1:55')]);
        expect(notices[0]?.action).toBeUndefined();
    });
});
