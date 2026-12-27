/** Non-finite captures fall back to absent; null remains an exact key-deletion capture. */
export function normalizeTrimRestoration(value: number | null | undefined): number | null | undefined {
    return value !== null && !Number.isFinite(value) ? undefined : value;
}
