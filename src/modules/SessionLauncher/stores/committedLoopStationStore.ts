import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { DOC_PREFIX_ROOT } from '#/modules/CrdtDocument/useCases';
import {
    discardRetiredLoopStationRawFields,
    isCommittedLoopStation,
    readCommittedLoopStation,
    type CommittedLoopStation,
} from '#/utils/loopStationProjectData';

function sanitizeCommittedLoopStation(value: unknown): CommittedLoopStation | null {
    if (value === null) {
        return null;
    }
    if (isCommittedLoopStation(value) && discardRetiredLoopStationRawFields(value) === value) {
        return value;
    }
    return readCommittedLoopStation(value);
}

export const committedLoopStationStore = createStore<CommittedLoopStation>({
    initialData: { slots: [] },
    sanitize: sanitizeCommittedLoopStation,
    storage: createAutomergeStorage(DOC_PREFIX_ROOT, 'loopStation', {
        fromCrdt: readCommittedLoopStation,
        discardsRaw: discardRetiredLoopStationRawFields,
        hydrateMissing: () => ({ slots: [] }),
    }),
});
