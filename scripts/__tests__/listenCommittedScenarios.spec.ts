import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseScenario } from '../listening/scenario.ts';

const SCENARIO_DIR = join(import.meta.dirname, '../listening/scenarios');
const FILES = readdirSync(SCENARIO_DIR).filter((name) => name.endsWith('.json'));

describe('committed listening scenarios', () => {
    it('finds the scenario folder populated', () => {
        expect(FILES.length).toBeGreaterThan(0);
    });

    it.each(FILES)('%s parses and its id names the file', (name) => {
        const parsed = parseScenario(JSON.parse(readFileSync(join(SCENARIO_DIR, name), 'utf8')));

        expect(parsed.ok ? [] : parsed.errors).toEqual([]);
        expect(parsed.ok && `${parsed.scenario.id}.json`).toBe(name);
    });
});
