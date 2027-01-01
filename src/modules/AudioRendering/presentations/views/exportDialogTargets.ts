import { type DeliveryPreset } from '../../models/DeliveryTarget';
import { validateWavLoudnessReportPlan } from '../../useCases/audioExport/validateWavLoudnessReportPlan';
import { resolveDeliveryTargets } from '../../useCases/resolveDeliveryTargets';

import { type DeliveryDraft, type ExportMode, type PodcastMetadata } from './exportDialogDraft';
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

type ChosenTargetsInput = Omit<ExportDialogTargetPlanInput, 'includeWavLoudnessReports' | 'exportMode'>;

const targetDraftForId = (id: string, input: ChosenTargetsInput) => {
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

/** The targets an export writes: the ticked ones, or Custom while none is ticked. */
export const chosenTargetDrafts = (input: ChosenTargetsInput) => {
    const ids = input.selectedTargetIds.length > 0 ? input.selectedTargetIds : ['custom'];
    return ids.map((id) => targetDraftForId(id, input));
};

/** Stems, and more than one file, are delivered together: as a folder or one archive. */
export const requiresExportArchive = ({ mode, fileCount }: { mode: ExportMode; fileCount: number }): boolean =>
    mode === 'stems' || fileCount > 1;

export const resolveExportDialogTargetPlan = (input: ExportDialogTargetPlanInput) => {
    const targetPlan = resolveDeliveryTargets({
        sourceSampleRate: input.sourceSampleRate,
        targets: chosenTargetDrafts(input),
    });
    validateWavLoudnessReportPlan({
        includeWavLoudnessReports: input.includeWavLoudnessReports,
        exportMode: input.exportMode,
        targets: targetPlan,
    });
    return targetPlan;
};

/** Whether the chosen targets' formats, channels and sample rates could carry loudness reports. */
export const allowsWavLoudnessReports = (input: ChosenTargetsInput): boolean => {
    const targets = chosenTargetDrafts(input).map(({ settings }) => {
        const { formats, channels, sampleRate } = settings;
        // Until the source rate is known, only the formats and channels can rule reports out.
        const knownRate = sampleRate === 'source' ? (input.sourceSampleRate ?? 48000) : sampleRate;
        return { formats, channels, sampleRate: knownRate };
    });
    try {
        validateWavLoudnessReportPlan({ includeWavLoudnessReports: true, exportMode: 'stems', targets });
        return true;
    } catch {
        return false;
    }
};
