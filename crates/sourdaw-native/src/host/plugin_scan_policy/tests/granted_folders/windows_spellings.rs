use super::*;
use crate::host::runtime_scope::RuntimeScope;

fn plain(path: &Path) -> PathBuf {
    let plain = RuntimeScope::comparable_path(path);
    assert_ne!(plain, path, "{} should be verbatim", path.display());
    plain
}

/// `path` with `from` replaced by `to`, for spellings `Path::join`
/// cannot build: it would resolve a `..` under a verbatim prefix.
fn respelled(path: &Path, from: &str, to: &str) -> PathBuf {
    let text = path.to_str().expect("test paths are UTF-8");
    assert!(text.contains(from), "{text} should contain {from}");
    PathBuf::from(text.replacen(from, to, 1))
}

struct Granted {
    tree: TempTree,
    forbidden: ForbiddenRoots,
    folder: PathBuf,
    plugin: PathBuf,
    outside: PathBuf,
}

fn granted_tree(test_name: &str) -> Granted {
    let tree = TempTree::create(test_name);
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let plugin = folder.join("Synth.clap");
    write(&plugin, b"plugin");
    let outside = tree.dir("Outside");
    write(&outside.join("Planted.clap"), b"plugin");
    Granted {
        tree,
        forbidden,
        folder,
        plugin,
        outside,
    }
}

fn assert_unauthorized(policy: &PluginScanPolicy, path: &Path) {
    let result = policy.authorize_scan_root(path);
    assert!(
        is_unauthorized(&result),
        "{}: unexpected result {result:?}",
        path.display()
    );
}

#[test]
fn a_verbatim_grant_authorizes_its_folder_requested_plainly() {
    let granted = granted_tree("windows-verbatim-grant");
    let Granted {
        tree,
        forbidden,
        folder,
        plugin,
        outside,
    } = &granted;
    assert_eq!(
        grant_at(&tree.store(), forbidden, folder),
        Ok(folder.clone())
    );

    let policy = fresh_policy(tree, forbidden);

    assert_eq!(
        policy.authorize_scan_root(&plain(folder)),
        Ok(folder.clone())
    );
    assert_eq!(
        policy.authorize_scan_root(&plain(plugin)),
        Ok(plugin.clone())
    );
    assert_unauthorized(&policy, &plain(outside));
}

#[test]
fn a_plain_grant_authorizes_its_folder_requested_verbatim() {
    let granted = granted_tree("windows-plain-grant");
    let Granted {
        tree,
        forbidden,
        folder,
        plugin,
        outside,
    } = &granted;
    assert_eq!(
        grant_at(&tree.store(), forbidden, &plain(folder)),
        Ok(folder.clone()),
        "the grant stores the canonical spelling"
    );

    let policy = fresh_policy(tree, forbidden);

    assert_eq!(policy.authorize_scan_root(folder), Ok(folder.clone()));
    assert_eq!(policy.authorize_scan_root(plugin), Ok(plugin.clone()));
    assert_unauthorized(&policy, outside);
}

#[test]
fn a_parent_step_after_a_verbatim_prefix_cannot_leave_the_grant() {
    let granted = granted_tree("windows-verbatim-parent");
    let Granted {
        tree,
        forbidden,
        folder,
        ..
    } = &granted;
    grant_at(&tree.store(), forbidden, folder).expect("pick is valid");
    let escape = respelled(
        &folder.join("Planted.clap"),
        r"\Plugins\",
        r"\Plugins\..\Outside\",
    );

    let policy = fresh_policy(tree, forbidden);

    assert_unauthorized(&policy, &escape);
}

#[test]
fn a_grant_matches_its_folder_whatever_the_case_of_its_spelling() {
    let granted = granted_tree("windows-case");
    let Granted {
        tree,
        forbidden,
        folder,
        plugin,
        outside,
    } = &granted;
    assert_eq!(
        grant_at(
            &tree.store(),
            forbidden,
            &respelled(folder, r"\Plugins", r"\PLUGINS")
        ),
        Ok(folder.clone()),
        "the grant stores the folder's own case"
    );
    let plain_folder = plain(folder);
    let drive = plain_folder.to_str().expect("test paths are UTF-8");
    let lower_drive = PathBuf::from(format!(
        "{}{}",
        drive[..1].to_ascii_lowercase(),
        &drive[1..]
    ));
    // `Path` equality ignores drive-letter case; the spellings differ as text.
    assert_ne!(lower_drive.as_os_str(), plain_folder.as_os_str());

    let policy = fresh_policy(tree, forbidden);

    assert_eq!(policy.authorize_scan_root(&lower_drive), Ok(folder.clone()));
    assert_eq!(
        policy.authorize_scan_root(&respelled(
            plugin,
            r"\Plugins\Synth",
            r"\plugins\SYNTH"
        )),
        Ok(plugin.clone())
    );
    assert_unauthorized(&policy, &respelled(outside, r"\Outside", r"\OUTSIDE"));
}
