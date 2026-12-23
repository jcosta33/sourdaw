import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../../models/Track';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackVca } from '../../useCases/vca/setTrackVca';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { isSetTrackVcaSessionEntry } from './isSetTrackVcaSessionEntry';

type SetTrackVcaAction = Extract<AppAction, { type: 'setTrackVca' }>;

type SetTrackVcaAssessment = { admitted: true; track: Track } | { admitted: false; reason: string | null };

function readLiveTrack(trackId: string): Track | null {
    return getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId) ?? null;
}

function assessEligibility(
    action: SetTrackVcaAction,
    resolveTrack: (trackId: string) => Track | null
): SetTrackVcaAssessment {
    const track = resolveTrack(action.payload.trackId);
    if (!track) {
        return { admitted: false, reason: 'Track not found' };
    }
    if (track.kind === 'vca') {
        return { admitted: false, reason: 'VCA tracks cannot be assigned to another VCA track' };
    }
    if (track.kind === 'master') {
        return { admitted: false, reason: 'Master track cannot be assigned to a VCA track' };
    }
    if (action.payload.vcaTrackId === action.payload.trackId) {
        return { admitted: false, reason: 'A track cannot be assigned to itself as a VCA' };
    }
    if (action.payload.vcaTrackId !== null) {
        const target = resolveTrack(action.payload.vcaTrackId);
        if (!target || target.kind !== 'vca') {
            return { admitted: false, reason: 'VCA assignment target must be a VCA track' };
        }
    }
    return { admitted: true, track };
}

function assessSetTrackVca(
    action: SetTrackVcaAction,
    resolveTrack: (trackId: string) => Track | null
): SetTrackVcaAssessment {
    const eligibility = assessEligibility(action, resolveTrack);
    if (!eligibility.admitted) {
        return eligibility;
    }
    const currentVcaId = eligibility.track.vcaGroupId ?? null;
    if (action.payload.expectedVcaTrackId !== undefined && currentVcaId !== action.payload.expectedVcaTrackId) {
        return { admitted: false, reason: null };
    }
    return eligibility;
}

export const handleSetTrackVca = createHandler<'setTrackVca'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedVcaTrackId !== undefined,
    validateSessionEntry: isSetTrackVcaSessionEntry,
    validate: (action, context) =>
        assessSetTrackVca(action, (trackId) => getPlannedTrackState(context, trackId)).admitted,
    validationRefusalReason: (action, context) => {
        const assessment = assessSetTrackVca(action, (trackId) => getPlannedTrackState(context, trackId));
        return assessment.admitted ? null : assessment.reason;
    },
    execute: (action) => {
        const assessment = assessSetTrackVca(action, readLiveTrack);
        if (!assessment.admitted) {
            return assessment.reason ? { status: 'conflict', reason: assessment.reason } : { status: 'conflict' };
        }
        if ((assessment.track.vcaGroupId ?? null) === action.payload.vcaTrackId) {
            return { status: 'no-write' };
        }
        const result = setTrackVca(action.payload.trackId, action.payload.vcaTrackId);
        if (!result.ok) {
            return { status: 'conflict', reason: result.reason };
        }
        return result.changed ? { status: 'written' } : { status: 'no-write' };
    },
    isNoop: (action) => {
        const assessment = assessSetTrackVca(action, readLiveTrack);
        return assessment.admitted && (assessment.track.vcaGroupId ?? null) === action.payload.vcaTrackId;
    },
    describe: (action, context) => {
        const label = action.payload.vcaTrackId === null ? 'Remove track from VCA' : 'Assign track to VCA';
        const resolveTrack = (trackId: string) =>
            context ? getPlannedTrackState(context, trackId) : readLiveTrack(trackId);
        const eligibility = assessEligibility(action, resolveTrack);
        if (!eligibility.admitted) {
            return { label, inverseAction: null };
        }
        const previousVcaId = eligibility.track.vcaGroupId ?? null;
        return {
            label,
            inverseAction: {
                type: 'setTrackVca',
                payload: {
                    trackId: action.payload.trackId,
                    vcaTrackId: previousVcaId,
                    expectedVcaTrackId: action.payload.vcaTrackId,
                },
            },
            redoAction: {
                type: 'setTrackVca',
                payload: {
                    trackId: action.payload.trackId,
                    vcaTrackId: action.payload.vcaTrackId,
                    expectedVcaTrackId: previousVcaId,
                },
            },
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
