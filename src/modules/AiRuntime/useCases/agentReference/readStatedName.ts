/** The name an object-creating or renaming call states in its arguments, as the request must state it. */
export function readStatedName(args: unknown): string[] {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        return [];
    }
    const name: unknown = Reflect.get(args, 'name');
    return typeof name === 'string' ? [name] : [];
}
