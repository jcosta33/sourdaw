import { logger } from '#/infra/logger/appLogger';

import { yeastPreviewTap, type YeastPreviewBinding } from './yeastPreviewTap';

import type { YeastRuntimeSession } from './yeastRuntimeSession';

function previewBindingKey(binding: Pick<YeastPreviewBinding, 'rackId' | 'routeId' | 'trackId'>): string {
    return `${binding.rackId}\u0000${binding.routeId}\u0000${binding.trackId}`;
}

export function rememberPreviewBinding(session: YeastRuntimeSession, binding: YeastPreviewBinding): void {
    session.previewBindings.set(previewBindingKey(binding), binding);
}

function forgetPreviewBinding(session: YeastRuntimeSession, binding: YeastPreviewBinding): void {
    const key = previewBindingKey(binding);
    if (session.previewBindings.get(key)?.captureEpoch === binding.captureEpoch) {
        session.previewBindings.delete(key);
    }
}

export function releasePreviewBindings(
    session: YeastRuntimeSession,
    bindings: readonly YeastPreviewBinding[],
    node = session.node
): void {
    for (const binding of bindings) {
        forgetPreviewBinding(session, binding);
        if (!node) {
            continue;
        }
        try {
            node.releasePreview(binding);
        } catch (error: unknown) {
            logger.warn('[Yeast] Preview binding release failed:', error);
        }
    }
}

export function retirePreviewBindings(session: YeastRuntimeSession, node = session.node): void {
    const bindings = new Map<string, YeastPreviewBinding>();
    for (const binding of session.previewBindings.values()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    for (const binding of yeastPreviewTap.resetAll()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    session.previewBindings.clear();
    releasePreviewBindings(session, [...bindings.values()], node);
}
