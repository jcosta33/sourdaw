import { useStoreSelector } from '#/infra/store/useStoreSelector';

import {
    fermenterTelemetry,
    selectFermenterActiveVoiceCount,
    type FermenterTelemetry,
} from '../../stores/fermenterTelemetryStore';

export function useFermenterBuffer(deviceId: string) {
    return useStoreSelector(
        fermenterTelemetry,
        (state: Readonly<Record<string, FermenterTelemetry>> | null) => {
            if (!state) {
                return null;
            }
            const s = state[deviceId];
            return s ? s.scopeBuffer : null;
        },
        (a, b) => a === b
    );
}

export function useFermenterPeaks(deviceId: string) {
    return useStoreSelector(
        fermenterTelemetry,
        (state: Readonly<Record<string, FermenterTelemetry>> | null) => {
            if (!state) {
                return { peakL: 0, peakR: 0 };
            }
            const s = state[deviceId];
            return s ? { peakL: s.peakL, peakR: s.peakR } : { peakL: 0, peakR: 0 };
        },
        (a, b) => a.peakL === b.peakL && a.peakR === b.peakR
    );
}

export function useFermenterActiveVoiceCount(deviceId: string) {
    return useStoreSelector(fermenterTelemetry, (state) => selectFermenterActiveVoiceCount(state, deviceId));
}
