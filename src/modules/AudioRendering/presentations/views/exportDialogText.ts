import { isNativeProjectRuntimeAvailable } from '#/modules/Project/useCases';

import { type ExportDither, type ExportFormat, type Mp3BitRate } from '../../models/ExportSettings';
import { isBrowserExportAvailable } from '../../useCases/audioExport/isBrowserExportAvailable';

import { type ExportMode } from './exportDialogDraft';

export const BROWSER_EXPORT_UNAVAILABLE_ID = 'export-browser-unavailable';
export const BROWSER_EXPORT_UNAVAILABLE_DESCRIPTION =
    'Audio export needs a browser with the Save File picker and writable file storage. Open Sourdaw in Chrome with file saving enabled. Export Project File still works in this browser.';
export const BROWSER_EXPORT_UNAVAILABLE_HEADING = 'Audio export unavailable in this browser';

export const FORMAT_OPTIONS: { value: ExportFormat; label: string; desc: string }[] = [
    { value: 'wav', label: 'WAV', desc: 'Crisp, lossless' },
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

export const isBrowserExportUnavailable = (mode: ExportMode): boolean =>
    mode !== 'render-to-clip' && !isNativeProjectRuntimeAvailable() && !isBrowserExportAvailable();

export const getExportStatusDetail = ({
    errorShown,
    browserExportUnavailable,
}: {
    errorShown: boolean;
    browserExportUnavailable: boolean;
}): string => {
    if (errorShown) {
        return 'Export failed';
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

export const getLoopRangeLabel = (input: { loopAvailable: boolean; loopStart: number; loopEnd: number }): string =>
    input.loopAvailable
        ? `Loop region (beat ${input.loopStart.toFixed(2)} → ${input.loopEnd.toFixed(2)})`
        : 'Loop region (set a loop first)';

export const getMarqueeRangeLabel = (selection: { startBeat: number; endBeat: number } | null): string =>
    selection ? `Marquee selection (${selection.endBeat - selection.startBeat} beats)` : 'Marquee selection (none)';

export const getReadyExportLabel = (): string =>
    isNativeProjectRuntimeAvailable() ? 'Ready to export on desktop' : 'Ready to export in browser';
