import {
    ADMITTED,
    assessLevelResolution,
    type LevelAssessment,
    METRONOME_LEVEL_LAW,
    REFUSED_BY_GUARD,
    resolveLevelFields,
} from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { setMetronomeVolume } from '../../useCases/transportControls/setMetronomeVolume';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isSetMetronomeVolumeSessionEntry } from './isTransportSettingSessionEntry';

type SetMetronomeVolumeAction = Extract<AppAction, { type: 'setMetronomeVolume' }>;

function normalizeZero(value: number): number {
    return value === 0 ? 0 : value;
}

function clampMetronomeVolume(volume: number): number {
    return normalizeZero(Math.max(0, Math.min(1, volume)));
}

function matchesExpectedVolume(current: number, expectedVolume: number | undefined): boolean {
    if (expectedVolume === undefined) {
        return true;
    }
    return Number.isFinite(expectedVolume) && normalizeZero(current) === normalizeZero(expectedVolume);
}

function requestedVolume(action: SetMetronomeVolumeAction, current: number) {
    return resolveLevelFields(
        { linear: action.payload.volume, absoluteDb: action.payload.volumeDb, deltaDb: action.payload.deltaDb },
        current,
        METRONOME_LEVEL_LAW
    );
}

function assessRequest(action: SetMetronomeVolumeAction): LevelAssessment {
    const current = getTransportState()?.metronomeVolume;
    if (current === undefined) {
        return ADMITTED;
    }
    if (!matchesExpectedVolume(current, action.payload.expectedVolume)) {
        return REFUSED_BY_GUARD;
    }
    return assessLevelResolution(requestedVolume(action, current));
}

export const handleSetMetronomeVolume = createHandler<'setMetronomeVolume'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedVolume !== undefined && Number.isFinite(action.payload.expectedVolume),
    batchExecution: 'singleton',
    validate: (action) => assessRequest(action).admitted,
    validationRefusalReason: (action) => {
        const assessment = assessRequest(action);
        return assessment.admitted ? null : assessment.reason;
    },
    execute: (action) => {
        const current = getTransportState()?.metronomeVolume;
        if (current === undefined) {
            return { status: 'no-write' };
        }
        if (!matchesExpectedVolume(current, action.payload.expectedVolume)) {
            return { status: 'conflict' };
        }
        const requested = requestedVolume(action, current);
        if (!requested.ok) {
            return { status: 'conflict', reason: requested.reason };
        }
        setMetronomeVolume(requested.linear);
        return { status: 'written' };
    },
    isNoop: (action) => {
        const current = getTransportState()?.metronomeVolume;
        if (current === undefined) {
            return false;
        }
        if (!matchesExpectedVolume(current, action.payload.expectedVolume)) {
            return false;
        }
        const requested = requestedVolume(action, current);
        return requested.ok && normalizeZero(current) === clampMetronomeVolume(requested.linear);
    },
    describe: (action) => {
        const current = getTransportState()?.metronomeVolume;
        if (current === undefined) {
            return { label: 'Set metronome volume', inverseAction: null };
        }
        const requested = requestedVolume(action, current);
        if (!requested.ok) {
            return { label: 'Set metronome volume', inverseAction: null };
        }
        const previous = clampMetronomeVolume(current);
        const volume = clampMetronomeVolume(requested.linear);
        return {
            label: `Set metronome volume to ${Math.round(volume * 100)}%`,
            inverseAction: { type: 'setMetronomeVolume', payload: { volume: previous, expectedVolume: volume } },
            redoAction: { type: 'setMetronomeVolume', payload: { volume, expectedVolume: previous } },
        };
    },
    undoable: true,
    validateSessionEntry: isSetMetronomeVolumeSessionEntry,
});
