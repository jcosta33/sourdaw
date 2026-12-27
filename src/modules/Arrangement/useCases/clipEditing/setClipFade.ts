import {
    copyPartialFadeEndpoints,
    type PartialClipFadeEndpoints,
    stripPartialFadeEndpoints,
} from '#/utils/clipFadeEnvelope';

import { updateClip } from '../../repositories/track/updateClip';

export function setClipFade(
    clipId: string,
    fadeInBeats: number,
    fadeOutBeats: number,
    partialFadeCapture?: PartialClipFadeEndpoints
): boolean {
    return updateClip(clipId, (context) => {
        const nextFadeIn = Math.max(0, fadeInBeats);
        const nextFadeOut = Math.max(0, fadeOutBeats);
        if (partialFadeCapture !== undefined) {
            const next = stripPartialFadeEndpoints(
                { ...context, fadeInBeats: nextFadeIn, fadeOutBeats: nextFadeOut },
                { fadeIn: true, fadeOut: true }
            );
            copyPartialFadeEndpoints(partialFadeCapture, next);
            return next;
        }
        return stripPartialFadeEndpoints(
            { ...context, fadeInBeats: nextFadeIn, fadeOutBeats: nextFadeOut },
            {
                fadeIn: nextFadeIn !== context.fadeInBeats || nextFadeIn === 0,
                fadeOut: nextFadeOut !== context.fadeOutBeats || nextFadeOut === 0,
            }
        );
    });
}
