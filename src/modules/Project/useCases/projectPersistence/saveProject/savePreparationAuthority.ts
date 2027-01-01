import { type AppAction } from '#/utils/handlerContract';

import { type ProjectStoreState } from '../../../stores/projectStore';

export type SavePreparationIntent = NonNullable<Extract<AppAction, { type: 'saveProject' }>['payload']>;

type SavePreparationRequest = {
    readonly readProject: () => ProjectStoreState;
    initializedLegacyArrangement: boolean;
    stale: boolean;
};

export const authorizedPreparations = new WeakMap<SavePreparationIntent, SavePreparationRequest>();
