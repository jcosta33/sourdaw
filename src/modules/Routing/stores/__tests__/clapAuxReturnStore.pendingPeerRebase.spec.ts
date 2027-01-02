import { change, clone, from, getHeads, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import { clapAuxReturnStore } from '../clapAuxReturnStore';

type RootDocument = Record<string, unknown> & { clapAuxReturn?: unknown };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

type ClapRoute = Extract<ClapAuxReturn, { portId: number }>;

const route: ClapRoute = {
    sourceTrackId: 'keys',
    deviceId: 'instrument',
    busId: 'return',
    pluginId: 'clap-harness',
    direction: 'output',
    portId: 12,
};

const second: ClapRoute = { ...route, busId: 'return-b', portId: 81 };

function createDocumentPort(initial: RootDocument) {
    let doc: Doc<RootDocument> = from<RootDocument>(initial);
    const port: TestPort = {
        getDoc: () => doc,
        getDocHeads: () => getHeads(doc),
        getSemanticMessage: () => undefined,
        hasDoc: (docId: string) => docId === 'root',
        mutateDoc: ({ changeFn }) => {
            doc = change(doc, (draft) => changeFn(draft));
        },
    };
    return {
        port,
        document: () => doc,
        applyPeerChange: (changeFn: (draft: RootDocument) => void): void => {
            const peer = change(clone(doc), (draft) => changeFn(draft));
            doc = merge(clone(doc), peer);
        },
        readRoutes: (): Record<string, ClapAuxReturn> =>
            structuredClone((doc.clapAuxReturn as { routesByBusId: Record<string, ClapAuxReturn> }).routesByBusId),
    };
}

beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    configureAutomergeStoragePort(null);
});

afterEach(() => {
    vi.unstubAllGlobals();
    flushAutomergeStorageWrites();
    resetAutomergeStorageProjections('root');
    configureAutomergeStoragePort(null);
});

describe('clapAuxReturnStore pending rebase over a peer change', () => {
    it('keeps a pending edit to one bus route when a peer edits another bus route', () => {
        const document = createDocumentPort({
            clapAuxReturn: { routesByBusId: { return: route, 'return-b': second } },
        });
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        clapAuxReturnStore.hydrate();

        const state = clapAuxReturnStore.value;
        if (!state) {
            throw new Error('Expected the CLAP auxiliary return store to hold a value');
        }
        const localSecond = state.routesByBusId['return-b'];
        if (!localSecond || !('portId' in localSecond)) {
            throw new Error('Expected the second route');
        }
        clapAuxReturnStore.set({
            ...state,
            routesByBusId: { ...state.routesByBusId, 'return-b': { ...localSecond, portId: 82 } },
        });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        document.applyPeerChange((draft) => {
            const slot = draft.clapAuxReturn as { routesByBusId: Record<string, ClapRoute> };
            const peerFirst = slot.routesByBusId.return;
            if (!peerFirst) {
                throw new Error('Expected the first route');
            }
            slot.routesByBusId.return = { ...peerFirst, portId: 13 };
        });
        clapAuxReturnStore.hydrate({ keepLocalRuntimeState: true });

        expect(clapAuxReturnStore.value?.routesByBusId.return).toEqual({ ...route, portId: 13 });
        expect(clapAuxReturnStore.value?.routesByBusId['return-b']).toEqual({ ...second, portId: 82 });

        flushAutomergeStorageWrites();
        expect(document.readRoutes().return).toEqual({ ...route, portId: 13 });
        expect(document.readRoutes()['return-b']).toEqual({ ...second, portId: 82 });
    });

    it('keeps the document route when a peer changed the same bus route field', () => {
        const document = createDocumentPort({ clapAuxReturn: { routesByBusId: { return: route } } });
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        clapAuxReturnStore.hydrate();

        const state = clapAuxReturnStore.value;
        if (!state) {
            throw new Error('Expected the CLAP auxiliary return store to hold a value');
        }
        const localFirst = state.routesByBusId.return;
        if (!localFirst || !('portId' in localFirst)) {
            throw new Error('Expected the first route');
        }
        clapAuxReturnStore.set({
            ...state,
            routesByBusId: { ...state.routesByBusId, return: { ...localFirst, portId: 9 } },
        });

        document.applyPeerChange((draft) => {
            const slot = draft.clapAuxReturn as { routesByBusId: Record<string, ClapRoute> };
            const peerFirst = slot.routesByBusId.return;
            if (!peerFirst) {
                throw new Error('Expected the first route');
            }
            slot.routesByBusId.return = { ...peerFirst, portId: 7 };
        });
        clapAuxReturnStore.hydrate({ keepLocalRuntimeState: true });

        expect(clapAuxReturnStore.value?.routesByBusId.return).toEqual({ ...route, portId: 7 });

        flushAutomergeStorageWrites();
        expect(document.readRoutes().return).toEqual({ ...route, portId: 7 });
        expect(clapAuxReturnStore.value?.routesByBusId.return).toEqual({ ...route, portId: 7 });
    });

    it('keeps the peer CLAP route intact without mixing keys when a local pending write switches to VST3', () => {
        const document = createDocumentPort({ clapAuxReturn: { routesByBusId: { return: route } } });
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        clapAuxReturnStore.hydrate();

        const vst3Pending: ClapAuxReturn = {
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            busId: 'return',
            pluginId: 'vst3-harness',
            direction: 'output',
            portName: 'Mono Return',
        };
        clapAuxReturnStore.set({ routesByBusId: { return: vst3Pending } });

        const peerClap: ClapRoute = { ...route, portId: 19 };
        document.applyPeerChange((draft) => {
            const slot = draft.clapAuxReturn as { routesByBusId: Record<string, ClapAuxReturn> };
            slot.routesByBusId.return = peerClap;
        });
        clapAuxReturnStore.hydrate({ keepLocalRuntimeState: true });

        expect(clapAuxReturnStore.value?.routesByBusId.return).toEqual(peerClap);
        expect(clapAuxReturnStore.value?.routesByBusId.return).not.toHaveProperty('portName');

        flushAutomergeStorageWrites();
        expect(document.readRoutes().return).toEqual(peerClap);
    });

    it('deletes a route from a legacy slot while keeping a peer-added route', () => {
        const document = createDocumentPort({ clapAuxReturn: { route } });
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        clapAuxReturnStore.hydrate();

        expect(clapAuxReturnStore.value?.routesByBusId.return).toEqual(route);
        clapAuxReturnStore.set({ routesByBusId: {} });

        document.applyPeerChange((draft) => {
            draft.clapAuxReturn = { routesByBusId: { return: route, 'return-b': second } };
        });
        clapAuxReturnStore.hydrate({ keepLocalRuntimeState: true });

        expect(clapAuxReturnStore.value?.routesByBusId).toEqual({ 'return-b': second });

        flushAutomergeStorageWrites();
        expect(document.readRoutes()).toEqual({ 'return-b': second });
    });
});
