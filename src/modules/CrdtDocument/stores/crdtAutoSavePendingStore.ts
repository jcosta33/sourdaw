import { createStore } from '#/infra/store/createStore';

/**
 * Runtime-only: true while debounced incremental persistence, an in-flight
 * persist, a retry, or initial project durability is pending.
 */
export const crdtAutoSavePendingStore = createStore<boolean>({ initialData: false });
