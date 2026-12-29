import { useStore } from '#/infra/store/useStore';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

type TransportState = typeof defaultTransportState;
export const useTransportState = (): TransportState => {
    return useStore(transportStore, defaultTransportState);
};
