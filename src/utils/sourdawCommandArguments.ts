/**
 * What each Electron-exposed command's positional arguments are, in order.
 *
 * `window.sourdaw.invoke` takes a positional array — not the named record
 * shape Tauri's `invoke` took — so the bridge seam has to order a caller's
 * named arguments before they cross. The order here *is* the wire contract:
 * under napi-rs a transposed pair of same-typed parameters deserializes
 * without a word and surfaces as a plugin that will not load or a request
 * signed with the wrong key.
 *
 * Parameter names are the addon's own snake_case; the seam derives the
 * caller-facing camelCase key from each. `on_event` stream emitters are
 * excluded — the Electron router appends its own emitter, and the seam routes
 * a channel-carrying call through `stream` instead.
 *
 * Two pins keep this honest: the table must stay equal to the one derived from
 * the addon's `#[napi]` signatures, and the seam must order arguments by it.
 *
 * The keys restate the command names the shell owns: no import route crosses
 * from renderer code into the shell, so this table is the renderer realm's copy
 * of the shell's surface. The shell branches on `apply_graph_commands`,
 * `retire_native_engine`, and `scan_plugins` by name; those names appear here
 * as keys, and the Rust-derived pin above is what keeps the two realms equal.
 */
export const SOURDAW_COMMAND_ARGUMENTS: ReadonlyMap<string, readonly string[]> = new Map([
    ['abort_export_files', ['tokens']],
    ['agent_asset_cleanup', ['saga_id', 'owner']],
    ['agent_asset_finalize_export', ['saga_id', 'owner', 'authorization']],
    ['agent_asset_import', ['handle_id', 'owner', 'declared']],
    ['agent_asset_register_handle', ['path', 'mode', 'owner']],
    ['agent_asset_stage_export', ['destination_handle_id', 'owner', 'expected_sha256', 'data']],
    ['analyze_pitch', ['analysis_id', 'audio_path']],
    ['append_export_file', ['token', 'data']],
    ['apply_graph_commands', ['batch']],
    ['arm_recording', ['instance_id', 'threshold', 'target_pad', 'max_duration_secs', 'expected_incarnation']],
    ['arm_retrospective_capture', ['track_id', 'channels']],
    ['begin_export_file', ['path']],
    ['begin_graph_offline', ['batch', 'frames', 'sample_rate', 'render_id', 'prints_compensation_head']],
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
    ['engine_master_pcm_chunk', ['max_frames', 'reset']],
    ['engine_rt_diagnostics', []],
    ['engine_transport_position', []],
    ['engine_transport_set_maps', ['maps']],
    ['format_plugin_parameter_value', ['instance_id', 'param_id', 'value']],
    ['get_audio_buffer_status', []],
    ['get_audio_device_status', []],
    ['get_crumbs_dropped_sample_writes', ['instance_id']],
    ['get_crumbs_position', ['instance_id']],
    ['get_crumbs_recording_state', ['instance_id']],
    ['get_default_plugin_paths', []],
    ['get_plugin_folder_grants', []],
    ['get_plugin_parameters', ['instance_id']],
    ['get_plugin_state_bytes', ['instance_id']],
    ['get_waveform_peaks', ['instance_id', 'sample_id', 'level', 'channel']],
    ['is_scan_path_authorized', ['path']],
    ['list_audio_devices', []],
    ['list_directory', ['path']],
    ['list_midi_inputs', []],
    ['load_cached_whisper_model', []],
    ['load_plugin', ['plugin_id', 'instance_id', 'reload']],
    ['load_sample', ['instance_id', 'file_path', 'expected_incarnation']],
    ['map_graph_batch', ['prior', 'batch', 'sample_rate', 'session']],
    ['next_graph_offline_section', ['render_id']],
    ['open_midi_input', ['port_index']],
    ['open_plugin_gui', ['instance_id']],
    ['open_provider_gateway_session', ['adapter_id', 'origin', 'credential_source', 'credential']],
    ['open_push_transport', ['model']],
    ['parse_scl', ['content', 'root_note', 'root_freq']],
    ['provider_gateway_request', ['request_id', 'session_id', 'operation', 'body']],
    ['read_clap_aux_outputs', ['instance_id']],
    ['read_file_bytes', ['path']],
    ['read_plugin_tails', ['instance_ids']],
    ['read_vst3_aux_outputs', ['instance_id']],
    ['register_levain_sample', ['bank_key', 'sample_id', 'sample_rate', 'channels', 'pcm']],
    ['register_timeline_sample', ['sample_id', 'sample_rate', 'channels', 'pcm']],
    ['timeline_sample_lifecycle', ['request']],
    ['register_timeline_material', ['lease', 'sample_id', 'version', 'sample_rate', 'channels', 'pcm']],
    ['release_levain_bank', ['bank_key']],
    ['render_graph_offline', ['batch', 'frames', 'sample_rate', 'render_id', 'prints_compensation_head']],
    ['retire_native_engine', []],
    ['revoke_plugin_folder_grant', ['path']],
    ['scan_plugins', ['paths', 'retry_quarantined', 'start_offset']],
    ['seal_export_file', ['token']],
    ['send_push_midi', ['bytes']],
    ['set_crumbs_mode', ['instance_id', 'mode']],
    ['set_crumbs_param', ['instance_id', 'param', 'value']],
    ['set_plugin_bypass', ['instance_id', 'bypassed']],
    ['set_plugin_parameter', ['instance_id', 'param_id', 'value']],
    ['set_plugin_state_bytes', ['instance_id', 'plugin_state']],
    ['set_preferred_buffer_frames', ['requested_buffer_frames']],
    ['set_preferred_input_device', ['device']],
    ['set_preferred_output_device', ['device']],
    ['set_preferred_sample_rate', ['requested_sample_rate']],
    ['stop_recording', ['instance_id', 'take_id']],
    ['store_verified_whisper_model', ['bytes']],
    ['unload_plugin', ['instance_id']],
    ['write_file_bytes', ['path', 'data']],
    ['write_push2_display', ['bytes']],
]);
