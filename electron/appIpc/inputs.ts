export type TrustGuard = (url: string | undefined) => boolean;

export const isStringList = (value: unknown): value is readonly string[] =>
    Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');

export const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
