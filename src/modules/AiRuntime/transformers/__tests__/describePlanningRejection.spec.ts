import { describe, expect, it } from 'vitest';

import { describePlanningRejection } from '../describePlanningRejection';

describe('describePlanningRejection', () => {
    it('replaces provider-planning internal rejections with a musician-facing message', () => {
        expect(
            describePlanningRejection(
                'Provider planning rejected: Provider mixed the creative interpretation with other tool calls in one turn.'
            )
        ).toBe('The assistant could not complete this request. Try rephrasing or submitting it again.');
    });

    it('returns non-provider planning rejections unchanged', () => {
        expect(
            describePlanningRejection(
                'Action saveProject cannot be executed by AI because it does not report completion.'
            )
        ).toBe('Action saveProject cannot be executed by AI because it does not report completion.');
        expect(describePlanningRejection('Provider action failed runtime validation: saveProject')).toBe(
            'Provider action failed runtime validation: saveProject'
        );
    });
});
