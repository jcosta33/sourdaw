import { isNativeProjectRuntimeAvailable } from '#/modules/Project/useCases';

import { type DeliverySettings } from '../../models/DeliveryTarget';

import { type ExportMode } from './exportDialogDraft';
import { requiresExportArchive } from './exportDialogTargets';
import { FORMAT_OPTIONS } from './exportDialogText';

export type ExportFact = { title: string; detail: string };

type FilesInput = {
    mode: 'mixdown' | 'stems';
    targets: readonly { settings: DeliverySettings }[];
    sourceSampleRate: number | undefined;
};

const countFiles = (targets: FilesInput['targets']): number =>
    targets.reduce((count, target) => count + target.settings.formats.length, 0);

const listNames = (names: readonly string[]): string => {
    if (names.length < 2) {
        return names.join('');
    }
    const leading = names.slice(0, -1).join(', ');
    const last = names.slice(-1).join('');
    return `${leading} and ${last}`;
};

const describeRate = (settings: DeliverySettings, sourceSampleRate: number | undefined): string | null => {
    const opus = settings.formats.includes('opus');
    if (opus && settings.formats.length === 1) {
        return '48 kHz';
    }
    const rate = settings.sampleRate === 'source' ? sourceSampleRate : settings.sampleRate;
    if (!rate) {
        return null;
    }
    const shown = `${rate / 1000} kHz`;
    return opus ? `${shown} (Opus 48 kHz)` : shown;
};

/** The one line of settings that a single target's files share. */
const describeSettings = (settings: DeliverySettings, sourceSampleRate: number | undefined): string => {
    const parts: string[] = [];
    if (settings.formats.includes('wav') || settings.formats.includes('flac')) {
        parts.push(`${settings.bitDepth}-bit`);
    }
    if (settings.formats.includes('mp3')) {
        const rate = `${settings.mp3BitRate} kbps`;
        parts.push(settings.formats.length > 1 ? `MP3 ${rate}` : rate);
    }
    const sampleRate = describeRate(settings, sourceSampleRate);
    if (sampleRate) {
        parts.push(sampleRate);
    }
    parts.push(settings.channels === 1 ? 'mono' : 'stereo');
    return parts.join(', ');
};

const titleFiles = (mode: FilesInput['mode'], names: readonly string[], fileCount: number): string => {
    const list = listNames(names);
    if (mode === 'stems') {
        return fileCount === 1 ? `One ${list} per stem` : `${list} per stem`;
    }
    if (fileCount === 1) {
        return `One ${list} file`;
    }
    return names.length > 1 ? list : `${list} files`;
};

const detailFiles = ({ mode, targets, sourceSampleRate }: FilesInput): string => {
    const [first] = targets;
    const fileCount = countFiles(targets);
    if (!first) {
        return '';
    }
    if (targets.length > 1 && mode === 'stems') {
        return 'Each target with its own settings';
    }
    if (targets.length > 1) {
        return `${fileCount} files, each with its own settings`;
    }
    const line = describeSettings(first.settings, sourceSampleRate);
    return mode === 'mixdown' && fileCount > 1 ? `${fileCount} files, ${line}` : line;
};

/** What an export to files writes: the kinds of file, and the settings behind them. */
export const describeExportFiles = (input: FilesInput): ExportFact => {
    const names = FORMAT_OPTIONS.filter((option) =>
        input.targets.some((target) => target.settings.formats.includes(option.value))
    ).map((option) => option.label);
    return { title: titleFiles(input.mode, names, countFiles(input.targets)), detail: detailFiles(input) };
};

/** Where the files will go. Their names are settled only once the export starts. */
export const describeExportPlace = ({
    mode,
    targets,
    browserExportUnavailable,
}: {
    mode: ExportMode;
    targets: FilesInput['targets'];
    browserExportUnavailable: boolean;
}): ExportFact => {
    if (browserExportUnavailable) {
        return { title: 'Cannot save', detail: 'Not in this browser' };
    }
    const detail = 'Asked next';
    if (!requiresExportArchive({ mode, fileCount: countFiles(targets) })) {
        return { title: 'Name and place', detail };
    }
    return { title: isNativeProjectRuntimeAvailable() ? 'Folder' : 'One .zip', detail };
};
