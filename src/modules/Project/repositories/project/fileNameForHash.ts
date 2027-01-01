function isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

export function fileNameForHash(prefix: string, hash: string, extension: string): string {
    if (!isSha256(hash)) {
        throw new Error('Invalid project media hash');
    }
    return `${prefix}.${hash.slice(7)}.${extension}`;
}
