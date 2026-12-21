import { getReferenceSpans } from './getReferenceSpans';

export type ReferenceRange = {
    end: number;
    start: number;
};

/** Every range of the command that states the reference, as {@link getReferenceSpans} reads it. */
export function getReferenceRanges(commandSource: string, reference: string): ReferenceRange[] {
    return getReferenceSpans(commandSource, reference).map(({ start, end }) => ({ start, end }));
}
