import { createHandler } from '#/utils/createHandler';

import { pruneUnreachableYeastRacks } from '../useCases/pruneUnreachableYeastRacks';
import { readUnreachableYeastDeviceIds } from '../useCases/readUnreachableYeastDeviceIds';

export const handlePruneUnreachableYeastRacks = createHandler<'pruneUnreachableYeastRacks'>({
    execute: () => {
        if (pruneUnreachableYeastRacks()) {
            return { status: 'written' };
        }
        return { status: 'no-write' };
    },
    isNoop: () => readUnreachableYeastDeviceIds().length === 0,
    describe: () => ({ label: 'Prune unreachable Yeast racks' }),
    batchExecution: 'singleton',
    undoable: false,
});
