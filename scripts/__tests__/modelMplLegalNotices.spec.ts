import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = join(import.meta.dirname, '..', '..');
const noticesPath = join(repositoryRoot, 'public/legal/THIRD-PARTY-NOTICES.md');
const dependencyLicensesPath = join(repositoryRoot, 'public/legal/DEPENDENCY-LICENSES.txt');

type CargoMplEntry = {
    name: string;
    version: string;
};

type InventorySurface = {
    id: string;
    paths: string[];
};

type OpenSourceInventory = {
    surfaces: InventorySurface[];
};

const WHISPER_MIT_LICENSE_PATH = 'public/legal/Whisper-MIT-LICENSE.txt';
const WHISPER_MIT_SHA256 = 'b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d';
const KOKORO_CC_BY_SHA256 = '2f2430527d246c38d27caf23a005e687d32d3d334948988ca33cacb937baec30';

// Upstream hexgrad/Kokoro-82M README CC BY section, verbatim (572 UTF-8 bytes, LF line endings).
const KOKORO_CC_BY_SECTION = `### Creative Commons Attribution

The following CC BY audio was part of the dataset used to train Kokoro v1.0.

| Audio Data | Duration Used | License | Added to Training Set After |
| ---------- | ------------- | ------- | --------------------------- |
| [Koniwa](https://github.com/koniwa/koniwa) \`tnc\` | <1h | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/deed.ja) | v0.19 / 22 Nov 2024 |
| [SIWIS](https://datashare.ed.ac.uk/handle/10283/2353) | <11h | [CC BY 4.0](https://datashare.ed.ac.uk/bitstream/handle/10283/2353/license_text) | v0.19 / 22 Nov 2024 |
`;

function sha256Hex(bytes: Buffer | string): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function sortedUnique(values: string[]): string[] {
    return [...new Set(values)].sort();
}

function parseMplCargoEntries(report: string): CargoMplEntry[] {
    const entries: CargoMplEntry[] = [];
    const pattern = /^cargo:(.+)@([^|]+) \| MPL-2\.0 \|/u;
    for (const line of report.split('\n')) {
        if (!pattern.test(line)) {
            continue;
        }
        const fieldEnd = line.indexOf(' | ');
        const cargoSpec = line.slice('cargo:'.length, fieldEnd);
        const nameSeparator = cargoSpec.lastIndexOf('@');
        entries.push({
            name: cargoSpec.slice(0, nameSeparator),
            version: cargoSpec.slice(nameSeparator + 1),
        });
    }
    return entries;
}

function readCuratedSection(markdown: string, heading: string): string {
    const start = markdown.indexOf(`${heading}\n`);
    if (start === -1) {
        return '';
    }
    const bodyStart = start + heading.length + 1;
    const nextHeading = markdown.indexOf('\n## ', bodyStart);
    return nextHeading === -1 ? markdown.slice(start) : markdown.slice(start, nextHeading);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

function isOpenSourceInventory(value: unknown): value is OpenSourceInventory {
    if (!isRecord(value) || !Array.isArray(value.surfaces)) {
        return false;
    }
    return value.surfaces.every(
        (surface: unknown) => isRecord(surface) && typeof surface.id === 'string' && isStringArray(surface.paths)
    );
}

function readOpenSourceInventory(path: string): OpenSourceInventory {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isOpenSourceInventory(raw)) {
        throw new Error('Expected release inventory to carry surfaces with string id and string paths array');
    }
    return raw;
}

describe('model and MPL-2.0 legal notices', () => {
    it('lists the exact crates.io source-archive URL for every MPL-2.0 cargo dependency', () => {
        const notices = readFileSync(noticesPath, 'utf8');
        const report = readFileSync(dependencyLicensesPath, 'utf8');
        expect(report).toContain('Mozilla Public License Version 2.0');

        const entries = parseMplCargoEntries(report);
        expect(entries.length).toBeGreaterThan(0);
        const expectedUrls = sortedUnique(
            entries.map(({ name, version }) => `https://crates.io/api/v1/crates/${name}/${version}/download`)
        );

        for (const url of expectedUrls) {
            expect(notices, `missing corresponding-source URL ${url}`).toContain(url);
        }

        const extractedUrls = notices.match(/https:\/\/crates\.io\/api\/v1\/crates\/[^)\s]+/gu) ?? [];
        expect(sortedUnique(extractedUrls)).toEqual(expectedUrls);
        expect(extractedUrls).toHaveLength(expectedUrls.length);
    });

    it('ships the exact Whisper MIT license text, links it, and classifies it in the inventory', () => {
        const notices = readFileSync(noticesPath, 'utf8');
        const whisperLicense = readFileSync(join(repositoryRoot, WHISPER_MIT_LICENSE_PATH));

        expect(sha256Hex(whisperLicense)).toBe(WHISPER_MIT_SHA256);
        expect(notices).toContain('](./Whisper-MIT-LICENSE.txt)');
        expect(notices).toContain('5359861c739e955e79d9a303bcbc70fb988958b1');

        const inventory = readOpenSourceInventory(join(repositoryRoot, 'release/open-source-inventory.json'));
        const whisperSurface = inventory.surfaces.find(({ id }) => id === 'whisper-model');
        expect(whisperSurface).toBeDefined();
        expect(whisperSurface?.paths).toContain(WHISPER_MIT_LICENSE_PATH);
    });

    it('carries Kokoro revision, Apache-2.0 link, and verbatim upstream CC BY dataset notice', () => {
        const notices = readFileSync(noticesPath, 'utf8');
        const kokoroSection = readCuratedSection(notices, '## Kokoro TTS model');

        expect(sha256Hex(KOKORO_CC_BY_SECTION)).toBe(KOKORO_CC_BY_SHA256);
        expect(kokoroSection).not.toBe('');
        expect(kokoroSection).toContain(KOKORO_CC_BY_SECTION);
        expect(kokoroSection).toContain('](./Apache-2.0.txt)');
        expect(kokoroSection).toContain('onnx-community/Kokoro-82M-v1.0-ONNX');
        expect(kokoroSection).toContain('1939ad2a8e416c0acfeecc08a694d14ef25f2231');
    });
});
