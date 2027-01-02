import {
    type ClipSongGridOriginInput,
    resolveLoopedOffsetBeats,
    unstoredLoopLengthEntry,
} from '#/utils/clipLoopOrigin';
import { type AppAction } from '#/utils/handlerContract';

type LoopRestoration = Extract<AppAction, { type: 'restoreClipLoop' }>['payload']['replacement'];

function resolveTrimLoopOrigin(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipStart' }>,
    nextStartBeat: number
): number | undefined {
    let explicitAnchor = action.payload.loopOriginBeat;
    if (action.payload.appliedLoopOriginBeat !== undefined) {
        explicitAnchor = action.payload.appliedLoopOriginBeat;
    }
    if (explicitAnchor === null) {
        return undefined;
    }
    if (explicitAnchor !== undefined && Number.isFinite(explicitAnchor)) {
        return explicitAnchor;
    }
    if (projected.loopOriginBeat !== undefined) {
        return projected.loopOriginBeat;
    }
    return projected.loopEnabled === true && nextStartBeat >= projected.startBeat ? projected.startBeat : undefined;
}

function resolveTrimMidiOffset(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipStart' }>,
    nextStartBeat: number
): number | undefined {
    if (action.payload.midiOffsetBeats === null) {
        return undefined;
    }
    if (action.payload.midiOffsetBeats !== undefined && Number.isFinite(action.payload.midiOffsetBeats)) {
        return action.payload.midiOffsetBeats;
    }
    const rawOffsetBeats = (projected.midiOffsetBeats ?? 0) + (nextStartBeat - projected.startBeat);
    return resolveLoopedOffsetBeats({
        offsetBeats: rawOffsetBeats,
        loopEnabled: projected.loopEnabled ?? false,
        clipDurationBeats: (projected.endBeat ?? nextStartBeat) - nextStartBeat,
        configuredLoopLengthBeats: projected.loopLength,
    });
}

function projectTrimClipStart(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipStart' }>
): ClipSongGridOriginInput {
    if (projected.endBeat === undefined || !(action.payload.newStartBeat < projected.endBeat)) {
        return projected;
    }
    const nextStartBeat = Math.max(0, action.payload.newStartBeat);
    return {
        ...projected,
        startBeat: nextStartBeat,
        midiOffsetBeats: resolveTrimMidiOffset(projected, action, nextStartBeat),
        loopOriginBeat: resolveTrimLoopOrigin(projected, action, nextStartBeat),
    };
}

function resolveLoopLengthForEndTrim(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipEnd' }>
): number | undefined {
    const nextLength = action.payload.loopChange?.to.loopLength;
    if (nextLength !== undefined) {
        if (nextLength === null) {
            return undefined;
        }
        return Number.isFinite(nextLength) && nextLength > 0 ? nextLength : projected.loopLength;
    }
    if (projected.loopEnabled === true && projected.endBeat !== undefined) {
        const entry = unstoredLoopLengthEntry({
            startBeat: projected.startBeat,
            endBeat: projected.endBeat,
            loopLength: projected.loopLength,
        });
        return 'loopLength' in entry ? entry.loopLength : projected.loopLength;
    }
    return projected.loopLength;
}

function resolveLoopOriginForEndTrim(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipEnd' }>
): number | undefined {
    const nextOrigin = action.payload.loopChange?.to.loopOriginBeat;
    if (nextOrigin === undefined) {
        return projected.loopOriginBeat;
    }
    if (nextOrigin === null) {
        return undefined;
    }
    return Number.isFinite(nextOrigin) ? nextOrigin : projected.loopOriginBeat;
}

function projectTrimClipEnd(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'trimClipEnd' }>
): ClipSongGridOriginInput {
    if (!Number.isFinite(action.payload.newEndBeat) || !(action.payload.newEndBeat > projected.startBeat)) {
        return projected;
    }
    return {
        ...projected,
        endBeat: action.payload.newEndBeat,
        loopLength: resolveLoopLengthForEndTrim(projected, action),
        loopOriginBeat: resolveLoopOriginForEndTrim(projected, action),
    };
}

function projectRecordedSlip(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'slipClipContent' }>
): ClipSongGridOriginInput {
    let nextLoopOriginBeat = projected.loopOriginBeat;
    if (action.payload.loopOriginBeat === null) {
        nextLoopOriginBeat = undefined;
    } else if (action.payload.loopOriginBeat !== undefined && Number.isFinite(action.payload.loopOriginBeat)) {
        nextLoopOriginBeat = action.payload.loopOriginBeat;
    }
    return { ...projected, midiOffsetBeats: action.payload.offset, loopOriginBeat: nextLoopOriginBeat };
}

