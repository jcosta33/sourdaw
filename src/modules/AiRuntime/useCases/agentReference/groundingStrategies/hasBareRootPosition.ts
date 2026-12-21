import { readFreeBareRootPositions } from './readFreeBareRootPositions';

/** A bare root at a position ("G at beat 4") in a segment that opens no command of its own. */
export function hasBareRootPosition(text: string): boolean {
    return readFreeBareRootPositions(text).length > 0;
}
