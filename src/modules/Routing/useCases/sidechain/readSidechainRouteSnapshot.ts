import { sanitize_sidechain_store_state } from '../../stores/sidechainStore';

export function readSidechainRouteSnapshot(document: Readonly<Record<string, unknown>>, routeId: string) {
    return sanitize_sidechain_store_state(document.sidechainRoutes).routes.find((route) => route.id === routeId);
}
