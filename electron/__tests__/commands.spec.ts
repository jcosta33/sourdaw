/**
 * The exposed and denied command sets, re-derived from Rust at test time
 * (AC-003).
 *
 * A list of names copied into TypeScript is only as good as the check that it
 * still matches the thing it mirrors. So the registered surface is not taken
 * from `electron/commands.ts` at its word: it is re-derived from the addon's
 * own `#[napi]` items in every file under `crates/sourdaw-native/src/addon/`. A command
 * added, removed or renamed on the Rust side fails here rather than at the
 * moment a musician invokes it.
 *
 * Which registered commands the renderer may invoke is the product decision
 * `EXPOSED_COMMANDS` records — there is no second manifest to derive it from.
 * What is enforced here instead is the partition: every registered command is
 * deliberately exposed or deliberately denied, never silently neither, and
 * every exposed command has a production caller, so the surface never widens
 * ahead of a real need.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Relative on purpose: this project resolves as Node ESM, where `#/*` is the
// package-imports namespace, not the renderer's bundler alias.
import { SOURDAW_COMMAND_ARGUMENTS } from '../../src/utils/sourdawCommandArguments.js';
import { addonMethodName, commandChannel, DENIED_COMMANDS, EXPOSED_COMMANDS, isExposedCommand } from '../commands.js';

const read = (path: string): string => readFileSync(resolve(path), 'utf8');

const matches = (source: string, pattern: RegExp): string[] =>
    [...source.matchAll(pattern)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

const sorted = (names: readonly string[]): string[] => [...new Set(names)].sort();

/** The directory every file the Node addon publishes `#[napi]` items from lives in. */
const ADDON_SOURCE_DIRECTORY = 'crates/sourdaw-native/src/addon';

/**
 * Every Rust source under the addon directory, concatenated: a `#[napi]` item
 * is published from whichever file defines it, so reading `mod.rs` alone
 * would let an item in any other file escape the partition.
 */
const readAddonSources = (directory: string = ADDON_SOURCE_DIRECTORY): string =>
    readdirSync(directory, { withFileTypes: true })
        .toSorted((left, right) => left.name.localeCompare(right.name))
        .flatMap((entry) => {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) {
                return [readAddonSources(path)];
            }
            return entry.name.endsWith('.rs') ? [read(path)] : [];
        })
        .join('\n');

/** Every method the Node addon publishes, from its `#[napi]` items. */
const addonMethods = (): string[] =>
    sorted(matches(readAddonSources(), /#\[napi[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*pub (?:async )?fn (\w+)/gu));

/**
 * `#[napi]` items that are shell plumbing, not renderer-invokable commands:
 * the engine's constructor and shutdown, and the plugin-window host seam the
 * shell itself drives — its registration, and the answers it needs when the
 * user or the display resizes an editor window, neither of which the
 * renderer can ask for. Pinned by name so a new addon method lands in the
 * registered set by default and must be triaged here explicitly to escape the
 * exposed/denied partition.
 *
 * The scan-worker leaf entry point used to be one of these, reached through a
 * `#[napi] run_plugin_scan_worker` wrapper; it is now
 * `sourdaw-plugin-scan-helper`, a standalone executable outside the addon
 * entirely, and publishes nothing here to plumb.
 *
 * `stop_plugin_scan_helpers` is the scan utility's own terminate path, called
 * by `scanWorker.ts` as that process is told to exit, so the renderer has no
 * reason to reach it.
 *
 * `gpu_memory_budget` (`addon/gpu.rs`) is a property of the machine the main
 * process reads for itself (`readGpuMemoryBudget` in `electron/native.ts`),
 * outside the command router; the renderer never asks for it.
 */
const ADDON_PLUMBING: ReadonlySet<string> = new Set([
    'with_runtime_scope_v1',
    'runtime_scope_info_v1',
    'apply_plugin_gui_scale',
    'gpu_memory_budget',
    'new',
    'notify_plugin_window_closed',
    'register_plugin_window_host',
    'resize_plugin_gui',
    'service_plugin_editor_run_loops',
    'shutdown',
    'stop_plugin_scan_helpers',
]);

/** Every command the product registers: the addon surface minus plumbing. */
const registeredCommands = (): string[] => addonMethods().filter((name) => !ADDON_PLUMBING.has(name));

/** The renderer's copy of the argument table, at the one path it lives at. */
const SEAM_TABLE_PATH = join('src', 'utils', 'sourdawCommandArguments.ts');

/**
 * Every production TypeScript source under a directory, concatenated. Specs,
 * stories and E2E files are excluded: a command whose only mention is a test
 * has no caller.
 *
 * `skip` is per-call rather than baked in, because the two callers want
 * opposite things from an exclusion. In the `src` caller scan an excluded file
 * makes the check stricter; in the `electron` renderer-import pin an excluded
 * file can only hide a breach. A skip shared by both — and keyed on a bare
 * filename rather than on the one path it means to exclude — would silently
 * exempt any shell file that happened to carry that name from the pin.
 */
const readProductionTypescript = (directory: string, skip: (path: string) => boolean = () => false): string =>
    readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.name !== '__tests__' && entry.name !== 'out')
        .flatMap((entry) => {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) {
                return [readProductionTypescript(path, skip)];
            }
            if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) {
                return [];
            }
            if (entry.name.includes('.spec.') || entry.name.includes('.stories.') || entry.name.includes('.e2e.')) {
                return [];
            }
            if (skip(path)) {
                return [];
            }
            return [readFileSync(path, 'utf8')];
        })
        .join('\n');

