import { describe, expect, it } from 'vitest';

import {
    createPluginCommandAdmission,
    isPluginRuntimeCommand,
    PLUGIN_RUNTIME_COMMANDS,
} from '../pluginCommandAdmission.js';

/** Explicit pin of the production runtime surface — omitting a member must fail. */
const EXPECTED_PLUGIN_RUNTIME_COMMANDS = [
    'apply_graph_commands',
    'begin_graph_offline',
    'close_plugin_gui',
    'format_plugin_parameter_value',
    'get_plugin_parameters',
    'get_plugin_state_bytes',
    'load_plugin',
    'next_graph_offline_section',
    'open_plugin_gui',
    'read_plugin_tails',
    'render_graph_offline',
    'retire_native_engine',
    'scan_plugins',
    'set_plugin_bypass',
    'set_plugin_parameter',
    'set_plugin_state_bytes',
    'set_preferred_buffer_frames',
    'set_preferred_input_device',
    'set_preferred_output_device',
    'set_preferred_sample_rate',
    'unload_plugin',
] as const;

describe('plugin runtime command classification', () => {
    it('pins PLUGIN_RUNTIME_COMMANDS to the known runtime surface', () => {
        expect([...PLUGIN_RUNTIME_COMMANDS]).toEqual([...EXPECTED_PLUGIN_RUNTIME_COMMANDS]);
    });

    it('classifies each expected runtime command', () => {
        for (const command of EXPECTED_PLUGIN_RUNTIME_COMMANDS) {
            expect(isPluginRuntimeCommand(command)).toBe(true);
        }
    });

    it('keeps the runtime list sorted for one-line diffs', () => {
        expect([...PLUGIN_RUNTIME_COMMANDS].toSorted()).toEqual([...PLUGIN_RUNTIME_COMMANDS]);
    });
});

describe('plugin command admission during quit', () => {
    it('accepts runtime commands until quit begins', () => {
        const admission = createPluginCommandAdmission();

        expect(admission.acceptsCommand('load_plugin')).toBe(true);
        expect(admission.acceptsCommand('close_plugin_gui')).toBe(true);
        expect(admission.acceptsCommand('render_graph_offline')).toBe(true);
        expect(admission.acceptsCommand('begin_graph_offline')).toBe(true);
        expect(admission.acceptsCommand('next_graph_offline_section')).toBe(true);
        expect(admission.acceptsCommand('set_preferred_buffer_frames')).toBe(true);
        expect(admission.acceptsCommand('set_preferred_input_device')).toBe(true);
        expect(admission.acceptsCommand('set_preferred_output_device')).toBe(true);
        expect(admission.acceptsCommand('set_preferred_sample_rate')).toBe(true);
    });

    it('refuses runtime commands once quit has begun', () => {
        const admission = createPluginCommandAdmission();

        admission.refusePluginCommands();

        expect(admission.acceptsCommand('load_plugin')).toBe(false);
        expect(admission.acceptsCommand('unload_plugin')).toBe(false);
        expect(admission.acceptsCommand('scan_plugins')).toBe(false);
        expect(admission.acceptsCommand('close_plugin_gui')).toBe(false);
        // The engine bootstrap: admitted after the cascade drained the plugin
        // runtimes, it would spawn an audio stream on the way out.
        expect(admission.acceptsCommand('apply_graph_commands')).toBe(false);
        // The engine retire: it drains those same runtimes and closes their
        // editors, so it must not race the cascade doing the same.
        expect(admission.acceptsCommand('retire_native_engine')).toBe(false);
        // The offline render: it borrows live runtimes to capture their state
        // and constructs offline instances, neither of which may follow the drain.
        expect(admission.acceptsCommand('render_graph_offline')).toBe(false);
        // The sectioned offline render begins on the same borrowed runtimes, and
        // its pull drives the offline instances' processing.
        expect(admission.acceptsCommand('begin_graph_offline')).toBe(false);
        expect(admission.acceptsCommand('next_graph_offline_section')).toBe(false);
        expect(admission.acceptsCommand('set_preferred_buffer_frames')).toBe(false);
        expect(admission.acceptsCommand('set_preferred_input_device')).toBe(false);
        expect(admission.acceptsCommand('set_preferred_output_device')).toBe(false);
        expect(admission.acceptsCommand('set_preferred_sample_rate')).toBe(false);
    });

    it('still accepts non-runtime commands after quit has begun', () => {
        const admission = createPluginCommandAdmission();

        admission.refusePluginCommands();

        expect(admission.acceptsCommand('list_midi_inputs')).toBe(true);
    });
});
