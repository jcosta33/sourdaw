import { isMaterializedAddNotesArguments } from '../transformers/isMaterializedAddNotesArguments';

export function readMaterializedAddNotesArguments(value: unknown) {
    if (!isMaterializedAddNotesArguments(value)) {
        return null;
    }

    return value;
}
