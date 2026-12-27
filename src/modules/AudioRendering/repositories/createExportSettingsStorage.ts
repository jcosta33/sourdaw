import { createPlainJsonLocalStorage } from '#/infra/store/storage/createPlainJsonLocalStorage';

import { sanitizeExportSettings } from '../models/ExportSettings';

export function createExportSettingsStorage() {
    return createPlainJsonLocalStorage({ key: 'sourdaw:export-settings', decode: sanitizeExportSettings });
}
