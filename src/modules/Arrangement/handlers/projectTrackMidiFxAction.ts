import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { getTrackEligibility } from '../stores/trackEligibility';
import { type Track } from '../stores/trackStore';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export function projectAddedMidiFx(action: ActionOf<'addMidiFx'>, projected: Track): void {
    if (
        projected.id !== action.payload.trackId ||
        !getTrackEligibility(projected.kind).acceptsMidiFxAdd ||
        projected.kind !== 'midi'
    ) {
        return;
    }
    const nextMidiFx = [...projected.midiFx];
    let nextId = action.payload.fxId ?? '';
    if (action.payload.restore) {
        nextId = action.payload.restore.fx.id;
    }
    if (nextId !== '' && nextMidiFx.some((fx) => fx.id === nextId)) {
        return;
    }
    if (action.payload.restore) {
        const { fx, atIndex } = action.payload.restore;
        const index = Math.max(0, Math.min(nextMidiFx.length, atIndex));
        nextMidiFx.splice(index, 0, {
            id: fx.id,
            name: fx.name,
            type: fx.type,
            bypassed: fx.bypassed,
            parameterValues: structuredClone(fx.parameterValues),
        });
    } else {
        nextMidiFx.push({
            id: action.payload.fxId ?? '',
            name: action.payload.name ?? action.payload.fxType.toUpperCase(),
            type: action.payload.fxType,
            bypassed: false,
            parameterValues: {},
        });
    }
    projected.midiFx = nextMidiFx;
}

export function projectRemovedMidiFx(action: ActionOf<'removeMidiFx'>, projected: Track): void {
    if (projected.id !== action.payload.trackId || !getTrackEligibility(projected.kind).removesMidiFxProjectResidue) {
        return;
    }
    projected.midiFx = projected.midiFx.filter((fx) => fx.id !== action.payload.fxId);
}

export function projectBypassedMidiFx(action: ActionOf<'bypassMidiFx'>, projected: Track): void {
    if (projected.id !== action.payload.trackId || projected.kind !== 'midi') {
        return;
    }
    projected.midiFx = projected.midiFx.map((fx) =>
        fx.id === action.payload.fxId ? { ...fx, bypassed: action.payload.bypassed } : fx
    );
}

export function projectUpdatedMidiFxParam(action: ActionOf<'updateMidiFxParam'>, projected: Track): void {
    if (projected.id !== action.payload.trackId || projected.kind !== 'midi') {
        return;
    }
    projected.midiFx = projected.midiFx.map((fx) => {
        if (fx.id !== action.payload.fxId) {
            return fx;
        }
        const nextParameterValues: Record<string, number> = structuredClone(fx.parameterValues);
        if (action.payload.deleteParameter) {
            delete nextParameterValues[action.payload.paramId];
        } else {
            nextParameterValues[action.payload.paramId] = action.payload.value;
        }
        return { ...fx, parameterValues: nextParameterValues };
    });
}

export const midiFxTrackProjectionByActionType = {
    addMidiFx: projectAddedMidiFx,
    removeMidiFx: projectRemovedMidiFx,
    bypassMidiFx: projectBypassedMidiFx,
    updateMidiFxParam: projectUpdatedMidiFxParam,
};