function resolveSlipLoopOrigin(
    projected: ClipSongGridOriginInput,
    nextMidiOffsetBeats: number,
    oldOffset: number
): number | undefined {
    if (
        projected.loopEnabled === true &&
        projected.loopOriginBeat !== undefined &&
        Number.isFinite(projected.loopOriginBeat)
    ) {
        return projected.loopOriginBeat - (nextMidiOffsetBeats - oldOffset);
    }
    return projected.loopOriginBeat;
}

function projectSlipClipContent(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'slipClipContent' }>
): ClipSongGridOriginInput {
    if (
        action.payload.clipType !== 'midi' ||
        projected.endBeat === undefined ||
        !Number.isFinite(action.payload.offset)
    ) {
        return projected;
    }
    if (action.payload.rowLiftBeats !== undefined) {
        return projectRecordedSlip(projected, action);
    }
    const oldOffset = projected.midiOffsetBeats ?? 0;
    const nextMidiOffsetBeats = resolveLoopedOffsetBeats({
        offsetBeats: action.payload.offset,
        loopEnabled: projected.loopEnabled ?? false,
        clipDurationBeats: projected.endBeat - projected.startBeat,
        configuredLoopLengthBeats: projected.loopLength,
    });
    return {
        ...projected,
        midiOffsetBeats: nextMidiOffsetBeats,
        loopOriginBeat: resolveSlipLoopOrigin(projected, nextMidiOffsetBeats, oldOffset),
    };
}

function projectSetClipLoop(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'setClipLoop' }>
): ClipSongGridOriginInput {
    const enabled = action.payload.enabled;
    const nextLoopOriginBeat = enabled === true ? projected.startBeat : projected.loopOriginBeat;
    let nextLoopLength = projected.loopLength;
    const hasUsableLoopLength = projected.loopLength !== undefined && projected.loopLength > 0;
    if (enabled === true && !hasUsableLoopLength && projected.endBeat !== undefined) {
        const clipDurationBeats = projected.endBeat - projected.startBeat;
        if (clipDurationBeats > 0) {
            nextLoopLength = clipDurationBeats;
        }
    }
    return { ...projected, loopEnabled: enabled, loopOriginBeat: nextLoopOriginBeat, loopLength: nextLoopLength };
}

function resolveRestoredLoopOrigin(
    projected: ClipSongGridOriginInput,
    replacement: LoopRestoration
): number | undefined {
    const next = replacement.loopOriginBeat;
    if (next === null) {
        return undefined;
    }
    if (next !== undefined) {
        return Number.isFinite(next) ? next : projected.loopOriginBeat;
    }
    if (replacement.present && replacement.enabled === true) {
        return projected.startBeat;
    }
    return projected.loopOriginBeat;
}

function resolveRestoredLoopLength(
    projected: ClipSongGridOriginInput,
    replacement: LoopRestoration
): number | undefined {
    const next = replacement.loopLength;
    if (next === null) {
        return undefined;
    }
    if (next !== undefined && Number.isFinite(next) && next > 0) {
        return next;
    }
    return projected.loopLength;
}

function projectRestoreClipLoop(
    projected: ClipSongGridOriginInput,
    action: Extract<AppAction, { type: 'restoreClipLoop' }>
): ClipSongGridOriginInput {
    const { replacement } = action.payload;
    return {
        ...projected,
        loopEnabled: replacement.present ? replacement.enabled : undefined,
        loopOriginBeat: resolveRestoredLoopOrigin(projected, replacement),
        loopLength: resolveRestoredLoopLength(projected, replacement),
    };
}

function projectClipLoopAction(
    projected: ClipSongGridOriginInput,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput {
    if (action.type === 'setClipLoop') {
        return action.payload.clipId === clipId ? projectSetClipLoop(projected, action) : projected;
    }
    if (action.type === 'restoreClipLoop') {
        return action.payload.clipId === clipId ? projectRestoreClipLoop(projected, action) : projected;
    }
    if (action.type === 'setClipLoopLength' && action.payload.clipId === clipId) {
        const length = action.payload.loopLength;
        return Number.isFinite(length) && length > 0 ? { ...projected, loopLength: length } : projected;
    }
    return projected;
}

export function projectClipEditActionForGridOrigin(
    projected: ClipSongGridOriginInput,
    action: AppAction,
    clipId: string
): ClipSongGridOriginInput {
    if (action.type === 'trimClipStart') {
        return action.payload.clipId === clipId ? projectTrimClipStart(projected, action) : projected;
    }
    if (action.type === 'trimClipEnd') {
        return action.payload.clipId === clipId ? projectTrimClipEnd(projected, action) : projected;
    }
    if (action.type === 'slipClipContent') {
        return action.payload.clipId === clipId ? projectSlipClipContent(projected, action) : projected;
    }
    return projectClipLoopAction(projected, action, clipId);
}
