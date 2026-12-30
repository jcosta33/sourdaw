//! Platform-root, Windows-root, authorization, ranking and symlink-escape tests.

use super::*;

#[cfg(unix)]
fn unique_temp_scan_root(test_name: &str) -> PathBuf {
    let unique_suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock should be after unix epoch")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "sourdaw-{test_name}-{}-{unique_suffix}",
        std::process::id()
    ))
}

#[test]
fn authorizes_platform_default_scan_roots() {
    let policy = PluginScanPolicy::platform_defaults();

    assert!(!policy.allowed_roots.is_empty());
    for allowed_root in &policy.allowed_roots {
        assert!(policy.authorize_scan_root(allowed_root).is_ok());
    }
}

/// Where a root sits in the default list. Panics rather than returning an
/// option: a root the ordering contract names but the defaults do not carry
/// is the failure, not a case to tolerate.
fn priority_of(roots: &[PathBuf], root: &Path) -> usize {
    roots
        .iter()
        .position(|candidate| candidate == root)
        .unwrap_or_else(|| panic!("{} should be a default scan root", root.display()))
}

/// The scan keeps the first copy of a plugin it meets, so this order is the
/// rule that decides which copy of a twice-installed plugin is hosted.
#[test]
fn per_user_scan_roots_outrank_the_machine_wide_ones() {
    let roots = default_plugin_scan_roots();

    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().expect("a macOS account should have a home directory");
        let per_user = priority_of(&roots, &home.join("Library/Audio/Plug-Ins/VST3"));
        let machine_wide = priority_of(&roots, Path::new("/Library/Audio/Plug-Ins/VST3"));
        let network = priority_of(&roots, Path::new("/Network/Library/Audio/Plug-Ins/VST3"));

        assert!(per_user < machine_wide);
        assert!(machine_wide < network);
    }

    #[cfg(target_os = "windows")]
    {
        let local_app_data =
            dirs::data_local_dir().expect("a Windows account should have local app data");
        let common_files = windows_known_folders::program_files_common()
            .expect("Windows should name its common program files folder");
        let per_user_common = local_app_data.join("Programs").join("Common");
        let per_user_vst3 = priority_of(&roots, &per_user_common.join("VST3"));
        let per_user_clap = priority_of(&roots, &per_user_common.join("CLAP"));
        let machine_wide_vst3 = priority_of(&roots, &common_files.join("VST3"));
        let machine_wide_clap = priority_of(&roots, &common_files.join("CLAP"));

        assert!(per_user_vst3 < machine_wide_vst3);
        assert!(per_user_clap < machine_wide_clap);
    }

    #[cfg(target_os = "linux")]
    {
        let home = dirs::home_dir().expect("a Linux account should have a home directory");
        let per_user = priority_of(&roots, &home.join(".vst3"));
        let distribution = priority_of(&roots, Path::new("/usr/lib/vst3"));
        let distribution_64 = priority_of(&roots, Path::new("/usr/lib64/vst3"));
        let site = priority_of(&roots, Path::new("/usr/local/lib/vst3"));
        let site_64 = priority_of(&roots, Path::new("/usr/local/lib64/vst3"));

        assert!(per_user < distribution);
        assert!(per_user < distribution_64);
        assert!(distribution < site);
        assert!(distribution_64 < site_64);
    }
}

/// Both formats define the machine-wide folder as `%COMMONPROGRAMFILES%`,
/// so a machine whose Program Files lives on another drive keeps its plugins
/// there, and the roots have to follow the folder rather than assume `C:`.
#[test]
fn windows_machine_wide_roots_follow_the_common_program_files_folder() {
    let common_files = Path::new(r"D:\Program Files\Common Files");

    let roots = windows_scan_roots(None, Some(common_files));

    assert_eq!(
        roots,
        vec![common_files.join("VST3"), common_files.join("CLAP")]
    );
}

/// CLAP defines `%LOCALAPPDATA%\Programs\Common\CLAP` beside the per-user
/// VST3 folder, and both outrank the machine-wide copies.
#[test]
fn windows_per_user_roots_cover_both_formats_ahead_of_the_machine_wide_ones() {
    let local_app_data = Path::new(r"E:\Users\musician\AppData\Local");
    let common_files = Path::new(r"D:\Program Files\Common Files");
    let per_user_common = local_app_data.join("Programs").join("Common");

    let roots = windows_scan_roots(Some(local_app_data), Some(common_files));

    assert_eq!(
        roots,
        vec![
            per_user_common.join("VST3"),
            per_user_common.join("CLAP"),
            common_files.join("VST3"),
            common_files.join("CLAP"),
        ]
    );
}

