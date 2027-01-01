use std::fs;
use std::path::{Path, PathBuf};

use super::store::{
    save_grants, store_location_in, PersistedGrant, PersistedGrants, GRANT_FILE_NAME,
    GRANT_SCHEMA_VERSION, MAX_GRANT_FILE_BYTES,
};
use super::test_support::{write, TempTree};
use super::*;
use crate::host::runtime_scope::RuntimeScope;

/// The root of the filesystem `path` is on.
fn filesystem_root(path: &Path) -> PathBuf {
    path.ancestors()
        .last()
        .expect("a path has at least itself as an ancestor")
        .to_path_buf()
}

fn forbidden_in(tree: &TempTree) -> ForbiddenRoots {
    ForbiddenRoots {
        home: Some(tree.dir("home/musician")),
        default_roots: vec![tree.dir("defaults/VST3")],
        app_storage_roots: vec![tree.dir("app-storage/data")],
        renderer_writable_grants: Vec::new(),
    }
}

#[test]
fn a_refused_scope_has_no_forbidden_roots() {
    crate::host::runtime_scope::RuntimeScope::test_in_refused_process(
        concat!(module_path!(), "::a_refused_scope_has_no_forbidden_roots"),
        || {
            let refused = ForbiddenRoots::production();
            assert!(matches!(refused, Err(ForbiddenRootsError::AppStorage(_))));
            assert_eq!(
                refused.err().map(|error| error.to_string()),
                Some(
                    "Native runtime scope must be an existing canonical UUID directory in the reserved namespace"
                        .to_string()
                )
            );
        },
    );
}

#[test]
fn a_refused_scope_has_no_grant_store() {
    let private = PathBuf::from("/scope/native/data/private");
    assert_eq!(
        store_location_in::<String>(Ok(Some(private.clone()))),
        Some(private.join(GRANT_FILE_NAME))
    );
    assert_eq!(store_location_in::<String>(Ok(None)), None);
    assert_eq!(store_location_in(Err("refused".to_string())), None);
}

