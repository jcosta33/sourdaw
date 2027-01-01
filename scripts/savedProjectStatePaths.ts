/**
 * One surface registry for saved-project state and undo used by the review risk policy.
 * The registry holds each surface once, tagged with the view(s) it belongs to:
 *
 * - `undo` — the undo-owning surfaces. The `undo` marker matches a path word rather than a bare
 *   substring, so a name that merely contains the letters cannot match.
 * - `persisted-state` — the risk policy's `undo` risk class, because project persistence earns that
 *   specialist class however small the diff. It is the `undo` view plus the saved-document
 *   slot-owning stores (every non-test `createAutomergeStorage(` call site, one exact matcher each),
 *   the Project module's persisted-shape, migration, repair, and saved-project owners, the
 *   version-history owners, and the composition-root files that wire them.
 *
 * Both predicates fold over the same registry, and the rules digest is a lossless encoding of each
 * persisted-state matcher (kind plus every field) rather than a rendered glob, so editing a matcher
 * changes what the rules match and the digest together, never one without the other.
 *
 * Case decision: matching is case-insensitive. The path is lowercased before substring, prefix,
 * suffix, and exact matches, and the `wordPrefix` match searches the lowercased path while reading
 * word boundaries off the original casing (so a camelCase boundary still counts). A correctly cased
 * and a mis-cased path classify alike.
 */

/** One shape a matcher implements. */
export type SavedProjectStateMatcher =
    | { readonly kind: 'wordPrefix'; readonly value: string }
    | { readonly kind: 'substring'; readonly value: string }
    | { readonly kind: 'prefix'; readonly value: string }
    | { readonly kind: 'suffix'; readonly value: string }
    | { readonly kind: 'prefixAndSubstring'; readonly prefix: string; readonly substring: string }
    | { readonly kind: 'exact'; readonly value: string };

export type SavedProjectStateScope = 'undo' | 'persisted-state';

export type SavedProjectStateSurface = {
    readonly matcher: SavedProjectStateMatcher;
    readonly scopes: readonly SavedProjectStateScope[];
};

function assertUnreachableMatcher(matcher: never): never {
    throw new Error(`unhandled saved-project-state matcher kind: ${JSON.stringify(matcher)}`);
}

function isAsciiLower(char: string): boolean {
    return char >= 'a' && char <= 'z';
}

function isAsciiUpper(char: string): boolean {
    return char >= 'A' && char <= 'Z';
}

function isAsciiDigit(char: string): boolean {
    return char >= '0' && char <= '9';
}

function isSeparator(char: string): boolean {
    return char === '/' || char === '-' || char === '_' || char === '.' || char === ' ';
}

/**
 * A word starts at the beginning of the path, after a segment separator (`/ - _ .` or a space), or at
 * a camelCase boundary (lowercase to uppercase, or a letter/digit transition). `wordPrefix` matches a
 * value only at such a start, so `undo` matches `undoLastAction` and `getUndoRedoHandlers` but not the
 * `undo` in a name where it begins mid-word.
 */
function isWordStartChar(path: string, index: number): boolean {
    if (index === 0) {
        return true;
    }
    const previous = path[index - 1]!;
    const current = path[index]!;
    if (isSeparator(previous)) {
        return true;
    }
    if (isAsciiLower(previous) && isAsciiUpper(current)) {
        return true;
    }
    return isAsciiDigit(previous) !== isAsciiDigit(current);
}

function matchesWordPrefix(path: string, value: string): boolean {
    const lower = path.toLowerCase();
    let index = lower.indexOf(value);
    while (index !== -1) {
        if (isWordStartChar(path, index)) {
            return true;
        }
        index = lower.indexOf(value, index + 1);
    }
    return false;
}

function matchesMatcher(path: string, matcher: SavedProjectStateMatcher): boolean {
    const lower = path.toLowerCase();
    switch (matcher.kind) {
        case 'wordPrefix':
            return matchesWordPrefix(path, matcher.value);
        case 'substring':
            return lower.includes(matcher.value);
        case 'prefix':
            return lower.startsWith(matcher.value);
        case 'suffix':
            return lower.endsWith(matcher.value);
        case 'prefixAndSubstring':
            return lower.startsWith(matcher.prefix) && lower.includes(matcher.substring);
        case 'exact':
            return lower === matcher.value;
        default:
            return assertUnreachableMatcher(matcher);
    }
}

