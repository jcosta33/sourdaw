import { createDefaultExportSettings, type ExportSettings } from '../models/ExportSettings';
import { loadExportSettings as loadExportSettingsFromRepository } from '../repositories/loadExportSettings';

export function loadExportSettings(): ExportSettings {
    return loadExportSettingsFromRepository() ?? createDefaultExportSettings();
}
