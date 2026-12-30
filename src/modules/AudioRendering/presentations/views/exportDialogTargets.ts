import { type DeliveryPreset } from '../../models/DeliveryTarget';
import {
    WAV_LOUDNESS_REPORT_REFUSAL,
    validateWavLoudnessReportPlan,
} from '../../useCases/audioExport/validateWavLoudnessReportPlan';
import { resolveDeliveryTargets } from '../../useCases/resolveDeliveryTargets';

import { type DeliveryDraft, type PodcastMetadata } from './exportDialogDraft';
import { resolveExportBitDepths } from './resolveExportBitDepths';
import { resolveExportDither } from './resolveExportDither';

export type ExportDialogTargetPlanInput = {
    selectedTargetIds: readonly string[];
    customDraft: DeliveryDraft;
    targetDrafts: Record<string, DeliveryDraft>;
    podcastMetadata: PodcastMetadata;
    deliveryPresets: readonly DeliveryPreset[];
    sourceSampleRate: number | undefined;
    includeWavLoudnessReports: boolean;
    exportMode: 'mixdown' | 'stems';
};

const targetDraftForId = (id: string, input: ExportDialogTargetPlanInput) => {
    const draft = id === 'custom' ? input.customDraft : input.targetDrafts[id];
    if (!draft) {
        throw new Error('Delivery target settings are unavailable.');
    }
    const settings = {
        ...draft.settings,
        bitDepth: resolveExportBitDepths({
            formats: new Set(draft.settings.formats),
            selectedBitDepth: draft.settings.bitDepth,
        }).bitDepth,
    };
    let metadata: PodcastMetadata | undefined;
    if (id === 'podcast-rss-mp3') {
        metadata = {
            title: input.podcastMetadata.title,
            artist: input.podcastMetadata.artist,
            description: input.podcastMetadata.description,
        };
    }
    return {
        id,
        name: input.deliveryPresets.find((preset) => preset.id === id)?.name ?? 'Custom',
        settings,
        dither: resolveExportDither(draft.dither),
        metadata,
    };
};

export const resolveExportDialogTargetPlan = (input: ExportDialogTargetPlanInput) => {
    const ids = input.selectedTargetIds.length > 0 ? input.selectedTargetIds : ['custom'];
    const targetPlan = resolveDeliveryTargets({
        sourceSampleRate: input.sourceSampleRate,
        targets: ids.map((id) => targetDraftForId(id, input)),
    });
    validateWavLoudnessReportPlan({
        includeWavLoudnessReports: input.includeWavLoudnessReports,
        exportMode: input.exportMode,
        targets: targetPlan,
    });
    return targetPlan;
};

/** Whether the chosen targets could carry loudness reports. A plan that fails for another reason does not say no. */
export const allowsWavLoudnessReports = (
    input: Omit<ExportDialogTargetPlanInput, 'includeWavLoudnessReports' | 'exportMode'>
): boolean => {
    try {
        resolveExportDialogTargetPlan({ ...input, includeWavLoudnessReports: true, exportMode: 'stems' });
        return true;
    } catch (error) {
        return !(error instanceof Error) || error.message !== WAV_LOUDNESS_REPORT_REFUSAL;
    }
};
