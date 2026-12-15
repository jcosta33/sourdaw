import { setEnvelope } from '../../stores/gainEnvelopeStore';

import { ensureClipGainEnvelope } from './ensureClipGainEnvelope';

export function toggleClipGainEnvelope(clipId: string, defaultPointId?: string): boolean {
    const env = ensureClipGainEnvelope(clipId, defaultPointId);
    const next = { ...env, enabled: !env.enabled };
    setEnvelope(clipId, next);
    return next.enabled;
}
