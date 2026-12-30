import { type AudioGraphClipFade } from '../../models/AudioGraphBackend';

export function serializeFade(fade: AudioGraphClipFade): AudioGraphClipFade {
    let wire: AudioGraphClipFade = { microFadeSeconds: fade.microFadeSeconds };
    if (fade.fadeIn) {
        wire = {
            ...wire,
            fadeIn: fade.fadeIn.reachesFullAt !== undefined ? { reachesFullAt: fade.fadeIn.reachesFullAt } : {},
        };
    }
    if (fade.fadeOut) {
        wire = {
            ...wire,
            fadeOut: fade.fadeOut.beginsAt !== undefined ? { beginsAt: fade.fadeOut.beginsAt } : {},
        };
    }
    return wire;
}
