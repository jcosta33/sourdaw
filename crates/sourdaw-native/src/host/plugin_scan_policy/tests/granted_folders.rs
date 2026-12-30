//! Granted-folder scan policy tests.

use super::*;
use crate::host::plugin_folder_grants::test_support::{write, TempTree};
use crate::host::plugin_folder_grants::{grant_at, revoke_at};

fn forbidden_in(tree: &TempTree) -> ForbiddenRoots {
    ForbiddenRoots {
        home: Some(tree.dir("home/musician")),
        default_roots: vec![tree.dir("defaults/VST3")],
        app_storage_roots: vec![tree.dir("app-storage")],
        renderer_writable_grants: Vec::new(),
    }
}

/// A policy as a fresh process would build it: the default stand-in
/// plus whatever the store at `tree` holds now.
fn fresh_policy(tree: &TempTree, forbidden: &ForbiddenRoots) -> PluginScanPolicy {
    PluginScanPolicy::over_grant_store(
        forbidden.default_roots.clone(),
        Some(&tree.store()),
        forbidden,
    )
}

fn is_unauthorized(result: &Result<PathBuf, ScanPathRefusal>) -> bool {
    result.as_ref().is_err_and(|error| {
        matches!(error, ScanPathRefusal::Unauthorized(_))
            && error
                .to_string()
                .starts_with("Unauthorized plugin scan path: ")
    })
}

#[test]
fn plugin_scan_policy_authorizes_a_granted_folder_and_its_descendants_after_a_restart() {
    let tree = TempTree::create("policy-granted");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let plugin = folder.join("Vendor").join("Synth.clap");
    write(&plugin, b"plugin");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");

    let policy = fresh_policy(&tree, &forbidden);

    assert_eq!(policy.authorize_scan_root(&folder), Ok(folder.clone()));
    assert_eq!(policy.authorize_scan_root(&plugin), Ok(plugin));
}

#[test]
fn plugin_scan_policy_refuses_an_ungranted_folder() {
    let tree = TempTree::create("policy-ungranted");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");

    let result = fresh_policy(&tree, &forbidden).authorize_scan_root(&folder);

    assert!(is_unauthorized(&result), "unexpected result {result:?}");
}

#[test]
fn plugin_scan_policy_refuses_a_revoked_folder_and_the_plugins_under_it() {
    let tree = TempTree::create("policy-revoked");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let plugin = folder.join("Synth.clap");
    write(&plugin, b"plugin");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    assert!(fresh_policy(&tree, &forbidden)
        .authorize_scan_root(&plugin)
        .is_ok());

    revoke_at(&tree.store(), &folder).expect("revoke succeeds");
    let policy = fresh_policy(&tree, &forbidden);

    for path in [&folder, &plugin] {
        let result = policy.authorize_scan_root(path);
        assert!(
            is_unauthorized(&result),
            "{}: unexpected result {result:?}",
            path.display()
        );
    }
}

#[test]
fn a_refused_scope_widens_no_scan_policy_past_the_platform_defaults() {
    crate::host::runtime_scope::RuntimeScope::test_in_refused_process(
        concat!(
            module_path!(),
            "::a_refused_scope_widens_no_scan_policy_past_the_platform_defaults"
        ),
        || {
            let tree = TempTree::create("policy-refused-scope");
            let folder = tree.dir("Plugins");
            grant_at(&tree.store(), &ForbiddenRoots::default(), &folder)
                .expect("pick is valid");

            let policy = plugin_folder_grants::with_store_location_for_test(
                &tree.store(),
                PluginScanPolicy::production,
            );

            assert_eq!(policy.allowed_roots, default_plugin_scan_roots());
            assert!(policy.granted_roots.is_empty());
        },
    );
}

#[cfg(unix)]
#[test]
fn plugin_scan_policy_refuses_a_granted_folder_swapped_for_a_symlink() {
    let tree = TempTree::create("policy-swapped");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let outside = tree.dir("Outside");
    write(&outside.join("Planted.clap"), b"plugin");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    fs::rename(&folder, tree.path("Plugins-moved")).expect("folder moved away");
    std::os::unix::fs::symlink(&outside, &folder).expect("symlink planted");

    let policy = fresh_policy(&tree, &forbidden);

    for path in [folder.clone(), folder.join("Planted.clap")] {
        let result = policy.authorize_scan_root(&path);
        assert!(
            is_unauthorized(&result),
            "{}: unexpected result {result:?}",
            path.display()
        );
    }
}

