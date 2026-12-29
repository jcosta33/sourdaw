import { getSupportedGrooveSubdivisions } from '#/modules/MIDI/useCases';

import { PROCESSOR_PARAM_DEFAULTS } from '../../models/ProcessorCatalog';

import type { TrackStoreState } from '#/modules/Arrangement/stores';
import type { YeastState } from '../../stores/yeastStore';
import type { YeastPreviewScope, YeastPreviewUnavailableReason } from '../helpers/previews/YeastPreviewTypes';

export const RACK_TASKS = ['Phrase', 'Rack', 'Notes'] as const;
export type RackTask = (typeof RACK_TASKS)[number];

export const GROOVE_EXTRACTION_SUBDIVISIONS = getSupportedGrooveSubdivisions();

export const defaultYeastState: YeastState = {
    processors: [],
    uiLevel: 1,
};

function arpeggiatorDefault(param: string): number {
    const value = PROCESSOR_PARAM_DEFAULTS.arpeggiator[param];
    if (value === undefined) {
        throw new Error(`Missing arpeggiator default for ${param}`);
    }
    return value;
}

export const ARPEGGIATOR_DEFAULT_RATE_DENOM = arpeggiatorDefault('rate_denom');
export const ARPEGGIATOR_DEFAULT_GATE = arpeggiatorDefault('gate');
export const ARPEGGIATOR_DEFAULT_SWING = arpeggiatorDefault('swing');
export const ARPEGGIATOR_DEFAULT_OCTAVE_RANGE = arpeggiatorDefault('octave_range');
export const ARPEGGIATOR_DEFAULT_FIXED_VELOCITY = arpeggiatorDefault('fixed_velocity');

type PreviewBinding = Readonly<{
    scope: YeastPreviewScope | null;
    unavailableReason?: YeastPreviewUnavailableReason;
}>;

export function resolvePreviewBinding(trackState: TrackStoreState, deviceId: string | null): PreviewBinding {
    if (!trackState.selectedTrackId) {
        return {
            scope: null,
            unavailableReason: { code: 'no-track', message: 'Select a MIDI track to preview Yeast output.' },
        };
    }
    const track = trackState.tracks.find((candidate) => candidate.id === trackState.selectedTrackId);
    if (!track) {
        return {
            scope: null,
            unavailableReason: { code: 'no-track', message: 'The selected MIDI track is unavailable.' },
        };
    }
    const yeastDevice = track.devices.find((device) => device.type === 'yeast' && device.id === deviceId);
    if (!yeastDevice) {
        return {
            scope: null,
            unavailableReason: { code: 'no-yeast-device', message: 'The selected track has no Yeast device.' },
        };
    }
    return {
        scope: {
            rackId: yeastDevice.id,
            routeId: track.id,
            trackId: track.id,
        },
    };
}
