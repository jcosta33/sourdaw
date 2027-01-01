import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const renderTrackOfflineMock = vi.hoisted(() => vi.fn());
vi.mock('../../../useCases/freezeBounce/renderOffline', () => ({
    renderTrackOffline: renderTrackOfflineMock,
}));

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { getMidiInputTrack, getMidiInputTrackOwnerId, setMidiInputTrack } from '#/modules/MIDI/useCases';
import { recordingStartStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { defaultTrackState, trackStore, type Track } from '../../../stores/trackStore';
import { activeFreezeTasks } from '../../../useCases/freezeBounce/freezeTrack';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const BATCH_META = { groupId: 'tsf-batch', groupLabel: 'Track state batch', requireCompensation: true } as const;
const NO_COMPENSATION_ERROR = 'Action compensation is not guarded inside an atomic batch';

const NEWLY_FLAGGED = [
    'armTrack',
    'restoreTrackSoloStates',
    'restoreTrackDisabled',
    'hideTrack',
    'setAutomationMode',
    'setTrackHeight',
    'restoreTrackHeights',
    'restoreFreezeState',
] as const;

const INTENTIONALLY_UNFLAGGED = [
    'setSoloSafe',
    'toggleSoloSafe',
    'clearSolos',
    'disableTrack',
    'zoomTracksVertical',
    'freezeTrack',
    'unfreezeTrack',
    'flattenTrack',
    'consolidateAllTracks',
    'soloTrack',
    'bounceInPlace',
    'bounceToNewTrack',
    'selectTrack',
] as const;

const FROZEN_TAKE = {
    frozen: true,
    frozenBufferId: 'freeze-buf-1',
    freezeState: {
        status: 'frozen' as const,
        freezeId: 'freeze-1',
        frozenBufferId: 'freeze-buf-1',
    },
};

const PEER_FROZEN_TAKE = {
    frozen: true,
    frozenBufferId: 'freeze-buf-peer',
    freezeState: {
        status: 'frozen' as const,
        freezeId: 'freeze-peer',
        frozenBufferId: 'freeze-buf-peer',
    },
};

function createFakeAudioBuffer(): AudioBuffer {
    const channelData = new Float32Array(128).fill(0.5);
    return {
        duration: channelData.length / 48000,
        length: channelData.length,
        numberOfChannels: 1,
        sampleRate: 48000,
        getChannelData: () => channelData,
        copyFromChannel: (destination: Float32Array) => {
            destination.set(channelData.subarray(0, destination.length));
        },
        copyToChannel: (source: Float32Array) => {
            channelData.set(source.subarray(0, channelData.length));
        },
    };
}

function track(trackId: string): Track | undefined {
    return trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
}

function divergeTrack(trackId: string, patch: Partial<Track>): void {
    const state = trackStore.value!;
    trackStore.set({
        ...state,
        tracks: state.tracks.map((candidate) => (candidate.id === trackId ? { ...candidate, ...patch } : candidate)),
    });
}

async function runBatch(actions: readonly AppAction[]) {
    return executeAppActionBatch(actions, BATCH_META);
}

describe('track state and freeze conflict guards (Slice 4f)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('slice 4f integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        activeFreezeTasks.clear();
        recordingStartStore.set(false);
        setMidiInputTrack(null, null);
        renderTrackOfflineMock.mockResolvedValue(createFakeAudioBuffer());
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 't-base', name: 'Base', kind: 'audio', height: 80, automationMode: 'read' }),
                TrackDummy.create({
                    id: 't-target',
                    name: 'Target',
                    kind: 'audio',
                    height: 100,
                    automationMode: 'read',
                }),
                TrackDummy.create({ id: 't-midi', name: 'MIDI', kind: 'midi', height: 90, automationMode: 'read' }),
                TrackDummy.create({ id: 't-vca', name: 'VCA', kind: 'vca', height: 60 }),
                TrackDummy.create({ id: 'master', name: 'Master', kind: 'master', height: 80 }),
            ],
            selectedTrackId: 't-base',
            ghostClips: [],
        });
    });

    afterEach(() => {
        recordingStartStore.set(false);
        activeFreezeTasks.clear();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setMidiInputTrack(null, null);
        trackStore.set(structuredClone(defaultTrackState));
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe('handler flag census across all 21 in-scope handlers', () => {
        it('flags exactly the 8 replay handlers and leaves the 13 forwarders, dual-route, and non-undoable handlers unflagged', () => {
            const handlers = getArrangementHandlers();
            for (const actionType of NEWLY_FLAGGED) {
                expect(handlers[actionType].canReportConflict, actionType).toBe(true);
            }
            for (const actionType of INTENTIONALLY_UNFLAGGED) {
                expect(handlers[actionType].canReportConflict, actionType).not.toBe(true);
            }
        });

        it('preserves VCA solo-safe blocking and steps over through restoreSoloSafe', async () => {
            await executeAppAction({ type: 'setSoloSafe', payload: { trackId: 't-base', soloSafe: true } });
            await executeAppAction({ type: 'setSoloSafe', payload: { trackId: 't-target', soloSafe: true } });
            await executeAppAction({ type: 'setSoloSafe', payload: { trackId: 't-vca', soloSafe: true } });
            await executeAppAction({ type: 'toggleSoloSafe', payload: { trackId: 't-vca' } });
            expect(track('t-vca')?.soloSafe).toBe(false);

            divergeTrack('t-target', { soloSafe: false });
            expect(getArrangementHandlers().restoreSoloSafe.canReportConflict).toBe(true);

            await undo();

            expect(track('t-target')?.soloSafe).toBe(false);
            expect(track('t-base')?.soloSafe).toBe(false);
            expect(undoStore.value?.past).toHaveLength(1);
        });
    });

    describe('undo and redo step-over for all 8 newly-flagged replay paths', () => {
        it('armTrack: steps over on undo and redo conflict without clobbering diverged arm state or MIDI route', async () => {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'write' } });
            await executeAppAction({ type: 'armTrack', payload: { trackId: 't-midi', armed: true } });
            expect(track('t-midi')?.armed).toBe(true);
            const routeOwner = getMidiInputTrackOwnerId();
            expect(routeOwner).not.toBeNull();
            expect(getMidiInputTrack()).toBe('t-midi');

            divergeTrack('t-midi', { armed: false });
            setMidiInputTrack('t-other', 'peer-owner');
            await undo();

            expect(track('t-midi')?.armed).toBe(false);
            expect(getMidiInputTrack()).toBe('t-other');
            expect(getMidiInputTrackOwnerId()).toBe('peer-owner');
            expect(track('t-base')?.automationMode).toBe('read');

            // Redo conflict step-over: seed a fresh future stack with armTrack on top.
            clearUndoHistory();
            setMidiInputTrack(null, null);
            divergeTrack('t-midi', { armed: false });
            await executeAppAction({ type: 'armTrack', payload: { trackId: 't-midi', armed: true } });
            expect(getMidiInputTrackOwnerId()).not.toBeNull();
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'touch' } });
            await undo();
            await undo();
            expect(track('t-midi')?.armed).toBe(false);

            divergeTrack('t-midi', { armed: true });
            setMidiInputTrack('t-other', 'peer-redo');
            await redo();

            expect(track('t-midi')?.armed).toBe(true);
            expect(getMidiInputTrack()).toBe('t-other');
            expect(getMidiInputTrackOwnerId()).toBe('peer-redo');
            expect(track('t-base')?.automationMode).toBe('touch');
        });

        it('clearSolos / restoreTrackSoloStates: steps over on undo and redo conflict', async () => {
            // Partial divergence across two tracks keeps `statesMatch(replacement)` false,
            // so `restoreTrackSoloStates.isNoop` returns false and `execute()` conflicts.
            divergeTrack('t-base', { soloed: true });
            divergeTrack('t-target', { soloed: true });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'write' } });
            await executeAppAction({ type: 'clearSolos' });
            expect(track('t-base')?.soloed).toBe(false);
            expect(track('t-target')?.soloed).toBe(false);

            divergeTrack('t-target', { soloed: true });
            await undo();
            expect(track('t-target')?.soloed).toBe(true);
            expect(track('t-base')?.soloed).toBe(false);
            expect(track('t-base')?.automationMode).toBe('read');

            clearUndoHistory();
            divergeTrack('t-base', { soloed: true });
            divergeTrack('t-target', { soloed: true });
            await executeAppAction({ type: 'clearSolos' });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'latch' } });
            await undo();
            await undo();
            expect(track('t-base')?.soloed).toBe(true);
            expect(track('t-target')?.soloed).toBe(true);

            divergeTrack('t-target', { soloed: false });
            await redo();
            expect(track('t-target')?.soloed).toBe(false);
            expect(track('t-base')?.soloed).toBe(true);
            expect(track('t-base')?.automationMode).toBe('latch');
        });

        it('disableTrack / restoreTrackDisabled: steps over on undo and redo conflict', async () => {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'write' } });
            await executeAppAction({ type: 'disableTrack', payload: { trackId: 't-target', disabled: true } });

            divergeTrack('t-target', { disabled: false });
            await undo();
            expect(track('t-target')?.disabled).toBe(false);
            expect(track('t-base')?.automationMode).toBe('read');

            clearUndoHistory();
            await executeAppAction({ type: 'disableTrack', payload: { trackId: 't-target', disabled: true } });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'touch' } });
            await undo();
            await undo();

            divergeTrack('t-target', { disabled: true });
            await redo();
            expect(track('t-target')?.disabled).toBe(true);
            expect(track('t-base')?.automationMode).toBe('touch');
        });

        it('hideTrack: steps over on undo and redo conflict', async () => {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'write' } });
            await executeAppAction({ type: 'hideTrack', payload: { trackId: 't-target', hidden: true } });

            divergeTrack('t-target', { hidden: false });
            await undo();
            expect(track('t-target')?.hidden).toBe(false);
            expect(track('t-base')?.automationMode).toBe('read');

            clearUndoHistory();
            await executeAppAction({ type: 'hideTrack', payload: { trackId: 't-target', hidden: true } });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'touch' } });
            await undo();
            await undo();

            divergeTrack('t-target', { hidden: true });
            await redo();
            expect(track('t-target')?.hidden).toBe(true);
            expect(track('t-base')?.automationMode).toBe('touch');
        });

        it('setAutomationMode: steps over on undo and guarded redo conflict', async () => {
            await executeAppAction({ type: 'hideTrack', payload: { trackId: 't-base', hidden: true } });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-target', mode: 'write' } });

            divergeTrack('t-target', { automationMode: 'latch' });
            await undo();
            expect(track('t-target')?.automationMode).toBe('latch');
            expect(track('t-base')?.hidden).toBe(false);

            clearUndoHistory();
            divergeTrack('t-target', { automationMode: 'read' });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-target', mode: 'write' } });
            await executeAppAction({ type: 'hideTrack', payload: { trackId: 't-base', hidden: true } });
            await undo();
            await undo();
            expect(track('t-target')?.automationMode).toBe('read');

            divergeTrack('t-target', { automationMode: 'latch' });
            await redo();
            expect(track('t-target')?.automationMode).toBe('latch');
            expect(track('t-base')?.hidden).toBe(true);
        });

        it('setTrackHeight: steps over on undo and redo conflict', async () => {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'write' } });
            await executeAppAction({ type: 'setTrackHeight', payload: { trackId: 't-target', height: 150 } });

            divergeTrack('t-target', { height: 220 });
            await undo();
            expect(track('t-target')?.height).toBe(220);
            expect(track('t-base')?.automationMode).toBe('read');

            clearUndoHistory();
            divergeTrack('t-target', { height: 100 });
            await executeAppAction({ type: 'setTrackHeight', payload: { trackId: 't-target', height: 150 } });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'touch' } });
            await undo();
            await undo();

            divergeTrack('t-target', { height: 220 });
            await redo();
            expect(track('t-target')?.height).toBe(220);
            expect(track('t-base')?.automationMode).toBe('touch');
        });

        it('zoomTracksVertical / restoreTrackHeights: steps over on undo and redo conflict', async () => {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'write' } });
            await executeAppAction({ type: 'zoomTracksVertical', payload: { delta: 20 } });

            divergeTrack('t-target', { height: 240 });
            await undo();
            expect(track('t-target')?.height).toBe(240);
            expect(track('t-base')?.automationMode).toBe('read');

            clearUndoHistory();
            divergeTrack('t-target', { height: 100 });
            await executeAppAction({ type: 'zoomTracksVertical', payload: { delta: 20 } });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'touch' } });
            await undo();
            await undo();

            divergeTrack('t-target', { height: 240 });
            await redo();
            expect(track('t-target')?.height).toBe(240);
            expect(track('t-base')?.automationMode).toBe('touch');
        });

        it('restoreFreezeState: steps over onto disableTrack on take divergence but stays blocked during recording', async () => {
            await executeAppAction({ type: 'disableTrack', payload: { trackId: 't-base', disabled: true } });
            divergeTrack('t-target', FROZEN_TAKE);
            await executeAppAction({ type: 'unfreezeTrack', payload: { trackId: 't-target' } });

            divergeTrack('t-target', PEER_FROZEN_TAKE);
            await undo();
            expect(track('t-target')?.freezeState).toMatchObject({ freezeId: 'freeze-peer' });
            expect(track('t-base')?.disabled).toBe(false);

            clearUndoHistory();
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'latch' } });
            divergeTrack('t-target', { ...FROZEN_TAKE, armed: true });
            await executeAppAction({ type: 'unfreezeTrack', payload: { trackId: 't-target' } });
            recordingStartStore.set(true);
            notifyUserMock.mockClear();

            await undo();
            expect(track('t-target')?.freezeState.status).toBe('unfrozen');
            expect(track('t-base')?.automationMode).toBe('latch');
            expect(undoStore.value?.past).toHaveLength(2);
            expect(notifyUserMock).toHaveBeenCalledWith(
                'Freeze is unavailable while this track is recording.',
                'warning'
            );

            clearUndoHistory();
            recordingStartStore.set(false);
            divergeTrack('t-target', { frozen: false, frozenBufferId: undefined, freezeState: { status: 'unfrozen' } });
            await executeAppAction({ type: 'freezeTrack', payload: { trackId: 't-target' } });
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 't-base', mode: 'write' } });
            await undo();
            await undo();
            expect(track('t-target')?.freezeState.status).toBe('unfrozen');

            divergeTrack('t-target', PEER_FROZEN_TAKE);
            await redo();
            expect(track('t-target')?.freezeState).toMatchObject({ freezeId: 'freeze-peer' });
            expect(track('t-base')?.automationMode).toBe('write');
        });
    });

    describe('executeAppActionBatch with requireCompensation: true', () => {
        it.each<{
            name: string;
            seed?: () => void;
            actions: AppAction[];
            expectedStatus: 'committed' | 'conflicted';
            assertState: () => void;
        }>([
            {
                name: 'armTrack valid audio track',
                actions: [{ type: 'armTrack', payload: { trackId: 't-target', armed: true } }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.armed).toBe(true),
            },
            {
                name: 'armTrack refuses VCA track as conflicted instead of unguarded compensation',
                actions: [{ type: 'armTrack', payload: { trackId: 't-vca', armed: true } }],
                expectedStatus: 'conflicted',
                assertState: () => expect(track('t-vca')?.armed).toBe(false),
            },
            {
                name: 'clearSolos valid soloed track',
                seed: () => divergeTrack('t-target', { soloed: true }),
                actions: [{ type: 'clearSolos' }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.soloed).toBe(false),
            },
            {
                name: 'disableTrack valid audio track',
                actions: [{ type: 'disableTrack', payload: { trackId: 't-target', disabled: true } }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.disabled).toBe(true),
            },
            {
                name: 'disableTrack refuses master track as conflicted',
                actions: [{ type: 'disableTrack', payload: { trackId: 'master', disabled: true } }],
                expectedStatus: 'conflicted',
                assertState: () => expect(track('master')?.disabled).toBe(false),
            },
            {
                name: 'hideTrack valid audio track',
                actions: [{ type: 'hideTrack', payload: { trackId: 't-target', hidden: true } }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.hidden).toBe(true),
            },
            {
                name: 'hideTrack refuses master track as conflicted',
                actions: [{ type: 'hideTrack', payload: { trackId: 'master', hidden: true } }],
                expectedStatus: 'conflicted',
                assertState: () => expect(track('master')?.hidden).toBe(false),
            },
            {
                name: 'hideTrack refuses a VCA track as conflicted',
                actions: [{ type: 'hideTrack', payload: { trackId: 't-vca', hidden: true } }],
                expectedStatus: 'conflicted',
                assertState: () => expect(track('t-vca')?.hidden).toBe(false),
            },
            {
                name: 'setAutomationMode valid track',
                actions: [{ type: 'setAutomationMode', payload: { trackId: 't-target', mode: 'write' } }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.automationMode).toBe('write'),
            },
            {
                name: 'setTrackHeight valid height',
                actions: [{ type: 'setTrackHeight', payload: { trackId: 't-target', height: 140 } }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.height).toBe(140),
            },
            {
                name: 'setTrackHeight refuses out-of-range height as conflicted',
                actions: [{ type: 'setTrackHeight', payload: { trackId: 't-target', height: 999 } }],
                expectedStatus: 'conflicted',
                assertState: () => expect(track('t-target')?.height).toBe(100),
            },
            {
                name: 'zoomTracksVertical valid delta',
                actions: [{ type: 'zoomTracksVertical', payload: { delta: 12 } }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.height).toBe(112),
            },
            {
                name: 'unfreezeTrack valid frozen track',
                seed: () => divergeTrack('t-target', FROZEN_TAKE),
                actions: [{ type: 'unfreezeTrack', payload: { trackId: 't-target' } }],
                expectedStatus: 'committed',
                assertState: () => expect(track('t-target')?.freezeState.status).toBe('unfrozen'),
            },
            {
                name: 'unfreezeTrack refuses unfrozen track as conflicted',
                actions: [{ type: 'unfreezeTrack', payload: { trackId: 't-target' } }],
                expectedStatus: 'conflicted',
                assertState: () => expect(track('t-target')?.freezeState.status).toBe('unfrozen'),
            },
        ])('$name', async ({ seed, actions, expectedStatus, assertState }) => {
            seed?.();

            const result = await runBatch(actions);

            expect(result.status).toBe(expectedStatus);
            expect(result).not.toMatchObject({ reason: expect.stringContaining(NO_COMPENSATION_ERROR) });
            assertState();
        });
    });
});
