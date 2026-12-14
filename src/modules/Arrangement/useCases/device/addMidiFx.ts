import { logger } from '#/infra/logger/appLogger';
import { addMidiFxToStrip, updateMidiFxBypass, updateMidiFxParam as engineUpdateMidiFxParam } from '#/modules/AudioEngine/useCases';

import { getTrackById } from '../../repositories/track/getTrackById';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { type MidiFxTypeSnapshot } from '../../events/arrangementDeviceAppActions';
import { updateTrack } from '../updateTrack';

export function addMidiFx(
    trackId: string,
    fxType: MidiFxTypeSnapshot,
    name?: string,
    options?: {
        fxId?: string;
        atIndex?: number;
        bypassed?: boolean;
        parameterValues?: Readonly<Record<string, number>>;
    }
): boolean {
    const track = getTrackById(trackId);
    if (!track || !getTrackEligibility(track.kind).acceptsMidiFxAdd) {
        return false;
    }
    const fxId = options?.fxId ?? `midi-fx-${crypto.randomUUID().slice(0, 8)}`;

    updateTrack(trackId, (track) => {
        const nextMidiFx = [...(track.midiFx || [])];
        const newFx = {
            id: fxId,
            name: name ?? fxType.toUpperCase(),
            type: fxType,
            bypassed: options?.bypassed ?? false,
            parameterValues: options?.parameterValues ? { ...options.parameterValues } : {},
        };
        const atIndex = options?.atIndex !== undefined ? Math.max(0, Math.min(nextMidiFx.length, options.atIndex)) : nextMidiFx.length;
        nextMidiFx.splice(atIndex, 0, newFx);
        return { ...track, midiFx: nextMidiFx };
    });

    try {
        addMidiFxToStrip(trackId, fxId, fxType);
    } catch (error) {
        logger.warn(`Failed to add MIDI FX to engine: ${error}`);
    }

    if (options?.bypassed) {
        try {
            updateMidiFxBypass(trackId, fxId, true);
        } catch (error) {
            logger.warn(`Failed to set MIDI FX bypass in engine: ${error}`);
        }
    }

    if (options?.parameterValues) {
        for (const [paramId, val] of Object.entries(options.parameterValues)) {
            try {
                engineUpdateMidiFxParam(trackId, fxId, paramId, val);
            } catch (error) {
                logger.warn(`Failed to set MIDI FX parameter in engine: ${error}`);
            }
        }
    }

    return true;
}
