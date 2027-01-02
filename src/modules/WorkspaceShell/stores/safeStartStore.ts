import { createStore } from '#/infra/store/createStore';

import { type SafeStartPromptState } from '../models/SafeStartPrompt';

export const safeStartPromptStore = createStore<SafeStartPromptState | null>({
    initialData: null,
});
