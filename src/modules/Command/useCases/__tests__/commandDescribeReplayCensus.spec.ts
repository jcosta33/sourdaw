import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '@typescript-eslint/parser';
import { AST_NODE_TYPES, type TSESTree } from '@typescript-eslint/utils';
import { afterEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { getDrumPreviewBranchHandlers } from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { type SessionActionContract } from '../../stores/undoSessionMirror';
import { executableAppActionDescriptors } from '../executableAppActionRegistry';
import { getExecutableCommandRegistration } from '../getExecutableCommandRegistration';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';

// #8312: 22 pre-existing executable commands emitting uncontracted inverse/redo types.
const PRE_EXISTING_MISSING_REPLAY_CONTRACTS = [
    'addAdjustmentRegion',
    'addAutomationPoint',
    'assignToVca',
    'clearSolos',
    'createDrumPreviewBranches',
    'createVcaGroup',
    'crossfadeClips',
    'duplicateTrack',
    'fitClipToBeats',
    'glueClips',
    'importStemSet',
    'removeFromVca',
    'removeTrack',
    'renderProjectSections',
    'setClipLoop',
    'setClipLoopLength',
    'setClipStretchMode',
    'setClipStretchRatio',
    'setMasterGain',
    'setPunchIn',
    'setPunchOut',
    'setVcaGain',
].sort();

// #8312 (createBus, duplicateClip, duplicateClipToNextBar, duplicateTrack) and
// #7441 (arpeggiate, copyMidiArticulations, invertNotes, quantizeNoteLengths, quantizeNotes,
// removeShortMidiOverlaps, retrogradeNotes, scaleAllVelocities, setAllVelocities, transposeNotes).
const PRE_EXISTING_MISSING_ENTRY_VALIDATORS = [
    'arpeggiate',
    'copyMidiArticulations',
    'createBus',
    'duplicateClip',
    'duplicateClipToNextBar',
    'duplicateTrack',
    'invertNotes',
    'quantizeNoteLengths',
    'quantizeNotes',
    'removeShortMidiOverlaps',
    'retrogradeNotes',
    'scaleAllVelocities',
    'setAllVelocities',
    'transposeNotes',
].sort();

const PRODUCTION_HANDLER_MAP_FILES = [
    'src/modules/Arrangement/useCases/getArrangementHandlers.ts',
    'src/modules/AudioRendering/useCases/getAudioRenderingHandlers.ts',
    'src/modules/Automation/useCases/getAutomationHandlers.ts',
    'src/modules/CrdtDocument/useCases/getDrumPreviewBranchHandlers.ts',
    'src/modules/MIDI/useCases/getMidiNoteTransformHandlers.ts',
    'src/modules/MIDI/useCases/getChordTrackHandlers.ts',
    'src/modules/MIDI/useCases/getMidiGrooveHandlers.ts',
    'src/modules/Project/useCases/getProjectHandlers.ts',
    'src/modules/Transport/useCases/getTransportHandlers.ts',
    'src/modules/Yeast/useCases/getYeastHandlers.ts',
] as const;

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = resolve(__dirname, '../../../../../');

type FunctionLikeNode = TSESTree.FunctionDeclaration | TSESTree.FunctionExpression | TSESTree.ArrowFunctionExpression;

type BoundExpression = {
    readonly filePath: string;
    readonly expr: TSESTree.Node;
    readonly paramBindings: ReadonlyMap<string, BoundExpression>;
};

type ModuleInfo = {
    readonly filePath: string;
    readonly ast: TSESTree.Program;
    readonly imports: ReadonlyMap<string, { resolvedPath: string; importedName: string }>;
    readonly bindings: ReadonlyMap<string, TSESTree.Node>;
    readonly reexports: ReadonlyMap<string, { resolvedPath: string; exportedName: string }>;
};

type HandlerConfigCandidate = {
    readonly filePath: string;
    readonly obj: TSESTree.ObjectExpression;
    readonly paramBindings: ReadonlyMap<string, BoundExpression>;
};

type CensusInput = {
    readonly knownActionTypes: ReadonlySet<string>;
    readonly executableActionTypes: readonly string[];
    readonly handlerMapFiles: readonly string[];
    readonly contracts: readonly SessionActionContract[];
};

type CensusResult = {
    readonly inspectedCount: number;
    readonly missingReplayContracts: string[];
    readonly missingEntryValidators: string[];
};

function isAstNode(value: unknown): value is TSESTree.Node {
    return typeof value === 'object' && value !== null && 'type' in value;
}

function unwrapExpression(node: TSESTree.Node): TSESTree.Node {
    let current: TSESTree.Node = node;
    while (
        current.type === AST_NODE_TYPES.TSAsExpression ||
        current.type === AST_NODE_TYPES.TSTypeAssertion ||
        current.type === AST_NODE_TYPES.TSSatisfiesExpression ||
        current.type === AST_NODE_TYPES.TSNonNullExpression
    ) {
        current = current.expression;
    }
    return current;
}

function getPropertyKeyName(key: TSESTree.Expression | TSESTree.PrivateIdentifier): string | null {
    if (key.type === AST_NODE_TYPES.Identifier) {
        return key.name;
    }
    if (key.type === AST_NODE_TYPES.Literal && typeof key.value === 'string') {
        return key.value;
    }
    return null;
}

function getImportedName(imported: TSESTree.Identifier | TSESTree.StringLiteral): string {
    return imported.type === AST_NODE_TYPES.Identifier ? imported.name : imported.value;
}

function isFunctionLikeNode(node: TSESTree.Node): node is FunctionLikeNode {
    return (
        node.type === AST_NODE_TYPES.FunctionDeclaration ||
        node.type === AST_NODE_TYPES.FunctionExpression ||
        node.type === AST_NODE_TYPES.ArrowFunctionExpression
    );
}

function visitAst(node: TSESTree.Node, visitor: (current: TSESTree.Node) => boolean | void): void {
    if (visitor(node) === false) {
        return;
    }
    for (const [key, value] of Object.entries(node)) {
        if (key === 'parent') {
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                if (isAstNode(item)) {
                    visitAst(item, visitor);
                }
            }
        } else if (isAstNode(value)) {
            visitAst(value, visitor);
        }
    }
}

