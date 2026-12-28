/** A caller-owned session slot. Storage is resolved at each operation. */
export function createRawSessionStorage(key: string) {
    return {
        get(): string | null {
            return sessionStorage.getItem(key);
        },
        set(value: string): void {
            sessionStorage.setItem(key, value);
        },
        remove(): void {
            sessionStorage.removeItem(key);
        },
    };
}
