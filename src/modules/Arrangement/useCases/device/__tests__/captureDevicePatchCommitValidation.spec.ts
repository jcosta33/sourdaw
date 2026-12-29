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
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { trackStore } from '../../../stores/trackStore';
import { createTrack } from '../../createTrack';
import { captureDevicePatchCommitValidation } from '../captureDevicePatchCommitValidation';

describe('device patch publication transition authority', () => {
    beforeEach(async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('device publication authority');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        trackStore.set({
            tracks: [createTrack({ id: 'owner', kind: 'midi', name: 'Owner', withoutDefaultDevice: true })],
            selectedTrackId: 'owner',
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each(['owner', 'missing-owner'])('captures an honest absent device identity on %s', (trackId) => {
        const proof = captureDevicePatchCommitValidation({ trackId, deviceId: 'not-installed', parameterIds: [] });
        expect(proof).not.toBeNull();
        expect(proof?.isCurrent()).toBe(true);
    });

    it('admits an unrelated omitted device chain but refuses a present malformed chain', () => {
        mutateCrdtDoc<{ tracks: { tracks: unknown[] } }>({
            id: 'root',
            changeFn: (root) => {
                root.tracks.tracks.push({ id: 'partial', clips: [] });
            },
        });
        const proof = captureDevicePatchCommitValidation({
            trackId: 'owner',
            deviceId: 'not-installed',
            parameterIds: [],
        });
        expect(proof?.isCurrent()).toBe(true);
        mutateCrdtDoc<{ tracks: { tracks: unknown[] } }>({
            id: 'root',
            changeFn: (root) => {
                root.tracks.tracks.push({ id: 'malformed', devices: null });
            },
        });
        expect(proof?.isCurrent()).toBe(false);
        expect(
            captureDevicePatchCommitValidation({ trackId: 'owner', deviceId: 'not-installed', parameterIds: [] })
        ).toBeNull();
    });

    it.each(['activate', 'fail'] as const)(
        'revokes captured source before the successor can %s, even with unchanged raw truth',
        async (outcome) => {
            const raw = getCrdtDoc('root');
            const proof = captureDevicePatchCommitValidation({
                trackId: 'owner',
                deviceId: 'not-installed',
                parameterIds: [],
            });
            expect(proof?.isCurrent()).toBe(true);
            const entered = Promise.withResolvers<void>();
            const shutdown = Promise.withResolvers<void>();
            setProjectIdentityTransitionDependencies({
                leaveCollaborationSession: () => {
                    entered.resolve();
                    return shutdown.promise;
                },
            });
            const successor = runProjectLoadTransaction();
            const preparing = successor.prepare();
            await entered.promise;
            expect(successor.activate()).toBe(false);
            expect(getCrdtDoc('root')).toBe(raw);
            expect(proof?.isCurrent()).toBe(false);
            expect(
                captureDevicePatchCommitValidation({ trackId: 'owner', deviceId: 'not-installed', parameterIds: [] })
            ).toBeNull();
            if (outcome === 'fail') {
                const failure = new Error('collaboration shutdown failed');
                const rejected = expect(preparing).rejects.toBe(failure);
                shutdown.reject(failure);
                await rejected;
                expect(successor.activate()).toBe(false);
                const fresh = captureDevicePatchCommitValidation({
                    trackId: 'owner',
                    deviceId: 'not-installed',
                    parameterIds: [],
                });
                expect(fresh?.isCurrent()).toBe(true);
            } else {
                shutdown.resolve();
                expect(await preparing).toBe(true);
                expect(successor.activate()).toBe(true);
            }
            expect(getCrdtDoc('root')).toBe(raw);
            expect(proof?.isCurrent()).toBe(false);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
            const returned = runProjectLoadTransaction();
            expect(await returned.prepare()).toBe(true);
            expect(returned.activate()).toBe(true);
            expect(getCrdtDoc('root')).toBe(raw);
            expect(proof?.isCurrent()).toBe(false);
            expect(
                captureDevicePatchCommitValidation({
                    trackId: 'owner',
                    deviceId: 'not-installed',
                    parameterIds: [],
                })?.isCurrent()
            ).toBe(true);
        }
    );

    it('keeps a field-scoped deviceState expectation current across sibling metadata changes', () => {
        const row = { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true };
        const owner = createTrack({ id: 'owner', kind: 'midi', name: 'Owner', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [
                {
                    ...owner,
                    devices: [
                        {
                            id: 'bacteria-1',
                            name: 'Bacteria',
                            type: 'bacteria',
                            bypassed: false,
                            parameterValues: { mix: 0.5 },
                            deviceState: {
                                version: 1,
                                data: {
                                    modAssignments: [row],
                                    snapshots: [{ id: 'A', name: 'A', paramValues: { mix: 0.2 } }],
                                },
                            },
                        },
                    ],
                },
            ],
            selectedTrackId: 'owner',
        });
        flushAutomergeStorageWrites();
        const proof = captureDevicePatchCommitValidation({
            trackId: 'owner',
            deviceId: 'bacteria-1',
            parameterIds: ['mix'],
            deviceStateDataKeys: ['modAssignments'],
        });
        expect(proof?.isCurrent()).toBe(true);

        type AuthorityRoot = {
            tracks: {
                tracks: {
                    devices?: {
                        deviceState?: { data?: Record<string, unknown> };
                    }[];
                }[];
            };
        };
        const updateDeviceState = (change: (data: Record<string, unknown>) => void): void => {
            mutateCrdtDoc<AuthorityRoot>({
                id: 'root',
                changeFn: (root) => {
                    const data = root.tracks.tracks[0]?.devices?.[0]?.deviceState?.data;
                    if (!data) {
                        throw new Error('Expected the Bacteria deviceState in the document');
                    }
                    change(data);
                },
            });
            trackStore.hydrate({ keepLocalRuntimeState: true });
        };

        updateDeviceState((data) => {
            data.snapshots = [{ id: 'A', name: 'A', paramValues: { mix: 0.9 } }];
        });
        expect(proof?.isCurrent()).toBe(true);

        updateDeviceState((data) => {
            data.modAssignments = [{ ...row, amount: 0.9 }];
        });
        expect(proof?.isCurrent()).toBe(false);
    });
});