/// One refusal case: its label, the candidate folder, and the refusal it must produce.
type RefusalCase = (&'static str, PathBuf, fn(&PluginFolderRefusal) -> bool);

#[test]
fn plugin_folder_validator_refuses_what_cannot_be_a_plugin_folder() {
    let tree = TempTree::create("refusals");
    let forbidden = forbidden_in(&tree);
    let file = tree.path("plugin.clap");
    write(&file, b"not a folder");

    let cases: Vec<RefusalCase> = vec![
        ("empty", PathBuf::new(), |refusal| {
            matches!(refusal, PluginFolderRefusal::Empty)
        }),
        ("relative", PathBuf::from("plugins/VST3"), |refusal| {
            matches!(refusal, PluginFolderRefusal::Relative(_))
        }),
        ("missing", tree.path("nowhere"), |refusal| {
            matches!(refusal, PluginFolderRefusal::Missing(_))
        }),
        ("a file", file.clone(), |refusal| {
            matches!(refusal, PluginFolderRefusal::NotADirectory(_))
        }),
        // `/` on Unix; on Windows `/` has no drive and is relative, so the
        // root of the drive the temporary tree is on.
        ("filesystem root", filesystem_root(&tree.root), |refusal| {
            matches!(refusal, PluginFolderRefusal::FilesystemRoot(_))
        }),
        ("home", tree.path("home/musician"), |refusal| {
            matches!(refusal, PluginFolderRefusal::HomeOrAncestor(_))
        }),
        ("ancestor of home", tree.path("home"), |refusal| {
            matches!(refusal, PluginFolderRefusal::HomeOrAncestor(_))
        }),
        (
            "inside a default root",
            tree.dir("defaults/VST3/Vendor"),
            |refusal| matches!(refusal, PluginFolderRefusal::OverlapsDefaultFolder { .. }),
        ),
        (
            "containing a default root",
            tree.path("defaults"),
            |refusal| matches!(refusal, PluginFolderRefusal::OverlapsDefaultFolder { .. }),
        ),
        (
            "inside renderer-writable storage",
            tree.dir("app-storage/data/plugins"),
            |refusal| matches!(refusal, PluginFolderRefusal::OverlapsAppStorage { .. }),
        ),
        (
            "containing renderer-writable storage",
            tree.path("app-storage"),
            |refusal| matches!(refusal, PluginFolderRefusal::OverlapsAppStorage { .. }),
        ),
    ];

    for (name, requested, expected) in cases {
        let result = validate_folder(&requested, &forbidden);
        assert!(
            result.as_ref().is_err_and(expected),
            "{name}: unexpected result {result:?}"
        );
    }
}

#[test]
fn plugin_folder_grant_overlapping_a_read_write_file_grant_is_refused() {
    let tree = TempTree::create("writable-grant");
    let project = tree.dir("Projects/Song");
    let forbidden = ForbiddenRoots {
        renderer_writable_grants: vec![project.clone()],
        ..forbidden_in(&tree)
    };

    for (name, requested) in [
        ("equal to", project.clone()),
        ("inside", tree.dir("Projects/Song/Plugins")),
        ("containing", tree.path("Projects")),
    ] {
        let result = grant_at(&tree.store(), &forbidden, &requested);
        assert!(
            matches!(
                &result,
                Err(PluginFolderRefusal::OverlapsWritableFileGrant { grant, .. })
                    if *grant == project
            ),
            "{name}: unexpected result {result:?}"
        );
    }
    assert!(list_at(&tree.store(), &forbidden).is_empty());
}

#[test]
fn plugin_folder_grant_beside_a_read_write_file_grant_or_over_a_read_only_one_is_accepted() {
    let tree = TempTree::create("writable-grant-control");
    let sibling = tree.dir("Projects/Song-plugins");
    let read_only = tree.dir("Samples");
    // Only read-write grants reach `renderer_writable_grants`; a read-only
    // grant on `Samples` is absent from it by construction.
    let forbidden = ForbiddenRoots {
        renderer_writable_grants: vec![tree.dir("Projects/Song")],
        ..forbidden_in(&tree)
    };

    for folder in [&sibling, &read_only] {
        assert_eq!(
            grant_at(&tree.store(), &forbidden, folder).as_ref(),
            Ok(folder)
        );
    }
}

#[test]
fn plugin_folder_stored_grant_overlapping_a_later_read_write_file_grant_is_not_authority() {
    let tree = TempTree::create("writable-grant-later");
    let folder = tree.dir("Plugins");
    let before = forbidden_in(&tree);
    grant_at(&tree.store(), &before, &folder).expect("pick is valid");
    assert_eq!(
        valid_grants_at(&tree.store(), &before),
        vec![folder.clone()]
    );

    let after = ForbiddenRoots {
        renderer_writable_grants: vec![folder.clone()],
        ..forbidden_in(&tree)
    };

    let listed = list_at(&tree.store(), &after);
    assert_eq!(listed.len(), 1);
    assert!(
        matches!(
            listed[0].unavailable,
            Some(PluginFolderRefusal::OverlapsWritableFileGrant { .. })
        ),
        "unexpected status {:?}",
        listed[0]
    );
    assert!(valid_grants_at(&tree.store(), &after).is_empty());
}

#[test]
fn plugin_folder_validator_accepts_a_sibling_sharing_a_name_prefix() {
    let tree = TempTree::create("prefix-sibling");
    let forbidden = forbidden_in(&tree);
    let sibling = tree.dir("defaults/VST3-extra");

    assert_eq!(validate_folder(&sibling, &forbidden), Ok(sibling));
}

#[cfg(unix)]
#[test]
fn plugin_folder_validator_refuses_a_symlink_component() {
    let tree = TempTree::create("symlink-pick");
    let forbidden = forbidden_in(&tree);
    let real = tree.dir("real");
    tree.dir("real/VST3");
    let link = tree.path("link");
    std::os::unix::fs::symlink(&real, &link).expect("symlink should be created");

    for requested in [link.clone(), link.join("VST3")] {
        let result = validate_folder(&requested, &forbidden);
        assert!(
            matches!(result, Err(PluginFolderRefusal::SymbolicLink(_))),
            "{}: unexpected result {result:?}",
            requested.display()
        );
    }
}

#[test]
fn plugin_folder_grant_stores_the_canonical_path_and_survives_a_fresh_read() {
    let tree = TempTree::create("persist");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let spelled = folder.join("Vendor").join("..");
    tree.dir("Plugins/Vendor");

    let granted = grant_at(&tree.store(), &forbidden, &spelled).expect("pick is valid");

    assert_eq!(granted, folder);
    assert_eq!(valid_grants_at(&tree.store(), &forbidden), vec![folder]);
}

#[test]
fn plugin_folder_grant_of_an_already_granted_folder_changes_nothing() {
    let tree = TempTree::create("equal");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    grant_at(&tree.store(), &forbidden, &folder).expect("first pick is valid");
    let written = fs::read(tree.store()).expect("store should exist");

    assert_eq!(grant_at(&tree.store(), &forbidden, &folder), Ok(folder));
    assert_eq!(fs::read(tree.store()).expect("store should exist"), written);
}

#[test]
fn plugin_folder_grant_inside_an_existing_grant_is_refused_naming_it() {
    let tree = TempTree::create("inside");
    let forbidden = forbidden_in(&tree);
    let outer = tree.dir("Plugins");
    let inner = tree.dir("Plugins/Vendor");
    grant_at(&tree.store(), &forbidden, &outer).expect("outer pick is valid");

    assert_eq!(
        grant_at(&tree.store(), &forbidden, &inner),
        Err(PluginFolderRefusal::InsideGrant {
            path: inner,
            grant: outer.clone(),
        })
    );
    assert_eq!(valid_grants_at(&tree.store(), &forbidden), vec![outer]);
}

#[test]
fn plugin_folder_grant_containing_existing_grants_replaces_them() {
    let tree = TempTree::create("containing");
    let forbidden = forbidden_in(&tree);
    let first = tree.dir("Plugins/A");
    let second = tree.dir("Plugins/B");
    let unrelated = tree.dir("Elsewhere");
    let outer = tree.path("Plugins");
    for folder in [&first, &unrelated, &second] {
        grant_at(&tree.store(), &forbidden, folder).expect("pick is valid");
    }

    grant_at(&tree.store(), &forbidden, &outer).expect("outer pick is valid");

    assert_eq!(
        valid_grants_at(&tree.store(), &forbidden),
        vec![unrelated, outer]
    );
}

#[test]
fn plugin_folder_grant_over_the_cap_is_refused() {
    let tree = TempTree::create("cap");
    let forbidden = forbidden_in(&tree);
    for index in 0..MAX_PLUGIN_FOLDER_GRANTS {
        let folder = tree.dir(&format!("Plugins/{index}"));
        grant_at(&tree.store(), &forbidden, &folder).expect("pick under the cap");
    }
    let one_more = tree.dir("Plugins-extra");

    assert_eq!(
        grant_at(&tree.store(), &forbidden, &one_more),
        Err(PluginFolderRefusal::TooMany)
    );
    assert_eq!(
        valid_grants_at(&tree.store(), &forbidden).len(),
        MAX_PLUGIN_FOLDER_GRANTS
    );
}

#[test]
fn plugin_folder_revoke_removes_only_the_exact_entry_and_absent_is_ok() {
    let tree = TempTree::create("revoke");
    let forbidden = forbidden_in(&tree);
    let kept = tree.dir("Kept");
    let revoked = tree.dir("Revoked");
    grant_at(&tree.store(), &forbidden, &kept).expect("pick is valid");
    grant_at(&tree.store(), &forbidden, &revoked).expect("pick is valid");

    revoke_at(&tree.store(), &revoked).expect("revoke succeeds");
    revoke_at(&tree.store(), &tree.path("Never-granted")).expect("absent revoke succeeds");

    assert_eq!(valid_grants_at(&tree.store(), &forbidden), vec![kept]);
}

#[test]
fn plugin_folder_missing_folder_lists_unavailable_and_stays_stored() {
    let tree = TempTree::create("missing");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Drive/Plugins");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    fs::rename(tree.path("Drive"), tree.path("Unplugged")).expect("drive goes away");

    let listed = list_at(&tree.store(), &forbidden);
    assert_eq!(listed.len(), 1);
    assert!(matches!(
        listed[0].unavailable,
        Some(PluginFolderRefusal::Missing(_))
    ));
    assert!(valid_grants_at(&tree.store(), &forbidden).is_empty());

    fs::rename(tree.path("Unplugged"), tree.path("Drive")).expect("drive comes back");
    assert_eq!(valid_grants_at(&tree.store(), &forbidden), vec![folder]);
}

#[cfg(unix)]
#[test]
fn plugin_folder_swapped_for_a_symlink_lists_unavailable_with_the_symlink_reason() {
    let tree = TempTree::create("swap");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let outside = tree.dir("Outside");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    fs::rename(&folder, tree.path("Plugins-moved")).expect("folder moved away");
    std::os::unix::fs::symlink(&outside, &folder).expect("symlink planted");

    let listed = list_at(&tree.store(), &forbidden);

    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].path, folder);
    assert!(
        matches!(
            listed[0].unavailable,
            Some(PluginFolderRefusal::SymbolicLink(_))
        ),
        "unexpected status {:?}",
        listed[0]
    );
    assert!(listed[0]
        .unavailable
        .as_ref()
        .is_some_and(|reason| reason.to_string().contains("symbolic link")));
    assert!(valid_grants_at(&tree.store(), &forbidden).is_empty());
}

