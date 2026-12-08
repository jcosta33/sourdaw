import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { getClapAuxReturn } from '../clapAuxReturn/getClapAuxReturn';
import { resetClapAuxReturnWitnesses } from '../clapAuxReturn/resetClapAuxReturnWitnesses';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';

const route = {
    sourceTrackId: 'keys',
    deviceId: 'instrument',
    busId: 'return',
    pluginId: 'clap-harness',
    direction: 'output',
    portId: 12,
} as const;

describe('CLAP auxiliary return history', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('CLAP auxiliary return history');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        resetActionReplayAuthority();
        transportStore.set(defaultTransportState);
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true }),
                    devices: [
                        {
                            id: 'instrument',
                            name: 'Harness',
                            type: 'external-plugin',
                            bypassed: false,
                            parameterValues: {},
                            externalPluginId: 'clap-harness',
                            externalInstanceId: 'loaded-a',
                        },
                    ],
                },
                createTrack({ id: 'return', name: 'Return', kind: 'bus' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        resetClapAuxReturnWitnesses();
        clearHandlerRegistry();
        transportStore.set(defaultTransportState);
        recordingStartStore.set(false);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('commits only the stable edge to the document and replays its exact inverse', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        expect(getClapAuxReturn()).toEqual(route);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });

        await undo();
        expect(getClapAuxReturn()).toBeNull();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route: null });

        await redo();
        expect(getClapAuxReturn()).toEqual(route);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
    });

    async function hydrateSavedReturn(corruption?: 'inverseAction' | 'redoAction'): Promise<void> {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const saved = await vi.waitFor(() => {
            const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
            expect(raw).toContain('setClapAuxReturn');
            return raw;
        });
        const mirror = JSON.parse(saved ?? '{}');
        expect(mirror.past).toHaveLength(1);
        expect(mirror.past[0]).toMatchObject({
            action: { type: 'setClapAuxReturn', payload: { route, expectedRoute: null } },
            inverseAction: { type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } },
            redoAction: { type: 'setClapAuxReturn', payload: { route, expectedRoute: null } },
        });
        if (corruption) {
            mirror.past[0][corruption].payload.route = { ...route, portId: 13 };
        }

        clearUndoHistory();
        clearHandlerRegistry();
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(mirror));
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    }

    it('admits and replays a matching saved inverse and redo', async () => {
        await hydrateSavedReturn();

        await undo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route: null });
        await redo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
    });

    it.each(['inverseAction', 'redoAction'] as const)(
        'refuses a saved entry with a different %s',
        async (corruption) => {
            await hydrateSavedReturn(corruption);

            await undo();
            expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
            expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
        }
    );

    it.each(['rolling playback', 'a pending or closing recording'])(
        'leaves the edge absent during %s',
        async (state) => {
            transportStore.set({ ...defaultTransportState, isPlaying: state === 'rolling playback' });
            recordingStartStore.set(state === 'a pending or closing recording');
            await expect(
                executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } })
            ).rejects.toThrow();
            expect(getClapAuxReturn()).toBeNull();
            expect(getCrdtDoc('root')?.clapAuxReturn).toBeUndefined();
        }
    );
});