/// A folder the shell cannot name is absent from the roots, never replaced
/// by a guess at where it usually is.
#[test]
fn a_windows_folder_the_shell_cannot_name_contributes_no_root() {
    let local_app_data = Path::new(r"E:\Users\musician\AppData\Local");
    let per_user_common = local_app_data.join("Programs").join("Common");

    assert_eq!(
        windows_scan_roots(Some(local_app_data), None),
        vec![per_user_common.join("VST3"), per_user_common.join("CLAP")]
    );
    assert!(windows_scan_roots(None, None).is_empty());
}

#[test]
fn authorizes_descendants_of_platform_default_scan_roots() {
    let policy = PluginScanPolicy::platform_defaults();
    let allowed_root = policy
        .allowed_roots
        .first()
        .expect("platform default plugin roots should exist");
    let child_root = allowed_root.join("Vendor").join("Plugin.clap");

    assert!(policy.authorize_scan_root(&child_root).is_ok());
}

/// A platform root the machine does not have, below a link the platform
/// itself made (a distribution's `/usr/lib64`), still takes the own-root
/// arm: it resolves through the link and stays a platform root, so a scan
/// skips it quietly rather than reporting it as an unauthorized path.
#[cfg(unix)]
#[test]
fn a_missing_own_root_below_a_platform_link_resolves_through_it() {
    let tree = TempTree::create("policy-missing-own-root");
    let target = tree.dir("lib");
    std::os::unix::fs::symlink(&target, tree.path("lib64")).expect("symlink planted");
    let own_root = tree.path("lib64").join("vst3");
    let policy = PluginScanPolicy::with_allowed_roots(vec![own_root.clone()]);

    let authorized = policy.authorize_scan_root(&own_root);

    assert_eq!(authorized, Ok(target.join("vst3")));
    assert!(policy.is_platform_default_root(&target.join("vst3")));
}

/// The path the policy hands back is the one its checks were made against.
/// Returning the caller's spelling would let a scan walk a directory the
/// authorization never looked at.
#[test]
fn authorization_answers_with_the_path_it_resolved() {
    let tree = TempTree::create("policy-resolved-spelling");
    let root = tree.dir("VST3");
    tree.dir("VST3/Vendor");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);

    let authorized = policy
        .authorize_scan_root(&root.join("Vendor").join("..").join("Vendor"))
        .expect("a descendant of an allowed root");

    assert_eq!(authorized, root.join("Vendor"));
}

/// The ranking is what decides which copy of a twice-installed plugin the
/// scan meets first, so it has to come from the platform order rather than
/// from the order a caller listed its paths in.
#[test]
fn a_root_ranks_by_the_platform_order_and_an_unlisted_one_does_not_rank() {
    let policy = PluginScanPolicy::with_allowed_roots(vec![
        PathBuf::from("/per-user/VST3"),
        PathBuf::from("/machine-wide/VST3"),
    ]);

    assert_eq!(policy.root_rank(Path::new("/per-user/VST3")), Some(0));
    assert_eq!(
        policy.root_rank(Path::new("/machine-wide/VST3/Vendor")),
        Some(1),
        "a descendant ranks with the root that contains it"
    );
    assert_eq!(policy.root_rank(Path::new("/somewhere/else")), None);
}

/// The distinction `root_rank` cannot make: a folder the platform defines
/// is the platform's to have or not have, while a folder under one is the
/// user's own addition and answers for itself.
#[test]
fn a_platform_root_is_a_default_root_and_a_folder_under_one_is_not() {
    let policy = PluginScanPolicy::with_allowed_roots(vec![
        PathBuf::from("/per-user/VST3"),
        PathBuf::from("/machine-wide/VST3"),
    ]);

    assert!(policy.is_platform_default_root(Path::new("/machine-wide/VST3")));
    assert!(!policy.is_platform_default_root(Path::new("/machine-wide/VST3/Vendor")));
    assert!(!policy.is_platform_default_root(Path::new("/somewhere/else")));
}

