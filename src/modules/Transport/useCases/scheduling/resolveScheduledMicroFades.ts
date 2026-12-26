import {
    fadeSuppressesEdgeMicroFadeIn,
    fadeSuppressesEdgeMicroFadeOut,
    type PartialClipFadeEndpoints,
} from '#/utils/clipFadeEnvelope';

type MicroFadeClip = PartialClipFadeEndpoints & {
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
    skipMicroFadeIn?: boolean;
    skipMicroFadeOut?: boolean;
};

type MicroFadePlan = {
    audibleStartTime: number;
    soundStartTime: number;
};

export function resolveScheduledMicroFades(input: {
    clip: MicroFadeClip;
    firstPlan: MicroFadePlan;
    now: number;
    isSinglePass: boolean;
    needsMicroFadeIn: boolean;
    needsMicroFadeOut: boolean;
}): { microFadeIn: boolean; microFadeOut: boolean } {
    const startsMidClip =
        input.firstPlan.audibleStartTime > input.firstPlan.soundStartTime || input.now > input.firstPlan.soundStartTime;
    return {
        microFadeIn:
            input.needsMicroFadeIn &&
            !(input.isSinglePass && fadeSuppressesEdgeMicroFadeIn(input.clip)) &&
            (startsMidClip || !input.clip.skipMicroFadeIn),
        microFadeOut:
            input.needsMicroFadeOut &&
            !(input.isSinglePass && fadeSuppressesEdgeMicroFadeOut(input.clip)) &&
            !input.clip.skipMicroFadeOut,
    };
}
