import { type AppAction } from '#/utils/handlerContract';

export const SKIPPED_RETIRED_MACRO_ACTION_TYPES: ReadonlySet<string> = new Set(['toggleNodeView']);

export type Macro = {
    id: string;
    name: string;
    actions: AppAction[];
    createdAt: number;
};
