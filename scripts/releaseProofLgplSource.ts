import { parseJsonWithUniqueKeys } from './strictJson.ts';

export const SOURCES_JSON_PATH = 'public/legal/SOURCES.json';

const FAUSTWASM_COMPONENT_ID = 'faustwasm';
const LAMEJS_COMPONENT_ID = 'lamejs';
const FAUST_CORE_SOURCE_ID = 'faust-core';
const FAUST_LIBRARIES_SOURCE_ID = 'faust-libraries';
const LAMEJS_SOURCE_ID = 'lamejs';

export type LgplSourceCheckouts = { faust: string; faustlibraries: string; lamejs: string };
type LgplSourcePin = { repository: string; revision: string };
export type LgplSourcePins = { faust: LgplSourcePin; faustlibraries: LgplSourcePin; lamejs: LgplSourcePin };

export const LGPL_SOURCE_RECIPES = {
    faust: {
        sourceIds: [FAUST_CORE_SOURCE_ID, FAUST_LIBRARIES_SOURCE_ID],
        layout: 'Extract or check out the faust source as <work>/faust and the faustlibraries source into its libraries submodule directory <work>/faust/libraries.',
        prerequisites: 'Emscripten SDK (emcc and em++ on PATH), CMake and GNU make.',
        configureAndBuild: 'mkdir -p <work>/faust/build/lib && make -C <work>/faust/build wasmlib',
        outputs: [
            '<work>/faust/build/lib/libfaust-wasm.js',
            '<work>/faust/build/lib/libfaust-wasm.wasm',
            '<work>/faust/build/lib/libfaust-wasm.data',
        ],
        note: 'Upstream build/Makefile at this revision sets VERSION 2.90.19 and build/emcc/CMakeLists.txt sets the em++ and WASM_LINK_FLAGS. Compiler WASM byte-equivalence with the shipped binary is not established by this source proof.',
    },
    lamejs: {
        sourceIds: [LAMEJS_SOURCE_ID],
        layout: 'Extract or check out the lamejs source into one working directory.',
        prerequisites: 'pnpm 8 (pnpm-lock.yaml lockfileVersion 6.0) and Node compatible with vite ^4.4.9.',
        install: 'pnpm install --frozen-lockfile',
        build: 'pnpm build',
        buildEntry: './src/js/index.js',
        outputs: ['dist/lamejs.js', 'dist/lamejs.iife.js'],
        note: 'package.json build script runs vite build; Vite lib config outputs ES and IIFE bundles. Byte-equivalence with the prebuilt package dist/lamejs.js is not established by this source proof.',
    },
};

function lgplSourceArchive(prefix: string, label: string, revision: string, requiredFiles: readonly string[]) {
    return { prefix, label, revision, requiredFiles };
}

export function lgplArchiveSpecs(pins: LgplSourcePins) {
    return {
        faust: lgplSourceArchive('faust', 'Faust compiler source', pins.faust.revision, [
            'COPYING.txt',
            'Makefile',
            'build/Makefile',
            'build/emcc/CMakeLists.txt',
        ]),
        faustlibraries: lgplSourceArchive('faustlibraries', 'Faust libraries source', pins.faustlibraries.revision, [
            'README.md',
            'Makefile',
            'all.lib',
        ]),
        lamejs: lgplSourceArchive('lamejs', 'lamejs source', pins.lamejs.revision, [
            'LICENSE',
            'package.json',
            'pnpm-lock.yaml',
            'vite.config.ts',
            'src/js/index.js',
        ]),
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lgplSourcePinFromEntry(entry: unknown): LgplSourcePin | undefined {
    if (!isRecord(entry) || typeof entry.repository !== 'string' || entry.repository === '') {
        return undefined;
    }
    if (typeof entry.revision !== 'string' || !/^[0-9a-f]{40}$/u.test(entry.revision)) {
        return undefined;
    }
    return { repository: entry.repository, revision: entry.revision };
}

function lgplSourcesForComponent(document: unknown, componentId: string): unknown[] {
    if (!isRecord(document) || !Array.isArray(document.components)) {
        throw new Error(`${SOURCES_JSON_PATH} must contain a components array`);
    }
    for (const component of document.components) {
        if (isRecord(component) && component.id === componentId && Array.isArray(component.sources)) {
            return component.sources;
        }
    }
    throw new Error(`${SOURCES_JSON_PATH} is missing sources for component ${componentId}`);
}

function lgplSourcePin(document: unknown, componentId: string, sourceId: string): LgplSourcePin {
    const sources = lgplSourcesForComponent(document, componentId);
    for (const entry of sources) {
        if (isRecord(entry) && entry.id === sourceId) {
            const pin = lgplSourcePinFromEntry(entry);
            if (pin !== undefined) {
                return pin;
            }
            throw new Error(`${SOURCES_JSON_PATH} source ${sourceId} has an invalid repository or revision`);
        }
    }
    throw new Error(`${SOURCES_JSON_PATH} is missing source ${sourceId} under ${componentId}`);
}

export function parseLgplSourcePins(bytes: Buffer): LgplSourcePins {
    const document: unknown = parseJsonWithUniqueKeys<unknown>(bytes.toString('utf8'), SOURCES_JSON_PATH);
    return {
        faust: lgplSourcePin(document, FAUSTWASM_COMPONENT_ID, FAUST_CORE_SOURCE_ID),
        faustlibraries: lgplSourcePin(document, FAUSTWASM_COMPONENT_ID, FAUST_LIBRARIES_SOURCE_ID),
        lamejs: lgplSourcePin(document, LAMEJS_COMPONENT_ID, LAMEJS_SOURCE_ID),
    };
}
