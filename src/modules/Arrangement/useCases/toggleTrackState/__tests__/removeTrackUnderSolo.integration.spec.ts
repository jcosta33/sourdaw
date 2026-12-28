/**
 * Removing a strip while a solo is engaged, and undoing that, both change what
 * solo has to silence. The actions, undo, strip projection and solo planner are
 * real; only engine writes are doubled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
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

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { handleRestoreTrack } from '../../../handlers/restore/handleRestoreTrack';
import { handleRemoveTrack } from '../../../handlers/track/handleRemoveTrack';
import { applySoloLogic as planSolo } from '../../../services/applySoloLogic';
import { soloModeStore } from '../../../stores/soloModeStore';
import { trackStore, type Track } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../arrangementEventBus';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { applySoloLogic } from '../applySoloLogic';

const engine = vi.hoisted(() => ({
    muted: new Map<string, boolean>(),
    gated: new Map<string, boolean>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackStrip: () => undefined,
    initializeTrackStripFromSnapshot: () => ({ acceptance: 'accepted', application: 'applied' }),
    rearmCommittedTrackInputMonitoring: vi.fn(),
    removeBusStrip: vi.fn(),
    removeTrackStrip: (trackId: string) => {
        engine.muted.delete(trackId);
        engine.gated.delete(trackId);
    },
    setTrackGain: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
    setTrackMute: (trackId: string, muted: boolean) => engine.muted.set(trackId, muted),
    setTrackOutput: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: (trackId: string, gated: boolean) => engine.gated.set(trackId, gated),
    stopTrackInputMonitoring: vi.fn(),
    applyRuntimeGraphDelta: () => ({ acceptance: 'accepted', application: 'applied' }),
    getRuntimeGraphRevision: () => 1,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    ensureBusStrip: vi.fn(),
    wireSidechainRoutes: vi.fn(),
}));

class SilentArrangementEventBus extends ArrangementEventBus {
    emit(): Promise<void> {
        return Promise.resolve();
    }
}

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function committedTracks(): readonly Track[] {
    return trackStore.value?.tracks ?? [];
}

/** What a plan computed from the committed tracks alone would leave on each strip. */
function freshPlan() {
    const tracks = committedTracks();
    const plan = planSolo({
        tracks,
        soloMode: 'sip',
        unityHeldTrackIds: new Set(),
        liveStripTrackIds: new Set(tracks.map((track) => track.id)),
    });
    const strips: Record<string, { muted: boolean; gated: boolean }> = {};
    for (const action of plan.actions) {
        if (action.type === 'setMute') {
            strips[action.trackId] = { muted: action.muted, gated: plan.soloGatedTrackIds.has(action.trackId) };
        }
    }
    return strips;
}

function heardStrips() {
    return Object.fromEntries(
        committedTracks().map((track) => [
            track.id,
            { muted: engine.muted.get(track.id), gated: engine.gated.get(track.id) },
        ])
    );
}

const OPEN = { muted: false, gated: false };
const SILENCED = { muted: true, gated: true };

function track(overrides: Partial<Track> & { id: string }): Track {
    const alternativeId = `alt-${overrides.id}`;
    return TrackDummy.create({
        ...overrides,
        activeAlternativeId: alternativeId,
        alternatives: [{ id: alternativeId, name: 'Alternative 1', clips: [] }],
    });
}

async function removeThroughAction(trackId: string): Promise<void> {
    await executeAppAction({ type: 'removeTrack', payload: { trackId } }, { source: 'manual' });
}

describe('removing a track while a solo is engaged', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        setArrangementEventBus(new SilentArrangementEventBus());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('remove under solo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        soloModeStore.set({ soloMode: 'sip' });
        engine.muted.clear();
        engine.gated.clear();
        trackStore.set({
            tracks: [
                track({ id: 'a', kind: 'audio', soloed: true, outputId: 'bus-b' }),
                track({ id: 'bus-b', kind: 'bus', outputId: 'bus-c' }),
                track({ id: 'bus-c', kind: 'bus' }),
                track({ id: 'other', kind: 'audio' }),
            ],
            selectedTrackId: 'a',
            ghostClips: [],
        });
        applySoloLogic({ resetSavedGains: true });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('keeps every strip on the plan when a bus on the soloed path goes and comes back', async () => {
        await removeThroughAction('bus-b');

        expect(heardStrips()).toEqual(freshPlan());

        await undo();

        expect(heardStrips()).toEqual({ a: OPEN, 'bus-b': OPEN, 'bus-c': OPEN, other: SILENCED });
    });

    it('opens the other strips when the only soloed track goes, and silences them again on undo', async () => {
        await removeThroughAction('a');

        expect(heardStrips()).toEqual({ 'bus-b': OPEN, 'bus-c': OPEN, other: OPEN });

        await undo();

        expect(heardStrips()).toEqual({ a: OPEN, 'bus-b': OPEN, 'bus-c': OPEN, other: SILENCED });
    });

    it('silences the other strips again when the restore commit outcome was ambiguous', async () => {
        const removal = { type: 'removeTrack' as const, payload: { trackId: 'a' } };
        const inverse = handleRemoveTrack.describe(removal).inverseAction;
        if (inverse?.type !== 'restoreTrack') {
            throw new Error('Expected removeTrack to describe a restoreTrack inverse');
        }
        await removeThroughAction('a');

        const restore = await handleRestoreTrack.execute(inverse);
        await restore?.afterAmbiguousCommit?.();

        expect(heardStrips()).toEqual({ a: OPEN, 'bus-b': OPEN, 'bus-c': OPEN, other: SILENCED });
    });
});
