import { logger } from '#/infra/logger/appLogger';

import { type ExportSettings } from '../models/exportSettings';

import { createExportSettingsStorage } from './createExportSettingsStorage';

export function saveExportSettings(settings: ExportSettings): void {
    try {
        createExportSettingsStorage().set(settings);
    } catch {
        logger.warn('Export settings could not be saved to local storage.');
    }
}
