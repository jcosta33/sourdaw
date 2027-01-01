import { yeastPreviewTap, type YeastPreviewBinding } from './yeastPreviewTap';
import {
    rememberPreviewBinding as rememberSessionPreviewBinding,
    releasePreviewBindings as releaseSessionPreviewBindings,
    retirePreviewBindings as retireSessionPreviewBindings,
} from './yeastRuntimePreviewBindings';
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

function rememberPreviewBinding(binding: YeastPreviewBinding): void {
    rememberSessionPreviewBinding(session, binding);
}

function releasePreviewBindings(bindings: readonly YeastPreviewBinding[], node = session.node): void {
    releaseSessionPreviewBindings(session, bindings, node);
}

function retirePreviewBindings(node = session.node): void {
    retireSessionPreviewBindings(session, node);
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
