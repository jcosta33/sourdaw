import { type SoloMode, type Track } from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';
import { getAudioContext, getAutoDetectedTailSeconds } from '#/modules/AudioEngine/useCases';
import { type AutomationLane } from '#/modules/Automation/stores';

import { type DeliveryPreset, type DeliverySettings } from '../../models/DeliveryTarget';
import {
    MAX_EXPORT_TARGET_LUFS,
    MAX_MANUAL_TAIL_SECONDS,
    MIN_EXPORT_TARGET_LUFS,
    R128_CEILING_DB_TP,
    R128_TARGET_LUFS,
    type ExportDither,
    type ExportFormat,
    type ExportSettings,
} from '../../models/ExportSettings';
import { applyDeliveryPreset } from '../../useCases/applyDeliveryPreset';

export type ExportMode = 'mixdown' | 'stems' | 'render-to-clip';
export type ExportRange = 'project' | 'loop' | 'marquee';

export type DeliveryDraft = { settings: DeliverySettings; dither: ExportDither };
export type PodcastMetadata = { title: string; artist: string; description: string };

export type TailDetectionSnapshot = {
    tracks: readonly Track[];
    soloMode: SoloMode;
    automationLanes: readonly AutomationLane[];
    hostedTailSamplesByInstanceId: Readonly<Record<string, number>>;
    engineSampleRate: number | null;
};

export type ExportRangeContext = {
    range: ExportRange;
    loopAvailable: boolean;
    loopStart: number;
    loopEnd: number;
    marqueeSelection: { startBeat: number; endBeat: number } | null;
};

export const DEFAULT_EXPORT_TAIL_SECONDS = 2;
export const EMPTY_PROJECT_EXPORT_BEATS = 16;

/** The engine context can still be absent before the first gesture despite its declared type. */
export const readExportAudioContext = (): AudioContext | null => getAudioContext();

export const clampManualTailSeconds = (tailSeconds: number): number =>
    Math.max(0, Math.min(MAX_MANUAL_TAIL_SECONDS, tailSeconds));

const initialDeliveryBitDepth = (bitDepth: number): DeliveryDraft['settings']['bitDepth'] => {
    if (bitDepth === 16) {
        return 16;
    }
    if (bitDepth === 32) {
        return 32;
    }
    return 24;
};

export const createInitialDeliveryDraft = (defaults: ExportSettings): DeliveryDraft => ({
    settings: {
        formats: [...defaults.formats],
        sampleRate: defaults.sampleRate,
        bitDepth: initialDeliveryBitDepth(defaults.bitDepth),
        channels: defaults.channels ?? 2,
        mp3BitRate: defaults.mp3BitRate,
        normalization: defaults.normalization,
        targetLufs: defaults.targetLufs ?? R128_TARGET_LUFS,
        ceilingDbTp: defaults.ceilingDbTp ?? R128_CEILING_DB_TP,
    },
    dither: defaults.dither,
});

export const createPresetDeliveryDraft = (preset: DeliveryPreset, dither: ExportDither): DeliveryDraft => ({
    settings: applyDeliveryPreset({ preset }),
    dither,
});

export const toggleExportFormat = (settings: DeliverySettings, format: ExportFormat): DeliverySettings => {
    const next = new Set(settings.formats);
    if (next.has(format) && next.size > 1) {
        next.delete(format);
    } else {
        next.add(format);
    }
    return { ...settings, formats: [...next] };
};

export const withExportBitDepth = (settings: DeliverySettings, depth: number): DeliverySettings | null => {
    if (depth !== 16 && depth !== 24 && depth !== 32) {
        return null;
    }
    return { ...settings, bitDepth: depth };
};

export const withTargetLufs = (settings: DeliverySettings, value: number): DeliverySettings | null => {
    if (!Number.isFinite(value) || value < MIN_EXPORT_TARGET_LUFS || value > MAX_EXPORT_TARGET_LUFS) {
        return null;
    }
    return { ...settings, targetLufs: value };
};

export const withCeilingDbTp = (settings: DeliverySettings, value: number): DeliverySettings | null => {
    if (!Number.isFinite(value) || value < -20 || value > 0) {
        return null;
    }
    return { ...settings, ceilingDbTp: value };
};

export const withChannelsSetting = (settings: DeliverySettings, channels: string): DeliverySettings => ({
    ...settings,
    channels: channels === '1' ? 1 : 2,
});

export const resolveExportRange = (
    input: ExportRangeContext & { tracks: readonly Track[] }
): { startBeat: number; durationBeats: number } => {
    const clipEndBeats = input.tracks.flatMap((track) => track.clips.map((clip) => clip.endBeat));
    const projectBeats = clipEndBeats.length > 0 ? Math.max(...clipEndBeats) : EMPTY_PROJECT_EXPORT_BEATS;
    if (input.range === 'loop' && input.loopAvailable) {
        return {
            startBeat: input.loopStart,
            durationBeats: Math.max(0.0001, input.loopEnd - input.loopStart),
        };
    }
    if (input.range === 'marquee' && input.marqueeSelection) {
        const selection = input.marqueeSelection;
        return {
            startBeat: selection.startBeat,
            durationBeats: Math.max(0.0001, selection.endBeat - selection.startBeat),
        };
    }
    return { startBeat: 0, durationBeats: projectBeats };
};

export const resolveEffectiveTailSeconds = (input: {
    autoTail: boolean;
    tailSeconds: number;
    honorMuted: boolean;
    snapshot: TailDetectionSnapshot;
}): number => {
    if (!input.autoTail) {
        return clampManualTailSeconds(input.tailSeconds);
    }
    // The estimator already caps the detected tail at its own ceiling. Re-clamping
    // here to a second, lower number is what used to truncate long reverbs back to 30 s.
    const detected = getAutoDetectedTailSeconds({
        tailForDeviceType: (deviceType) => getPluginById(deviceType)?.tail,
        hostedTailSamplesByInstanceId: input.snapshot.hostedTailSamplesByInstanceId,
        engineSampleRate: input.snapshot.engineSampleRate,
        honorMuted: input.honorMuted,
        tracks: input.snapshot.tracks,
        soloMode: input.snapshot.soloMode,
        automationLanes: input.snapshot.automationLanes,
    });
    return Math.max(DEFAULT_EXPORT_TAIL_SECONDS, detected.seconds);
};
