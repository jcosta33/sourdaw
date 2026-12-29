import { describe, expect, it } from 'vitest';

import { PRESET_CATEGORIES } from '../../../components/Sidebar/sidebarConstants';
import { EFFECTS_CATEGORIES, INSTRUMENT_CATEGORY_ORDER } from '../instrumentsTab/catalog';

describe('instrument category order', () => {
    it('lists every preset category that is not an effects category', () => {
        const instrumentCategories = PRESET_CATEGORIES.filter((category) => !EFFECTS_CATEGORIES.has(category));

        for (const category of instrumentCategories) {
            expect(INSTRUMENT_CATEGORY_ORDER).toContain(category);
        }
    });
});
