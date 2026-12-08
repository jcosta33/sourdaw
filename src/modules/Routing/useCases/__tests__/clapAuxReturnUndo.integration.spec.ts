import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, resetActionReplayAuthority, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { getClapAuxReturn } from '../clapAuxReturn/getClapAuxReturn';
import { resetClapAuxReturnWitnesses } from '../clapAuxReturn/resetClapAuxReturnWitnesses';
import { getRoutingHandlers } from '../getRoutingHandlers';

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
        registerHandlerMap(getRoutingHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        transportStore.set({ ...defaultTransportState });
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
        resetClapAuxReturnWitnesses();
        clearHandlerRegistry();
        transportStore.set({ ...defaultTransportState });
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

    it('leaves the edge absent when transport is rolling', async () => {
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        await expect(
            executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } })
        ).rejects.toThrow();
        expect(getClapAuxReturn()).toBeNull();
        expect(getCrdtDoc('root')?.clapAuxReturn).toBeUndefined();
    });
});
