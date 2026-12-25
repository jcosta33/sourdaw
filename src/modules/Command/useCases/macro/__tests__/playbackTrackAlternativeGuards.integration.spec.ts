import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry } from '../../../stores/handlerRegistry';
import { macroStore } from '../../../stores/macroStore';
import { clearUndoHistory } from '../../clearUndoHistory';
import { registerProductionCommandHandlers } from '../../registerProductionCommandHandlers';
import { resetActionReplayAuthority } from '../../resetActionReplayAuthority';
import { setActionHistoryMetadataPort } from '../../actionHistoryMetadataPort';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { type Macro } from '../../../models/Macro';
import { playMacro } from '../playback';

registerKernelPorts();

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type ArrangementTrackEvents = {
    'track.removed': { trackId: string };
    'track.selectionChanged': { trackId: string | null; previousTrackId: string | null };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function storeMacro(id: string, actions: readonly AppAction[]): void {
    const macro: Macro = { id, name: 'Track alternative guards', actions: [...actions], createdAt: 0 };
    macroStore.set({ macros: [macro], recording: false, currentRecording: [] });
}

function seedTrackWithAlternative(): void {
    const track = createTrack({ id: 'track-1', name: 'Track 1', kind: 'midi' });
    setTrackStoreState({
        ...structuredClone(defaultTrackState),
        tracks: [
            {
                ...track,
                activeAlternativeId: 'alt-main',
                alternatives: [{ id: 'alt-main', name: 'Main', clips: [] }],
                clips: [],
            },
        ],
    });
}

describe('playMacro over trackAlternative actions carrying recorded conflict guards', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('trackAlternative macro guard replay integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        seedTrackWithAlternative();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        localStorage.removeItem('sourdaw:macros');
    });

    it('replays create, switch, rename, and reverted delete with stale recorded guards using freshly minted ids', async () => {
        storeMacro('alt-guard-replay-delete', [
            {
                type: 'createTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    name: 'Verse',
                    duplicateActive: false,
                    alternativeId: 'recorded-alt-2',
                    expectedActiveAlternativeId: 'stale-active-alt',
                },
            },
            {
                type: 'switchTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    alternativeId: 'alt-main',
                    expectedActiveAlternativeId: 'recorded-alt-2',
                },
            },
            {
                type: 'renameTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    alternativeId: 'recorded-alt-2',
                    name: 'Chorus',
                    expectedName: 'Stale Name',
                },
            },
            {
                type: 'switchTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    alternativeId: 'recorded-alt-2',
                    expectedActiveAlternativeId: 'stale-active-alt',
                },
            },
            {
                type: 'deleteTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    alternativeId: 'recorded-alt-2',
                    fallbackAlternativeId: 'alt-main',
                    expectedActiveAlternativeId: 'recorded-alt-2',
                },
            },
        ]);

        await playMacro('alt-guard-replay-delete');

        const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track-1');
        expect(track?.activeAlternativeId).toBe('alt-main');
        expect(track?.alternatives.map((alt) => ({ id: alt.id, name: alt.name }))).toEqual([
            { id: 'alt-main', name: 'Main' },
        ]);
        expect(notifications.filter((entry) => entry.level === 'error')).toEqual([]);
    });

    it('replays create, rename, and switch with stale recorded guards leaving the freshly minted alternative renamed', async () => {
        storeMacro('alt-guard-replay-keep', [
            {
                type: 'createTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    name: 'Verse',
                    duplicateActive: false,
                    alternativeId: 'recorded-alt-2',
                    expectedActiveAlternativeId: 'stale-active-alt',
                },
            },
            {
                type: 'renameTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    alternativeId: 'recorded-alt-2',
                    name: 'Chorus',
                    expectedName: 'Stale Name',
                },
            },
            {
                type: 'switchTrackAlternative',
                payload: {
                    trackId: 'track-1',
                    alternativeId: 'alt-main',
                    expectedActiveAlternativeId: 'stale-active-alt',
                },
            },
        ]);

        await playMacro('alt-guard-replay-keep');

        const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track-1');
        const created = track?.alternatives.find((alt) => alt.id !== 'alt-main');
        expect(track?.activeAlternativeId).toBe('alt-main');
        expect(track?.alternatives).toHaveLength(2);
        expect(created?.id).toMatch(/^alternative-command-/);
        expect(created?.id).not.toBe('recorded-alt-2');
        expect(created?.name).toBe('Chorus');
        expect(notifications.filter((entry) => entry.level === 'error')).toEqual([]);
    });
});
