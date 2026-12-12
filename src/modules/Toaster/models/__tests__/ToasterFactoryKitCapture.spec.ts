import { describe, expect, it } from 'vitest';

import { validToasterKitReplacement } from '../ToasterFactoryKitCapture';
import { createDefaultKit } from '../ToasterKit';
import { toToasterKitState } from '../ToasterKitState';

function nestedSibling(levels: number): unknown {
    let value: unknown = 'preserved';
    for (let index = 0; index < levels; index++) {
        value = [value];
    }
    return value;
}

describe('validToasterKitReplacement', () => {
    it('accepts a sibling at the depth limit and refuses one beyond it', () => {
        const chunk = toToasterKitState(createDefaultKit());
        const atLimit = { ...chunk, data: { ...chunk.data, sibling: nestedSibling(63) } };
        const beyondLimit = { ...chunk, data: { ...chunk.data, sibling: nestedSibling(64) } };

        expect(validToasterKitReplacement(atLimit, atLimit)).toBe(true);
        expect(validToasterKitReplacement(beyondLimit, beyondLimit)).toBe(false);
    });

    it('can replace a legacy kit with a named-modal kit and replay the legacy snapshot', () => {
        const kit = createDefaultKit();
        kit.pads[0]!.engineType = 'modal-woodblock';
        const named = toToasterKitState(kit);
        delete kit.modalVoicing;
        const legacy = toToasterKitState(kit);

        expect(validToasterKitReplacement(legacy, named)).toBe(true);
        expect(validToasterKitReplacement(named, legacy)).toBe(true);
    });

    it('refuses a non-record kit while accepting the serialized kit', () => {
        const chunk = toToasterKitState(createDefaultKit());
        const malformed = { ...chunk, data: { kit: null } };

        expect(validToasterKitReplacement(null, chunk)).toBe(true);
        expect(validToasterKitReplacement(null, malformed)).toBe(false);
    });
});
