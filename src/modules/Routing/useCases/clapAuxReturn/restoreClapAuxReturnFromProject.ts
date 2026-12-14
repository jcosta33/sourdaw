import { clapAuxReturnStore, type readPersistedClapAuxReturn } from '../../stores/clapAuxReturnStore';

type SavedReturn = NonNullable<ReturnType<typeof readPersistedClapAuxReturn>>;

export function restoreClapAuxReturnFromProject(saved: SavedReturn | null): void {
    if (saved === null) {
        clapAuxReturnStore.set({ routesByBusId: {} });
        return;
    }
    const routes = 'busId' in saved ? [saved] : saved;
    clapAuxReturnStore.set({ routesByBusId: Object.fromEntries(routes.map((route) => [route.busId, route])) });
}
