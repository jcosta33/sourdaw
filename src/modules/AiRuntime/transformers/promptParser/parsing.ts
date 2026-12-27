/**
 * Transformer: exact preset-command matching and preset context projection.
 * No I/O — maps exact preset labels/aliases to RuntimeAction arrays.
 */

import { PRESET_ACTIONS, type PresetContext } from '../../models/PresetActions/Registry';
import { presetMayEmitByActionType } from '../../models/PresetMayEmitByActionType';
import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction } from '../../models/RuntimeAction';
import { getAvailablePresets } from '../../services/fuzzySearch';

export const MAX_DETERMINISTIC_TRACK_CREATIONS = 32;

function normalizeCommandText(value: string): string {
    return value.trim().toLocaleLowerCase().replaceAll(/\s+/gu, ' ');
}

export function tryPresetMatch(normalized: string, context: PresetContext): RuntimeAction[] {
    const command = normalizeCommandText(normalized);
    const matches = PRESET_ACTIONS.filter((preset) =>
        [preset.label, ...(preset.commandAliases ?? [])].some(
            (candidate) => normalizeCommandText(candidate) === command
        )
    );
    if (matches.length !== 1) {
        return [];
    }

    const preset = matches[0]!;
    if (!getAvailablePresets(context).includes(preset)) {
        return [];
    }
    const result = preset.buildAction(context);
    if (result === null) {
        return [];
    }
    const actions = Array.isArray(result) ? result : [result];
    if (
        actions.some(
            (action) =>
                !Object.hasOwn(presetMayEmitByActionType, action.type) || !presetMayEmitByActionType[action.type]
        )
    ) {
        return [];
    }
    return actions;
}

export function buildPresetContext(context: ProjectContext): PresetContext {
    const selectedTrack = context.tracks.find((track) => track.id === context.selectedTrackId);
    const selectedClip =
        selectedTrack?.clips.find((clip) => clip.id === context.selectedClipId) ??
        context.tracks.flatMap((track) => track.clips).find((clip) => clip.id === context.selectedClipId);

    return {
        selectedTrackId: context.selectedTrackId ?? undefined,
        selectedTrackKind: selectedTrack?.kind,
        selectedClipId: context.selectedClipId ?? undefined,
        selectedClipType: selectedClip?.type,
        trackCount: context.tracks.length,
        selectedTrackSoloSafe: selectedTrack?.soloSafe,
        loopEnabled: context.isLooping,
        metronomeEnabled: context.metronomeEnabled,
        countInEnabled: context.countInEnabled,
        preRollEnabled: context.preRollEnabled,
    };
}
