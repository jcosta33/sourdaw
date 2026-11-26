import {
    setActionHistoryMetadataPort,
    productionBriefAdmissionPort,
    undoReplayPreparationPort,
} from '#/modules/Command/useCases';

export const fillCommandRegisteredPorts = (): void => {
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    productionBriefAdmissionPort.setSubscription(() => () => undefined);
    undoReplayPreparationPort.setProvider(() => null);
};
