import { saveExportSettings as saveExportSettingsFromRepository } from '../repositories/saveExportSettings';

import { type ExportSettings } from '../models/ExportSettings';

export function saveExportSettings(settings: ExportSettings): void {
    saveExportSettingsFromRepository(settings);
}
