import { desktopDiagnosticReport, isDesktopRuntime } from '#/utils/desktopBridge';

const DEFAULT_FILE_NAME = 'sourdaw-diagnostic-report.txt';
const OBJECT_URL_REVOKE_DELAY_MS = 1000;

/**
 * Save a plain-text diagnostic report via the Electron save dialog on desktop
 * or via a UTF-8 Blob download in the web build.
 */
export async function saveDesktopDiagnosticReport(
    content: string,
    defaultFileName = DEFAULT_FILE_NAME
): Promise<SourdawDiagnosticReportSaveResult> {
    if (isDesktopRuntime()) {
        return desktopDiagnosticReport().save(content, defaultFileName);
    }

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = defaultFileName;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => {
        URL.revokeObjectURL(objectUrl);
    }, OBJECT_URL_REVOKE_DELAY_MS);
    return { status: 'saved', fileName: defaultFileName };
}
