import { type captureLiveClapAuxReturnRemoval } from '#/modules/AudioEngine/useCases';

import { type RoutingAppAction } from '../../events/routingAppActions';

export type SetAction = Extract<RoutingAppAction, { type: 'setClapAuxReturn' }>;
type AudioRemoval = NonNullable<ReturnType<typeof captureLiveClapAuxReturnRemoval>>;
type Receipt = Extract<Awaited<ReturnType<AudioRemoval>>, { outcome: 'disconnected' }>['receipt'];

export type LiveRemoval = {
    remove: AudioRemoval;
    currentRoot: () => boolean;
    projectRefusal: (document?: Readonly<Record<string, unknown>>) => string | null;
    refusal: string | null;
    receipt?: Receipt;
};

export const liveClapAuxReturnRemovalAttempts = new WeakMap<SetAction, LiveRemoval>();
