import { saveDesktopDiagnosticReport } from '../../repositories/saveDesktopDiagnosticReport';

export async function saveDiagnosticReport(
    content: string,
    defaultFileName?: string
): Promise<SourdawDiagnosticReportSaveResult> {
    return saveDesktopDiagnosticReport(content, defaultFileName);
}
