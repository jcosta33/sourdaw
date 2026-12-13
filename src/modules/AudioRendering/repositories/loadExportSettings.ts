import { type ExportSettings } from '../models/exportSettings';

import { createExportSettingsStorage } from './createExportSettingsStorage';

export function loadExportSettings(): ExportSettings | null {
    return createExportSettingsStorage().get();
}
