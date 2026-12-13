import { saveExportSettings as saveExportSettingsFromRepository } from '../repositories/saveExportSettings';

import { type ExportSettings } from '../models/exportSettings';

export function saveExportSettings(settings: ExportSettings): void {
    saveExportSettingsFromRepository(settings);
}
