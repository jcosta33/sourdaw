/**
 * Every app action reads these ports through the dispatch kernel and the
 * document persistence queue, and a page that drives edits without booting the
 * app fills them through this one registrar. Every case loads a fresh module
 * graph because each port keeps its fill in module state.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionHistoryFills = vi.hoisted(() => [] as unknown[]);

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...original,
        setActionHistoryMetadataPort: (port: Parameters<typeof original.setActionHistoryMetadataPort>[0]) => {
            actionHistoryFills.push(port);
            original.setActionHistoryMetadataPort(port);
        },
    };
});

async function loadFreshModules() {
    vi.resetModules();
    const [registrar, command, crdtDocument, inspection] = await Promise.all([
        import('../registerCommandPorts'),
        import('#/modules/Command/useCases'),
        import('#/modules/CrdtDocument/useCases'),
        import('../captureCommandBatchPreflightState'),
    ]);
    return { registrar, command, crdtDocument, inspection };
}

type Modules = Awaited<ReturnType<typeof loadFreshModules>>;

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

describe('registerCommandPorts', () => {
    let modules: Modules;

    beforeEach(async () => {
        actionHistoryFills.length = 0;
        modules = await loadFreshModules();
    });

    it.each(PORT_READS)('leaves $port refusing a read until it runs', ({ port, read }) => {
        expect(() => read(modules)).toThrow(port);
    });

    it.each(PORT_READS)('fills $port', ({ read }) => {
        modules.registrar.registerCommandPorts();

        expect(() => read(modules)).not.toThrow();
    });

    it('answers project inspection with the production capture', () => {
        modules.registrar.registerCommandPorts();

        expect(modules.crdtDocument.agentProjectInspectionPort.inspector()).toBe(
            modules.inspection.captureAgentProjectInspectionState
        );
    });

    it('records action history into the document history', () => {
        modules.registrar.registerCommandPorts();

        expect(actionHistoryFills).toEqual([
            {
                record: modules.crdtDocument.recordActionHistoryEntry,
                recordBatch: modules.crdtDocument.recordActionHistoryEntries,
                markReverted: modules.crdtDocument.markActionHistoryEntryReverted,
                clear: modules.crdtDocument.clearActionHistory,
            },
        ]);
    });

    it('stays filled when it runs twice', () => {
        modules.registrar.registerCommandPorts();
        modules.registrar.registerCommandPorts();

        for (const { read } of PORT_READS) {
            expect(() => read(modules)).not.toThrow();
        }
    });
});