#[test]
fn plugin_folder_store_that_is_corrupt_oversized_or_another_schema_reads_as_no_grants() {
    let tree = TempTree::create("store-gates");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let document = |schema_version: u32, count: usize| {
        serde_json::to_vec(&PersistedGrants {
            schema_version,
            grants: (0..count)
                .map(|_| PersistedGrant {
                    path: folder.to_string_lossy().into_owned(),
                })
                .collect(),
        })
        .expect("document should serialize")
    };
    let mut oversized = document(GRANT_SCHEMA_VERSION, 1);
    oversized.resize(MAX_GRANT_FILE_BYTES as usize + 1, b' ');

    write(&tree.store(), &document(GRANT_SCHEMA_VERSION, 1));
    assert_eq!(
        valid_grants_at(&tree.store(), &forbidden),
        vec![folder.clone()],
        "the conforming control document must read"
    );

    for (name, bytes) in [
        ("corrupt", b"{ not json".to_vec()),
        ("oversized", oversized),
        ("another schema", document(GRANT_SCHEMA_VERSION + 1, 1)),
        (
            "over the cap",
            document(GRANT_SCHEMA_VERSION, MAX_PLUGIN_FOLDER_GRANTS + 1),
        ),
    ] {
        write(&tree.store(), &bytes);
        assert!(
            list_at(&tree.store(), &forbidden).is_empty(),
            "{name}: store should read as no grants"
        );
    }
}

