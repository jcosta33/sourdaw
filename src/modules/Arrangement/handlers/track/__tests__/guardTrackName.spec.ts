import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { createTrack } from '../../../useCases/createTrack';

import { captureTrackNameGuard } from '../guardTrackName';

const TRACK_ID = 'track-a';

describe('captureTrackNameGuard project-transition authority', () => {
    let transition: ReturnType<typeof runProjectLoadTransaction> | null = null;

    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        resetCrdtProjectAuthority('guard track name');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        const track = createTrack({ id: TRACK_ID, name: 'Lead', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        transition?.abandon();
        transition = null;
        trackStore.set(defaultTrackState);
        removeCrdtDoc('root');
    });

    it('accepts an unchanged idle document and is revoked when a project load prepares', async () => {
        const guard = captureTrackNameGuard(TRACK_ID);
        const document = getCrdtDoc<Readonly<Record<string, unknown>>>('root');
        if (!guard || !document) {
            throw new Error('Expected a guarded track and live document');
        }
        expect(guard.beforeMutation?.(document)).toBeNull();
        expect(guard.beforeCommit()).toBeNull();

        transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);

        expect(guard.beforeMutation?.(document)).toBe('Track name changed before publication');
        expect(guard.beforeCommit()).toBe('Track name changed before publication');
        expect(captureTrackNameGuard(TRACK_ID)).toBeNull();
    });
});
