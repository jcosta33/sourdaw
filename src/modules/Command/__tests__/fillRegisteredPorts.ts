import { setActionHistoryMetadataPort } from '../useCases/actionHistoryMetadataPort';
import { commandDeviceVersionsPort } from '../useCases/commandDeviceVersionsPort';
import { commandProjectRevisionPort } from '../useCases/commandProjectRevisionPort';
import { commandTrackDefaultsPort } from '../useCases/commandTrackDefaultsPort';
import { productionBriefAdmissionPort } from '../useCases/productionBriefAdmissionPort';
import { undoReplayPreparationPort } from '../useCases/undoReplayPreparationPort';
import { undoRecordingSettlementPort } from '../useCases/undoRecordingSettlementPort';

const neutralRevisionProvider = (): string => 'neutral-project-revision';
const neutralMutationAuthority = {
    revisionProvider: (): string => 'neutral-authority-revision',
    captureMutationAuthorization: () => () => true,
};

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

export const fillUndoRecordingSettlementPort = (): void => {
    undoRecordingSettlementPort.setProvider(() => Promise.resolve());
};

/**
 * The revision is the current provider's, so a spec that fills its own provider afterwards keeps the
 * live match and the revision equality check agreeing. The authority names a different provider than
 * the neutral one, so a capture falls back to exact revision equality.
 */
export const fillCommandProjectRevisionPort = (): void => {
    commandProjectRevisionPort.setProvider(neutralRevisionProvider);
    commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(
        (expectedRevision) => commandProjectRevisionPort.capture() === expectedRevision
    );
    commandProjectRevisionPort.configureMutationAuthority(neutralMutationAuthority);
};

export const fillCommandDeviceVersionsPort = (): void => {
    commandDeviceVersionsPort.setDeviceTypeResolver(({ deviceIds }) =>
        Object.fromEntries(deviceIds.map((deviceId) => [deviceId, 'neutral-device-type']))
    );
    commandDeviceVersionsPort.setResolver(() => 'neutral-device-version');
};

export const fillCommandTrackDefaultsPort = (): void => {
    commandTrackDefaultsPort.setTrackColorProvider(() => '#808080');
};

export const fillCommandRegisteredPorts = (): void => {
    fillActionHistoryMetadataPort();
    fillProductionBriefAdmissionPort();
    fillUndoReplayPreparationPort();
    fillUndoRecordingSettlementPort();
    fillCommandProjectRevisionPort();
    fillCommandDeviceVersionsPort();
    fillCommandTrackDefaultsPort();
};
