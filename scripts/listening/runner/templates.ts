import { HarnessError } from './harnessError';

/**
 * Display names of the demo templates, each the accessible name of its card in the
 * template gallery.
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
