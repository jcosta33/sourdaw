import { getObjectId } from '@automerge/automerge';

export function readAutomergeObjectId(value: unknown): string | null {
    if (typeof value !== 'object' || value === null) {
        return null;
    }
    const objectId = getObjectId(value);
    return typeof objectId === 'string' && objectId.length > 0 ? objectId : null;
}
