type SendTargetStripProjector = (sourceTrackId: string, busId: string) => void;

let registeredProjector: SendTargetStripProjector | null = null;

/**
 * Routing may not import Arrangement use cases, so the composition root
 * (`#/app/configureAudioEngineRuntime`) registers `ensureSendTargetLiveStrip`
 * at boot before live send previews run.
 */
export const sendTargetStripProjection = {
    configure(projector: SendTargetStripProjector | null): void {
        registeredProjector = projector;
    },
    ensureTargetStrip(sourceTrackId: string, busId: string): void {
        registeredProjector?.(sourceTrackId, busId);
    },
};