#[test]
fn rejects_paths_outside_platform_default_scan_roots() {
    let policy = PluginScanPolicy::platform_defaults();
    let rejected_path = std::env::temp_dir().join("sourdaw-ungranted-plugin-root");

    let result = policy.authorize_scan_root(&rejected_path);

    let Err(ScanPathRefusal::Unauthorized(refused)) = &result else {
        panic!("expected unauthorized path error, got {result:?}");
    };
    assert_eq!(
        result.as_ref().unwrap_err().to_string(),
        format!(
            "Unauthorized plugin scan path: {}. It is not inside a default plugin folder or a folder added in plugin settings.",
            refused.display()
        )
    );
}

#[cfg(unix)]
#[test]
fn rejects_existing_symlink_escape_from_allowed_root() {
    let temp_root = unique_temp_scan_root("symlink-policy-escape");
    let allowed_root = temp_root.join("allowed");
    let outside_root = temp_root.join("outside");
    let symlink_path = allowed_root.join("escape");
    std::fs::create_dir_all(&allowed_root).expect("allowed root should be created");
    std::fs::create_dir_all(&outside_root).expect("outside root should be created");
    std::os::unix::fs::symlink(&outside_root, &symlink_path)
        .expect("symlink should be created");

    let policy = PluginScanPolicy::with_allowed_roots(vec![allowed_root]);
    let result = policy.authorize_scan_root(&symlink_path);
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(
        result
            .as_ref()
            .is_err_and(|error| matches!(error, ScanPathRefusal::Unauthorized(_))
                && error
                    .to_string()
                    .starts_with("Unauthorized plugin scan path: ")),
        "expected symlink escape to be rejected, got {result:?}"
    );
}

/// A path that is exactly one of the policy's own allowed roots is the
/// platform's layout, not a user-supplied escape: it is authorized to its
/// canonical path even through a symlinked component, which is how a Linux
/// `/usr/lib64/vst3` resolves where `/usr/lib64` symlinks to `/usr/lib`.
#[cfg(unix)]
#[test]
fn authorizes_an_allowed_root_reached_through_the_platforms_own_symlink() {
    let temp_root = unique_temp_scan_root("symlink-policy-own-root");
    let real_root = temp_root.join("real");
    let real_vst3 = real_root.join("VST3");
    let linked_root = temp_root.join("linked");
    std::fs::create_dir_all(&real_vst3).expect("real VST3 root should be created");
    std::os::unix::fs::symlink(&real_root, &linked_root)
        .expect("linked root symlink should be created");

    let allowed_root = linked_root.join("VST3");
    let policy = PluginScanPolicy::with_allowed_roots(vec![allowed_root.clone()]);
    let result = policy.authorize_scan_root(&allowed_root);
    let expected = std::fs::canonicalize(&real_vst3).expect("real VST3 root should resolve");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(
        result,
        Ok(expected),
        "expected the platform's own symlinked default root to be authorized, got {result:?}"
    );
}

/// A descendant of a symlinked own root, named by the canonical path the
/// own-root scan actually walked, has to authorize on a later launch: the
/// registry hydrates every plugin row by re-authorizing its recorded
/// (canonical) path, and a covering root that only matches the root's own
/// spelling would drop every plugin the scan found under it.
#[cfg(unix)]
#[test]
fn authorizes_a_descendant_of_a_symlinked_own_root_by_its_resolved_path() {
    let temp_root = unique_temp_scan_root("symlink-policy-own-root-descendant");
    let real_root = temp_root.join("real");
    let real_vst3 = real_root.join("VST3");
    let real_plugin = real_vst3.join("Foo.vst3");
    let linked_root = temp_root.join("linked");
    std::fs::create_dir_all(&real_plugin).expect("real plugin bundle should be created");
    std::os::unix::fs::symlink(&real_root, &linked_root)
        .expect("linked root symlink should be created");

    let allowed_root = linked_root.join("VST3");
    let policy = PluginScanPolicy::with_allowed_roots(vec![allowed_root.clone()]);
    let root_result = policy.authorize_scan_root(&allowed_root);
    let canonical_root =
        std::fs::canonicalize(&real_vst3).expect("real VST3 root should resolve");
    let canonical_plugin =
        std::fs::canonicalize(&real_plugin).expect("real plugin bundle should resolve");
    let plugin_result = policy.authorize_scan_root(&canonical_plugin);
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(
        root_result,
        Ok(canonical_root),
        "expected the symlinked own root to authorize to its canonical path, got {root_result:?}"
    );
    assert_eq!(
        plugin_result,
        Ok(canonical_plugin),
        "expected the descendant named by its resolved path to be covered by the symlinked own root, got {plugin_result:?}"
    );
}

