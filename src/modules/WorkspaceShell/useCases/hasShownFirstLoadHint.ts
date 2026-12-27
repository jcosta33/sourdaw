import { readFirstLoadHintShown } from '../repositories/readFirstLoadHintShown';

export function hasShownFirstLoadHint(): boolean {
    return readFirstLoadHintShown() ?? true;
}
