import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type MacroReplayIdMappings } from './MacroReplayIdMappings';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

type ClipCreateResult = {
    recordedId: string | undefined;
    remember: (recordedId: string, generatedId: string) => void;
};

export function beginAddClipCreate(action: ActionOf<'addClip'>, mappings: MacroReplayIdMappings): ClipCreateResult {
    const recordedId = action.payload.id;
    delete action.payload.id;
    return {
        recordedId,
        remember: (recorded, generated) => {
            mappings.clipIds.set(recorded, generated);
        },
    };
}

export function beginDuplicateClipCreate(
    action: ActionOf<'duplicateClip' | 'duplicateClipToNextBar' | 'duplicateClipAt'>,
    mappings: MacroReplayIdMappings
): ClipCreateResult {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
    const recordedId = action.payload.targetClipId;
    delete action.payload.targetClipId;
    return {
        recordedId,
        remember: (recorded, generated) => {
            mappings.clipIds.set(recorded, generated);
        },
    };
}

export function beginPatternInstanceCreate(
    action: ActionOf<'createPatternInstance'>,
    mappings: MacroReplayIdMappings
): ClipCreateResult {
    action.payload.sourceClipId = mappings.clipIds.get(action.payload.sourceClipId) ?? action.payload.sourceClipId;
    const recordedId = action.payload.targetClipId;
    delete action.payload.targetClipId;
    return {
        recordedId,
        remember: (recorded, generated) => {
            mappings.clipIds.set(recorded, generated);
        },
    };
}

export function beginSplitClipCreate(action: ActionOf<'splitClip'>, mappings: MacroReplayIdMappings): ClipCreateResult {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
    const recordedId = action.payload.rightClipId;
    delete action.payload.rightClipId;
    return {
        recordedId,
        remember: (recorded, generated) => {
            mappings.clipIds.set(recorded, generated);
        },
    };
}

export function beginGlueClipsCreate(action: ActionOf<'glueClips'>, mappings: MacroReplayIdMappings): ClipCreateResult {
    action.payload.clipIds = action.payload.clipIds.map((clipId) => mappings.clipIds.get(clipId) ?? clipId);
    const recordedId = action.payload.targetClipId;
    delete action.payload.targetClipId;
    return {
        recordedId,
        remember: (recorded, generated) => {
            mappings.clipIds.set(recorded, generated);
        },
    };
}
