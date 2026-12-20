/** Whether `id` appears anywhere in the payload, as a value at any depth. */
export function payloadMentions(value: unknown, id: string): boolean {
    if (value === id) {
        return true;
    }
    if (Array.isArray(value)) {
        return value.some((item) => payloadMentions(item, id));
    }
    if (typeof value === 'object' && value !== null) {
        return Object.values(value).some((item) => payloadMentions(item, id));
    }
    return false;
}
