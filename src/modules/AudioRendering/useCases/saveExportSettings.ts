import { type ExportSettings } from '../models/ExportSettings';
import { saveExportSettings as saveExportSettingsFromRepository } from '../repositories/saveExportSettings';

export function saveExportSettings(settings: ExportSettings): void {
    saveExportSettingsFromRepository(settings);
}
