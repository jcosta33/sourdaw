import { type GrooveTemplateState } from '../../stores/grooveTemplateStore';

import { getStraightGrooveTemplateId } from './getStraightGrooveTemplateId';

const PROJECT_TEMPLATE_GROOVE_SOURCE_PREFIX = 'project-template:';

function isApplicableGrooveTemplate(template: GrooveTemplateState['templates'][number]): boolean {
    if (template.provenance.type !== 'builtin') {
        return true;
    }
    return (
        template.provenance.sourceId.startsWith(PROJECT_TEMPLATE_GROOVE_SOURCE_PREFIX) &&
        template.provenance.sourceId.length > PROJECT_TEMPLATE_GROOVE_SOURCE_PREFIX.length
    );
}

/**
 * The grooves to offer for applying to a clip: Straight first, because applying it is how a clip loses
 * its groove, then every non-builtin or project-template groove the project holds, in stored order.
 */
export function listApplicableGrooveTemplates(
    templates: GrooveTemplateState['templates']
): Array<{ id: string; name: string }> {
    const straightId = getStraightGrooveTemplateId();
    const straight = templates.filter((template) => template.id === straightId).slice(0, 1);
    const saved = templates.filter((template) => template.id !== straightId && isApplicableGrooveTemplate(template));
    return [...straight, ...saved].map(({ id, name }) => ({ id, name }));
}
