import { createStore } from '#/infra/store/createStore';

import { type SafeStartPluginSummary, type SafeStartPromptState } from '../models/SafeStartPrompt';

export type { SafeStartPluginSummary, SafeStartPromptState };

export const safeStartPromptStore = createStore<SafeStartPromptState | null>({
    initialData: null,
});
