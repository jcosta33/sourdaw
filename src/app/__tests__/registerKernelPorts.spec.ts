/**
 * The kernel ports answer exactly what the core domain answers, and no port
 * answers anything before the composition root registers it.
 *
 * Every case loads a fresh module graph, because each port holds its
 * registration in module state for the life of the realm.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

async function loadFreshModules() {
    vi.resetModules();
    const [arrangement, automationStores, command, crdtDocument, transport, transportStores, app, storage] =
        await Promise.all([
            import('#/modules/Arrangement/useCases'),
            import('#/modules/Automation/stores'),
            import('#/modules/Command/useCases'),
            import('#/modules/CrdtDocument/useCases'),
            import('#/modules/Transport/useCases'),
            import('#/modules/Transport/stores'),
            import('../registerKernelPorts'),
            import('#/infra/store/storage/createAutomergeStorage'),
        ]);
    return { arrangement, automationStores, command, crdtDocument, transport, transportStores, app, storage };
}

type FreshModules = Awaited<ReturnType<typeof loadFreshModules>>;

let modules: FreshModules;

// The first load transforms many whole module barrels, which can outlast the
// default hook timeout on a cold cache; each later fresh load reuses that work.
const WARM_UP_TIMEOUT_MS = 60_000;

beforeAll(async () => {
    await loadFreshModules();
}, WARM_UP_TIMEOUT_MS);

beforeEach(async () => {
    modules = await loadFreshModules();
});

describe('registerKernelPorts before registration', () => {
    it('refuses every port read and names the function that registers it', async () => {
        const { command, crdtDocument } = modules;
        const reads: [string, () => unknown][] = [
            ['admissionCaller', () => command.legacyInverseReplayAdmission.read('admissionCaller')],
            ['macroCaller', () => command.macroCoreReads.read('macroCaller')],
            ['switchCaller', () => crdtDocument.branchSwitchTransport.read('switchCaller')],
            ['settlementCaller', () => command.undoRecordingSettlementPort.read('settlementCaller')],
        ];

        for (const [caller, read] of reads) {
            expect(read).toThrow(new RegExp(`^${caller}: .*registerKernelPorts\\(\\) from #/app/registerKernelPorts`));
        }
        await expect(command.undoRecordingSettlementPort.waitUntilSettled()).rejects.toThrow(
            /undoRecordingSettlementPort\.waitUntilSettled: .*registerKernelPorts\(\) from #\/app\/registerKernelPorts/
        );
    });
});

describe('registerKernelPorts after registration', () => {
    beforeEach(() => {
        modules.app.registerKernelPorts();
    });

    it("admits recorded inverses through Arrangement's own legacy trim rule", () => {
        const { arrangement, command } = modules;

        expect(command.legacyInverseReplayAdmission.read('spec').getLegacyTrimInverseReplayFailure).toBe(
            arrangement.getLegacyTrimInverseReplayFailure
        );
    });

    it("reads tempo through Transport's own tempo reads", () => {
        const { command, transportStores } = modules;
        const reads = command.macroCoreReads.read('spec');

        expect(reads.readTempoAtBeat).toBe(transportStores.readTempoAtBeat);
        expect(reads.readTempoMapEditTargets).toBe(transportStores.readTempoMapEditTargets);
    });

    it("reads the automation lanes Automation's store holds now", () => {
        const { automationStores, command } = modules;
        const reads = command.macroCoreReads.read('spec');
        const lane = {
            id: 'lane-1',
            trackId: 'track-1',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };

        automationStores.automationStore.set({ lanes: [lane] });
        expect(reads.readAutomationLanes()).toEqual([lane]);
        automationStores.automationStore.set(null);
        expect(reads.readAutomationLanes()).toBeUndefined();
    });

    it("stops and checks the transport through Transport's own controls", () => {
        const { crdtDocument, transport } = modules;
        const switchTransport = crdtDocument.branchSwitchTransport.read('spec');

        expect(switchTransport.isIdle).toBe(transport.isTransportIdle);
        expect(switchTransport.stop).toBe(transport.stopPlayback);
        expect(switchTransport.hasActiveRecording).toBe(transport.hasActiveRecording);
        expect(switchTransport.stopRecording).toBe(transport.stopActiveRecording);
        expect(typeof switchTransport.reconcileAfterBranchSwitch).toBe('function');
    });

    it("waits for recording settlement through Transport's waitUntilRecordingClosed", () => {
        const { command, transport } = modules;
        expect(command.undoRecordingSettlementPort.read('spec')).toBe(transport.waitUntilRecordingClosed);
    });

    it('binds the real command mutation authority before owned publications and rejects a foreign listener', () => {
        const { command, crdtDocument, storage } = modules;
        crdtDocument.createCrdtDoc('root');
        crdtDocument.registerCrdtStorageRuntime();
        storage.flushAutomergeStorageWrites();
        command.commandProjectRevisionPort.setProvider(crdtDocument.captureProjectRevision);
        const results: boolean[] = [];
        const unsubscribe = crdtDocument.subscribeToCrdtChanges(() => {
            unsubscribe();
            crdtDocument.mutateCrdtDoc<Record<string, unknown>>({
                id: 'root',
                changeFn: (draft) => {
                    draft.peer = true;
                },
            });
        });
        const transaction = storage.runWithAutomergeStorageTransaction(undefined, (scope) =>
            scope(() => {
                const isAuthorized = command.commandProjectRevisionPort.captureMutationAuthorization();
                results.push(isAuthorized());
                crdtDocument.mutateCrdtDoc<Record<string, unknown>>({
                    id: 'root',
                    changeFn: (draft) => {
                        draft.owned = true;
                    },
                });
                results.push(isAuthorized());
            })
        );
        transaction.commit();
        unsubscribe();
        expect(transaction.status).toBe('returned');
        expect(results).toEqual([true, false]);
        expect(crdtDocument.getCrdtDoc('root')).toMatchObject({ owned: true, peer: true });
    });

    it('keeps the bound owner authorized across its root and child publications', () => {
        const { command, crdtDocument, storage } = modules;
        crdtDocument.createCrdtDoc('root');
        crdtDocument.registerCrdtStorageRuntime();
        storage.flushAutomergeStorageWrites();
        command.commandProjectRevisionPort.setProvider(crdtDocument.captureProjectRevision);
        const results: boolean[] = [];
        const transaction = storage.runWithAutomergeStorageTransaction(undefined, (scope) =>
            scope(() => {
                const isAuthorized = command.commandProjectRevisionPort.captureMutationAuthorization();
                results.push(isAuthorized());
                crdtDocument.mutateCrdtDoc<Record<string, unknown>>({
                    id: 'root',
                    changeFn: (draft) => {
                        draft.owned = true;
                    },
                });
                crdtDocument.createCrdtDoc('owned-child');
                results.push(isAuthorized());
            })
        );
        transaction.commit();
        expect(transaction.status).toBe('returned');
        expect(results).toEqual([true, true]);
    });

    it.each(['root', 'child'] as const)(
        'rejects a foreign %s identity or content ABA even when visible content returns',
        (target) => {
            const { command, crdtDocument, storage } = modules;
            crdtDocument.createCrdtDoc('root');
            crdtDocument.createCrdtDoc('child');
            crdtDocument.registerCrdtStorageRuntime();
            storage.flushAutomergeStorageWrites();
            command.commandProjectRevisionPort.setProvider(crdtDocument.captureProjectRevision);
            const original = crdtDocument.getCrdtDoc<Record<string, unknown>>(target);
            if (!original) {
                throw new Error('Expected original document');
            }
            const transaction = storage.runWithAutomergeStorageTransaction(undefined, (scope) =>
                scope(() => {
                    const isAuthorized = command.commandProjectRevisionPort.captureMutationAuthorization();
                    expect(isAuthorized()).toBe(true);
                    storage.runOutsideAutomergeStoragePublisherScope(() => {
                        if (target === 'root') {
                            crdtDocument.mutateCrdtDoc<Record<string, unknown>>({
                                id: target,
                                changeFn: (draft) => {
                                    draft.peer = true;
                                },
                            });
                            crdtDocument.replaceCrdtDocInLineage({ id: target, doc: original });
                        } else {
                            crdtDocument.removeCrdtDoc(target);
                            crdtDocument.createCrdtDoc(target);
                        }
                    });
                    expect(crdtDocument.getCrdtDoc(target)).toEqual(original);
                    expect(isAuthorized()).toBe(false);
                })
            );
            transaction.commit();
            expect(transaction.status).toBe('returned');
        }
    );

    it('treats a repeated registration as a no-op', () => {
        const { app, command, crdtDocument } = modules;
        const admission = command.legacyInverseReplayAdmission.read('spec');
        const reads = command.macroCoreReads.read('spec');
        const switchTransport = crdtDocument.branchSwitchTransport.read('spec');

        expect(() => app.registerKernelPorts()).not.toThrow();

        expect(command.legacyInverseReplayAdmission.read('spec')).toBe(admission);
        expect(command.macroCoreReads.read('spec')).toBe(reads);
        expect(crdtDocument.branchSwitchTransport.read('spec')).toBe(switchTransport);
    });

    it('refuses a registration that differs from the registered one', () => {
        const { command, crdtDocument } = modules;
        const admission = command.legacyInverseReplayAdmission.read('spec');
        const reads = command.macroCoreReads.read('spec');
        const switchTransport = crdtDocument.branchSwitchTransport.read('spec');

        expect(() =>
            command.legacyInverseReplayAdmission.configure({ getLegacyTrimInverseReplayFailure: () => null })
        ).toThrow(/legacyInverseReplayAdmission\.configure: .*differs/);
        expect(() => command.macroCoreReads.configure({ ...reads, readAutomationLanes: () => [] })).toThrow(
            /macroCoreReads\.configure: .*differ/
        );
        expect(() => crdtDocument.branchSwitchTransport.configure({ ...switchTransport, isIdle: () => true })).toThrow(
            /branchSwitchTransport\.configure: .*differs/
        );
        expect(() =>
            crdtDocument.branchSwitchTransport.configure({ ...switchTransport, hasActiveRecording: () => true })
        ).toThrow(/branchSwitchTransport\.configure: .*differs/);
        expect(() =>
            crdtDocument.branchSwitchTransport.configure({
                ...switchTransport,
                stopRecording: () => Promise.resolve(),
            })
        ).toThrow(/branchSwitchTransport\.configure: .*differs/);
        expect(() =>
            crdtDocument.branchSwitchTransport.configure({
                ...switchTransport,
                reconcileAfterBranchSwitch: () => Promise.resolve(),
            })
        ).toThrow(/branchSwitchTransport\.configure: .*differs/);

        expect(command.legacyInverseReplayAdmission.read('spec')).toBe(admission);
        expect(command.macroCoreReads.read('spec')).toBe(reads);
        expect(crdtDocument.branchSwitchTransport.read('spec')).toBe(switchTransport);
    });
});