/// Even a granted root that is itself a symlink — one the store would
/// have excluded — never takes the own-root arm that follows the
/// platform's own symlinked folders.
#[cfg(unix)]
#[test]
fn plugin_scan_policy_never_follows_a_granted_root_that_is_a_symlink() {
    let tree = TempTree::create("policy-own-root-arm");
    let outside = tree.dir("Outside");
    let link = tree.path("Plugins");
    std::os::unix::fs::symlink(&outside, &link).expect("symlink planted");

    let policy = PluginScanPolicy::with_granted_roots(Vec::new(), vec![link.clone()]);
    let result = policy.authorize_scan_root(&link);

    assert!(is_unauthorized(&result), "unexpected result {result:?}");
}

/// A request that does not exist is still resolved through the part
/// of it that does. Normalized by text, `Link/Missing/..` and
/// `Missing/../Link` both collapse to `Link`, a link inside the grant
/// that leaves it, which the direct request names and is refused for.
#[cfg(unix)]
#[test]
fn plugin_scan_policy_refuses_a_missing_path_that_steps_back_onto_a_link() {
    let tree = TempTree::create("policy-missing-step-back");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let outside = tree.dir("Outside/Scan");
    write(&outside.join("Planted.clap"), b"plugin");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    std::os::unix::fs::symlink(tree.path("Outside"), folder.join("Link"))
        .expect("symlink planted");
    let policy = fresh_policy(&tree, &forbidden);

    for path in [
        folder.join("Link").join("Scan"),
        folder.join("Link/Missing/../Scan"),
        folder.join("Missing/../Link/Scan"),
    ] {
        let result = policy.authorize_scan_root(&path);
        assert!(
            is_unauthorized(&result),
            "{}: unexpected result {result:?}",
            path.display()
        );
    }
}

/// A link is refused whether or not the request below it exists yet,
/// even when its target stays inside the grant: what the link names
/// is the link's to change after the check.
#[cfg(unix)]
#[test]
fn plugin_scan_policy_refuses_a_missing_path_below_a_link_inside_its_grant() {
    let tree = TempTree::create("policy-missing-below-inner-link");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    tree.dir("Plugins/Sub");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    std::os::unix::fs::symlink(folder.join("Sub"), folder.join("InnerLink"))
        .expect("symlink planted");
    let policy = fresh_policy(&tree, &forbidden);

    for path in [folder.join("InnerLink"), folder.join("InnerLink/Missing")] {
        let result = policy.authorize_scan_root(&path);
        assert!(
            is_unauthorized(&result),
            "{}: unexpected result {result:?}",
            path.display()
        );
    }
}

/// A folder the grant does not hold yet still authorizes, to the path
/// a scan would open once it exists; stepping back out of a missing
/// name does not, because no directory answers to that spelling.
#[test]
fn plugin_scan_policy_resolves_a_missing_folder_in_a_grant() {
    let tree = TempTree::create("policy-missing-folder");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    tree.dir("Plugins/Vendor");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    let policy = fresh_policy(&tree, &forbidden);

    assert_eq!(
        policy.authorize_scan_root(&folder.join("Missing")),
        Ok(folder.join("Missing"))
    );
    // Spelled as text: on Windows, `join` onto a verbatim path drops the `..`.
    let step_back = PathBuf::from(format!(
        "{}{sep}..{sep}Vendor",
        folder.join("Missing").display(),
        sep = std::path::MAIN_SEPARATOR
    ));
    let result = policy.authorize_scan_root(&step_back);
    assert!(
        is_unauthorized(&result),
        "{}: unexpected result {result:?}",
        step_back.display()
    );
}

#[test]
fn plugin_scan_policy_ranks_granted_folders_after_every_platform_folder() {
    let policy = PluginScanPolicy::with_granted_roots(
        vec![
            PathBuf::from("/per-user/VST3"),
            PathBuf::from("/machine/VST3"),
        ],
        vec![PathBuf::from("/granted/A"), PathBuf::from("/granted/B")],
    );

    assert_eq!(policy.root_rank(Path::new("/machine/VST3/Vendor")), Some(1));
    assert_eq!(policy.root_rank(Path::new("/granted/A")), Some(2));
    assert_eq!(policy.root_rank(Path::new("/granted/B/Vendor")), Some(3));
    assert_eq!(policy.root_rank(Path::new("/granted/C")), None);
    assert!(!policy.is_platform_default_root(Path::new("/granted/A")));
}

/// The Windows forms of a link and of a second name for one folder: a
/// directory symlink, a junction, an 8.3 short name and a UNC share
/// path. Each runs only where the runner can make it, and says so
/// when it cannot rather than passing without its subject.
#[cfg(windows)]
mod windows_links;

/// Windows names one folder several ways: canonicalization answers the
/// verbatim spelling (`\\?\C:\…`), a folder picker the plain one
/// (`C:\…`), and NTFS ignores case. A grant made in one spelling
/// authorizes its folder requested in another, and nothing outside it.
/// `TempTree` paths are canonical, so they are the verbatim spelling.
#[cfg(windows)]
mod windows_spellings;
