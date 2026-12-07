import { createStore } from '#/infra/store/createStore';

export type NativeClapDetectorStatus = Readonly<{
    routeId: string;
    state: 'waiting' | 'unavailable' | 'refused' | 'connected';
    reason?: string;
}>;

export const nativeClapDetectorStatusStore = createStore<NativeClapDetectorStatus>({});
