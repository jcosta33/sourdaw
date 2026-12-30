import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { DOC_PREFIX_ROOT } from '#/modules/CrdtDocument/useCases';
import { readCommittedLoopStation, type CommittedLoopStation } from '#/utils/loopStationProjectData';

export const committedLoopStationStore = createStore<CommittedLoopStation>({
    initialData: { slots: [] },
    storage: createAutomergeStorage(DOC_PREFIX_ROOT, 'loopStation', {
        fromCrdt: readCommittedLoopStation,
        hydrateMissing: () => ({ slots: [] }),
    }),
});
