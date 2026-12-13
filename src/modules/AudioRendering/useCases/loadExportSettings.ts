import { createDefaultExportSettings, type ExportSettings } from '../models/exportSettings';
import { loadExportSettings as loadExportSettingsFromRepository } from '../repositories/loadExportSettings';

export function loadExportSettings(): ExportSettings {
    return loadExportSettingsFromRepository() ?? createDefaultExportSettings();
}