describe('the Electron command surface', () => {
    it.each([
        'collab_apply_change',
        'collab_create_project',
        'collab_get_document_state',
        'collab_load_bundle',
        'collab_merge_bundle',
        'collab_save_bundle',
    ])('retains %s in the addon without granting renderer access', (command) => {
        expect(registeredCommands()).toContain(command);
        expect(DENIED_COMMANDS).toContain(command);
        expect(EXPOSED_COMMANDS).not.toContain(command);
        expect(isExposedCommand(command)).toBe(false);
    });

    it('pins only plumbing names the addon actually publishes', () => {
        // A renamed plumbing method would otherwise fall into the registered
        // set as a phantom new command, and the stale pin would keep excusing
        // a name that no longer exists.
        const published = new Set(addonMethods());
        for (const name of ADDON_PLUMBING) {
            expect(published.has(name)).toBe(true);
        }
    });

    it('grants only commands with a production caller', () => {
        // The capability file died with the Tauri shell, so minimality is the
        // check that remains: an exposed command nothing in `src/` invokes is
        // pure attack surface and fails here until a caller exists.
        //
        // A string mention is a weak proxy for a caller (jcosta33/sourdaw#2221):
        // this check passes on any quoted occurrence, reachable or not. An
        // exposure therefore also needs the call chain verified by hand and
        // recorded in the exposing commit.
        const productionSource = readProductionTypescript('src', (path) => path === SEAM_TABLE_PATH);
        // The seam table's own quoted command names would satisfy every
        // membership check below regardless of whether a real caller exists,
        // so its exclusion from the scan is load-bearing: prove it is still
        // in effect rather than trusting the walk's skip silently.
        // The identifier alone is the wrong probe — `desktopBridge.ts` is a
        // legitimate production caller and imports it by name — so this
        // matches the *declaration*, which only the seam table itself carries.
        expect(productionSource, 'the seam table is back in the caller scan').not.toMatch(
            /export const SOURDAW_COMMAND_ARGUMENTS/u
        );
        for (const command of EXPOSED_COMMANDS) {
            expect(productionSource, `no production caller for '${command}'`).toMatch(
                new RegExp(`["']${command}["']`, 'u')
            );
        }
    });

    it('accounts for every registered command exactly once', () => {
        // The property that makes the two lists above a partition rather than
        // two independent opinions: a command added to Rust and forgotten here
        // is neither exposed nor denied, and would otherwise pass both checks.
        expect(sorted([...EXPOSED_COMMANDS, ...DENIED_COMMANDS])).toEqual(registeredCommands());
        expect(EXPOSED_COMMANDS.length + DENIED_COMMANDS.length).toBe(registeredCommands().length);
    });

    it('refuses a denied command by name', () => {
        for (const command of DENIED_COMMANDS) {
            expect(isExposedCommand(command)).toBe(false);
        }
        expect(isExposedCommand('scan_plugins')).toBe(true);
        expect(isExposedCommand('')).toBe(false);
        expect(isExposedCommand('__proto__')).toBe(false);
    });

    it('keeps close_all_plugin_guis denied as an exit-cascade command', () => {
        // Bulk GUI close belongs to the exit cascade's in-process path
        // (`close_every_plugin_gui`), not the renderer. Pinning by name so a
        // move onto EXPOSED_COMMANDS fails without updating this assertion.
        expect(DENIED_COMMANDS).toContain('close_all_plugin_guis');
        expect(isExposedCommand('close_all_plugin_guis')).toBe(false);
    });

    it('exposes cancel_graph_offline, which the export Cancel invokes for a native render in flight', () => {
        expect(EXPOSED_COMMANDS).toContain('cancel_graph_offline');
        expect(DENIED_COMMANDS).not.toContain('cancel_graph_offline');
        expect(isExposedCommand('cancel_graph_offline')).toBe(true);
        expect(SOURDAW_COMMAND_ARGUMENTS.get('cancel_graph_offline')).toEqual(['render_id']);
    });

    it('keeps grant_plugin_folder denied while its list and revoke commands stay exposed', () => {
        // Granting widens the roots a scan loads plugin code from, so only the
        // main-process picker may call it, with the path its own dialog
        // returned (#6574). Listing and revoking can only report or narrow.
        expect(DENIED_COMMANDS).toContain('grant_plugin_folder');
        expect(EXPOSED_COMMANDS).not.toContain('grant_plugin_folder');
        expect(isExposedCommand('grant_plugin_folder')).toBe(false);
        expect(isExposedCommand('get_plugin_folder_grants')).toBe(true);
        expect(isExposedCommand('revoke_plugin_folder_grant')).toBe(true);
    });

    it('gives a denied command no channel that collides with an exposed one', () => {
        const exposedChannels = new Set(EXPOSED_COMMANDS.map(commandChannel));

        expect(exposedChannels.size).toBe(EXPOSED_COMMANDS.length);
        for (const command of DENIED_COMMANDS) {
            expect(exposedChannels.has(commandChannel(command))).toBe(false);
        }
    });

    it('keeps shell runtime code out of the renderer tree', () => {
        // Only the specs may reach into `src/` (this file cross-checks the
        // renderer's seam table, through the explicit relative import at the
        // top). `electron/tsconfig.json` carries no `paths` alias, so `#/` is
        // unresolvable in the shell to begin with; this pin is what keeps
        // either route from becoming a runtime dependency on the renderer.
        const shellSource = readProductionTypescript('electron');

        expect(shellSource).not.toMatch(/from\s+'#\//u);
        expect(shellSource).not.toMatch(/from\s+'\.\.\/src\//u);
    });

    it('scans a shell file that shares the seam table filename', () => {
        // The seam-table exclusion belongs to the `src` caller scan alone. Held
        // in the shared walk it would also exempt a shell file of that name
        // from the pin above, where an exclusion can only hide a breach — and
        // a shell-side copy of the argument table is exactly the file that
        // would arrive under that name. Run against a throwaway tree so the
        // pin's real inputs are never disturbed.
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-shell-scan-'));

        try {
            writeFileSync(join(directory, 'sourdawCommandArguments.ts'), "import { x } from '#/x';\n");

            expect(
                readProductionTypescript(directory),
                'the shared walk exempts the seam table filename everywhere'
            ).toMatch(/from\s+'#\//u);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});

describe('addon method naming', () => {
    it('maps every exposed command onto a method the addon publishes', () => {
        // The addon declares each command as `#[napi] pub fn <command_name>`,
        // so the comparison runs in the Rust naming. What the router then calls
        // is the `camelCase` name napi-rs publishes it under, and that
        // translation is pinned by name in the test below — a translation that
        // was right for most commands and wrong for one would surface as a
        // single command failing at runtime with "not a function".
        const published = new Set(addonMethods());

        expect(published.size).toBeGreaterThan(EXPOSED_COMMANDS.length);
        for (const command of EXPOSED_COMMANDS) {
            expect(published.has(command)).toBe(true);
        }
    });

    it('publishes the plugin-window host methods the shell registers against', () => {
        // pluginGui.ts dereferences these by their napi camelCase names, and
        // its deliberate stale-addon tolerance turns a rename into silently
        // unavailable plugin editors rather than a failing test — so the
        // names are pinned here against the Rust source.
        const published = new Set(addonMethods());

        expect(published.has('register_plugin_window_host')).toBe(true);
        expect(published.has('notify_plugin_window_closed')).toBe(true);
        expect(published.has('service_plugin_editor_run_loops')).toBe(true);
        expect(published.has('resize_plugin_gui')).toBe(true);
        expect(published.has('apply_plugin_gui_scale')).toBe(true);
        expect(addonMethodName('register_plugin_window_host')).toBe('registerPluginWindowHost');
        expect(addonMethodName('notify_plugin_window_closed')).toBe('notifyPluginWindowClosed');
        expect(addonMethodName('service_plugin_editor_run_loops')).toBe('servicePluginEditorRunLoops');
        expect(addonMethodName('resize_plugin_gui')).toBe('resizePluginGui');
        expect(addonMethodName('apply_plugin_gui_scale')).toBe('applyPluginGuiScale');
    });

    it('translates the shapes the surface actually contains', () => {
        expect(addonMethodName('scan_plugins')).toBe('scanPlugins');
        expect(addonMethodName('get_plugin_state_bytes')).toBe('getPluginStateBytes');
        expect(addonMethodName('parse_scl')).toBe('parseScl');
        expect(addonMethodName('write_push2_display')).toBe('writePush2Display');
        expect(addonMethodName('collab_get_document_state')).toBe('collabGetDocumentState');
    });
});

/**
 * The parameter list of one `#[napi]` method, in declaration order.
 *
 * Parsed by bracket depth rather than by regex: several signatures wrap across
 * lines and carry generic types (`Option<String>`, `Vec<String>`), and a
 * line-anchored pattern would silently return a short list for exactly those.
 */
type AddonSignature = {
    readonly parameters: readonly string[];
    readonly streamEmitter: boolean;
};

const addonSignatures = (): ReadonlyMap<string, AddonSignature> => {
    const source = readAddonSources();
    const signatures = new Map<string, AddonSignature>();
    const declaration = /#\[napi[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*pub (?:async )?fn (\w+)\s*\(/gu;

    for (const match of source.matchAll(declaration)) {
        const name = match[1];
        if (name === undefined) {
            continue;
        }
        const start = match.index + match[0].length;
        let cursor = start;
        let depth = 1;
        while (cursor < source.length && depth > 0) {
            const character = source[cursor];
            if (character === '(' || character === '<' || character === '[') {
                depth += 1;
            } else if (character === ')' || character === '>' || character === ']') {
                depth -= 1;
            }
            cursor += 1;
        }

        const declared: string[] = [];
        let nesting = 0;
        let current = '';
        for (const character of source.slice(start, cursor - 1)) {
            if (character === '<' || character === '(' || character === '[') {
                nesting += 1;
            }
            if (character === '>' || character === ')' || character === ']') {
                nesting -= 1;
            }
            if (character === ',' && nesting === 0) {
                declared.push(current);
                current = '';
            } else {
                current += character;
            }
        }
        declared.push(current);

        const trimmed = declared.map((parameter) => parameter.trim());
        const withoutSelf = trimmed.filter(
            (parameter) => parameter !== '' && parameter !== '&self' && parameter !== 'self'
        );
        const named = withoutSelf.map((parameter) => parameter.slice(0, parameter.indexOf(':')).trim());

        signatures.set(name, {
            // The router appends the emitter itself; it is never sent by a caller.
            parameters: named.filter((parameter) => parameter !== 'on_event'),
            streamEmitter: named.includes('on_event'),
        });
    }
    return signatures;
};

/**
 * What each exposed command's positional arguments are, in order.
 *
 * `SourdawBridge` takes a positional array, so this order *is* the contract
 * every renderer call site is written against. Under Tauri's named-argument
 * `invoke` a transposition was unrepresentable; here `load_plugin`'s leading
 * `plugin_id, instance_id` pair and `provider_gateway_request`'s consecutive `String`
 * parameters would be accepted swapped by napi-rs deserialization without a
 * word, and surface as a plugin that will not load or a request signed with the
 * wrong key.
 *
 * Written out rather than derived on both sides: a derivation compared against
 * itself asserts nothing. The equality below is what makes a Rust signature
 * change fail here instead of at a musician's first invoke.
 */
const COMMAND_ARGUMENTS: ReadonlyMap<string, readonly string[]> = new Map([
    ['abort_export_files', ['tokens']],
    ['agent_asset_cleanup', ['saga_id', 'owner']],
    ['agent_asset_finalize_export', ['saga_id', 'owner', 'authorization']],
    ['agent_asset_import', ['handle_id', 'owner', 'declared']],
    ['agent_asset_register_handle', ['path', 'mode', 'owner']],
    ['agent_asset_stage_export', ['destination_handle_id', 'owner', 'expected_sha256', 'data']],
    ['analyze_pitch', ['analysis_id', 'audio_path']],
    ['append_export_file', ['token', 'data']],
    ['apply_graph_commands', ['batch']],
    ['arm_recording', ['instance_id', 'threshold', 'target_pad', 'max_duration_secs']],
    ['arm_retrospective_capture', ['track_id', 'channels']],
    ['begin_export_file', ['path']],
    ['begin_levain_bank', ['bank_key', 'instrument_id']],
    ['cancel_graph_offline', ['render_id']],
    ['cancel_provider_gateway_request', ['request_id']],
    ['close_midi_input', []],
    ['close_plugin_gui', ['instance_id']],
    ['close_provider_gateway_session', ['session_id']],
    ['close_push_transport', []],
    ['commit_export_files', ['tokens']],
    ['commit_levain_bank', ['bank_key', 'layout']],
    ['commit_pitch_edit', ['request']],
    ['create_crumbs', ['instance_id']],
    ['crumbs_all_sound_off', ['instance_id']],
    ['crumbs_pad_audition_off', ['instance_id', 'audition_id']],
    ['crumbs_pad_audition_on', ['instance_id', 'note', 'velocity']],
    ['denoise_audio', ['request', 'samples']],
    ['destroy_crumbs', ['instance_id']],
    ['detect_onsets', ['instance_id', 'sample_id', 'algorithm']],
    ['detect_smart_loop_points', ['instance_id', 'sample_id']],
    ['disarm_retrospective_capture', []],
    ['engine_rt_diagnostics', []],
    ['engine_transport_position', []],
    ['engine_transport_set_maps', ['maps']],
    ['format_plugin_parameter_value', ['instance_id', 'param_id', 'value']],
    ['get_crumbs_dropped_sample_writes', ['instance_id']],
    ['get_crumbs_position', ['instance_id']],
    ['get_crumbs_recording_state', ['instance_id']],
    ['get_default_plugin_paths', []],
    ['get_plugin_folder_grants', []],
    ['get_plugin_parameters', ['instance_id']],
    ['get_plugin_state_bytes', ['instance_id']],
    ['get_waveform_peaks', ['instance_id', 'sample_id', 'level', 'channel']],
    ['is_scan_path_authorized', ['path']],
    ['list_directory', ['path']],
    ['list_midi_inputs', []],
    ['load_cached_whisper_model', []],
    ['load_plugin', ['plugin_id', 'instance_id']],
    ['load_sample', ['instance_id', 'file_path']],
    ['map_graph_batch', ['prior', 'batch', 'sample_rate', 'session']],
    ['open_midi_input', ['port_index']],
    ['open_plugin_gui', ['instance_id']],
    ['open_provider_gateway_session', ['adapter_id', 'origin', 'credential_source', 'credential']],
    ['open_push_transport', ['model']],
    ['parse_scl', ['content', 'root_note', 'root_freq']],
    ['provider_gateway_request', ['request_id', 'session_id', 'operation', 'body']],
    ['read_file_bytes', ['path']],
    ['read_plugin_tails', ['instance_ids']],
    ['register_levain_sample', ['bank_key', 'sample_id', 'sample_rate', 'channels', 'pcm']],
    ['register_timeline_sample', ['sample_id', 'sample_rate', 'channels', 'pcm']],
    ['timeline_sample_lifecycle', ['request']],
    ['register_timeline_material', ['lease', 'sample_id', 'version', 'sample_rate', 'channels', 'pcm']],
    ['release_levain_bank', ['bank_key']],
    ['render_graph_offline', ['batch', 'frames', 'sample_rate', 'render_id', 'prints_compensation_head']],
    ['retire_native_engine', []],
    ['revoke_plugin_folder_grant', ['path']],
    ['scan_plugins', ['paths', 'retry_quarantined']],
    ['seal_export_file', ['token']],
    ['send_push_midi', ['bytes']],
    ['set_crumbs_mode', ['instance_id', 'mode']],
    ['set_crumbs_param', ['instance_id', 'param', 'value']],
    ['set_plugin_bypass', ['instance_id', 'bypassed']],
    ['set_plugin_parameter', ['instance_id', 'param_id', 'value']],
    ['set_plugin_state_bytes', ['instance_id', 'plugin_state']],
    ['stop_recording', ['instance_id', 'take_id']],
    ['store_verified_whisper_model', ['bytes']],
    ['unload_plugin', ['instance_id']],
    ['write_file_bytes', ['path', 'data']],
    ['write_push2_display', ['bytes']],
]);

describe('positional argument contract', () => {
    it.each([
        'collab_apply_change',
        'collab_create_project',
        'collab_get_document_state',
        'collab_load_bundle',
        'collab_merge_bundle',
        'collab_save_bundle',
    ])('gives the private %s command no renderer argument mapping', (command) => {
        expect(COMMAND_ARGUMENTS.has(command)).toBe(false);
        expect(SOURDAW_COMMAND_ARGUMENTS.has(command)).toBe(false);
    });

    it('matches the addon signature for every exposed command, in order', () => {
        const signatures = addonSignatures();
        const derived = EXPOSED_COMMANDS.map((command): [string, readonly string[]] => [
            command,
            signatures.get(command)?.parameters ?? ['<no signature found>'],
        ]);

        expect(derived).toEqual([...COMMAND_ARGUMENTS.entries()].sort(([a], [b]) => a.localeCompare(b)));
    });

    it('pins the runs of same-typed parameters a transposition would hide', () => {
        // Named explicitly because these are the two the parity risk is real
        // for: everything in them is a `String`, so nothing downstream rejects
        // a swap.
        expect(COMMAND_ARGUMENTS.get('load_plugin')).toEqual(['plugin_id', 'instance_id']);
        expect(COMMAND_ARGUMENTS.get('provider_gateway_request')).toEqual([
            'request_id',
            'session_id',
            'operation',
            'body',
        ]);
    });

    it('matches the renderer seam table, so the seam orders arguments by the same contract', () => {
        // The renderer cannot import `electron/**`, so the seam keeps its own
        // copy of this table; this equality is what keeps the copy honest.
        const bySortedName = (entries: ReadonlyMap<string, readonly string[]>): [string, readonly string[]][] =>
            [...entries.entries()].sort(([a], [b]) => a.localeCompare(b));

        expect(bySortedName(SOURDAW_COMMAND_ARGUMENTS)).toEqual(bySortedName(COMMAND_ARGUMENTS));
    });

    it('reserves the trailing emitter for exactly the streaming commands', () => {
        // The router appends `stream.emit` as the final argument, so a command
        // that grew an emitter without the renderer calling `stream()` would be
        // invoked one argument short.
        const signatures = Array.from(addonSignatures());
        const streaming = signatures
            .filter(([name, signature]) => signature.streamEmitter && isExposedCommand(name))
            .map(([name]) => name);

        expect(streaming).toEqual(['provider_gateway_request']);
    });
});
