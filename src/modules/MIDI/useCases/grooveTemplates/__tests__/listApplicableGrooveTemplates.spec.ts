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

function builtinTemplate(id: string, name: string, sourceId: string): Template {
    return {
        id,
        name,
        schemaVersion: 1,
        subdivision: '1/16',
        slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
        provenance: { type: 'builtin', sourceId },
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

    it('includes project-template builtin grooves in stored order while excluding factory and other builtins', () => {
        const templates = [
            userTemplate('zeta', 'Zeta'),
            builtinTemplate('mpc60-project', 'MPC 60 Project', 'project-template:mpc60-65'),
            ...defaultGrooveTemplateState.templates.toReversed(),
            builtinTemplate('other-builtin', 'Other Builtin', 'other:custom'),
            userTemplate('alpha', 'Alpha'),
        ];

        expect(listApplicableGrooveTemplates(templates)).toEqual([
            { id: 'groove-straight', name: 'Straight' },
            { id: 'zeta', name: 'Zeta' },
            { id: 'mpc60-project', name: 'MPC 60 Project' },
            { id: 'alpha', name: 'Alpha' },
        ]);
    });

    it('keeps Straight first and never duplicates it', () => {
        const templates = [
            builtinTemplate('groove-straight', 'Straight', 'project-template:straight'),
            ...defaultGrooveTemplateState.templates,
        ];

        expect(listApplicableGrooveTemplates(templates)).toEqual([{ id: 'groove-straight', name: 'Straight' }]);
    });

    it('excludes a builtin template with an empty project-template prefix suffix', () => {
        const templates = [
            ...defaultGrooveTemplateState.templates,
            builtinTemplate('empty-prefix', 'Empty Prefix', 'project-template:'),
        ];

        expect(listApplicableGrooveTemplates(templates)).toEqual([{ id: 'groove-straight', name: 'Straight' }]);
    });
});
