import { createStore } from '#/infra/store/createStore';

import { type UnreadableStoredDocument } from '../models/UnreadableStoredDocument';

export const unreadableStoredDocumentsStore = createStore<readonly UnreadableStoredDocument[]>({
    initialData: [],
});
