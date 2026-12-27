export function writeFactoryLibrarySeedMarker(key: string): void {
    if (typeof localStorage !== 'undefined') {
        localStorage.setItem(key, String(Date.now()));
    }
}