/**
 * The single surface registry.
 *
 * Persisted-state ownership is expressed as matchers over lowercased paths:
 * - `undo` (word): a path whose name declares undo ownership — the undo engine and undo tree,
 *   action history, and any other undo action.
 * - `crdtdocument` (substring): the CRDT document module, whose Automerge persistence, saved
 *   bundle encoding, durable branch-state authority and semantic action history all count as
 *   saved-project state.
 * - the project-persistence layer that writes saved projects, the saved-project bundle suffix,
 *   the composition root that wires persisted state, and the canonical schema, migrations and
 *   repair owners.
 * - the persisted CRDT slot owners (`projectStore`'s durable `projectMeta` keys,
 *   `arrangementStore`'s `arrangements` slot, the `productionBrief` durable key, and the
 *   recent-projects persistence), and the saved-document slot-owning stores derived mechanically
 *   rather than sampled: one exact matcher per non-test `createAutomergeStorage(` call site. The
 *   criterion is the call site, so a reader can re-derive the list by searching for the
 *   constructor, never trusting a sample a source can contradict.
 * - the Project module's direct persisted-slot writers and saved-project creators whose names carry
 *   none of the markers above, the ProjectVersioning persisted-shape and snapshot/restore owners,
 *   and the Project module's template and demo writers that write persisted slots or replace the
 *   saved project.
 *
 * - the Arrangement module's recorded-clip-inverse producers and matching replay/restore/live-edit
 *   routes, tagged for both `undo` and `persisted-state` so clip edits and their inverses always
 *   earn the `undo` review class regardless of diff size.
 *
 * Deliberately not matched: other modules' use cases, handlers and read surfaces stay out — the
 * view holds only their slot-owning stores, their undo files and their migration files, plus the
 * Arrangement recorded-clip-inverse routes and the one use case that clears those stores for a
 * replacement project. Read-only, selection/UI and unrelated Arrangement paths, and similarly
 * named paths outside that module, stay out. The Command module stays out beyond its undo files
 * and its idempotency store, as do the Project module's presentation views, semantic queries,
 * creative-brief read surfaces, agent discovery surfaces, template registry and read surfaces,
 * pure in-memory factories, session-scoped stores, read-only barrels, handler assembly, file
 * dialog, runtime detection, ProjectVersioning's read-only version queries and read surfaces,
 * and the rest of the app shell that wires no persisted state.
 */
