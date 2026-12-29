//! The offline re-vet of granted, ungranted and quarantined folders, and an
//! unreadable live state refusing the render.

use super::support::*;
use super::*;

// ── Granted plugin folders ──────────────────────────────────────────────

/// A forbidden set inside `tree`, clear of the fixture's own folder.
fn forbidden_in(tree: &TempTree) -> ForbiddenRoots {
    ForbiddenRoots {
        home: Some(tree.dir("home/musician")),
        default_roots: vec![tree.dir("defaults/VST3")],
        app_storage_roots: vec![tree.dir("app-storage")],
        renderer_writable_grants: Vec::new(),
    }
}

/// An export through the production seams over a grant store that holds the
/// fixture's folder, or nothing.
fn export_through_production_seams(name: &str, granted: bool) -> Result<Vec<f32>, String> {
    let fx = InstalledFx::create(name);
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let tree = TempTree::create(name);
    let forbidden = forbidden_in(&tree);
    if granted {
        grant_at(&tree.store(), &forbidden, &fx.root).expect("the fixture folder is grantable");
    }
    let seams = OfflinePluginSeams::over_grant_store(Some(&tree.store()), &forbidden);
    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
}

/// The re-vet authorizes what a live load does: a plugin under a folder the
/// user granted prints.
#[test]
fn a_plugin_under_a_granted_folder_passes_the_offline_re_vet_and_prints() {
    let print = export_through_production_seams("granted-folder", true)
        .expect("a plugin from a granted folder renders offline");
    assert!(
        print.iter().any(|sample| *sample != 0.0),
        "the print carries the effect's output"
    );
}

/// The same export with nothing granted is refused by name: the grant is what
/// admitted it.
#[test]
fn a_plugin_under_an_ungranted_folder_is_refused_by_the_offline_re_vet() {
    let refusal = export_through_production_seams("ungranted-folder", false)
        .expect_err("a plugin outside every authorized folder is refused");
    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("Unauthorized plugin scan path"),
        "{refusal}"
    );
}

/// An instance live-loaded before a scan quarantined its binary is not
/// rebuilt offline from that binary: the export is refused by name.
#[test]
fn a_plugin_quarantined_after_its_live_load_refuses_the_render_by_name() {
    let fx = InstalledFx::create("quarantined-after-load");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    state.plugin_registry_store.quarantine_failure(
        fx.path(Format::Clap),
        "Plugin scan helper timed out".to_string(),
        1,
    );
    let ui = Arc::new(RecordingUiThread::start());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a quarantined binary is never printed through");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("a plugin scan quarantined it (Plugin scan helper timed out)"),
        "{refusal}"
    );
}

#[test]
fn an_unreadable_live_state_refuses_the_render_by_name_and_builds_nothing() {
    let fx = InstalledFx::create("unreadable-state");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.capture_state = |_, _, _| {
        Err(PluginCommandError::Control(
            PluginControlRefusal::TimedOut {
                plugin: "the seam keeps it".to_string(),
            },
        ))
    };

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print without the live state is not the project");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains(
                "its live state could not be read: Timed out waiting for plugin control access: \
                 the seam keeps it"
            ),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing was constructed");
}

#[test]
fn the_probe_admits_the_attached_effect_the_render_prints() {
    let fx = InstalledFx::create("probe");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);

    let probe = block_on_test(crate::commands::graph::map_graph_batch(
        json!([]),
        batch(impulse_track(json!([fx_device()]))),
        EXPORT_RATE,
        None,
        &state,
    ))
    .expect("the probe answers");

    assert_eq!(probe["acceptance"], "accepted", "{probe}");
    assert_eq!(probe["reports"][0]["deviceIds"], json!(["d-fx"]));
}
