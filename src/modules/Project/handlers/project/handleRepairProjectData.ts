import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { projectCrdtToStores } from '#/modules/CrdtDocument/useCases';
import { isTransportIdle } from '#/modules/Transport/useCases';
import { createHandler } from '#/utils/createHandler';

/**
 * The user-facing repair route for a repair-required project (issue #3573).
 *
 * Re-projects the whole document from scratch: the re-inspection decides
 * whether the project is editable again, and the slots hydrate only once it
 * is. The repair deliberately changes no musical content, which is also why it
 * is not undoable: there is no earlier state to restore to, and clearing the
 * undo history for it would throw away the user's real history to no end.
 */
export const handleRepairProjectData = createHandler<'repairProjectData'>({
    execute: () => {
        const repairState = agentProjectRepairStateStore.value;
        if (!repairState) {
            return { status: 'no-write' };
        }

        // The projection below resets the transport store, which says nothing
        // to the scheduler or the engine: a roll still running would play on
        // against a store that reads stopped, and a take still closing would
        // lose its pending close to the reset. The dispatcher stops the
        // transport and lands the take's commit first (`repairProjectData`), so
        // a transport that rolls again by now is the user's newer gesture:
        // refuse rather than stop it under them.
        if (!isTransportIdle()) {
            return { status: 'conflict', reason: 'The transport started while the repair was dispatched.' };
        }

        projectCrdtToStores({ resetProjections: true });

        // A repair that leaves the gate up fixed nothing the user can act on:
        // report it as a conflict so the dispatch refuses rather than claiming
        // success over a project that still cannot be edited.
        return agentProjectRepairStateStore.value === null ? { status: 'written' } : { status: 'conflict' };
    },
    describe: () => ({ label: 'Repair project data' }),
    batchExecution: 'singleton',
    undoable: false,
});
