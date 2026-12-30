import ts from 'typescript';

export const NATIVE_BASELINE_RULES = [
    'func-style',
    'promise/always-return',
    'typescript/no-unnecessary-condition',
    'typescript/prefer-promise-reject-errors',
    'typescript/restrict-template-expressions',
] as const;

const CONFIG = '.oxlintrc.json';
type ObjectValue = Record<string, unknown>;

function object(value: unknown, label: string): ObjectValue {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`${CONFIG}: ${label} must be an object.`);
    }
    return value as ObjectValue;
}

function strings(value: unknown, label: string): string[] {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
        throw new Error(`${CONFIG}: ${label} must be an array of strings.`);
    }
    return value;
}

function rejectDuplicateKeys(node: ts.Node): void {
    if (ts.isObjectLiteralExpression(node)) {
        const keys = new Set<string>();
        for (const property of node.properties) {
            if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) {
                throw new Error(`${CONFIG}: unsupported JSON property.`);
            }
            if (keys.has(property.name.text)) {
                throw new Error(`${CONFIG}: duplicate key ${property.name.text}.`);
            }
            keys.add(property.name.text);
        }
    }
    ts.forEachChild(node, rejectDuplicateKeys);
}

function parse(text: string): ObjectValue {
    const result = ts.parseConfigFileTextToJson(CONFIG, text);
    if (result.error) {
        throw new Error(`${CONFIG}: invalid JSONC.`);
    }
    rejectDuplicateKeys(ts.parseJsonText(CONFIG, text));
    return object(result.config, 'config');
}

function overrides(config: ObjectValue): ObjectValue[] {
    if (!Array.isArray(config.overrides)) {
        throw new TypeError(`${CONFIG}: overrides must be an array.`);
    }
    return config.overrides.map((entry) => object(entry, 'override'));
}

function protectedEntries(rules: unknown): [string, unknown][] {
    const entries = Object.entries(object(rules ?? {}, 'rules'));
    for (const [key] of entries) {
        const name = key.split('/').at(-1);
        if (
            NATIVE_BASELINE_RULES.some((rule) => rule.split('/').at(-1) === name) &&
            !(NATIVE_BASELINE_RULES as readonly string[]).includes(key)
        ) {
            throw new Error(`${CONFIG}: ambiguous protected rule name ${key}; use its canonical name.`);
        }
    }
    return entries.filter(([key]) => (NATIVE_BASELINE_RULES as readonly string[]).includes(key));
}

function isOff(setting: unknown): boolean {
    const severity: unknown = Array.isArray(setting) ? setting[0] : setting;
    return severity === 'off' || severity === 'allow' || severity === 0;
}

function same(a: unknown, b: unknown): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

function subset(a: string[], b: string[]): boolean {
    return a.every((item) => b.includes(item));
}

function ensureGlobalCoverage(base: ObjectValue, head: ObjectValue, findings: string[]): void {
    const baseOptions = object(base.options ?? {}, 'base options');
    const headOptions = object(head.options ?? {}, 'options');
    if (baseOptions.typeAware !== headOptions.typeAware) {
        findings.push(`${CONFIG}: typeAware changed; preserve native rule coverage.`);
    }
    if (strings(head.extends ?? [], 'extends').length > 0) {
        findings.push(`${CONFIG}: extends must remain empty.`);
    }
    if (!subset(['typescript', 'promise'], strings(head.plugins, 'plugins'))) {
        findings.push(`${CONFIG}: protected plugins must remain enabled.`);
    }
    if (
        !subset(
            strings(head.ignorePatterns ?? [], 'ignorePatterns'),
            strings(base.ignorePatterns ?? [], 'ignorePatterns')
        )
    ) {
        findings.push(`${CONFIG}: ignorePatterns may only shrink.`);
    }
    const oldRules = object(base.rules, 'base rules');
    const newRules = object(head.rules, 'rules');
    protectedEntries(oldRules);
    protectedEntries(newRules);
    for (const rule of NATIVE_BASELINE_RULES) {
        if (!same(oldRules[rule], newRules[rule])) {
            findings.push(`${CONFIG}: root setting for ${rule} must be preserved.`);
        }
    }
}

function positiveScopes(
    config: ObjectValue
): { rule: string; setting: unknown; files: string[]; excludes: string[] }[] {
    return overrides(config).flatMap((entry) =>
        protectedEntries(entry.rules)
            .filter(([, setting]) => !isOff(setting))
            .map(([rule, setting]) => ({
                rule,
                setting,
                files: strings(entry.files, 'override files'),
                excludes: strings(entry.excludeFiles ?? [], 'override excludeFiles'),
            }))
    );
}

function disabled(config: ObjectValue): Map<string, { rule: string; file: string }> {
    const associations = new Map<string, { rule: string; file: string }>();
    for (const entry of overrides(config)) {
        if (
            entry.plugins !== undefined &&
            !subset(['typescript', 'promise'], strings(entry.plugins, 'override plugins'))
        ) {
            throw new Error(`${CONFIG}: override plugins must retain typescript and promise.`);
        }
        for (const [rule, setting] of protectedEntries(entry.rules)) {
            if (!isOff(setting)) {
                continue;
            }
            if (entry.excludeFiles !== undefined) {
                throw new Error(`${CONFIG}: ${rule} disabled override cannot use excludeFiles.`);
            }
            for (const file of strings(entry.files, 'disabled override files')) {
                associations.set(`${rule}\0${file}`, { rule, file });
            }
        }
    }
    return associations;
}

export function findNativeExceptionGrowth(baseText: string, headText: string): string[] {
    const base = parse(baseText);
    const head = parse(headText);
    const findings: string[] = [];
    ensureGlobalCoverage(base, head, findings);
    const oldScopes = positiveScopes(base);
    const newScopes = positiveScopes(head);
    for (const scope of oldScopes) {
        if (
            !newScopes.some(
                (candidate) =>
                    candidate.rule === scope.rule &&
                    same(candidate.setting, scope.setting) &&
                    subset(scope.files, candidate.files) &&
                    subset(candidate.excludes, scope.excludes)
            )
        ) {
            findings.push(`${CONFIG}: preserve enforcing scope and setting for ${scope.rule}.`);
        }
    }
    for (const scope of newScopes) {
        if (!oldScopes.some((candidate) => candidate.rule === scope.rule && same(candidate.setting, scope.setting))) {
            findings.push(`${CONFIG}: unrecognized enforcing setting for ${scope.rule}.`);
        }
    }
    const oldDisabled = disabled(base);
    for (const [association, { rule, file }] of disabled(head)) {
        if (!oldDisabled.has(association)) {
            findings.push(`${file}: new ${rule} exemption in ${CONFIG}; exemptions may only be removed.`);
        }
    }
    return findings;
}
