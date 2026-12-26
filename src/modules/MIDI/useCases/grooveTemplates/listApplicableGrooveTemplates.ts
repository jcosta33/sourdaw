import { type GrooveTemplateState } from '../../stores/grooveTemplateStore';

import { getStraightGrooveTemplateId } from './getStraightGrooveTemplateId';

/**
 * The grooves to offer for applying to a clip: Straight first, because applying it is how a clip loses
 * its groove, then every template the project holds that is not built in, in stored order.
 */
export function listApplicableGrooveTemplates(
    templates: GrooveTemplateState['templates']
): Array<{ id: string; name: string }> {
    const straight = templates.filter((template) => template.id === getStraightGrooveTemplateId());
    const saved = templates.filter((template) => template.provenance.type !== 'builtin');
    return [...straight, ...saved].map(({ id, name }) => ({ id, name }));
}
