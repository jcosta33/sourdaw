import {
    commandDeviceVersionsPort,
    commandProjectRevisionPort,
    commandTrackDefaultsPort,
    setActionHistoryMetadataPort,
    productionBriefAdmissionPort,
    undoReplayPreparationPort,
} from '#/modules/Command/useCases';

const neutralRevisionProvider = (): string => 'neutral-project-revision';
const neutralMutationAuthority = {
    revisionProvider: (): string => 'neutral-authority-revision',
    captureMutationAuthorization: () => () => true,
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
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    productionBriefAdmissionPort.setSubscription(() => () => undefined);
    undoReplayPreparationPort.setProvider(() => null);
    fillCommandProjectRevisionPort();
    fillCommandDeviceVersionsPort();
    fillCommandTrackDefaultsPort();
};
