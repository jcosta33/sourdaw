import * as native from '@automerge/automerge';
import {
    change,
    clone,
    Counter,
    free,
    from,
    getActorId,
    getHeads,
    ImmutableString,
    load,
    save,
} from '@automerge/automerge';
import * as slim from '@automerge/automerge/slim';
import { describe, expect, it } from 'vitest';

describe('upstream document load', () => {
    it('shares root and slim load identity and preserves datatypes, actor and freeze option', () => {
        expect(native.load).toBe(slim.load);

        const actor = 'aaaaaaaaaaaaaaaa';
        const original = from(
            { rows: [{ id: 'retained', value: 1.25 }], count: new Counter(3), label: new ImmutableString('opaque') },
            { actor }
        );
        const changed = change(clone(original, { actor }), { message: 'Load' }, (draft) => {
            draft.rows.push({ id: 'loaded', value: 2.5 });
        });
        const bytes = save(changed);
        const loaded = load<typeof original>(bytes, { actor, freeze: true });
        const slimLoaded = slim.load<typeof original>(bytes, { actor, freeze: true });
        try {
            expect(loaded).toEqual(slimLoaded);
            expect(getActorId(loaded)).toBe(actor);
            expect(getActorId(slimLoaded)).toBe(actor);
            expect(getHeads(loaded)).toEqual(getHeads(slimLoaded));
            expect(loaded.count).toBeInstanceOf(Counter);
            expect(loaded.label).toBeInstanceOf(ImmutableString);
            expect(Object.isFrozen(loaded)).toBe(true);
        } finally {
            free(slimLoaded);
            free(loaded);
            free(changed);
            free(original);
        }
    });

    it('rejects truncated content without mutating an existing document', () => {
        const original = from({ value: 'complete' });
        const headsBefore = getHeads(original);
        const bytes = save(original);
        const truncated = bytes.subarray(0, bytes.length - 1);

        expect(() => load(truncated)).toThrow();
        expect(getHeads(original)).toEqual(headsBefore);
        expect(original.value).toBe('complete');
        free(original);
    });
});
