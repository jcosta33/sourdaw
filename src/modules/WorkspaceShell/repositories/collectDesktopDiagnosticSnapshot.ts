import { logger } from '#/infra/logger/appLogger';
import { desktopDiagnosticReport, isDesktopRuntime } from '#/utils/desktopBridge';

/** Collect the desktop main-process diagnostic snapshot when running under Electron. */
export async function collectDesktopDiagnosticSnapshot(): Promise<SourdawDiagnosticReportShellSnapshot | null> {
    if (!isDesktopRuntime()) {
        return null;
    }
    try {
        return await desktopDiagnosticReport().collect();
    } catch (error) {
        logger.warn('Failed to collect desktop diagnostic snapshot:', error);
        return null;
    }
}
