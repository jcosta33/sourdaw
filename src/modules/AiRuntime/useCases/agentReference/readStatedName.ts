/** The names an object-creating or renaming call states in its arguments, as the request must state them. */
export function readStatedName(args: unknown): string[] {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        return [];
    }
    const names: string[] = [];
    for (const key of ['name', 'newName']) {
        const value: unknown = Reflect.get(args, key);
        if (typeof value === 'string') {
            names.push(value);
        }
    }
    return names;
}