export const SAVED_PROJECT_STATE_SURFACES: readonly SavedProjectStateSurface[] = [
    { matcher: { kind: 'wordPrefix', value: 'undo' }, scopes: ['undo', 'persisted-state'] },
    { matcher: { kind: 'substring', value: 'crdtdocument' }, scopes: ['undo', 'persisted-state'] },
    {
        matcher: { kind: 'prefix', value: 'src/modules/project/usecases/projectpersistence/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/project/repositories/' },
        scopes: ['undo', 'persisted-state'],
    },
    { matcher: { kind: 'suffix', value: '.sdaw' }, scopes: ['undo', 'persisted-state'] },
    {
        matcher: { kind: 'prefixAndSubstring', prefix: 'src/app/', substring: 'bootstrap' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/handlers/clip/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/handlers/restore/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/handlers/clipstretch/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/usecases/clipediting/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/usecases/clip/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/usecases/cliploop/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/usecases/clipstretch/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/arrangement/handlers/clipgainenvelope/' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/arrangement/usecases/restorestripsilencestate.ts' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/arrangement/usecases/capturetrackclipstates.ts' },
        scopes: ['undo', 'persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/arrangement/usecases/stripsilencestaterestorable.ts' },
        scopes: ['undo', 'persisted-state'],
    },
    { matcher: { kind: 'wordPrefix', value: 'migration' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'substring', value: 'repairprojectdata' }, scopes: ['persisted-state'] },
    {
        matcher: { kind: 'prefixAndSubstring', prefix: 'src/modules/project/models/', substring: 'projectdata' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'prefixAndSubstring', prefix: 'src/modules/project/', substring: 'productionbrief' },
        scopes: ['persisted-state'],
    },
    { matcher: { kind: 'wordPrefix', value: 'projectstore' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'wordPrefix', value: 'arrangementstore' }, scopes: ['persisted-state'] },
    // Saved-document slot-owning stores: one exact matcher per non-test `createAutomergeStorage(`
    // call site. The Project `projectStore`/`arrangementStore` slots and CrdtDocument's
    // `actionHistoryStore` are already reached by the `projectstore`/`arrangementstore` word and
    // `crdtdocument` substring matchers above; these rows are the remaining call sites.
    {
        matcher: { kind: 'exact', value: 'src/modules/arrangement/stores/adjustmentlayer.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/arrangement/stores/gainenvelopestore.ts' },
        scopes: ['persisted-state'],
    },
    { matcher: { kind: 'exact', value: 'src/modules/arrangement/stores/markerstore.ts' }, scopes: ['persisted-state'] },
    {
        matcher: { kind: 'exact', value: 'src/modules/arrangement/stores/takelanestore.ts' },
        scopes: ['persisted-state'],
    },
    { matcher: { kind: 'exact', value: 'src/modules/arrangement/stores/trackstore.ts' }, scopes: ['persisted-state'] },
    {
        matcher: { kind: 'exact', value: 'src/modules/arrangement/stores/vcagroupstore.ts' },
        scopes: ['persisted-state'],
    },
    { matcher: { kind: 'exact', value: 'src/modules/arrangement/stores/warpstates.ts' }, scopes: ['persisted-state'] },
    {
        matcher: { kind: 'exact', value: 'src/modules/automation/stores/automationstore.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/automation/stores/modulationstore.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/command/stores/commandbatchidempotencystore.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/controlsurface/stores/midilearnstore.ts' },
        scopes: ['persisted-state'],
    },
    { matcher: { kind: 'exact', value: 'src/modules/cvgate/stores/cvgate.ts' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/modules/knead/stores/kneadstore.ts' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/modules/midi/stores/chordtrackstore.ts' }, scopes: ['persisted-state'] },
    {
        matcher: { kind: 'exact', value: 'src/modules/midi/stores/groovetemplateautomergestorage.ts' },
        scopes: ['persisted-state'],
    },
    { matcher: { kind: 'exact', value: 'src/modules/midi/stores/midistore.ts' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/modules/routing/stores/sidechainstore.ts' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/modules/transport/stores/tempomapstore.ts' }, scopes: ['persisted-state'] },
    {
        matcher: { kind: 'exact', value: 'src/modules/transport/stores/timesignaturemapstore.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/transport/stores/transportstore.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/yeast/stores/yeastautomergestorage.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/project/usecases/recentprojects/' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/project/usecases/arrangement/' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/setprojectkeyroot.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/setprojectscalename.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/importsclfile.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/finishprojectloading.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/reportprojectloadfailure.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/createfreshprojectmetadata.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/settrackcanonicalrole.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/acceptcreativeintent.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/project/usecases/unlockprojectscopedbrief.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/handlers/projecttemplate/handlecreateprojectfromtemplate.ts',
        },
        scopes: ['persisted-state'],
    },
    { matcher: { kind: 'exact', value: 'src/modules/project/stores/index.ts' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/app/main.tsx' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/app/registerdependencies.ts' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/app/resolveappcomposition.ts' }, scopes: ['persisted-state'] },
    { matcher: { kind: 'exact', value: 'src/app/getproductioncommandhandlermaps.ts' }, scopes: ['persisted-state'] },
    {
        matcher: { kind: 'prefix', value: 'src/modules/project/usecases/projecttemplates/templatefiles/' },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatedefinitions/createfromtemplate.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatedefinitions/applyprojecttemplate.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/initproject.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/addmarkers.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/addsections.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/setchordprogression.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/setgroove.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/finalizetemplate.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/commitvcagroups.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/projecttemplates/templatehelpers/configureyeastarpeggiator.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/demoprojects/demoutils/syncarrangement.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/project/usecases/demoprojects/nebuladrift/createnebuladriftdemo.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/projectversioning/stores/' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/projectversioning/handlers/' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/projectversioning/usecases/versioncontrol/branching/' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'prefix', value: 'src/modules/projectversioning/usecases/versioncontrol/tagging/' },
        scopes: ['persisted-state'],
    },
    {
        matcher: { kind: 'exact', value: 'src/modules/projectversioning/models/projectversion.ts' },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/projectversioning/usecases/versioncontrol/createprojectversion.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/projectversioning/usecases/versioncontrol/restoreversion.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/projectversioning/usecases/versioncontrol/autosaveversion.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/projectversioning/usecases/versioncontrol/snapshothelpers/capturesnapshot.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/projectversioning/usecases/versioncontrol/snapshothelpers/restoresnapshot.ts',
        },
        scopes: ['persisted-state'],
    },
    {
        matcher: {
            kind: 'exact',
            value: 'src/modules/projectversioning/usecases/versioncontrol/queries/setautosaveinterval.ts',
        },
        scopes: ['persisted-state'],
    },
];

function matchersFor(scope: SavedProjectStateScope): readonly SavedProjectStateMatcher[] {
    return SAVED_PROJECT_STATE_SURFACES.filter((surface) => surface.scopes.includes(scope)).map(
        (surface) => surface.matcher
    );
}

/** Whether a path owns persisted project state — the scope of the risk policy's `undo` class. */
export function isPersistedProjectStatePath(path: string): boolean {
    return matchersFor('persisted-state').some((matcher) => matchesMatcher(path, matcher));
}

/**
 * A lossless digest encoding of one matcher: its kind and every field. Two matchers that would render
 * the same glob — a `.sdaw` suffix versus a wildcard prefix — still encode differently, so a matcher
 * edit that changes what the predicate matches necessarily changes the rules digest.
 */
export function renderSavedProjectStateMatcherDigest(matcher: SavedProjectStateMatcher): string {
    switch (matcher.kind) {
        case 'wordPrefix':
            return `wordPrefix:${matcher.value}`;
        case 'substring':
            return `substring:${matcher.value}`;
        case 'prefix':
            return `prefix:${matcher.value}`;
        case 'suffix':
            return `suffix:${matcher.value}`;
        case 'prefixAndSubstring':
            return `prefixAndSubstring:${matcher.prefix}\u0000${matcher.substring}`;
        case 'exact':
            return `exact:${matcher.value}`;
        default:
            return assertUnreachableMatcher(matcher);
    }
}

/**
 * The digest input for the three project-state rules: the lossless encodings of the persisted-state
 * matchers, in registry order. `computeRulesDigest` folds this list into the question identity.
 */
export const SAVED_PROJECT_STATE_DIGEST_ENTRIES: readonly string[] = matchersFor('persisted-state').map(
    renderSavedProjectStateMatcherDigest
);
