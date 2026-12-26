import { describe, expect, it } from 'vitest';

import { defaultGrooveTemplateState, type GrooveTemplateState } from '../../../stores/grooveTemplateStore';
import { listApplicableGrooveTemplates } from '../listApplicableGrooveTemplates';

type Template = GrooveTemplateState['templates'][number];

function userTemplate(id: string, name: string): Template {
    return {
        id,
        name,
        schemaVersion: 1,
        subdivision: '1/16',
        slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
        provenance: { type: 'user', sourceId: id },
    };
}

describe('listApplicableGrooveTemplates', () => {
    it('offers Straight first, then every template that is not built in, in stored order', () => {
        const templates = [
            userTemplate('zeta', 'Zeta'),
            ...defaultGrooveTemplateState.templates.toReversed(),
            userTemplate('alpha', 'Alpha'),
        ];

        expect(listApplicableGrooveTemplates(templates)).toEqual([
            { id: 'groove-straight', name: 'Straight' },
            { id: 'zeta', name: 'Zeta' },
            { id: 'alpha', name: 'Alpha' },
        ]);
    });
});
