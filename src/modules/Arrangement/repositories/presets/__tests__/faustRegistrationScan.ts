// Source-text scan of `registerFaustDSP`'s address lists — the addresses that
// actually reach the compiled Faust node. Read as raw text via
// `import.meta.glob` rather than imported, because the registration sites are
// owned by other modules and cross-module imports may only target their
// contract barrels, none of which re-export this data.
//
// Every live registration site is scanned. Scanning fewer would declare an
// address unreal, so every preset key for that device would read as a stray
// even though it reaches the DSP.
//
// Shared by the preset-key guard and the descriptor welds so they all read one
// registration table instead of three drifting copies of a scanner.
const FAUST_DSP_SOURCE_GLOB = import.meta.glob(
    [
        '/src/modules/PluginHost/useCases/faustEngine/registerBuiltinEffects.ts',
        '/src/modules/PluginHost/useCases/faustEngine/registerBuiltinInstruments.ts',
        '/src/modules/PluginHost/useCases/faustEngine/registerFmSynth.ts',
        '/src/modules/PluginHost/useCases/faustEngine/registerSupersawUnison.ts',
        '/src/modules/Synth/useCases/proSynthInstruments.ts',
    ],
    {
        query: '?raw',
        import: 'default',
        eager: true,
    }
);

const REGISTER_FAUST_DSP_CALL = /registerFaustDSP\(\s*'([^']+)',\s*\w+,\s*(?:\[([\s\S]*?)\]|(\w+))/g;
// One registered parameter entry. Entries are flat object literals (no nested
// braces), so `[^{}]*` cannot run past an entry's own `}`.
const REGISTERED_PARAM_ENTRY = /\{[^{}]*address:\s*'\/[^/']+\/([^']+)'[^{}]*\}/g;

export type RegisteredFaustParam = {
    min: number;
    max: number;
    defaultValue: number;
    label?: string;
    type?: string;
    scaling?: 'log' | 'linear';
};

function numberField(entry: string, field: 'min' | 'max' | 'defaultValue'): number | undefined {
    const match = entry.match(new RegExp(`${field}:\\s*(-?\\d+(?:\\.\\d+)?)`));
    return match?.[1] === undefined ? undefined : Number(match[1]);
}

function scalingOf(entry: string): { scaling?: 'log' | 'linear' } {
    const match = entry.match(/scaling:\s*'(log|linear)'/)?.[1];
    if (match !== 'log' && match !== 'linear') {
        return {};
    }
    return { scaling: match };
}

/** Bargraph entries are meters the compiled node emits, not settable controls. */
export function isOutputMeter(param: RegisteredFaustParam): boolean {
    return param.type?.endsWith('bargraph') ?? false;
}

function readParamArrayBlock(source: string, identifier: string): string | undefined {
    const declaration = new RegExp(`\\bconst\\s+${identifier}\\b[^=]*=\\s*\\[`).exec(source);
    if (!declaration) {
        return undefined;
    }
    const start = declaration.index + declaration[0].length;
    let depth = 1;
    for (let index = start; index < source.length; index += 1) {
        const ch = source[index];
        if (ch === '[') {
            depth += 1;
        } else if (ch === ']') {
            depth -= 1;
            if (depth === 0) {
                return source.slice(start, index);
            }
        }
    }
    return undefined;
}

/**
 * The real, running parameters for each built-in Faust device, keyed the same
 * way `registerFaustDSP` derives its module id (`faust-${lower, hyphenated
 * name}`). This is the ground truth `FaustDeviceStrategy.setParam` actually
 * resolves against — not any TS-side descriptor catalog, which can
 * independently invent a key the compiled node never accepted.
 *
 * Each entry carries the registered bounds, default, type, and scaling, so a
 * descriptor weld can compare more than ids.
 */
export function scanRealFaustDeviceParams(): Map<string, Map<string, RegisteredFaustParam>> {
    const paramsByDevice = new Map<string, Map<string, RegisteredFaustParam>>();
    for (const source of Object.values(FAUST_DSP_SOURCE_GLOB)) {
        if (!source) {
            throw new Error('Faust DSP source not found via import.meta.glob — check the glob pattern');
        }
        for (const call of source.matchAll(REGISTER_FAUST_DSP_CALL)) {
            const name = call[1];
            if (!name) {
                continue;
            }
            const deviceId = `faust-${name.toLowerCase().replaceAll(/\s+/g, '-')}`;
            let block = call[2];
            if (block === undefined && call[3] !== undefined) {
                block = readParamArrayBlock(source, call[3]);
            }
            if (block === undefined) {
                throw new Error(
                    `Unresolved registerFaustDSP parameter list for ${deviceId}: ${call[3] ?? '(missing)'}`
                );
            }
            const params = paramsByDevice.get(deviceId) ?? new Map<string, RegisteredFaustParam>();
            for (const entry of block.matchAll(REGISTERED_PARAM_ENTRY)) {
                const id = entry[1];
                const text = entry[0];
                const min = numberField(text, 'min');
                const max = numberField(text, 'max');
                const defaultValue = numberField(text, 'defaultValue');
                if (id === undefined || min === undefined || max === undefined || defaultValue === undefined) {
                    throw new Error(`Unparseable registerFaustDSP entry for ${deviceId}: ${text}`);
                }
                const label = text.match(/label:\s*'([^']*)'/)?.[1];
                const type = text.match(/type:\s*'([^']+)'/)?.[1];
                const param: RegisteredFaustParam = {
                    min,
                    max,
                    defaultValue,
                    ...scalingOf(text),
                };
                if (label !== undefined) {
                    param.label = label;
                }
                if (type !== undefined) {
                    param.type = type;
                }
                params.set(id, param);
            }
            paramsByDevice.set(deviceId, params);
        }
    }
    return paramsByDevice;
}

/** Id-only view of {@link scanRealFaustDeviceParams} for the preset-key guard. */
export function scanRealFaustDeviceParamIds(): Map<string, Set<string>> {
    return new Map([...scanRealFaustDeviceParams()].map(([deviceId, params]) => [deviceId, new Set(params.keys())]));
}
