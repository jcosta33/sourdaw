import { inject } from '#/infra/di/inject';
import { RuntimeLogger } from '#/infra/logger/runtimeLogger';
import { updateMidiFxParam as engineUpdateMidiFxParam } from '#/modules/AudioEngine/useCases';
import { TRACK_MIDI_FX_PARAMETERS } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { type MidiFxDevice } from '../../models/Track';
import { getTrackById } from '../../repositories/track/getTrackById';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { updateTrack } from '../updateTrack';

function buildNextParameterValues(
    current: Readonly<Record<string, number>>,
    paramId: string,
    value: number,
    deleteParameter?: boolean
): Record<string, number> {
    const next: Record<string, number> = structuredClone(current);
    if (deleteParameter) {
        delete next[paramId];
    } else {
        next[paramId] = value;
    }
    return next;
}

function resolveFallback(fxType: string | undefined, paramId: string, fallback: number): number {
    if (!fxType || (fxType !== 'arp' && fxType !== 'velocity' && fxType !== 'probability')) {
        return fallback;
    }
    const defs = TRACK_MIDI_FX_PARAMETERS[fxType];
    if (defs && Object.hasOwn(defs, paramId)) {
        return (defs[paramId as keyof typeof defs] as { fallback: number }).fallback;
    }
    return fallback;
}

type PreviewMidiFxParamInput = {
    trackId: string;
    fxId: string;
    paramId: string;
    value: number;
};

type UpdateMidiFxParamInput = PreviewMidiFxParamInput & {
    transient?: boolean;
    deleteParameter?: boolean;
};

function findEligibleMidiFx(trackId: string, fxId: string): MidiFxDevice | undefined {
    const track = getTrackById(trackId);
    if (!track || !getTrackEligibility(track.kind).acceptsMidiFxUpdate || track.kind !== 'midi') {
        return undefined;
    }
    return track.midiFx?.find((fx) => fx.id === fxId);
}

function pushEngineMidiFxParam(
    logger: { warn: (message: string) => void },
    { trackId, fxId, paramId, value }: PreviewMidiFxParamInput
): void {
    try {
        engineUpdateMidiFxParam(trackId, fxId, paramId, value);
    } catch (error) {
        logger.warn(`Failed to update MIDI FX param in engine: ${error}`);
    }
}

function writeMidiFxParamToTrack({
    trackId,
    fxId,
    paramId,
    value,
    deleteParameter,
    fallbackFxType,
}: {
    trackId: string;
    fxId: string;
    paramId: string;
    value: number;
    deleteParameter?: boolean;
    fallbackFxType: string;
}): { written: boolean; fxType: string } {
    let written = false;
    let fxType = fallbackFxType;
    updateTrack(trackId, (track) => {
        if (track.kind !== 'midi') {
            return track;
        }
        const nextMidiFx =
            track.midiFx?.map((fx) => {
                if (fx.id !== fxId) {
                    return fx;
                }
                if (deleteParameter && !Object.hasOwn(fx.parameterValues, paramId)) {
                    return fx;
                }
                written = true;
                fxType = fx.type;
                return {
                    ...fx,
                    parameterValues: buildNextParameterValues(fx.parameterValues, paramId, value, deleteParameter),
                };
            }) ?? [];
        if (!written) {
            return track;
        }
        return { ...track, midiFx: nextMidiFx };
    });
    return { written, fxType };
}

export const updateMidiFxParam = inject({ logger: RuntimeLogger })(
    ({ logger }) =>
        function updateMidiFxParam({
            trackId,
            fxId,
            paramId,
            value,
            transient,
            deleteParameter,
        }: UpdateMidiFxParamInput): boolean {
            if (!Number.isFinite(value)) {
                return false;
            }
            const targetFx = findEligibleMidiFx(trackId, fxId);
            if (!targetFx) {
                return false;
            }
            if (deleteParameter && !Object.hasOwn(targetFx.parameterValues, paramId)) {
                return false;
            }

            let fxType: string = targetFx.type;
            if (!transient) {
                const writeResult = writeMidiFxParamToTrack({
                    trackId,
                    fxId,
                    paramId,
                    value,
                    deleteParameter,
                    fallbackFxType: targetFx.type,
                });
                if (!writeResult.written) {
                    return false;
                }
                fxType = writeResult.fxType;
            }

            const engineValue = deleteParameter ? resolveFallback(fxType, paramId, value) : value;
            pushEngineMidiFxParam(logger, { trackId, fxId, paramId, value: engineValue });

            return true;
        }
);