#[test]
fn plugin_folder_stored_grant_overlapping_storage_now_is_not_authority() {
    let tree = TempTree::create("forged");
    let forbidden = forbidden_in(&tree);
    let storage_child = tree.dir("app-storage/data/plugins");
    write(
        &tree.store(),
        &serde_json::to_vec(&PersistedGrants {
            schema_version: GRANT_SCHEMA_VERSION,
            grants: vec![PersistedGrant {
                path: storage_child.to_string_lossy().into_owned(),
            }],
        })
        .expect("document should serialize"),
    );

    assert!(valid_grants_at(&tree.store(), &forbidden).is_empty());
}

#[test]
fn a_stored_grant_that_resolves_to_another_path_grants_nothing() {
    let tree = TempTree::create("resolves-elsewhere");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins/Vendor");
    // Joined onto the canonical folder's verbatim spelling on Windows, the
    // `..` would be dropped and the grant would name the folder itself.
    let spelled_elsewhere = RuntimeScope::comparable_path(&folder)
        .join("..")
        .join("Vendor");
    save_grants(&tree.store(), std::slice::from_ref(&spelled_elsewhere))
        .expect("store should be written");

    let statuses = list_at(&tree.store(), &forbidden);
    assert!(
        matches!(
            statuses.as_slice(),
            [GrantStatus {
                unavailable: Some(PluginFolderRefusal::ResolvesElsewhere { now, .. }),
                ..
            }] if *now == folder
        ),
        "unexpected statuses {statuses:?}"
    );
    assert!(valid_grants_at(&tree.store(), &forbidden).is_empty());
}

#[test]
fn plugin_code_roots_include_every_stored_grant_available_or_not() {
    let tree = TempTree::create("code-roots");
    let available = tree.dir("Plugins/Available");
    let unplugged = tree.path("Unplugged/Plugins");
    save_grants(&tree.store(), &[available.clone(), unplugged.clone()])
        .expect("store should be written");

    let roots = plugin_code_roots_at(Some(&tree.store()));
    assert!(roots.contains(&available), "{roots:?}");
    assert!(roots.contains(&unplugged), "{roots:?}");
    assert!(!plugin_code_roots_at(None).contains(&available));
}
