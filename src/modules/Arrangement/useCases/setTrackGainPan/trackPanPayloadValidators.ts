import { hasExactKeys, isInRange, isObj } from '#/utils/payloadValidationPrimitives';

import { type ArrangementTrackAppAction } from '../../events/arrangementTrackAppActions';
import { PAN_FIELD_FULL_SCALE } from '../../models/Track';

type TrackPanAction = Extract<ArrangementTrackAppAction, { type: 'setTrackPan' }>;
type TrackPanPayload = Pick<TrackPanAction['payload'], 'trackId' | 'pan'>;

export const trackPanPayloadValidators = {
    setTrackPan: (param: unknown): param is TrackPanPayload =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'pan']) &&
        typeof param.trackId === 'string' &&
        param.trackId.trim().length > 0 &&
        isInRange(param.pan, -PAN_FIELD_FULL_SCALE, PAN_FIELD_FULL_SCALE),
} as const;
