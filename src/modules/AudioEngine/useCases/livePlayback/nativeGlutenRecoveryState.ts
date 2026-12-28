import { type AudioGraphBackend, type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';
import { type EngineTransportPosition } from '../../models/EngineTransportPosition';

import type { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

export type Recovery = {
    leaf: AudioGraphDeviceParameterTarget;
    backend: AudioGraphBackend;
    sessionEpoch: number;
    root: ReturnType<typeof captureProjectRootIdentity>;
    incarnation: string;
    engineId: string;
    refusedAt: number;
    feedEpoch: number;
    ready: boolean;
};

export type FeedAuthority = {
    backend: AudioGraphBackend | null;
    sessionEpoch: number;
    root: ReturnType<typeof captureProjectRootIdentity>;
};

export const glutenRecoveryState: {
    pending: Map<string, Recovery>;
    unsubscribe: (() => void) | null;
    witness: { reading: EngineTransportPosition; feedEpoch: number; authority: FeedAuthority } | null;
} = { pending: new Map(), unsubscribe: null, witness: null };
