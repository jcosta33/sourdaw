import { createHandler } from '#/utils/createHandler';

import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';
import { hasAnyProjectEntityIdCollision, hasProjectEntityIdCollision } from '../projectEntityIdCollision';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isCreateTrackAlternativeSessionEntry } from './isTrackAlternativeSessionEntries';

type TrackState = NonNullable<ReturnType<typeof getTrackStoreState>>;
type Track = TrackState['tracks'][number];
type Clip = Track['clips'][number];
type TrackAlternative = Track['alternatives'][number];

type CreateTrackAlternativeAction = {
    payload: {
        trackId: string;
        name: string;
        duplicateActive: boolean;
        alternativeId?: string;
        expectedActiveAlternativeId?: string;
    };
};

// Mirror of handleDuplicateClip's ensureTargetClipId: the inverse needs the new
// alternative's id before execute runs, so describe mints it onto the payload
// and execute reuses it (describe always runs before execute).
function ensureAlternativeId(action: CreateTrackAlternativeAction): string {
    if (action.payload.alternativeId) {
        return action.payload.alternativeId;
    }
    const alternativeId = `alt-${crypto.randomUUID()}`;
    action.payload.alternativeId = alternativeId;
    return alternativeId;
}

function isValidAlternativeCollection(value: unknown): value is TrackAlternative[] {
    if (!Array.isArray(value)) {
        return false;
    }

    try {
        const alternativeIds = new Set<string>();
        for (const candidate of value) {
            if (candidate === null || typeof candidate !== 'object') {
                return false;
            }

            const id: unknown = Reflect.get(candidate, 'id');
            const clips: unknown = Reflect.get(candidate, 'clips');
            if (typeof id !== 'string' || id.length === 0 || !Array.isArray(clips) || alternativeIds.has(id)) {
                return false;
            }
            alternativeIds.add(id);
        }
    } catch {
        return false;
    }

    return true;
}

function alternativeCreationIdsCollide(newAltId: string, newClips: readonly Clip[]): boolean {
    return hasAnyProjectEntityIdCollision([newAltId, ...newClips.map((clip) => clip.id)]);
}

function resolveEligibleCreateTarget(
    action: CreateTrackAlternativeAction
): { state: TrackState; targetTrack: Track } | null {
    const { trackId, name, duplicateActive, alternativeId, expectedActiveAlternativeId } = action.payload;
    if (typeof name !== 'string' || typeof duplicateActive !== 'boolean') {
        return null;
    }

    const resolution = resolveEligibleClipWriteTarget({ trackId });
    if (resolution.status !== 'eligible') {
        return null;
    }

    const state = getTrackStoreState();
    if (!state) {
        return null;
    }

    const targetTrack = state.tracks.find((track) => track.id === resolution.trackId);
    if (
        !targetTrack ||
        !Array.isArray(targetTrack.clips) ||
        !isValidAlternativeCollection(targetTrack.alternatives) ||
        typeof targetTrack.activeAlternativeId !== 'string' ||
        targetTrack.activeAlternativeId.length === 0
    ) {
        return null;
    }

    const activeAlternatives = targetTrack.alternatives.filter(
        (alternative) => alternative.id === targetTrack.activeAlternativeId
    );
    if (activeAlternatives.length !== 1) {
        return null;
    }

    if (expectedActiveAlternativeId !== undefined && targetTrack.activeAlternativeId !== expectedActiveAlternativeId) {
        return null;
    }
    if (
        alternativeId !== undefined &&
        targetTrack.alternatives.some((alternative) => alternative.id === alternativeId)
    ) {
        return null;
    }

    return { state, targetTrack };
}

function findCreateRefusal(action: CreateTrackAlternativeAction): string | null {
    const { trackId, name, duplicateActive, alternativeId, expectedActiveAlternativeId } = action.payload;
    if (typeof name !== 'string' || typeof duplicateActive !== 'boolean') {
        return 'Invalid track alternative parameters';
    }
    const resolution = resolveEligibleClipWriteTarget({ trackId });
    if (resolution.status !== 'eligible') {
        return `Track "${trackId}" cannot create alternatives`;
    }
    const state = getTrackStoreState();
    const targetTrack = state?.tracks.find((track) => track.id === resolution.trackId);
    if (!targetTrack) {
        return `Track "${trackId}" does not exist`;
    }
    if (expectedActiveAlternativeId !== undefined && targetTrack.activeAlternativeId !== expectedActiveAlternativeId) {
        return `Track "${trackId}" active alternative has changed`;
    }
    if (
        alternativeId !== undefined &&
        Array.isArray(targetTrack.alternatives) &&
        targetTrack.alternatives.some((alternative) => alternative.id === alternativeId)
    ) {
        return `Alternative "${alternativeId}" already exists on track "${trackId}"`;
    }
    if (!resolveEligibleCreateTarget(action)) {
        return `Track "${trackId}" alternatives are invalid`;
    }
    return null;
}

