import { getObjectId } from '@automerge/automerge';

import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { findRawAutomationLane } from '../../services/findRawAutomationLane';

import { findEnabledTrackAutomationLane } from './findEnabledTrackAutomationLane';
import { type RecordingSession } from './recordingSessionState';

export function captureGainWriteIdentity(trackId: string): RecordingSession['gainWriteIdentity'] {
    const lane = findEnabledTrackAutomationLane(trackId, 'gain');
    if (!lane || lane.linkedLaneId !== undefined) {
        return undefined;
    }
    const document = getCrdtDoc('root');
    const raw = document && findRawAutomationLane(document, lane.id);
    return {
        rootIdentity: captureProjectRootIdentity(),
        laneId: lane.id,
        laneObjectId: raw ? (getObjectId(raw) ?? null) : null,
    };
}
