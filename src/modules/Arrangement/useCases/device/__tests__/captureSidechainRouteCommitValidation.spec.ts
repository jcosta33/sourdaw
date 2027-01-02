import { change, clone } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { captureSidechainRouteCommitValidation } from '../captureSidechainRouteCommitValidation';

const ROUTE = {
    id: 'stock-route',
    sourceTrackId: 'source',
    targetTrackId: 'target',
    targetDeviceId: 'compressor',
    targetParameterId: 'threshold',
    gain: 0.57,
    tap: 'pre-fader' as const,
};

type RawDevice = Pick<Track['devices'][number], 'id' | 'name' | 'type'> &
    Partial<Omit<Track['devices'][number], 'id' | 'name' | 'type'>>;

type Root = {
    tracks: { tracks: Array<Omit<Track, 'devices'> & { devices: RawDevice[] }> };
    sidechainRoutes: { routes: (typeof ROUTE)[] };
};

function device() {
    return {
        id: ROUTE.targetDeviceId,
        type: 'builtin-sidechain-compressor',
        name: 'Stock compressor',
        bypassed: false,
        parameterValues: {},
    };
}

function root() {
    const document = getCrdtDoc<Root>('root');
    if (!document) {
        throw new Error('Expected the route owner document');
    }
    return document;
}

function target(document: Root) {
    const track = document.tracks.tracks.find((track) => track.id === ROUTE.targetTrackId);
    if (!track) {
        throw new Error('Expected the stock target');
    }
    return track;
}

function candidate(edit: (draft: Root) => void) {
    return change(clone(root()), edit);
}

describe('stock sidechain target commit validation', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('stock sidechain target validation');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        mutateCrdtDoc<Root>({
            id: 'root',
            changeFn: (draft) => {
                draft.tracks = {
                    tracks: [
                        TrackDummy.create({ id: ROUTE.sourceTrackId }),
                        TrackDummy.create({ id: ROUTE.targetTrackId, devices: [device()] }),
                    ],
                };
                draft.sidechainRoutes = { routes: [] };
            },
        });
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        removeCrdtDoc('stock-routing-child');
    });

    it('refuses a same-id target recreated as a different Automerge object', () => {
        const guard = captureSidechainRouteCommitValidation(ROUTE, undefined);
        const replacement = candidate((draft) => {
            target(draft).devices.splice(0, 1, device());
        });

        expect(guard).toBeDefined();
        expect(guard?.beforeMutation?.(root())).toBeNull();
        expect(guard?.beforeMutation?.(replacement)).toBe('The stock sidechain target changed before commit');
    });

    it('accepts unrelated target writes but refuses an in-place capability replacement', () => {
        const guard = captureSidechainRouteCommitValidation(ROUTE, undefined);
        const compatible = candidate((draft) => {
            target(draft).gain = 0.29;
        });
        const retyped = candidate((draft) => {
            target(draft).devices[0]!.type = 'builtin-eq';
        });

        expect(guard?.beforeMutation?.(compatible)).toBeNull();
        expect(guard?.beforeMutation?.(retyped)).toBe('The stock sidechain target changed before commit');
    });

    it('requires a lone Add to leave its exact route and live endpoints in the candidate', () => {
        const guard = captureSidechainRouteCommitValidation(ROUTE, undefined);
        const connected = candidate((draft) => {
            draft.sidechainRoutes.routes.push(ROUTE);
        });
        const missingSource = change(clone(connected), (draft) => {
            draft.tracks.tracks.splice(0, 1);
        });

        expect(guard?.validateDocument(root())).toBe('The stock sidechain route was not written');
        expect(guard?.validateDocument(connected)).toBeNull();
        expect(guard?.validateDocument(missingSource)).toBe('The stock sidechain target changed before commit');
    });

    it('permits a later explicit Clear without permitting an omitted lone Add', () => {
        const { id, ...route } = ROUTE;
        const actions: AppAction[] = [
            { type: 'addSidechainRoute', payload: { ...route, routeId: id } },
            { type: 'removeSidechainRoute', payload: { ...route, routeId: id } },
        ];
        const guard = captureSidechainRouteCommitValidation(ROUTE, { actions, actionIndex: 0 });

        expect(guard?.beforeCommit()).toBeNull();
        expect(guard?.validateDocument(root())).toBeNull();
        expect(captureSidechainRouteCommitValidation(ROUTE, undefined)?.validateDocument(root())).not.toBeNull();
    });

    it('validates a batch-created target in the candidate when no committed target existed', () => {
        mutateCrdtDoc<Root>({
            id: 'root',
            changeFn: (draft) => {
                target(draft).devices.splice(0, 1);
            },
        });
        const guard = captureSidechainRouteCommitValidation(ROUTE, undefined);
        const connected = candidate((draft) => {
            target(draft).devices.push(device());
            draft.sidechainRoutes.routes.push(ROUTE);
        });

        expect(guard?.beforeCommit()).toBeNull();
        expect(guard?.validateDocument(connected)).toBeNull();
        expect(guard?.validateDocument(root())).not.toBeNull();
    });

    it('keeps isolated preview and direct handlers without a raw root on their established paths', () => {
        expect(
            captureSidechainRouteCommitValidation(ROUTE, {
                actions: [],
                actionIndex: 0,
                executionMode: 'isolated-preview',
            })
        ).toBeUndefined();
        removeCrdtDoc('root');
        expect(captureSidechainRouteCommitValidation(ROUTE, undefined)).toBeUndefined();
    });

    it('admits a legacy stock target without optional parameter values', () => {
        mutateCrdtDoc<Root>({
            id: 'root',
            changeFn: (draft) => {
                delete target(draft).devices[0]!.parameterValues;
            },
        });
        const guard = captureSidechainRouteCommitValidation(ROUTE, undefined);
        const connected = candidate((draft) => {
            draft.sidechainRoutes.routes.push(ROUTE);
        });

        expect(guard).toBeDefined();
        expect(guard?.beforeCommit()).toBeNull();
        expect(guard?.validateDocument(connected)).toBeNull();
        expect(target(root()).devices[0]).not.toHaveProperty('parameterValues');
    });

    it('refuses duplicate target owners while accepting unrelated child-document membership', () => {
        const guard = captureSidechainRouteCommitValidation(ROUTE, undefined);
        const duplicated = candidate((draft) => {
            target(draft).devices.push(device());
            draft.sidechainRoutes.routes.push(ROUTE);
        });

        expect(guard?.validateDocument(duplicated)).toBe('The stock sidechain target changed before commit');
        createCrdtDoc('stock-routing-child');
        expect(guard?.beforeCommit()).toBeNull();
        removeCrdtDoc('stock-routing-child');
        expect(guard?.beforeCommit()).toBeNull();
    });
});
