import { HarnessError } from './harnessError';

/**
 * Display names of the demo templates (`templateDefinitions/helpers.ts`), which is
 * the accessible name of each card in the template gallery. All four are constant
 * 4/4, which the bar-to-beat mapping relies on.
 */
const DEMO_TEMPLATE_NAMES: Readonly<Record<string, string>> = {
    'demo-amber-crumb': 'Amber Crumb',
    'demo-concrete-pulse': 'Concrete Pulse',
    'demo-glass-canopy': 'Glass Canopy',
    'demo-nebula-drift': 'Nebula Drift',
};

export function templateDisplayName(templateId: string): string {
    const name = DEMO_TEMPLATE_NAMES[templateId];
    if (name === undefined) {
        throw new HarnessError(
            `Unsupported fixture template "${templateId}"; the runner knows ${Object.keys(DEMO_TEMPLATE_NAMES).join(', ')}.`
        );
    }
    return name;
}
