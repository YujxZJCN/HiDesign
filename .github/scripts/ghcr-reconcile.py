#!/usr/bin/env python3
"""Fail-closed GHCR release tag resolver, workspace verifier, and reconciler.

Modeled after nexu-io/open-design's stable-docker.py:
- resolve-release: validates v*.*.* tag refs / workflow_dispatch release_version inputs
- verify-workspace: enforces exact version parity across root, workspace packages,
  package-lock.json, and MCP runtime handshakes
- image-state: inspects an immutable :<version> multi-arch image, rejecting revision
  or version identity conflicts and reporting complete vs repair
- latest-action: inspects :latest and compares semantic versions so :latest never
  rolls backward on historical patch releases or manual re-dispatches
- prune-legacy: paginates GitHub Packages REST API to prune legacy branch/commit-SHA
  container versions while preserving semver tags, latest, and untagged arch blobs
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


STABLE_SEMVER_RE = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
ANY_SEMVER_RE = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
    r"(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
    r"(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$"
)
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
LEGACY_TAG_RE = re.compile(r"^(?:main|master|sha-[0-9a-f]{7,40})$")
REQUIRED_PLATFORMS = ("linux/amd64", "linux/arm64")
WORKSPACE_MANIFESTS = (
    "apps/web/package.json",
    "packages/shared/package.json",
    "packages/db/package.json",
    "packages/open-design-kit/package.json",
    "packages/agent-core/package.json",
)


class ReconcileError(ValueError):
    pass


def fail(message: str) -> None:
    raise ReconcileError(message)


def load_json_object(path: Path, label: str) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"{label} is not readable JSON: {exc}")
    if not isinstance(data, dict):
        fail(f"{label} must be a JSON object")
    return data


def parse_stable_version(value: str, label: str) -> tuple[int, int, int]:
    match = STABLE_SEMVER_RE.fullmatch(value)
    if match is None:
        fail(f"{label} must be a stable x.y.z version; got {value!r}")
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def write_outputs(values: dict[str, str], output_path: str) -> None:
    for key, val in values.items():
        if "\n" in val or "\r" in val:
            fail(f"output {key} contains an illegal newline")
    rendered = "".join(f"{key}={val}\n" for key, val in values.items())
    if output_path:
        with Path(output_path).open("a", encoding="utf-8") as handle:
            handle.write(rendered)
    else:
        sys.stdout.write(rendered)


def resolve_release(
    *,
    github_ref: str,
    input_release_version: str,
    repo_owner: str,
    registry: str,
    package_name: str = "hidesign",
) -> dict[str, str]:
    cleaned_input = (input_release_version or "").strip()
    cleaned_ref = (github_ref or "").strip()

    if cleaned_ref.startswith("refs/tags/v"):
        raw_ver = cleaned_ref[len("refs/tags/v") :]
        if cleaned_input:
            normalized_input = cleaned_input[1:] if cleaned_input.startswith("v") else cleaned_input
            if normalized_input != raw_ver:
                fail(
                    f"conflicting tag ref {cleaned_ref!r} and release_version input {cleaned_input!r}"
                )
        target_ref = cleaned_ref
    elif cleaned_input:
        raw_ver = cleaned_input[1:] if cleaned_input.startswith("v") else cleaned_input
        target_ref = f"refs/tags/v{raw_ver}"
    else:
        fail("Release publish requires a v*.*.* tag ref or non-empty release_version input")

    if STABLE_SEMVER_RE.fullmatch(raw_ver):
        is_stable = "true"
    elif ANY_SEMVER_RE.fullmatch(raw_ver):
        is_stable = "false"
    else:
        fail(f"Invalid semantic release version: {raw_ver!r}")

    owner_lc = (repo_owner or "").strip().lower()
    if not owner_lc or "/" in owner_lc or any(ch.isspace() for ch in owner_lc):
        fail(f"Invalid repository owner: {repo_owner!r}")
    reg_clean = (registry or os.environ.get("REGISTRY", "")).strip().rstrip("/")
    if not reg_clean:
        fail("Registry must be non-empty")

    return {
        "version": raw_ver,
        "tag": f"v{raw_ver}",
        "checkout_ref": target_ref,
        "is_stable": is_stable,
        "image": f"{reg_clean}/{owner_lc}/{package_name}",
    }


def verify_workspace(*, repo_root: Path, expected_version: str) -> None:
    if ANY_SEMVER_RE.fullmatch(expected_version) is None:
        fail(f"expected_version must be valid semver; got {expected_version!r}")

    root_pkg = load_json_object(repo_root / "package.json", "package.json")
    if root_pkg.get("name") != "hidesign":
        fail(f"package.json name must be 'hidesign'; found {root_pkg.get('name')!r}")
    if root_pkg.get("version") != expected_version:
        fail(
            f"Version mismatch in package.json: expected {expected_version}, found {root_pkg.get('version')}"
        )

    lock_pkg = load_json_object(repo_root / "package-lock.json", "package-lock.json")
    if lock_pkg.get("name") != "hidesign":
        fail(f"package-lock.json name must be 'hidesign'; found {lock_pkg.get('name')!r}")
    if lock_pkg.get("version") != expected_version:
        fail(
            f"Version mismatch in package-lock.json: expected {expected_version}, found {lock_pkg.get('version')}"
        )
    lock_packages = lock_pkg.get("packages")
    if not isinstance(lock_packages, dict):
        fail("package-lock.json packages must be an object")
    root_lock_entry = lock_packages.get("")
    if not isinstance(root_lock_entry, dict) or root_lock_entry.get("version") != expected_version:
        fail(
            f"Version mismatch in package-lock.json packages['']: expected {expected_version}, "
            f"found {(root_lock_entry or {}).get('version') if isinstance(root_lock_entry, dict) else None}"
        )

    for rel in WORKSPACE_MANIFESTS:
        pkg = load_json_object(repo_root / rel, rel)
        pkg_name = pkg.get("name")
        if not isinstance(pkg_name, str) or not re.fullmatch(r"@hidesign/[a-z0-9-]+", pkg_name):
            fail(f"{rel} must use @hidesign/* scope; found {pkg_name!r}")
        if pkg.get("version") != expected_version:
            fail(
                f"Version mismatch in {rel}: expected {expected_version}, found {pkg.get('version')}"
            )
        lock_key = rel[: -len("/package.json")]
        ws_lock = lock_packages.get(lock_key)
        if not isinstance(ws_lock, dict) or ws_lock.get("version") != expected_version:
            fail(
                f"Version mismatch in package-lock.json packages[{lock_key!r}]: expected {expected_version}, "
                f"found {(ws_lock or {}).get('version') if isinstance(ws_lock, dict) else None}"
            )

    cli_runner_path = repo_root / "packages/agent-core/src/localCliRunner.ts"
    mcp_server_path = repo_root / "packages/agent-core/src/localMcpServer.ts"
    try:
        cli_src = cli_runner_path.read_text(encoding="utf-8")
        mcp_src = mcp_server_path.read_text(encoding="utf-8")
    except OSError as exc:
        fail(f"Unable to read MCP runtime source files: {exc}")

    expected_client_snippet = (
        f"clientInfo: {{ name: 'hidesign', title: 'HiDesign', version: '{expected_version}' }}"
    )
    if expected_client_snippet not in cli_src:
        fail(f"localCliRunner.ts clientInfo.version does not match {expected_version}")

    mcp_re = re.compile(
        r"name:\s*'hidesign-local-mcp',[\s\S]{0,80}?version:\s*'"
        + re.escape(expected_version)
        + r"'"
    )
    if mcp_re.search(mcp_src) is None:
        fail(f"localMcpServer.ts serverInfo.version does not match {expected_version}")

    web_mcp_path = repo_root / "apps/web/app/api/mcp/route.ts"
    if web_mcp_path.is_file():
        try:
            web_mcp_src = web_mcp_path.read_text(encoding="utf-8")
        except OSError as exc:
            fail(f"Unable to read apps/web/app/api/mcp/route.ts: {exc}")
        handoff_versions = re.findall(
            r"name:\s*'hidesign-mcp-handoff',[\s\S]{0,80}?version:\s*'([^']+)'",
            web_mcp_src,
        )
        if len(handoff_versions) < 2 or any(ver != expected_version for ver in handoff_versions):
            fail(
                "apps/web/app/api/mcp/route.ts serverInfo.version does not match "
                f"{expected_version} (found {handoff_versions!r})"
            )

    spec_exporter_path = repo_root / "apps/web/src/lib/productSpecExporter.ts"
    if spec_exporter_path.is_file():
        try:
            spec_src = spec_exporter_path.read_text(encoding="utf-8")
        except OSError as exc:
            fail(f"Unable to read apps/web/src/lib/productSpecExporter.ts: {exc}")
        expected_archive_snippet = f"appVersion: opts?.appVersion || '{expected_version}'"
        if expected_archive_snippet not in spec_src:
            fail(
                f"apps/web/src/lib/productSpecExporter.ts default appVersion does not match {expected_version}"
            )


def extract_image_identity(inspection: dict[str, Any]) -> dict[str, Any]:
    manifest = inspection.get("manifest")
    images = inspection.get("image")
    if not isinstance(manifest, dict) or not isinstance(images, dict):
        fail("docker inspection must contain manifest and image objects")
    digest = manifest.get("digest")
    if not isinstance(digest, str) or DIGEST_RE.fullmatch(digest) is None:
        fail(f"docker inspection manifest.digest must be a sha256 digest; got {digest!r}")

    identities: list[tuple[str, str]] = []
    present: list[str] = []
    for platform in REQUIRED_PLATFORMS:
        img = images.get(platform)
        if img is None:
            continue
        if not isinstance(img, dict):
            fail(f"docker inspection image[{platform!r}] must be an object")
        config = img.get("config")
        labels = config.get("Labels") if isinstance(config, dict) else None
        if not isinstance(labels, dict):
            fail(f"docker image {platform} has no inspectable OCI Labels")
        revision = str(labels.get("org.opencontainers.image.revision") or "").strip()
        version = str(labels.get("org.opencontainers.image.version") or "").strip()
        present.append(platform)
        identities.append((revision, version))

    if not present:
        fail("docker image contains none of the required linux platforms")
    if len(set(identities)) != 1:
        fail(f"docker image platforms disagree on OCI revision/version labels: {identities!r}")
    revision, version = identities[0]
    return {
        "digest": digest,
        "platforms": present,
        "revision": revision,
        "version": version,
    }


def version_image_state(
    inspection: dict[str, Any],
    *,
    expected_version: str,
    expected_revision: str,
    expected_digest: str = "",
    require_complete: bool = False,
) -> dict[str, str]:
    if ANY_SEMVER_RE.fullmatch(expected_version) is None:
        fail(f"expected_version must be valid semver; got {expected_version!r}")
    if SHA_RE.fullmatch(expected_revision) is None:
        fail(f"expected_revision must be a 40-char lowercase commit SHA; got {expected_revision!r}")
    if expected_digest and DIGEST_RE.fullmatch(expected_digest) is None:
        fail(f"expected_digest must be a sha256 digest; got {expected_digest!r}")

    identity = extract_image_identity(inspection)
    if SHA_RE.fullmatch(identity["revision"]) is None:
        fail(f"docker image has invalid OCI revision label: {identity['revision']!r}")
    if ANY_SEMVER_RE.fullmatch(identity["version"]) is None:
        fail(f"docker image has invalid OCI version label: {identity['version']!r}")

    if identity["revision"] != expected_revision or identity["version"] != expected_version:
        fail(
            "existing version tag identity conflict: "
            f"found {identity['version']}@{identity['revision']}, "
            f"expected {expected_version}@{expected_revision}"
        )
    if expected_digest and identity["digest"] != expected_digest:
        fail(
            f"manifest digest mismatch: found {identity['digest']}, expected {expected_digest}"
        )

    missing = [plat for plat in REQUIRED_PLATFORMS if plat not in identity["platforms"]]
    state = "repair" if missing else "complete"
    if require_complete and state != "complete":
        fail(f"published multi-arch image is incomplete; missing platforms: {','.join(missing)}")

    return {
        "state": state,
        "digest": str(identity["digest"]),
        "missing_platforms": ",".join(missing),
        "version": str(identity["version"]),
        "revision": str(identity["revision"]),
    }


def compute_latest_action(
    inspection: dict[str, Any],
    *,
    target_digest: str,
    target_version: str,
    is_stable: str,
) -> dict[str, str]:
    if is_stable.strip().lower() != "true":
        return {
            "action": "skip-prerelease",
            "current_digest": "",
            "current_version": "",
        }
    if DIGEST_RE.fullmatch(target_digest) is None:
        fail(f"target_digest must be a sha256 digest; got {target_digest!r}")
    target_tuple = parse_stable_version(target_version, "target_version")

    identity = extract_image_identity(inspection)
    current_ver_raw = str(identity["version"])
    current_digest = str(identity["digest"])
    all_platforms_present = all(p in identity["platforms"] for p in REQUIRED_PLATFORMS)

    if STABLE_SEMVER_RE.fullmatch(current_ver_raw) is None:
        # Legacy non-semver :latest (e.g., from an older branch/SHA tag) upgrades cleanly
        return {
            "action": "promote",
            "current_digest": current_digest,
            "current_version": current_ver_raw,
        }

    current_tuple = parse_stable_version(current_ver_raw, "current latest image version")
    if current_tuple > target_tuple:
        action = "skip-newer"
    elif current_digest == target_digest and all_platforms_present:
        action = "noop"
    else:
        action = "promote"

    return {
        "action": action,
        "current_digest": current_digest,
        "current_version": current_ver_raw,
    }


def prune_legacy_versions(
    *,
    owner: str,
    package_name: str,
    keep_digest: str,
    api_base: str,
    token: str,
    max_pages: int = 10,
) -> list[str]:
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "hidesign-ghcr-reconciler",
    }
    api_root = api_base.rstrip("/")
    versions: list[dict[str, Any]] = []
    base_versions_api: str | None = None

    for scope in ("users", "orgs"):
        candidate_base = f"{api_root}/{scope}/{owner}/packages/container/{package_name}/versions"
        scope_versions: list[dict[str, Any]] = []
        scope_matched = False
        for page in range(1, max(1, max_pages) + 1):
            url = f"{candidate_base}?per_page=100&page={page}"
            req = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=20) as resp:
                    batch = json.loads(resp.read().decode("utf-8"))
                    if not isinstance(batch, list):
                        batch = []
                    scope_matched = True
                    scope_versions.extend(item for item in batch if isinstance(item, dict))
                    if len(batch) < 100:
                        break
            except urllib.error.HTTPError as err:
                if err.code == 404 and page == 1:
                    break
                print(f"Skipping legacy GHCR tag cleanup ({scope} page {page} HTTP {err.code}): {err.reason}")
                return []
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                print(f"Skipping legacy GHCR tag cleanup ({scope} page {page} network error): {err}")
                return []
        if scope_matched:
            versions = scope_versions
            base_versions_api = candidate_base
            break

    if not base_versions_api:
        print("Pruned 0 legacy branch/SHA package version(s): []")
        return []

    deleted: list[str] = []
    for ver in versions:
        vid = ver.get("id")
        digest = ver.get("name", "")
        tags = ver.get("metadata", {}).get("container", {}).get("tags") or []
        if not vid or not isinstance(tags, list) or not tags or digest == keep_digest:
            continue
        if "latest" in tags:
            continue
        if all(isinstance(t, str) and LEGACY_TAG_RE.fullmatch(t) for t in tags):
            del_req = urllib.request.Request(
                f"{base_versions_api}/{vid}", method="DELETE", headers=headers
            )
            try:
                with urllib.request.urlopen(del_req, timeout=20) as resp:
                    if resp.status in (200, 204):
                        deleted.append(f"{vid}:{','.join(tags)}")
            except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as err:
                print(f"Could not delete legacy package version {vid} ({tags}): {err}")

    print(f"Pruned {len(deleted)} legacy branch/SHA package version(s): {deleted}")
    return deleted


def self_check() -> None:
    resolved = resolve_release(
        github_ref="refs/tags/v0.2.0",
        input_release_version="",
        repo_owner="YujxZJCN",
        registry="ghcr-reg",
    )
    if resolved["version"] != "0.2.0" or resolved["is_stable"] != "true":
        fail("self-check failed on resolve_release")

    sample_digest = f"sha256:{'a' * 64}"
    sample_sha = "b" * 40
    inspection = {
        "manifest": {"digest": sample_digest},
        "image": {
            plat: {
                "config": {
                    "Labels": {
                        "org.opencontainers.image.version": "0.3.0",
                        "org.opencontainers.image.revision": sample_sha,
                    }
                }
            }
            for plat in REQUIRED_PLATFORMS
        },
    }
    state = version_image_state(
        inspection,
        expected_version="0.3.0",
        expected_revision=sample_sha,
        expected_digest=sample_digest,
        require_complete=True,
    )
    if state["state"] != "complete":
        fail("self-check failed on version_image_state")

    rollback_guard = compute_latest_action(
        inspection,
        target_digest=f"sha256:{'c' * 64}",
        target_version="0.2.1",
        is_stable="true",
    )
    if rollback_guard["action"] != "skip-newer":
        fail("self-check failed on latest rollback guard")


def build_parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description="HiDesign GHCR release reconciler")
    sub = root.add_subparsers(dest="command", required=True)

    p_resolve = sub.add_parser("resolve-release")
    p_resolve.add_argument("--github-ref", required=True)
    p_resolve.add_argument("--input-release-version", default="")
    p_resolve.add_argument("--repo-owner", required=True)
    p_resolve.add_argument("--registry", default="")
    p_resolve.add_argument("--package-name", default="hidesign")
    p_resolve.add_argument("--github-output", default="")

    p_ws = sub.add_parser("verify-workspace")
    p_ws.add_argument("--repo-root", default=".")
    p_ws.add_argument("--expected-version", required=True)

    p_img = sub.add_parser("image-state")
    p_img.add_argument("--inspection", required=True)
    p_img.add_argument("--expected-version", required=True)
    p_img.add_argument("--expected-revision", required=True)
    p_img.add_argument("--expected-digest", default="")
    p_img.add_argument("--require-complete", action="store_true")
    p_img.add_argument("--github-output", default="")

    p_latest = sub.add_parser("latest-action")
    p_latest.add_argument("--inspection", required=True)
    p_latest.add_argument("--target-digest", required=True)
    p_latest.add_argument("--target-version", required=True)
    p_latest.add_argument("--is-stable", default="true")
    p_latest.add_argument("--github-output", default="")

    p_prune = sub.add_parser("prune-legacy")
    p_prune.add_argument("--owner", required=True)
    p_prune.add_argument("--package", default="hidesign")
    p_prune.add_argument("--keep-digest", default="")
    p_prune.add_argument("--api-base", default="https://api.github.com")
    p_prune.add_argument("--max-pages", type=int, default=10)

    sub.add_parser("self-check")
    return root


def main() -> int:
    args = build_parser().parse_args()
    try:
        if args.command == "resolve-release":
            res = resolve_release(
                github_ref=args.github_ref,
                input_release_version=args.input_release_version,
                repo_owner=args.repo_owner,
                registry=args.registry,
                package_name=args.package_name,
            )
            write_outputs(res, args.github_output)
        elif args.command == "verify-workspace":
            repo_root = Path(args.repo_root).resolve()
            verify_workspace(repo_root=repo_root, expected_version=args.expected_version)
            print(
                f"Verified package.json, package-lock.json, {len(WORKSPACE_MANIFESTS)} workspaces, "
                f"and MCP runtime versions match {args.expected_version}"
            )
        elif args.command == "image-state":
            res = version_image_state(
                load_json_object(Path(args.inspection), "docker inspection"),
                expected_version=args.expected_version,
                expected_revision=args.expected_revision,
                expected_digest=args.expected_digest,
                require_complete=args.require_complete,
            )
            write_outputs(res, args.github_output)
        elif args.command == "latest-action":
            res = compute_latest_action(
                load_json_object(Path(args.inspection), "latest docker inspection"),
                target_digest=args.target_digest,
                target_version=args.target_version,
                is_stable=args.is_stable,
            )
            write_outputs(res, args.github_output)
        elif args.command == "prune-legacy":
            token = os.environ.get("GITHUB_TOKEN", "").strip()
            if not token:
                fail("GITHUB_TOKEN environment variable is required for prune-legacy")
            prune_legacy_versions(
                owner=args.owner,
                package_name=args.package,
                keep_digest=args.keep_digest,
                api_base=args.api_base,
                token=token,
                max_pages=args.max_pages,
            )
        elif args.command == "self-check":
            self_check()
            print("ghcr-reconcile self-check passed")
        else:  # pragma: no cover
            fail(f"Unsupported command: {args.command}")
    except ReconcileError as exc:
        print(f"ghcr-reconcile: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