function parseTsCode(code: string): TSESTree.Program {
    return parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        loc: true,
        range: true,
    });
}

function getKnownAppActionTypes(): Set<string> {
    const filePath = resolve(WORKTREE_ROOT, 'src/modules/Command/useCases/versionedCommandArgumentKeys.ts');
    const ast = parseTsCode(readFileSync(filePath, 'utf8'));
    const types = new Set<string>();

    visitAst(ast, (node) => {
        if (
            node.type === AST_NODE_TYPES.VariableDeclarator &&
            node.id.type === AST_NODE_TYPES.Identifier &&
            node.id.name === 'schemaIdByActionType' &&
            node.init
        ) {
            const init = unwrapExpression(node.init);
            if (init.type === AST_NODE_TYPES.ObjectExpression) {
                for (const prop of init.properties) {
                    if (prop.type === AST_NODE_TYPES.Property && !prop.computed) {
                        const keyName = getPropertyKeyName(prop.key);
                        if (keyName) {
                            types.add(keyName);
                        }
                    }
                }
            }
        }
    });

    return types;
}

function createAstCensusAnalyzer(virtualFiles?: ReadonlyMap<string, string>) {
    const moduleCache = new Map<string, ModuleInfo>();

    function hasSource(filePath: string): boolean {
        return Boolean(virtualFiles?.has(filePath)) || existsSync(filePath);
    }

    function readSource(filePath: string): string {
        const virtualSource = virtualFiles?.get(filePath);
        if (virtualSource !== undefined) {
            return virtualSource;
        }
        return readFileSync(filePath, 'utf8');
    }

    function resolveRelativeTsPath(fromFilePath: string, specifier: string): string | null {
        let base: string | null = null;
        if (specifier.startsWith('.')) {
            base = resolve(dirname(fromFilePath), specifier);
        } else if (specifier.startsWith('#/')) {
            base = resolve(WORKTREE_ROOT, 'src', specifier.slice(2));
        }
        if (!base) {
            return null;
        }
        const candidates = [base, `${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts'), resolve(base, 'index.tsx')];
        for (const candidate of candidates) {
            if (hasSource(candidate)) {
                return candidate;
            }
        }
        return null;
    }

    function getModuleInfo(filePath: string): ModuleInfo {
        const cached = moduleCache.get(filePath);
        if (cached) {
            return cached;
        }
        const ast = parseTsCode(readSource(filePath));
        const imports = new Map<string, { resolvedPath: string; importedName: string }>();
        const bindings = new Map<string, TSESTree.Node>();
        const reexports = new Map<string, { resolvedPath: string; exportedName: string }>();

        function recordStatementBindings(stmt: TSESTree.Statement | TSESTree.NamedExportDeclarations): void {
            if (stmt.type === AST_NODE_TYPES.VariableDeclaration) {
                for (const decl of stmt.declarations) {
                    if (decl.id.type === AST_NODE_TYPES.Identifier && decl.init) {
                        bindings.set(decl.id.name, decl.init);
                    }
                }
            } else if (stmt.type === AST_NODE_TYPES.FunctionDeclaration && stmt.id) {
                bindings.set(stmt.id.name, stmt);
            }
        }

        for (const stmt of ast.body) {
            if (stmt.type === AST_NODE_TYPES.ImportDeclaration) {
                if (stmt.importKind === 'type') {
                    continue;
                }
                const resolvedPath = resolveRelativeTsPath(filePath, stmt.source.value);
                if (!resolvedPath) {
                    continue;
                }
                for (const spec of stmt.specifiers) {
                    if (spec.type === AST_NODE_TYPES.ImportSpecifier && spec.importKind !== 'type') {
                        imports.set(spec.local.name, {
                            resolvedPath,
                            importedName: getImportedName(spec.imported),
                        });
                    }
                }
            } else if (stmt.type === AST_NODE_TYPES.ExportNamedDeclaration) {
                if (stmt.exportKind === 'type') {
                    continue;
                }
                if (
                    stmt.declaration &&
                    (stmt.declaration.type === AST_NODE_TYPES.VariableDeclaration ||
                        stmt.declaration.type === AST_NODE_TYPES.FunctionDeclaration)
                ) {
                    recordStatementBindings(stmt.declaration);
                } else if (stmt.source) {
                    const resolvedPath = resolveRelativeTsPath(filePath, stmt.source.value);
                    if (resolvedPath) {
                        for (const spec of stmt.specifiers) {
                            if (spec.exportKind !== 'type') {
                                reexports.set(getImportedName(spec.exported), {
                                    resolvedPath,
                                    exportedName: getImportedName(spec.local),
                                });
                            }
                        }
                    }
                }
            } else {
                recordStatementBindings(stmt);
            }
        }

        const info: ModuleInfo = { filePath, ast, imports, bindings, reexports };
        moduleCache.set(filePath, info);
        return info;
    }

    function resolveSymbol(
        filePath: string,
        name: string,
        seen = new Set<string>()
    ): { filePath: string; node: TSESTree.Node } | null {
        const key = `${filePath}:${name}`;
        if (seen.has(key)) {
            return null;
        }
        seen.add(key);

        const mod = getModuleInfo(filePath);
        const local = mod.bindings.get(name);
        if (local) {
            return { filePath, node: local };
        }
        const reexported = mod.reexports.get(name);
        if (reexported) {
            return resolveSymbol(reexported.resolvedPath, reexported.exportedName, seen);
        }
        const imported = mod.imports.get(name);
        if (imported) {
            return resolveSymbol(imported.resolvedPath, imported.importedName, seen);
        }
        return null;
    }

    function collectReturnExpressions(fnNode: FunctionLikeNode): TSESTree.Node[] {
        if (
            fnNode.type === AST_NODE_TYPES.ArrowFunctionExpression &&
            fnNode.body.type !== AST_NODE_TYPES.BlockStatement
        ) {
            return [fnNode.body];
        }
        const results: TSESTree.Node[] = [];
        visitAst(fnNode.body, (node) => {
            if (node !== fnNode && isFunctionLikeNode(node)) {
                return false;
            }
            if (node.type === AST_NODE_TYPES.ReturnStatement && node.argument) {
                results.push(node.argument);
            }
            return undefined;
        });
        return results;
    }

    function extractObjectProperties(
        filePath: string,
        objExpr: TSESTree.ObjectExpression,
        seen = new Set<string>()
    ): Map<string, { filePath: string; expr: TSESTree.Node }> {
        const result = new Map<string, { filePath: string; expr: TSESTree.Node }>();
        for (const prop of objExpr.properties) {
            if (prop.type === AST_NODE_TYPES.Property && !prop.computed) {
                const keyName = getPropertyKeyName(prop.key);
                if (keyName) {
                    result.set(keyName, { filePath, expr: prop.value });
                }
            } else if (prop.type === AST_NODE_TYPES.SpreadElement) {
                const spreadTarget = unwrapExpression(prop.argument);
                if (spreadTarget.type === AST_NODE_TYPES.ObjectExpression) {
                    for (const [k, v] of extractObjectProperties(filePath, spreadTarget, seen)) {
                        result.set(k, v);
                    }
                } else if (spreadTarget.type === AST_NODE_TYPES.Identifier) {
                    const resolved = resolveSymbol(filePath, spreadTarget.name);
                    if (resolved) {
                        const resolvedNode = unwrapExpression(resolved.node);
                        if (resolvedNode.type === AST_NODE_TYPES.ObjectExpression) {
                            const spreadKey = `${resolved.filePath}:${resolvedNode.range[0]}`;
                            if (!seen.has(spreadKey)) {
                                seen.add(spreadKey);
                                for (const [k, v] of extractObjectProperties(resolved.filePath, resolvedNode, seen)) {
                                    result.set(k, v);
                                }
                            }
                        }
                    }
                }
            }
        }
        return result;
    }

    function extractReturnedHandlerMap(
        handlerMapFilePath: string
    ): Map<string, { filePath: string; expr: TSESTree.Node }> {
        const mod = getModuleInfo(handlerMapFilePath);
        const map = new Map<string, { filePath: string; expr: TSESTree.Node }>();

        for (const stmt of mod.ast.body) {
            let fnNode: FunctionLikeNode | null = null;
            if (stmt.type === AST_NODE_TYPES.ExportNamedDeclaration && stmt.declaration) {
                if (stmt.declaration.type === AST_NODE_TYPES.FunctionDeclaration) {
                    fnNode = stmt.declaration;
                } else if (stmt.declaration.type === AST_NODE_TYPES.VariableDeclaration) {
                    const firstDecl = stmt.declaration.declarations.at(0);
                    const init = firstDecl ? firstDecl.init : null;
                    if (init && isFunctionLikeNode(unwrapExpression(init))) {
                        fnNode = unwrapExpression(init) as FunctionLikeNode;
                    }
                }
            }
            if (!fnNode) {
                continue;
            }
            for (const retExpr of collectReturnExpressions(fnNode)) {
                const unwrapped = unwrapExpression(retExpr);
                if (unwrapped.type === AST_NODE_TYPES.ObjectExpression) {
                    for (const [k, v] of extractObjectProperties(handlerMapFilePath, unwrapped)) {
                        map.set(k, v);
                    }
                }
            }
        }

        return map;
    }

    function resolveCallableTarget(
        filePath: string,
        callee: TSESTree.Node,
        paramBindings: ReadonlyMap<string, BoundExpression>
    ): { filePath: string; fnNode: FunctionLikeNode; paramBindings: ReadonlyMap<string, BoundExpression> } | null {
        const unwrapped = unwrapExpression(callee);
        if (isFunctionLikeNode(unwrapped)) {
            return { filePath, fnNode: unwrapped, paramBindings };
        }
        if (unwrapped.type === AST_NODE_TYPES.Identifier) {
            const bound = paramBindings.get(unwrapped.name);
            if (bound) {
                return resolveCallableTarget(bound.filePath, bound.expr, bound.paramBindings);
            }
            const resolved = resolveSymbol(filePath, unwrapped.name);
            if (resolved) {
                const target = unwrapExpression(resolved.node);
                if (isFunctionLikeNode(target)) {
                    return { filePath: resolved.filePath, fnNode: target, paramBindings: new Map() };
                }
            }
        }
        return null;
    }

    function bindFunctionCallArguments(
        callerFilePath: string,
        callExpr: TSESTree.CallExpression,
        callerBindings: ReadonlyMap<string, BoundExpression>,
        fnNode: FunctionLikeNode
    ): Map<string, BoundExpression> {
        const nextBindings = new Map<string, BoundExpression>();
        for (const [index, param] of fnNode.params.entries()) {
            const arg = callExpr.arguments.at(index);
            if (!arg || arg.type === AST_NODE_TYPES.SpreadElement) {
                continue;
            }
            let paramId: TSESTree.Identifier | null = null;
            if (param.type === AST_NODE_TYPES.Identifier) {
                paramId = param;
            } else if (
                param.type === AST_NODE_TYPES.AssignmentPattern &&
                param.left.type === AST_NODE_TYPES.Identifier
            ) {
                paramId = param.left;
            }
            if (paramId) {
                nextBindings.set(paramId.name, {
                    filePath: callerFilePath,
                    expr: arg,
                    paramBindings: callerBindings,
                });
            }
        }
        return nextBindings;
    }

    function resolveHandlerConfigs(
        filePath: string,
        expr: TSESTree.Node,
        paramBindings: ReadonlyMap<string, BoundExpression> = new Map(),
        visited = new Set<string>()
    ): HandlerConfigCandidate[] {
        const unwrapped = unwrapExpression(expr);
        const visitKey = `${filePath}:${unwrapped.range[0]}-${unwrapped.range[1]}:${paramBindings.size}`;
        if (visited.has(visitKey)) {
            return [];
        }
        visited.add(visitKey);

        if (unwrapped.type === AST_NODE_TYPES.ObjectExpression) {
            const configs: HandlerConfigCandidate[] = [{ filePath, obj: unwrapped, paramBindings }];
            for (const prop of unwrapped.properties) {
                if (prop.type === AST_NODE_TYPES.SpreadElement) {
                    configs.push(...resolveHandlerConfigs(filePath, prop.argument, paramBindings, visited));
                }
            }
            return configs;
        }

        if (unwrapped.type === AST_NODE_TYPES.ConditionalExpression) {
            return [
                ...resolveHandlerConfigs(filePath, unwrapped.consequent, paramBindings, visited),
                ...resolveHandlerConfigs(filePath, unwrapped.alternate, paramBindings, visited),
            ];
        }

        if (unwrapped.type === AST_NODE_TYPES.Identifier) {
            const bound = paramBindings.get(unwrapped.name);
            if (bound) {
                return resolveHandlerConfigs(bound.filePath, bound.expr, bound.paramBindings, visited);
            }
            const resolved = resolveSymbol(filePath, unwrapped.name);
            if (resolved) {
                return resolveHandlerConfigs(resolved.filePath, resolved.node, new Map(), visited);
            }
            return [];
        }

        if (unwrapped.type === AST_NODE_TYPES.CallExpression) {
            const callee = unwrapExpression(unwrapped.callee);
            if (callee.type === AST_NODE_TYPES.Identifier && callee.name === 'createHandler') {
                const firstArg = unwrapped.arguments.at(0);
                if (firstArg && firstArg.type !== AST_NODE_TYPES.SpreadElement) {
                    return resolveHandlerConfigs(filePath, firstArg, paramBindings, visited);
                }
                return [];
            }

            const targetFn = resolveCallableTarget(filePath, callee, paramBindings);
            if (targetFn) {
                const fnBindings = bindFunctionCallArguments(filePath, unwrapped, paramBindings, targetFn.fnNode);
                const configs: HandlerConfigCandidate[] = [];
                for (const retExpr of collectReturnExpressions(targetFn.fnNode)) {
                    configs.push(...resolveHandlerConfigs(targetFn.filePath, retExpr, fnBindings, visited));
                }
                return configs;
            }
        }

        return [];
    }

    function isAllowedHelperFile(targetFilePath: string): boolean {
        return (
            targetFilePath.includes('/handlers/') ||
            targetFilePath.startsWith('/virtual/') ||
            targetFilePath.endsWith('/compRegionInterval.ts')
        );
    }

    function functionAssignsDescriptionFields(fnNode: FunctionLikeNode): boolean {
        let assigns = false;
        visitAst(fnNode.body, (node) => {
            if (
                node.type === AST_NODE_TYPES.AssignmentExpression &&
                node.left.type === AST_NODE_TYPES.MemberExpression &&
                !node.left.computed &&
                node.left.property.type === AST_NODE_TYPES.Identifier &&
                (node.left.property.name === 'inverseAction' || node.left.property.name === 'redoAction')
            ) {
                assigns = true;
                return false;
            }
            return undefined;
        });
        return assigns;
    }

    function collectEmittedActionTypesForCommand(
        actionType: string,
        configs: readonly HandlerConfigCandidate[],
        knownActionTypes: ReadonlySet<string>
    ): Set<string> {
        const emitted = new Set<string>();
        const visitedFns = new Set<string>();

        function walkFunction(
            filePath: string,
            fnNode: FunctionLikeNode,
            paramBindings: ReadonlyMap<string, BoundExpression>
        ): void {
            const visitKey = `${filePath}:${fnNode.range[0]}-${fnNode.range[1]}`;
            if (visitedFns.has(visitKey)) {
                return;
            }
            visitedFns.add(visitKey);

            visitAst(fnNode.body, (node) => {
                if (node.type === AST_NODE_TYPES.ObjectExpression) {
                    for (const prop of node.properties) {
                        if (
                            prop.type === AST_NODE_TYPES.Property &&
                            !prop.computed &&
                            getPropertyKeyName(prop.key) === 'type'
                        ) {
                            const val = unwrapExpression(prop.value);
                            if (
                                val.type === AST_NODE_TYPES.Literal &&
                                typeof val.value === 'string' &&
                                knownActionTypes.has(val.value) &&
                                val.value !== actionType
                            ) {
                                emitted.add(val.value);
                            }
                        }
                    }
                    return undefined;
                }

                if (node.type === AST_NODE_TYPES.CallExpression) {
                    const callee = unwrapExpression(node.callee);
                    if (callee.type === AST_NODE_TYPES.Identifier) {
                        const mod = getModuleInfo(filePath);
                        const bound = paramBindings.get(callee.name);
                        if (bound) {
                            const target = resolveCallableTarget(bound.filePath, bound.expr, bound.paramBindings);
                            if (target) {
                                walkFunction(target.filePath, target.fnNode, target.paramBindings);
                            }
                            return undefined;
                        }
                        if (mod.bindings.has(callee.name)) {
                            const localNode = unwrapExpression(mod.bindings.get(callee.name)!);
                            if (isFunctionLikeNode(localNode)) {
                                walkFunction(filePath, localNode, new Map());
                            }
                            return undefined;
                        }
                        const imported = mod.imports.get(callee.name);
                        if (imported && isAllowedHelperFile(imported.resolvedPath)) {
                            const resolved = resolveSymbol(imported.resolvedPath, imported.importedName);
                            if (resolved && isAllowedHelperFile(resolved.filePath)) {
                                const fn = unwrapExpression(resolved.node);
                                if (isFunctionLikeNode(fn)) {
                                    walkFunction(resolved.filePath, fn, new Map());
                                }
                            }
                        }
                    } else if (
                        callee.type === AST_NODE_TYPES.MemberExpression &&
                        !callee.computed &&
                        callee.property.type === AST_NODE_TYPES.Identifier
                    ) {
                        const methodName = callee.property.name;
                        const obj = unwrapExpression(callee.object);
                        if (obj.type === AST_NODE_TYPES.Identifier) {
                            const mod = getModuleInfo(filePath);
                            const canInspectObject =
                                paramBindings.has(obj.name) ||
                                mod.bindings.has(obj.name) ||
                                (mod.imports.has(obj.name) &&
                                    isAllowedHelperFile(mod.imports.get(obj.name)!.resolvedPath));
                            if (canInspectObject) {
                                const objConfigs = resolveHandlerConfigs(filePath, obj, paramBindings);
                                for (const objConfig of objConfigs) {
                                    for (const prop of objConfig.obj.properties) {
                                        if (
                                            prop.type === AST_NODE_TYPES.Property &&
                                            !prop.computed &&
                                            getPropertyKeyName(prop.key) === methodName
                                        ) {
                                            const target = resolveCallableTarget(
                                                objConfig.filePath,
                                                prop.value,
                                                objConfig.paramBindings
                                            );
                                            if (target) {
                                                walkFunction(target.filePath, target.fnNode, target.paramBindings);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                return undefined;
            });
        }

        const checkedFinalizeFiles = new Set<string>();

        for (const config of configs) {
            for (const prop of config.obj.properties) {
                if (
                    prop.type === AST_NODE_TYPES.Property &&
                    !prop.computed &&
                    getPropertyKeyName(prop.key) === 'describe'
                ) {
                    const target = resolveCallableTarget(config.filePath, prop.value, config.paramBindings);
                    if (target) {
                        walkFunction(target.filePath, target.fnNode, target.paramBindings);
                    }
                }
            }

            if (!checkedFinalizeFiles.has(config.filePath)) {
                checkedFinalizeFiles.add(config.filePath);
                const mod = getModuleInfo(config.filePath);
                for (const bindingNode of mod.bindings.values()) {
                    const fn = unwrapExpression(bindingNode);
                    if (isFunctionLikeNode(fn) && functionAssignsDescriptionFields(fn)) {
                        walkFunction(config.filePath, fn, new Map());
                    }
                }
            }
        }

        return emitted;
    }

    function hasValidateSessionEntry(configs: readonly HandlerConfigCandidate[]): boolean {
        return configs.some((config) =>
            config.obj.properties.some(
                (prop) =>
                    prop.type === AST_NODE_TYPES.Property &&
                    !prop.computed &&
                    getPropertyKeyName(prop.key) === 'validateSessionEntry'
            )
        );
    }

    function runCensus(input: CensusInput): CensusResult {
        const handlerByActionType = new Map<string, { filePath: string; expr: TSESTree.Node }>();
        for (const handlerMapFile of input.handlerMapFiles) {
            const absPath = handlerMapFile.startsWith('/') ? handlerMapFile : resolve(WORKTREE_ROOT, handlerMapFile);
            for (const [actionType, entry] of extractReturnedHandlerMap(absPath)) {
                handlerByActionType.set(actionType, entry);
            }
        }

        const executableSet = new Set(input.executableActionTypes);
        const internalReplayTypes = new Set(
            input.contracts.filter((c) => c.role === 'internal-replay').map((c) => c.actionType)
        );
        const contractTypes = new Set(input.contracts.map((c) => c.actionType));

        const missingReplayContracts: string[] = [];
        const missingEntryValidators: string[] = [];
        let inspectedCount = 0;

        for (const actionType of input.executableActionTypes) {
            const entry = handlerByActionType.get(actionType);
            if (!entry) {
                throw new Error(`Executable command "${actionType}" was not found in production handler maps`);
            }
            inspectedCount += 1;

            const configs = resolveHandlerConfigs(entry.filePath, entry.expr);
            if (configs.length === 0) {
                throw new Error(`Could not resolve handler config object for "${actionType}"`);
            }

            const emittedTypes = collectEmittedActionTypesForCommand(actionType, configs, input.knownActionTypes);
            const hasMissingContract = [...emittedTypes].some(
                (emittedType) => !executableSet.has(emittedType) && !contractTypes.has(emittedType)
            );
            if (hasMissingContract) {
                missingReplayContracts.push(actionType);
            }

            const emitsInternalReplay = [...emittedTypes].some((emittedType) => internalReplayTypes.has(emittedType));
            if (emitsInternalReplay && !hasValidateSessionEntry(configs)) {
                missingEntryValidators.push(actionType);
            }
        }

        return {
            inspectedCount,
            missingReplayContracts: missingReplayContracts.sort(),
            missingEntryValidators: missingEntryValidators.sort(),
        };
    }

    return { runCensus };
}

function collectDescribeReplayCensus(): CensusResult {
    const analyzer = createAstCensusAnalyzer();
    return analyzer.runCensus({
        knownActionTypes: getKnownAppActionTypes(),
        executableActionTypes: executableAppActionDescriptors.map((d) => d.actionType),
        handlerMapFiles: PRODUCTION_HANDLER_MAP_FILES,
        contracts: getInternalUndoSessionReplayContracts(),
    });
}

describe('command describe replay census and mutation self-test', () => {
    afterEach(() => {
        clearHandlerRegistry();
        transportStore.set(defaultTransportState);
    });

    it('inspects all executable commands and matches pre-existing allowlists', () => {
        const contracts = getInternalUndoSessionReplayContracts();
        const internalReplayTypes = new Set(
            contracts.filter((c) => c.role === 'internal-replay').map((c) => c.actionType)
        );
        const forwardTypes = new Set(contracts.filter((c) => c.role === 'forward').map((c) => c.actionType));
        const census = collectDescribeReplayCensus();

        expect(census.inspectedCount).toBe(executableAppActionDescriptors.length);
        expect(internalReplayTypes.has('restoreLoopRegion')).toBe(true);
        expect(internalReplayTypes.has('restoreSoloSafe')).toBe(true);
        expect(forwardTypes.has('toggleLoop')).toBe(true);
        expect(forwardTypes.has('toggleSoloSafe')).toBe(true);

        expect(census.missingReplayContracts).toEqual(PRE_EXISTING_MISSING_REPLAY_CONTRACTS);
        expect(census.missingEntryValidators).toEqual(PRE_EXISTING_MISSING_ENTRY_VALIDATORS);
    });

    it('performs mutation self-test on census analyzer helper', () => {
        const knownActionTypes = new Set(['setLoopRegion', 'restoreLoopRegion']);
        const baseHandlerMapSource = `
            import { handleSetLoopRegion } from './handlers/handleSetLoopRegion';
            export function getSyntheticHandlers() {
                return { setLoopRegion: handleSetLoopRegion };
            }
        `;
        const unvalidatedHandlerSource = `
            export const handleSetLoopRegion = createHandler({
                execute: () => ({ status: 'written' }),
                describe: () => ({
                    label: 'Set loop region',
                    inverseAction: { type: 'restoreLoopRegion', payload: {} },
                }),
                undoable: true,
            });
        `;
        const validatedHandlerSource = `
            export const handleSetLoopRegion = createHandler({
                execute: () => ({ status: 'written' }),
                describe: () => ({
                    label: 'Set loop region',
                    inverseAction: { type: 'restoreLoopRegion', payload: {} },
                }),
                validateSessionEntry: () => true,
                undoable: true,
            });
        `;

        // Mutation 1: inverse action 'restoreLoopRegion' excluded from replay contracts
        const uncontractedAnalyzer = createAstCensusAnalyzer(
            new Map([
                ['/virtual/getSyntheticHandlers.ts', baseHandlerMapSource],
                ['/virtual/handlers/handleSetLoopRegion.ts', validatedHandlerSource],
            ])
        );
        const uncontractedResult = uncontractedAnalyzer.runCensus({
            knownActionTypes,
            executableActionTypes: ['setLoopRegion'],
            handlerMapFiles: ['/virtual/getSyntheticHandlers.ts'],
            contracts: [],
        });
        expect(uncontractedResult.missingReplayContracts).toEqual(['setLoopRegion']);
        expect(uncontractedResult.missingEntryValidators).toEqual([]);

        // Mutation 2: 'restoreLoopRegion' registered as internal-replay, handler lacks validateSessionEntry
        const unvalidatedAnalyzer = createAstCensusAnalyzer(
            new Map([
                ['/virtual/getSyntheticHandlers.ts', baseHandlerMapSource],
                ['/virtual/handlers/handleSetLoopRegion.ts', unvalidatedHandlerSource],
            ])
        );
        const unvalidatedResult = unvalidatedAnalyzer.runCensus({
            knownActionTypes,
            executableActionTypes: ['setLoopRegion'],
            handlerMapFiles: ['/virtual/getSyntheticHandlers.ts'],
            contracts: [
                {
                    actionType: 'restoreLoopRegion',
                    operationVersion: 1,
                    role: 'internal-replay',
                    validateArguments: () => true,
                },
            ],
        });
        expect(unvalidatedResult.missingReplayContracts).toEqual([]);
        expect(unvalidatedResult.missingEntryValidators).toEqual(['setLoopRegion']);
    });

    it('performs runtime describe checks on loop and soloSafe commands', () => {
        clearHandlerRegistry();
        registerProductionCommandHandlers(
            [
                getArrangementHandlers(),
                getAudioRenderingHandlers(),
                getAutomationHandlers(),
                getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
                getMidiNoteTransformHandlers(),
                getChordTrackHandlers(),
                getMidiGrooveHandlers(),
                getProjectHandlers(),
                getTransportHandlers(),
                getYeastHandlers(),
            ],
            { deferSessionRestore: true }
        );

        transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 0, isLooping: false });
        const track = {
            ...createTrack({ name: 'Lead', kind: 'audio', withoutDefaultDevice: true }),
            id: 'track-1',
            soloSafe: false,
        };
        trackStore.set({ tracks: [track], selectedTrackId: track.id });

        const transport = getTransportHandlers();
        const arrangement = getArrangementHandlers();
        const contractsByType = new Map(getInternalUndoSessionReplayContracts().map((c) => [c.actionType, c]));

        const setLoopAction = { type: 'setLoopRegion' as const, payload: { startBeat: 2, endBeat: 10 } };
        const setLoopDesc = transport.setLoopRegion.describe(setLoopAction);
        expect(setLoopDesc.inverseAction?.type).toBe('restoreLoopRegion');
        expect(contractsByType.get('restoreLoopRegion')?.validateArguments(setLoopDesc.inverseAction?.payload)).toBe(
            true
        );
        const setLoopEntry: HandlerSessionActionEntry = {
            action: setLoopAction,
            inverseAction: setLoopDesc.inverseAction ?? null,
            redoAction: setLoopDesc.redoAction,
        };
        expect(getExecutableCommandRegistration('setLoopRegion').sessionEntryValidator?.(setLoopEntry)).toBe(true);

        const setLoopEnabledAction = { type: 'setLoopEnabled' as const, payload: { enabled: true } };
        const setLoopEnabledDesc = transport.setLoopEnabled.describe(setLoopEnabledAction);
        expect(setLoopEnabledDesc.inverseAction?.type).toBe('restoreLoopRegion');
        const setLoopEnabledEntry: HandlerSessionActionEntry = {
            action: setLoopEnabledAction,
            inverseAction: setLoopEnabledDesc.inverseAction ?? null,
            redoAction: setLoopEnabledDesc.redoAction,
        };
        expect(getExecutableCommandRegistration('setLoopEnabled').sessionEntryValidator?.(setLoopEnabledEntry)).toBe(
            true
        );

        const toggleLoopAction = { type: 'toggleLoop' as const };
        const toggleLoopDesc = transport.toggleLoop.describe(toggleLoopAction);
        expect(toggleLoopDesc.inverseAction?.type).toBe('restoreLoopRegion');
        const toggleLoopEntry: HandlerSessionActionEntry = {
            action: toggleLoopAction,
            inverseAction: toggleLoopDesc.inverseAction ?? null,
            redoAction: toggleLoopDesc.redoAction,
        };
        expect(contractsByType.get('toggleLoop')?.validateEntry?.(toggleLoopEntry)).toBe(true);

        const setSoloSafeAction = { type: 'setSoloSafe' as const, payload: { trackId: track.id, soloSafe: true } };
        const setSoloSafeDesc = arrangement.setSoloSafe.describe(setSoloSafeAction);
        expect(setSoloSafeDesc.inverseAction?.type).toBe('restoreSoloSafe');
        expect(contractsByType.get('restoreSoloSafe')?.validateArguments(setSoloSafeDesc.inverseAction?.payload)).toBe(
            true
        );
        const setSoloSafeEntry: HandlerSessionActionEntry = {
            action: setSoloSafeAction,
            inverseAction: setSoloSafeDesc.inverseAction ?? null,
            redoAction: setSoloSafeDesc.redoAction,
        };
        expect(getExecutableCommandRegistration('setSoloSafe').sessionEntryValidator?.(setSoloSafeEntry)).toBe(true);

        const toggleSoloSafeAction = { type: 'toggleSoloSafe' as const, payload: { trackId: track.id } };
        const toggleSoloSafeDesc = arrangement.toggleSoloSafe.describe(toggleSoloSafeAction);
        expect(toggleSoloSafeDesc.inverseAction?.type).toBe('restoreSoloSafe');
        const toggleSoloSafeEntry: HandlerSessionActionEntry = {
            action: toggleSoloSafeAction,
            inverseAction: toggleSoloSafeDesc.inverseAction ?? null,
            redoAction: toggleSoloSafeDesc.redoAction,
        };
        expect(contractsByType.get('toggleSoloSafe')?.validateEntry?.(toggleSoloSafeEntry)).toBe(true);
    });
});
