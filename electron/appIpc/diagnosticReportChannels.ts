import { basename } from 'node:path';

import {
    DIAGNOSTIC_REPORT_COLLECT_CHANNEL,
    DIAGNOSTIC_REPORT_SAVE_CHANNEL,
    type DiagnosticReportSaveResult,
    type DiagnosticReportShellSnapshot,
} from '../channels.js';
import { withTrustedSender, type IpcMainLike } from '../router.js';

import type { NativeDialogs } from './dialogChannels.js';
import type { TrustGuard } from './inputs.js';

const MAX_DIAGNOSTIC_REPORT_BYTES = 2 * 1024 * 1024;
const DEFAULT_REPORT_FILE_NAME = 'sourdaw-diagnostic-report.txt';
const MAX_DEFAULT_FILE_NAME_CHARS = 120;

export type DiagnosticReportDialogs = Pick<NativeDialogs, 'showSaveDialog'>;

export type RegisterDiagnosticReportChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly collectSnapshot: () => DiagnosticReportShellSnapshot;
    readonly dialogs: DiagnosticReportDialogs;
    readonly writeTextFile: (filePath: string, content: string) => Promise<void>;
};

const requireReportContent = (value: unknown): string => {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new TypeError('diagnosticReport.save expects non-empty report text');
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_DIAGNOSTIC_REPORT_BYTES) {
        throw new RangeError('diagnosticReport.save content exceeds 2 MiB limit');
    }
    return value;
};

const sanitizeDefaultFileName = (value: unknown): string => {
    if (value === undefined) {
        return DEFAULT_REPORT_FILE_NAME;
    }
    if (typeof value !== 'string') {
        throw new TypeError('diagnosticReport.save defaultFileName must be a string');
    }
    const base = basename(value.trim())
        .replaceAll(/[^a-zA-Z0-9._-]+/gu, '-')
        .replaceAll(/^\.+/gu, '')
        .replaceAll(/^-+|-+$/gu, '');
    if (base.length === 0) {
        return DEFAULT_REPORT_FILE_NAME;
    }
    const bounded = base.slice(0, MAX_DEFAULT_FILE_NAME_CHARS);
    return bounded.toLowerCase().endsWith('.txt') ? bounded : `${bounded}.txt`;
};

export const registerDiagnosticReportChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    collectSnapshot,
    dialogs,
    writeTextFile,
}: RegisterDiagnosticReportChannelsInput): void => {
    ipcMain.handle(
        DIAGNOSTIC_REPORT_COLLECT_CHANNEL,
        withTrustedSender('diagnosticReport.collect', isTrustedFrameUrl, () => collectSnapshot())
    );

    ipcMain.handle(
        DIAGNOSTIC_REPORT_SAVE_CHANNEL,
        withTrustedSender(
            'diagnosticReport.save',
            isTrustedFrameUrl,
            async (content, defaultFileName): Promise<DiagnosticReportSaveResult> => {
                const validatedContent = requireReportContent(content);
                const sanitizedFileName = sanitizeDefaultFileName(defaultFileName);
                const result = await dialogs.showSaveDialog({
                    title: 'Save Diagnostic Report',
                    defaultPath: sanitizedFileName,
                    filters: [{ name: 'Text Files', extensions: ['txt'] }],
                });
                if (result.canceled || result.filePath === '') {
                    return { status: 'cancelled' };
                }
                await writeTextFile(result.filePath, validatedContent);
                return { status: 'saved', fileName: basename(result.filePath) };
            }
        )
    );
};
