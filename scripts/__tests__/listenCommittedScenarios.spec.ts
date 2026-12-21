import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseScenario } from '../listening/scenario.ts';

const SCENARIO_DIR = join(import.meta.dirname, '../listening/scenarios');
const FILES = readdirSync(SCENARIO_DIR).filter((name) => name.endsWith('.json'));
const WAVE1_FILES = [
    'concrete-pulse-loop-seam.json',
    'concrete-pulse-render-twice.json',
    'concrete-pulse-transport-long.json',
    'glass-canopy-loop-seam.json',
    'glass-canopy-render-twice.json',
    'glass-canopy-transport-long.json',
];

describe('committed listening scenarios', () => {
    it('finds the scenario folder populated', () => {
        expect(FILES.length).toBeGreaterThan(0);
    });

    it('includes every wave-1 scenario file', () => {
        expect(FILES).toEqual(expect.arrayContaining(WAVE1_FILES));
    });

    it.each(FILES)('%s parses and its id names the file', (name) => {
        const parsed = parseScenario(JSON.parse(readFileSync(join(SCENARIO_DIR, name), 'utf8')));

        expect(parsed.ok ? [] : parsed.errors).toEqual([]);
        expect(parsed.ok && `${parsed.scenario.id}.json`).toBe(name);
    });
});
