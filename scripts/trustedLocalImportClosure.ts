import { localModuleDependencies, snapshotComputedDynamicSpecifiers } from './trustedGithubWriteBootstrap.ts';

/**
 * The static local-import closure of `entry`: every module reached by walking `./`-relative literal or
 * static-template imports from `entry` and, transitively, from each module it reaches, using the same
 * import scan the graph check uses. Type-only edges (`import type`, `export type ... from`) are
 * included deliberately: Node's type stripping erases them, so this closure is a superset of what the
 * command actually executes, but the very same union feeds the governance risk classification and must
 * not shrink — narrowing it to the executed graph would silently drop a changed script from
 * `native-security` classification. `readSource` supplies each module's source from the working tree,
 * so the walk crosses an undeclared intermediate instead of stopping at it. The walk refuses rather
 * than silently truncates: a reached module with no source, or a computed `import(expr)` /
 * `require(expr)` / `createRequire(...)(expr)` specifier, throws — those shapes cannot be resolved from
 * a snapshot and must not be skipped. The computed shapes the #4818 rules do not model — a callee
 * bound to another bound name, a `.resolve`/`.bind` member, a call whose callee is reached through
 * the enclosing call's argument list (`pass(require)(spec)`), and a call the declaration-context rule
 * cannot separate from a declaration — keep the merge base's reading and stay with #4835. The loader
 * itself is deliberately absent from a command's
 * executed graph — no executed source may import it, which `assertTrustedSourceGraph` refuses — so a
 * command's declared set is exactly this closure plus the loader's own static-import closure. Exported
 * so the specs pinning each command's declared set to its static closure can see over- and
 * under-declaration, which the runtime check alone cannot: it only proves the declared set is closed
 * under imports.
 */
export function trustedLocalImportClosure(
    entry: string,
    readSource: (path: string) => string | undefined
): ReadonlySet<string> {
    const closure = new Set<string>();
    const pending = [entry];
    while (pending.length > 0) {
        const path = pending.pop();
        if (path === undefined || closure.has(path)) {
            continue;
        }
        closure.add(path);
        const source = readSource(path);
        if (source === undefined) {
            throw new Error(`local import closure cannot read ${path}, which ${entry} reaches`);
        }
        for (const shape of snapshotComputedDynamicSpecifiers(source)) {
            throw new Error(
                `${path} loads a module through a computed ${shape} specifier, which the trusted snapshot cannot resolve`
            );
        }
        for (const dependency of localModuleDependencies(path, source)) {
            if (!closure.has(dependency)) {
                pending.push(dependency);
            }
        }
    }
    return closure;
}
