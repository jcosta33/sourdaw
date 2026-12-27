import { createStore } from '#/infra/store/createStore';

export const auditionOutputStore = createStore<'main' | 'cue'>({ initialData: 'main' });
