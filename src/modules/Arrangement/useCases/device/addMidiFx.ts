import { logger } from '#/infra/logger/appLogger';
import {
    addMidiFxToStrip,
    updateMidiFxBypass,
    updateMidiFxParam as engineUpdateMidiFxParam,
} from '#/modules/AudioEngine/useCases';

import { type MidiFxTypeSnapshot } from '../../events/arrangementDeviceAppActions';
import { getTrackById } from '../../repositories/track/getTrackById';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { updateTrack } from '../updateTrack';

type AddMidiFxOptions = {
    fxId?: string;
    atIndex?: number;
    bypassed?: boolean;
    parameterValues?: Readonly<Record<string, number>>;
};

function syncAddedMidiFxToEngine({
    logger: targetLogger,
    trackId,
    fxId,
    fxType,
    options,
}: {
    logger: typeof logger;
    trackId: string;
    fxId: string;
    fxType: MidiFxTypeSnapshot;
    options?: AddMidiFxOptions;
}): void {
    try {
        addMidiFxToStrip(trackId, fxId, fxType);
    } catch (error) {
        targetLogger.warn(`Failed to add MIDI FX to engine: ${error}`);
    }

    if (options?.bypassed) {
        try {
            updateMidiFxBypass(trackId, fxId, true);
        } catch (error) {
            targetLogger.warn(`Failed to set MIDI FX bypass in engine: ${error}`);
        }
    }

    if (options?.parameterValues) {
        for (const [paramId, val] of Object.entries(options.parameterValues)) {
            try {
                engineUpdateMidiFxParam(trackId, fxId, paramId, val);
            } catch (error) {
                targetLogger.warn(`Failed to set MIDI FX parameter in engine: ${error}`);
            }
        }
    }
}

export function addMidiFx(
    trackId: string,
    fxType: MidiFxTypeSnapshot,
    name?: string,
    options?: AddMidiFxOptions
): boolean {
    const track = getTrackById(trackId);
    if (!track || !getTrackEligibility(track.kind).acceptsMidiFxAdd || track.kind !== 'midi') {
        return false;
    }
    const fxId = options?.fxId ?? `midi-fx-${crypto.randomUUID().slice(0, 8)}`;
    if (track.midiFx?.some((fx) => fx.id === fxId)) {
        return false;
    }

    updateTrack(trackId, (track) => {
        if (track.kind !== 'midi' || track.midiFx?.some((fx) => fx.id === fxId)) {
            return track;
        }
        const nextMidiFx = [...(track.midiFx || [])];
        const newFx = {
            id: fxId,
            name: name ?? fxType.toUpperCase(),
            type: fxType,
            bypassed: options?.bypassed ?? false,
            parameterValues: options?.parameterValues ? structuredClone(options.parameterValues) : {},
        };
        let atIndex = nextMidiFx.length;
        if (options?.atIndex !== undefined) {
            atIndex = Math.max(0, Math.min(nextMidiFx.length, options.atIndex));
        }
        nextMidiFx.splice(atIndex, 0, newFx);
        return { ...track, midiFx: nextMidiFx };
    });

    syncAddedMidiFxToEngine({ logger, trackId, fxId, fxType, options });

    return true;
}
