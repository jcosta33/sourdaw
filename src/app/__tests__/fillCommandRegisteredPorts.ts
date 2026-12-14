import {
    commandDeviceVersionsPort,
    commandProjectRevisionPort,
    commandTrackDefaultsPort,
    setActionHistoryMetadataPort,
    productionBriefAdmissionPort,
    undoReplayPreparationPort,
    undoRecordingSettlementPort,
} from '#/modules/Command/useCases';
import { captureProjectMutationAuthorization, captureProjectRevision } from '#/modules/CrdtDocument/useCases';

const neutralRevisionProvider = (): string => 'neutral-project-revision';

/**
 * The revision is the current provider's, so a spec that fills its own provider afterwards keeps the
 * live match and the revision equality check agreeing. The mutation authority is production's, as
 * `registerKernelPorts` fills it: the port refuses a different second authority, so a spec that later
 * fills the production authority itself is accepted. Its provider differs from the neutral one, so a
 * capture under the neutral provider falls back to revision equality, which a constant revision always
 * meets: a spec that asserts a mid-batch revision change fills a provider that changes.
 */
export const fillCommandProjectRevisionPort = (): void => {
    commandProjectRevisionPort.setProvider(neutralRevisionProvider);
    commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(
        (expectedRevision) => commandProjectRevisionPort.capture() === expectedRevision
    );
    commandProjectRevisionPort.configureMutationAuthority({
        revisionProvider: captureProjectRevision,
        captureMutationAuthorization: captureProjectMutationAuthorization,
    });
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
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    productionBriefAdmissionPort.setSubscription(() => () => undefined);
    undoReplayPreparationPort.setProvider(() => null);
    undoRecordingSettlementPort.setProvider(() => Promise.resolve());
    fillCommandProjectRevisionPort();
    fillCommandDeviceVersionsPort();
    fillCommandTrackDefaultsPort();
};
