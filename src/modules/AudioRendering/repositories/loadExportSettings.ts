import { type ExportSettings } from '../models/ExportSettings';

import { createExportSettingsStorage } from './createExportSettingsStorage';

export function loadExportSettings(): ExportSettings | null {
    return createExportSettingsStorage().get();
}
