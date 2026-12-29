import { logger } from '#/infra/logger/appLogger';

import { yeastPreviewTap, type YeastPreviewBinding } from './yeastPreviewTap';
import { yeastRuntimeSession as session } from './yeastRuntimeSession';

import type { TransportInfo } from '../models/MidiEvent';
import type { YeastPreviewBlock } from '../models/YeastPreviewSnapshot';

function advanceRuntimeDiscontinuityEpoch(): number {
    if (Number.isSafeInteger(session.discontinuityEpoch) && session.discontinuityEpoch < Number.MAX_SAFE_INTEGER) {
        session.discontinuityEpoch += 1;
    } else {
        session.discontinuityEpoch = 1;
    }
    return session.discontinuityEpoch;
}

function previewBindingKey(binding: Pick<YeastPreviewBinding, 'rackId' | 'routeId' | 'trackId'>): string {
    return `${binding.rackId}\u0000${binding.routeId}\u0000${binding.trackId}`;
}

function rememberPreviewBinding(binding: YeastPreviewBinding): void {
    session.previewBindings.set(previewBindingKey(binding), binding);
}

function forgetPreviewBinding(binding: YeastPreviewBinding): void {
    const key = previewBindingKey(binding);
    if (session.previewBindings.get(key)?.captureEpoch === binding.captureEpoch) {
        session.previewBindings.delete(key);
    }
}

function releasePreviewBindings(bindings: readonly YeastPreviewBinding[], node = session.node): void {
    for (const binding of bindings) {
        forgetPreviewBinding(binding);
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

function retirePreviewBindings(node = session.node): void {
    const bindings = new Map<string, YeastPreviewBinding>();
    for (const binding of session.previewBindings.values()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    for (const binding of yeastPreviewTap.resetAll()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    session.previewBindings.clear();
    releasePreviewBindings([...bindings.values()], node);
}

// Normalize before taking a preview capture: a new source epoch retires the previous bindings.
function transportForRuntime(transport: TransportInfo): TransportInfo {
    if (
        transport.discontinuityEpoch !== undefined &&
        transport.discontinuityEpoch !== session.sourceDiscontinuityEpoch
    ) {
        session.sourceDiscontinuityEpoch = transport.discontinuityEpoch;
        retirePreviewBindings();
        advanceRuntimeDiscontinuityEpoch();
    }
    return { ...transport, discontinuityEpoch: session.discontinuityEpoch };
}

function capturePreviewForBlock(
    scope: Readonly<{ rackId: string; routeId: string; trackId: string }>
): Readonly<{ enabled: boolean; captureEpoch: number }> {
    const captureState = yeastPreviewTap.getCaptureState(scope);
    if (captureState.enabled) {
        rememberPreviewBinding({ ...scope, captureEpoch: captureState.captureEpoch });
    }
    return captureState;
}

function publishWorkerPreview(preview: YeastPreviewBlock): void {
    yeastPreviewTap.publish(preview);
}

function releaseYeastRuntimePreview(binding: YeastPreviewBinding): void {
    releasePreviewBindings([binding]);
}

function resetYeastRuntimePreview(
    scope: Readonly<{ rackId: string; routeId: string; trackId: string }>
): number | null {
    const binding = yeastPreviewTap.reset(scope);
    if (!binding) {
        return null;
    }
    releaseYeastRuntimePreview(binding);
    return yeastPreviewTap.getCaptureState(scope).captureEpoch;
}

export {
    advanceRuntimeDiscontinuityEpoch,
    capturePreviewForBlock,
    publishWorkerPreview,
    releaseYeastRuntimePreview,
    resetYeastRuntimePreview,
    retirePreviewBindings,
    transportForRuntime,
};
