/**
 * Every app action reads these ports through the dispatch kernel and the
 * document persistence queue, and a page that drives edits without booting the
 * app fills them through this one registrar. Each port keeps its fill in module
 * state, so the unfilled and registered checks read separate fresh module
 * graphs, loaded during collection rather than inside a hook's budget.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionHistoryFills = vi.hoisted(() => [] as unknown[]);

type ActionHistoryMetadataSetter = typeof import('#/modules/Command/useCases').setActionHistoryMetadataPort;

function recordActionHistoryFill(forward: ActionHistoryMetadataSetter): ActionHistoryMetadataSetter {
    return (port) => {
        actionHistoryFills.push(port);
        forward(port);
    };
}

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...original,
        setActionHistoryMetadataPort: recordActionHistoryFill(original.setActionHistoryMetadataPort),
    };
});

async function loadModules() {
    const [registrar, command, crdtDocument, inspection] = await Promise.all([
        import('../registerCommandPorts'),
        import('#/modules/Command/useCases'),
        import('#/modules/CrdtDocument/useCases'),
        import('../captureCommandBatchPreflightState'),
    ]);
    return { registrar, command, crdtDocument, inspection };
}

type Modules = Awaited<ReturnType<typeof loadModules>>;

const PORT_READS: readonly { port: string; read: (modules: Modules) => unknown }[] = [
    {
        port: 'sessionUndoWitnessStampPort',
        read: ({ crdtDocument }) => crdtDocument.sessionUndoWitnessStampPort.stamp(),
    },
    { port: 'productionBriefAdmissionPort', read: ({ command }) => command.productionBriefAdmissionPort.capture([]) },
    {
        port: 'productionBriefAdmissionPort',
        read: ({ command }) => command.productionBriefAdmissionPort.subscribe(() => undefined)(),
    },
    { port: 'commandProjectRevisionPort', read: ({ command }) => command.commandProjectRevisionPort.capture() },
    {
        port: 'commandProjectRevisionPort',
        read: ({ command }) => command.commandProjectRevisionPort.matchesLiveIgnoringSaveWrites('revision'),
    },
    {
        port: 'agentProjectInspectionPort',
        read: ({ crdtDocument }) => crdtDocument.agentProjectInspectionPort.inspector(),
    },
    { port: 'commandDeviceVersionsPort', read: ({ command }) => command.commandDeviceVersionsPort.assertRegistered() },
    { port: 'commandTrackDefaultsPort', read: ({ command }) => command.commandTrackDefaultsPort.reserveTrackColor() },
];

// The first load transforms whole module barrels, which can outlast the default
// hook timeout on a loaded runner. Loading both graphs during collection keeps
// that cost out of any hook budget while giving each state its own fresh modules.
vi.resetModules();
const unfilledModules = await loadModules();
vi.resetModules();
// resetModules keeps a mock factory's cached module, so re-register it to give
// the registered graph its own fresh Command ports.
vi.doMock('#/modules/Command/useCases', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...original,
        setActionHistoryMetadataPort: recordActionHistoryFill(original.setActionHistoryMetadataPort),
    };
});
const filledModules = await loadModules();

describe('registerCommandPorts', () => {
    describe('before registration', () => {
        it.each(PORT_READS)('leaves $port refusing a read until it runs', ({ port, read }) => {
            expect(() => read(unfilledModules)).toThrow(port);
        });
    });

    describe('after registration', () => {
        beforeEach(() => {
            actionHistoryFills.length = 0;
            filledModules.registrar.registerCommandPorts();
        });

        it.each(PORT_READS)('fills $port', ({ read }) => {
            expect(() => read(filledModules)).not.toThrow();
        });

        it('answers project inspection with the production capture', () => {
            expect(filledModules.crdtDocument.agentProjectInspectionPort.inspector()).toBe(
                filledModules.inspection.captureAgentProjectInspectionState
            );
        });

        it('records action history into the document history', () => {
            expect(actionHistoryFills).toEqual([
                {
                    record: filledModules.crdtDocument.recordActionHistoryEntry,
                    recordBatch: filledModules.crdtDocument.recordActionHistoryEntries,
                    markReverted: filledModules.crdtDocument.markActionHistoryEntryReverted,
                    clear: filledModules.crdtDocument.clearActionHistory,
                },
            ]);
        });

        it('stays filled when it runs twice', () => {
            filledModules.registrar.registerCommandPorts();

            for (const { read } of PORT_READS) {
                expect(() => read(filledModules)).not.toThrow();
            }
        });
    });
});
