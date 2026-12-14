export function hasFactoryLibrarySeedMarker(key: string): boolean {
    return typeof localStorage !== 'undefined' && localStorage.getItem(key) !== null;
}
