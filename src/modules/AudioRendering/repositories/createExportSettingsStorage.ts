import { createPlainJsonLocalStorage } from '#/infra/store/storage/createPlainJsonLocalStorage';

import { sanitizeExportSettings } from '../models/exportSettings';

export function createExportSettingsStorage() {
    return createPlainJsonLocalStorage({ key: 'sourdaw:export-settings', decode: sanitizeExportSettings });
}
