import { type SoloMode, type Track } from '#/modules/Arrangement/stores';
import { type AutomationLane } from '#/modules/Automation/stores';
import { listToasterPatternsOutsideArrangement } from '#/modules/Toaster/useCases';

import { type ExportMode } from './exportDialogDraft';
import { getBrowserExportDescriptionId, isBrowserExportUnavailable } from './exportDialogText';

export type ToasterPatternAdvisory = ReturnType<typeof listToasterPatternsOutsideArrangement>[number];

export type ExportDialogViewInput = {
    transport: { loopStart: number; loopEnd: number };
    clipSelection: { marqueeSelection: { startBeat: number; endBeat: number } | null };
    tracksState: { tracks: Track[] };
    soloModeState: { soloMode: SoloMode };
    automation: { lanes: AutomationLane[] };
    midi: { notesByClipId: Parameters<typeof listToasterPatternsOutsideArrangement>[0]['notesByClipId'] };
    mode: ExportMode;
};

export type ExportDialogViewData = {
    loopAvailable: boolean;
    marqueeAvailable: boolean;
    loopStart: number;
    loopEnd: number;
    marqueeSelection: { startBeat: number; endBeat: number } | null;
    tracks: Track[];
    soloMode: SoloMode;
    automationLanes: AutomationLane[];
    audioTracks: Track[];
    unbakedToasterPatterns: ToasterPatternAdvisory[];
    browserExportUnavailable: boolean;
    browserExportDescriptionId: string | undefined;
};

export const createExportDialogViewData = (input: ExportDialogViewInput): ExportDialogViewData => {
    const loopAvailable = input.transport.loopEnd > input.transport.loopStart;
    const audioTracks = input.tracksState.tracks.filter((track) => track.kind === 'audio');
    const unbakedToasterPatterns = listToasterPatternsOutsideArrangement({
        tracks: input.tracksState.tracks,
        notesByClipId: input.midi.notesByClipId,
    });
    const browserExportUnavailable = isBrowserExportUnavailable(input.mode);
    return {
        loopAvailable,
        marqueeAvailable: input.clipSelection.marqueeSelection !== null,
        loopStart: input.transport.loopStart,
        loopEnd: input.transport.loopEnd,
        marqueeSelection: input.clipSelection.marqueeSelection,
        tracks: input.tracksState.tracks,
        soloMode: input.soloModeState.soloMode,
        automationLanes: input.automation.lanes,
        audioTracks,
        unbakedToasterPatterns,
        browserExportUnavailable,
        browserExportDescriptionId: getBrowserExportDescriptionId(browserExportUnavailable),
    };
};
