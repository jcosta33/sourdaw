import { isNativeProjectRuntimeAvailable } from '#/modules/Project/useCases';

import { type ExportDither, type ExportFormat, type Mp3BitRate } from '../../models/ExportSettings';
import { isBrowserExportAvailable } from '../../useCases/audioExport/isBrowserExportAvailable';
import { AUDIO_EXPORT_LABELS } from '../../useCases/audioExportLabels';

import { BROWSER_EXPORT_UNAVAILABLE_ID } from './BrowserExportUnavailableNotice';
import { type ExportMode } from './exportDialogDraft';

export const FORMAT_OPTIONS: { value: ExportFormat; label: string; desc: string }[] = [
    { value: 'wav', label: AUDIO_EXPORT_LABELS.wav, desc: 'Crisp, lossless' },
    { value: 'mp3', label: 'MP3', desc: 'Lossy crust' },
    { value: 'flac', label: 'FLAC', desc: 'Gluten-free lossless' },
    { value: 'ogg', label: 'Ogg Vorbis', desc: 'Variable quality 4' },
    { value: 'opus', label: 'Opus', desc: '128 kbps VBR · 48 kHz' },
];

export const DITHER_OPTIONS: readonly { value: ExportDither; label: string }[] = [
    { value: 'random', label: 'Random' },
    { value: 'seeded', label: 'Repeatable' },
    { value: 'none', label: 'Off' },
];

export const MP3_BIT_RATES: readonly Mp3BitRate[] = [96, 128, 192, 320];

/** A level with at least one decimal, and every decimal it has. */
export const padDecimal = (value: number): string => (Number.isInteger(value) ? value.toFixed(1) : String(value));

/** A number as it is read, with a true minus sign in place of the hyphen. */
export const withMinusSign = (shown: number | string): string => String(shown).replace('-', '−');

/** Prose as it is read, with a true minus sign before each negative number and other hyphens kept. */
export const withMinusSignedNumbers = (prose: string): string => prose.replaceAll(/(?<!\w)-(?=\d)/g, '−');

export const isBrowserExportUnavailable = (mode: ExportMode): boolean =>
    mode !== 'render-to-clip' && !isNativeProjectRuntimeAvailable() && !isBrowserExportAvailable();

export const getExportStatusDetail = ({
    exporting,
    progress,
    statusText,
    errorShown,
    browserExportUnavailable,
}: {
    exporting: boolean;
    progress: number;
    statusText: string;
    errorShown: boolean;
    browserExportUnavailable: boolean;
}): string => {
    if (errorShown) {
        return 'Export failed';
    }
    if (exporting && statusText === 'Export cancelled.') {
        return 'Cancelled';
    }
    if (exporting) {
        return 'In progress';
    }
    if (progress === 100) {
        return 'Complete';
    }
    if (browserExportUnavailable) {
        return 'Save File picker unavailable';
    }
    return isNativeProjectRuntimeAvailable() ? 'Ready on desktop' : 'Ready in browser';
};

export const getBrowserExportDescriptionId = (browserExportUnavailable: boolean): string | undefined => {
    if (!browserExportUnavailable) {
        return undefined;
    }
    return BROWSER_EXPORT_UNAVAILABLE_ID;
};

export const resolveExportMime = (input: { archive: boolean; primaryExt: string }): string => {
    if (input.archive) {
        return 'application/zip';
    }
    if (input.primaryExt === 'wav') {
        return 'audio/wav';
    }
    if (input.primaryExt === 'flac') {
        return 'audio/flac';
    }
    if (input.primaryExt === 'ogg' || input.primaryExt === 'opus') {
        return 'audio/ogg';
    }
    return 'audio/mpeg';
};

export const describeLoudnessReports = (count: number): string | undefined => {
    if (count === 0) {
        return undefined;
    }
    return count === 1 ? '1 WAV loudness report' : `${count} WAV loudness reports`;
};

export const getExportBitDepthLabel = (formats: ReadonlySet<ExportFormat>): string => {
    const hasPcmControls = formats.has('wav') || formats.has('flac') || formats.has('mp3');
    if (!hasPcmControls) {
        return 'Lossy audio';
    }
    const hasLosslessPcm = formats.has('wav') || formats.has('flac');
    if (!hasLosslessPcm) {
        return 'PCM input preference (MP3 uses 16-bit)';
    }
    return 'Bit Depth';
};

export const getLoopRangeDetail = (input: { loopAvailable: boolean; loopStart: number; loopEnd: number }): string => {
    if (!input.loopAvailable) {
        return 'set a loop first';
    }

    return `beat ${input.loopStart.toFixed(2)} → ${input.loopEnd.toFixed(2)}`;
};

export const getMarqueeRangeDetail = (selection: { startBeat: number; endBeat: number } | null): string => {
    if (!selection) {
        return 'none';
    }

    const duration = selection.endBeat - selection.startBeat;

    return `${duration.toFixed(2)} beats`;
};

export const getLoopRangeLabel = (input: { loopAvailable: boolean; loopStart: number; loopEnd: number }): string =>
    `Loop region (${getLoopRangeDetail(input)})`;

export const getMarqueeRangeLabel = (selection: { startBeat: number; endBeat: number } | null): string =>
    `Marquee selection (${getMarqueeRangeDetail(selection)})`;

export type TailNotice = { clamped: boolean; text: string };

/**
 * What the detected figure alone does not say: that the ceiling decided it, or that the minimum
 * overrides it.
 *
 * A clamped 60.00 s is indistinguishable from a computed 60.00 s otherwise, and
 * the difference matters: clamped means the render is shorter than the project
 * actually needs, so the export gets cut.
 */
export const resolveTailNotice = (
    detected: { seconds: number; clamped: boolean } | null,
    minimumSeconds: number
): TailNotice | null => {
    if (!detected) {
        return null;
    }

    if (detected.clamped) {
        return {
            clamped: true,
            text: `capped at ${detected.seconds.toFixed(2)}s — this project needs a longer tail than one export can reserve, so it will be cut short`,
        };
    }

    if (detected.seconds < minimumSeconds) {
        return {
            clamped: false,
            text: `${minimumSeconds.toFixed(2)}s minimum (${detected.seconds.toFixed(2)}s detected)`,
        };
    }

    return null;
};

/** Minutes, seconds and tenths, as `3:23.6`. */
export const formatRangeLength = (seconds: number): string => {
    const tenths = Math.round(seconds * 10);
    const minutes = Math.floor(tenths / 600);
    const wholeSeconds = Math.floor(tenths / 10) % 60;

    return `${minutes}:${String(wholeSeconds).padStart(2, '0')}.${tenths % 10}`;
};

export const getReadyExportLabel = (): string =>
    isNativeProjectRuntimeAvailable() ? 'Ready to export on desktop' : 'Ready to export in browser';