#[cfg(unix)]
#[test]
fn rejects_descendant_request_through_symlinked_allowed_root() {
    let temp_root = unique_temp_scan_root("symlink-policy-root-escape");
    let symlinked_allowed_root = temp_root.join("allowed");
    let outside_root = temp_root.join("outside");
    let outside_child = outside_root.join("Vendor");
    std::fs::create_dir_all(&outside_child).expect("outside child should be created");
    std::os::unix::fs::symlink(&outside_root, &symlinked_allowed_root)
        .expect("allowed-root symlink should be created");

    let policy = PluginScanPolicy::with_allowed_roots(vec![symlinked_allowed_root.clone()]);
    let result = policy.authorize_scan_root(&symlinked_allowed_root.join("Vendor"));
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(
        result
            .as_ref()
            .is_err_and(|error| matches!(error, ScanPathRefusal::Unauthorized(_))
                && error
                    .to_string()
                    .starts_with("Unauthorized plugin scan path: ")),
        "expected symlinked allowed-root descendant to be rejected, got {result:?}"
    );
}

/// Lexical normalization pops a `..` component before any symlink in the
/// path resolves, so `<allowed-root>/S/../VST3` — where `S` is a symlink
/// that leaves the allowed root's own tree — normalized back to the
/// allowed root's exact spelling and wrongly took the own-root arm, which
/// answers with `fs::canonicalize` and so resolved (and authorized) the
/// path `S` actually names: a folder outside every allowed root. Only a
/// path that is byte-for-byte one of the policy's own roots, the one
/// spelling `get_default_plugin_paths` hands out, may take that arm.
#[cfg(unix)]
#[test]
fn rejects_own_root_spelling_reached_through_a_symlink_and_parent_traversal() {
    let temp_root = unique_temp_scan_root("symlink-policy-lexical-escape");
    let real_root = temp_root.join("real");
    let real_vst3 = real_root.join("VST3");
    let outside_vst3 = temp_root.join("outside").join("VST3");
    let symlink_path = real_root.join("S");
    std::fs::create_dir_all(&real_vst3).expect("real VST3 root should be created");
    std::fs::create_dir_all(&outside_vst3).expect("outside VST3 root should be created");
    std::os::unix::fs::symlink(&outside_vst3, &symlink_path)
        .expect("symlink out of the allowed root's tree should be created");

    let policy = PluginScanPolicy::with_allowed_roots(vec![real_vst3]);
    let requested_path = symlink_path.join("..").join("VST3");
    let result = policy.authorize_scan_root(&requested_path);
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(
        result
            .as_ref()
            .is_err_and(|error| matches!(error, ScanPathRefusal::Unauthorized(_))
                && error.to_string().starts_with("Unauthorized plugin scan path: ")),
        "expected the symlink-then-parent-traversal path to be rejected rather than matched to the allowed root's own spelling, got {result:?}"
    );
}

#[test]
fn authorize_scan_root_with_identity_captures_present_and_absent() {
    let tree = TempTree::create("policy-authorize-with-identity");
    let root = tree.dir("root");
    let absent = tree.path("absent");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone(), absent.clone()]);
    let expected_identity = PinnedDirectory::open(&root)
        .expect("present root opens")
        .identity()
        .expect("present root identity reads");

    let authorized_present = policy
        .authorize_scan_root_with_identity(&root)
        .expect("present root authorizes");
    assert_eq!(authorized_present.canonical, root);
    assert_eq!(
        authorized_present.directory,
        AuthorizedDirectory::Present(expected_identity)
    );

    let authorized_absent = policy
        .authorize_scan_root_with_identity(&absent)
        .expect("absent root authorizes");
    assert_eq!(authorized_absent.canonical, absent);
    assert_eq!(authorized_absent.directory, AuthorizedDirectory::Absent);
}
