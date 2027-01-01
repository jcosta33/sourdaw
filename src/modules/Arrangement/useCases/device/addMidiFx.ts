import { inject } from '#/infra/di/inject';
import { RuntimeLogger } from '#/infra/logger/runtimeLogger';
import {
    addMidiFxToStrip,
    updateMidiFxBypass,
    updateMidiFxParam as engineUpdateMidiFxParam,
} from '#/modules/AudioEngine/useCases';

import { type MidiFxTypeSnapshot } from '../../events/arrangementDeviceAppActions';
import { type Track } from '../../models/Track';
import { trackUsesEntityId } from '../../models/TrackUsesEntityId';
import { getTrackById } from '../../repositories/track/getTrackById';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { getTrackStoreState } from '../getTrackStoreState';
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
    logger: { warn: (message: string) => void };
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

function isMidiFxIdUnavailable(track: Partial<Track>, fxId: string): boolean {
    if (fxId.length === 0 || trackUsesEntityId(track, fxId)) {
        return true;
    }
    const tracks = getTrackStoreState()?.tracks ?? [];
    return tracks.some((candidate) => trackUsesEntityId(candidate, fxId));
}

function insertMidiFxOnTrack({
    currentTrack,
    fxId,
    fxType,
    name,
    options,
}: {
    currentTrack: Track;
    fxId: string;
    fxType: MidiFxTypeSnapshot;
    name: string | undefined;
    options: AddMidiFxOptions | undefined;
}): Track {
    const nextMidiFx = [...(currentTrack.midiFx || [])];
    const newFx = {
        id: fxId,
        name: name ?? fxType.toUpperCase(),
        type: fxType,
        bypassed: options?.bypassed ?? false,
        parameterValues: options?.parameterValues ? structuredClone(options.parameterValues) : {},
    };
    const atIndex =
        options?.atIndex === undefined ? nextMidiFx.length : Math.max(0, Math.min(nextMidiFx.length, options.atIndex));
    nextMidiFx.splice(atIndex, 0, newFx);
    return { ...currentTrack, midiFx: nextMidiFx };
}

function hasValidParameterValues(values: Readonly<Record<string, number>> | undefined): boolean {
    return values === undefined || Object.values(values).every((v) => typeof v === 'number' && Number.isFinite(v));
}

function hasValidAddOptions(options: AddMidiFxOptions | undefined): boolean {
    if (options?.atIndex !== undefined && !Number.isSafeInteger(options.atIndex)) {
        return false;
    }
    return hasValidParameterValues(options?.parameterValues);
}

export const addMidiFx = inject({ logger: RuntimeLogger })(
    ({ logger }) =>
        function addMidiFx(
            trackId: string,
            fxType: MidiFxTypeSnapshot,
            name?: string,
            options?: AddMidiFxOptions
        ): boolean {
            if (!hasValidAddOptions(options)) {
                return false;
            }
            const track = getTrackById(trackId);
            if (!track || !getTrackEligibility(track.kind).acceptsMidiFxAdd || track.kind !== 'midi') {
                return false;
            }
            const fxId = options?.fxId ?? `midi-fx-${crypto.randomUUID().slice(0, 8)}`;
            if (isMidiFxIdUnavailable(track, fxId)) {
                return false;
            }

            let written = false;
            updateTrack(trackId, (currentTrack) => {
                if (currentTrack.kind !== 'midi' || isMidiFxIdUnavailable(currentTrack, fxId)) {
                    return currentTrack;
                }
                written = true;
                return insertMidiFxOnTrack({ currentTrack, fxId, fxType, name, options });
            });

            if (!written) {
                return false;
            }

            syncAddedMidiFxToEngine({ logger, trackId, fxId, fxType, options });

            return true;
        }
);
