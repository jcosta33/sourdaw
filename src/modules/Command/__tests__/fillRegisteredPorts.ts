import { setActionHistoryMetadataPort } from '../useCases/actionHistoryMetadataPort';
import { productionBriefAdmissionPort } from '../useCases/productionBriefAdmissionPort';
import { undoReplayPreparationPort } from '../useCases/undoReplayPreparationPort';

export const fillActionHistoryMetadataPort = (): void => {
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
};

export const fillProductionBriefAdmissionPort = (): void => {
    productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    productionBriefAdmissionPort.setSubscription(() => () => undefined);
};

export const fillUndoReplayPreparationPort = (): void => {
    undoReplayPreparationPort.setProvider(() => null);
};

export const fillCommandRegisteredPorts = (): void => {
    fillActionHistoryMetadataPort();
    fillProductionBriefAdmissionPort();
    fillUndoReplayPreparationPort();
};