export const handleCreateTrackAlternative = createHandler<'createTrackAlternative'>({
    canReportConflict: true,
    validate: (action, context) => {
        if (resolveEligibleCreateTarget(action) === null) {
            return false;
        }
        return !hasProjectEntityIdCollision(ensureAlternativeId(action), context);
    },
    validationRefusalReason: findCreateRefusal,
    compensationRefusalReason: findCreateRefusal,
    canReapplyAfterDivergence: (action) =>
        typeof action.payload.expectedActiveAlternativeId === 'string' &&
        action.payload.expectedActiveAlternativeId.length > 0 &&
        typeof action.payload.alternativeId === 'string' &&
        action.payload.alternativeId.length > 0,
    execute: (action) => {
        const guarded = action.payload.expectedActiveAlternativeId !== undefined;
        const refuse = () => (guarded ? ({ status: 'conflict' } as const) : toHandlerExecutionResult(false));
        const target = resolveEligibleCreateTarget(action);
        if (!target) {
            return refuse();
        }
        const { state, targetTrack } = target;
        const { name, duplicateActive } = action.payload;

        const newAltId = ensureAlternativeId(action);
        if (targetTrack.alternatives.some((alternative) => alternative.id === newAltId)) {
            return refuse();
        }

        let newClips: Clip[] = [];
        if (duplicateActive) {
            newClips = targetTrack.clips.map((context) => ({ ...context, id: `clip-${crypto.randomUUID()}` }));
        }
        if (alternativeCreationIdsCollide(newAltId, newClips)) {
            return { status: 'conflict' };
        }

        const newAlternative: TrackAlternative = {
            id: newAltId,
            name,
            clips: newClips,
        };

        const updatedAlternatives = targetTrack.alternatives.map((alternative) => {
            if (alternative.id === targetTrack.activeAlternativeId) {
                return { ...alternative, clips: [...targetTrack.clips] };
            }
            return alternative;
        });
        updatedAlternatives.push(newAlternative);

        const updatedTrack: Track = {
            ...targetTrack,
            alternatives: updatedAlternatives,
            activeAlternativeId: newAltId,
            clips: newClips,
        };

        setTrackStoreState({
            ...state,
            tracks: state.tracks.map((track) => (track.id === targetTrack.id ? updatedTrack : track)),
        });

        return toHandlerExecutionResult(true);
    },
    describe: (action) => {
        // Undo deletes the newly created alternative and falls back to the
        // pre-create active alternative (NOT deleteTrackAlternative's default
        // first-in-list fallback — that could restore the wrong active index).
        const prevActiveId = getTrackStoreState()?.tracks.find(
            (track) => track.id === action.payload.trackId
        )?.activeAlternativeId;
        if (
            typeof prevActiveId !== 'string' ||
            prevActiveId.length === 0 ||
            typeof action.payload.name !== 'string' ||
            typeof action.payload.duplicateActive !== 'boolean'
        ) {
            return { label: 'Create Alternative', inverseAction: null };
        }
        const newAltId = ensureAlternativeId(action);
        return {
            label: 'Create Alternative',
            inverseAction: {
                type: 'deleteTrackAlternative',
                payload: {
                    trackId: action.payload.trackId,
                    alternativeId: newAltId,
                    fallbackAlternativeId: prevActiveId,
                    expectedActiveAlternativeId: newAltId,
                },
            },
            redoAction: {
                type: 'createTrackAlternative',
                payload: {
                    ...action.payload,
                    alternativeId: newAltId,
                    expectedActiveAlternativeId: prevActiveId,
                },
            },
        };
    },
    validateSessionEntry: isCreateTrackAlternativeSessionEntry,
    undoable: true,
});
