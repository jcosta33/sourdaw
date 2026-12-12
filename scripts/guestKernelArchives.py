#!/usr/bin/env python3
"""Resolve and verify the generic guest's two archives against Ubuntu APT metadata."""

import argparse
import hashlib
import itertools
import json
import os
import re
import stat
import subprocess
import tempfile
from pathlib import Path


def trusted_archive(records, sources, candidate):
    name = candidate.parent_pkg.name
    version = candidate.ver_str
    arch = candidate.arch
    fingerprints = set()
    for entry in candidate.file_list:
        package_file, _ = entry
        index = sources.find_index(package_file)
        if index is None or not index.is_trusted or package_file.origin != "Ubuntu":
            continue
        records.lookup(entry)
        if (records["Package"], records["Version"], records["Architecture"]) != (name, version, arch):
            raise ValueError(f"Ubuntu archive record does not match {name}:{arch}={version}")
        digest = records["SHA256"]
        size = int(records["Size"])
        if not re.fullmatch(r"[a-f0-9]{64}", digest) or size <= 0:
            raise ValueError(f"{name} has invalid integrity metadata")
        fingerprints.add((size, digest))
    if len(fingerprints) != 1:
        raise ValueError(f"{name} must have one unambiguous trusted Ubuntu archive")
    size, digest = fingerprints.pop()
    return {
        "spec": f"{name}:{arch}={version}",
        "size": size,
        "sha256": digest,
    }


def resolve_archives():
    import apt_pkg

    apt_pkg.init()
    cache = apt_pkg.Cache(None)
    policy = apt_pkg.Policy(cache)
    if not policy.read_pinfile(apt_pkg.config.find_file("Dir::Etc::Preferences")):
        raise ValueError("Could not read the APT preferences")
    if not policy.read_pindir(apt_pkg.config.find_dir("Dir::Etc::PreferencesParts")):
        raise ValueError("Could not read the APT preferences directory")
    arch = apt_pkg.config.find("APT::Architecture")

    def candidate(name):
        version = policy.get_candidate_ver(cache[f"{name}:{arch}"])
        if version is None or version.arch != arch:
            raise ValueError(f"No APT candidate for {name}:{arch}")
        return version

    records = apt_pkg.PackageRecords(cache)
    sources = apt_pkg.SourceList()
    sources.read_main_list()

    virtual_image = candidate("linux-image-virtual")
    trusted_archive(records, sources, virtual_image)
    images = [
        name
        for group in virtual_image.depends_list_str.get("Depends", [])
        for name, _, _ in group
        if re.fullmatch(r"linux-image-[0-9][a-z0-9.+-]*-generic", name)
    ]
    if len(images) != 1:
        raise ValueError("linux-image-virtual must depend on exactly one generic kernel image")
    kernel = images[0].removeprefix("linux-image-")
    image = candidate(images[0])
    modules = candidate(f"linux-modules-{kernel}")
    if image.ver_str != modules.ver_str:
        raise ValueError(f"Image and modules report different APT versions for {kernel}")
    archives = [trusted_archive(records, sources, package) for package in (image, modules)]
    return kernel, archives


def verified_archives(directory, archives):
    try:
        if not stat.S_ISDIR(directory.lstat().st_mode):
            return False
        files = list(itertools.islice(directory.iterdir(), len(archives) + 1))
        if len(files) != len(archives):
            return False
        expected = {(archive["size"], archive["sha256"]) for archive in archives}
        actual = set()
        for path in files:
            info = path.lstat()
            if path.suffix != ".deb" or not stat.S_ISREG(info.st_mode):
                return False
            if not any(info.st_size == size for size, _ in expected):
                return False
            with path.open("rb") as stream:
                hasher = hashlib.sha256()
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    hasher.update(chunk)
            actual.add((info.st_size, hasher.hexdigest()))
        return actual == expected
    except OSError:
        return False


def acquire(archives, cache_path, seed, cache_hit):
    if cache_hit and verified_archives(cache_path, archives):
        print("Using the verified guest-kernel archive cache")
        return cache_path

    print("No verified guest-kernel archive cache, downloading the APT candidates", flush=True)
    if seed:
        directory = cache_path
        directory.mkdir()
    else:
        directory = Path(tempfile.mkdtemp(prefix="guest-kernel-download-", dir=cache_path.parent))
        directory.chmod(0o755)
    subprocess.run([
        "sudo", "env", f"PATH={os.environ['PATH']}", "bash", "scripts/aptWithoutMicrosoftFeed.sh",
        "--deadline", "8m", "--", "env", f"--chdir={directory}", "apt-get", "download",
        *(archive["spec"] for archive in archives),
    ], check=True)
    if not verified_archives(directory, archives):
        raise ValueError("The downloaded guest-kernel archives failed Ubuntu APT integrity verification")
    return directory


def outputs(**values):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for key, value in values.items():
            print(f"{key}={value}", file=output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("resolve", "acquire"))
    parser.add_argument("--seed", action="store_true")
    parser.add_argument("--cache-hit", action="store_true")
    args = parser.parse_args()

    runner_temp = Path(os.environ["RUNNER_TEMP"])
    cache_path = runner_temp / "guest-kernel-archives"
    manifest = runner_temp / "guest-kernel-archives.json"
    if args.operation == "resolve":
        kernel, archives = resolve_archives()
        print("Selected trusted Ubuntu archives: " + ", ".join(archive["spec"] for archive in archives))
        metadata = json.dumps(archives, sort_keys=True)
        manifest.write_text(metadata, encoding="utf-8")
        key = hashlib.sha256(metadata.encode()).hexdigest()
        outputs(kernel=kernel, key=f"guest-kernel-debs-v1-{key}")
        return
    directory = acquire(json.loads(manifest.read_text(encoding="utf-8")), cache_path, args.seed, args.cache_hit)
    outputs(directory=directory)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from error
    except (KeyError, OSError, ValueError) as error:
        raise SystemExit(f"guest-kernel archives: {error}") from error
