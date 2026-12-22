/**
 * Changing an output while a solo is engaged moves the path the soloed strip is
 * heard through, so the live gates and mutes have to follow it at once. The
 * action, its undo and the solo planner are real; only engine writes are doubled.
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
import { soloModeStore } from '../../../stores/soloModeStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { applySoloLogic } from '../applySoloLogic';
import { setTrackOutput } from '../setTrackOutput';

const engine = vi.hoisted(() => ({
    muted: new Map<string, boolean>(),
    gated: new Map<string, boolean>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackMute: (trackId: string, muted: boolean) => engine.muted.set(trackId, muted),
    setTrackSoloGate: (trackId: string, gated: boolean) => engine.gated.set(trackId, gated),
    setTrackOutput: vi.fn(),
    applyRuntimeGraphDelta: () => ({ acceptance: 'accepted', application: 'applied' }),
    getRuntimeGraphRevision: () => 1,
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function heard(trackId: string) {
    return { muted: engine.muted.get(trackId), gated: engine.gated.get(trackId) };
}

const OPEN = { muted: false, gated: false };
const SILENCED = { muted: true, gated: true };

describe('rerouting while a solo is engaged', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('reroute under solo');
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
                TrackDummy.create({ id: 'lead', kind: 'audio', soloed: true, outputId: 'bus-a' }),
                TrackDummy.create({ id: 'bus-a', kind: 'bus' }),
                TrackDummy.create({ id: 'bus-b', kind: 'bus' }),
            ],
            selectedTrackId: 'lead',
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

    it('opens the new destination and gates the old one, and undo reverses both', async () => {
        await executeAppAction(
            { type: 'setTrackOutput', payload: { trackId: 'lead', outputId: 'bus-b' } },
            { source: 'manual' }
        );

        expect(heard('bus-b')).toEqual(OPEN);
        expect(heard('bus-a')).toEqual(SILENCED);

        await undo();

        expect(heard('bus-a')).toEqual(OPEN);
        expect(heard('bus-b')).toEqual(SILENCED);
    });

    it('follows the committed route when the commit outcome was ambiguous', () => {
        const effect = setTrackOutput('lead', 'bus-b', { deferRuntimeEffect: true });

        effect?.afterAmbiguousCommit();

        expect(heard('bus-b')).toEqual(OPEN);
        expect(heard('bus-a')).toEqual(SILENCED);
    });
});
