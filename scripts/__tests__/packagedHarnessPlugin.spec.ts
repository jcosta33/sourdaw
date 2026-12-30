import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { confirmsHarnessEmbedding, HARNESS_EDITOR_SIZE, harnessEnvironment } from '../packagedHarnessPlugin';

const HARNESS_SOURCE_DIRECTORY = join(import.meta.dirname, '..', '..', 'crates', 'sourdaw-harness-tone', 'src');
const guiSource = readFileSync(join(HARNESS_SOURCE_DIRECTORY, 'gui.rs'), 'utf8');
const reportSource = readFileSync(join(HARNESS_SOURCE_DIRECTORY, 'report.rs'), 'utf8');

const MESSAGE_WRAPPER = /fn message\([^)]*\)\s*->\s*String\s*\{\s*format!\(\s*"((?:[^"\\]|\\.)*)"\s*\)/;
const ENVIRONMENT_LINE = /Some\(message\(format_args!\("((?:[^"\\]|\\.)*)"\)\)\)/;
const EMBEDDED_EDITOR_LINE = /report\(format_args!\("(editor embedded in parent [^"]*)"\)\)/;

function captureMatch(source: string, pattern: RegExp, description: string): string {
    const match = pattern.exec(source);
    const captured = match?.[1];
    if (captured === undefined) {
        throw new Error(`missing ${description}`);
    }
    return captured;
}

function extractRustTemplate(source: string, pattern: RegExp, description: string): string {
    return captureMatch(source, pattern, description).replaceAll(/\\([\\"nrt])/g, (_escape, character: string) => {
        if (character === 'n') {
            return '\n';
        }
        if (character === 'r') {
            return '\r';
        }
        if (character === 't') {
            return '\t';
        }
        return character;
    });
}

function renderRustFormat(template: string, values: Record<string, string | number>): string {
    return template.replaceAll(/\{(\w+)(:#x|:x)?\}/g, (placeholder, name: string, format: string | undefined) => {
        const value = values[name];
        if (value === undefined) {
            throw new Error(`missing value for ${placeholder}`);
        }
        if (format === ':#x') {
            return `0x${Number(value).toString(16)}`;
        }
        if (format === ':x') {
            return Number(value).toString(16);
        }
        return String(value);
    });
}

function renderReportedLine(template: string, values: Record<string, string | number>): string {
    const wrapper = extractRustTemplate(reportSource, MESSAGE_WRAPPER, 'message report-line wrapper');
    const line = renderRustFormat(template, values);
    return renderRustFormat(wrapper, { line });
}

describe('packaged harness plugin report contract', () => {
    it('matches the Rust editor size constants', () => {
        const width = captureMatch(guiSource, /const EDITOR_WIDTH:\s*u16\s*=\s*(\d+);/, 'EDITOR_WIDTH');
        const height = captureMatch(guiSource, /const EDITOR_HEIGHT:\s*u16\s*=\s*(\d+);/, 'EDITOR_HEIGHT');

        expect({ width: Number(width), height: Number(height) }).toEqual(HARNESS_EDITOR_SIZE);
    });

    it('recognizes the environment line the Rust harness reports', () => {
        const template = extractRustTemplate(reportSource, ENVIRONMENT_LINE, 'environment-line template');
        const pid = 4321;
        const output = renderReportedLine(template, {
            pid,
            name: 'DISPLAY',
            value: 'sourdaw-smoke',
        });

        expect(harnessEnvironment(output, pid)).toEqual(['DISPLAY=sourdaw-smoke']);
    });

    it('recognizes the embedded-editor line the Rust harness reports', () => {
        const template = extractRustTemplate(guiSource, EMBEDDED_EDITOR_LINE, 'embedded-editor report template');
        const output = renderReportedLine(template, { handle: 42 });

        expect(confirmsHarnessEmbedding(output)).toBe(true);
    });
});
