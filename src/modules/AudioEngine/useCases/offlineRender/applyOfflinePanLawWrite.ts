import {
    DEFAULT_PAN_LAW_DB,
    PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS,
    panLawCompensationGain,
    toStereoPan,
    type PanLawDb,
} from '#/utils/audioLevelLaw';

import { type AudioGraphParameterWrite } from '../../models/AudioGraphBackend';

import { type OfflineTrackStrip } from './types';

export type OfflinePanLawRuntimeState = {
    panLawDb: PanLawDb;
    bypassedTracks: Set<string>;
    lastScheduledStereoPanByTrack: Map<string, number>;
};

function writePanLawParam(
    param: AudioParam,
    write: AudioGraphParameterWrite,
    startPan: number,
    panLawDb: PanLawDb
): void {
    switch (write.shape) {
        case 'step':
            param.setValueAtTime(panLawCompensationGain(toStereoPan(write.value), panLawDb), write.time);
            return;
        case 'ramp-to': {
            const endPan = toStereoPan(write.value);
            param.cancelScheduledValues(write.startTime);
            param.setValueAtTime(panLawCompensationGain(startPan, panLawDb), write.startTime);
            const duration = write.landTime - write.startTime;
            if (duration > PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS) {
                const steps = Math.ceil(duration / PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS);
                for (let step = 1; step <= steps; step++) {
                    const fraction = step / steps;
                    const interpPan = startPan + (endPan - startPan) * fraction;
                    const interpTime = write.startTime + duration * fraction;
                    param.linearRampToValueAtTime(panLawCompensationGain(interpPan, panLawDb), interpTime);
                }
            } else {
                param.linearRampToValueAtTime(panLawCompensationGain(endPan, panLawDb), write.landTime);
            }
            return;
        }
        case 'smoothed':
            param.setTargetAtTime(
                panLawCompensationGain(toStereoPan(write.value), panLawDb),
                write.time,
                write.timeConstantSeconds
            );
            return;
        case 'hold':
            param.cancelScheduledValues(write.time);
            param.setValueAtTime(panLawCompensationGain(startPan, panLawDb), write.time);
            return;
    }
}

/**
 * Update tracked stereo pan and schedule matching `panLawGain` compensation
 * when a `track-pan` write lands on a non-bypassed offline strip.
 */
export function applyOfflinePanLawWrite(
    trackId: string,
    write: AudioGraphParameterWrite,
    state: OfflinePanLawRuntimeState,
    trackStrips: ReadonlyMap<string, OfflineTrackStrip>
): void {
    const strip = trackStrips.get(trackId);
    const startPan = state.lastScheduledStereoPanByTrack.get(trackId) ?? strip?.panNode.pan.value ?? 0;
    if (write.shape !== 'hold') {
        state.lastScheduledStereoPanByTrack.set(trackId, toStereoPan(write.value));
    }
    if (!strip || state.panLawDb === DEFAULT_PAN_LAW_DB || state.bypassedTracks.has(trackId)) {
        return;
    }
    writePanLawParam(strip.panLawGain.gain, write, startPan, state.panLawDb);
}
