# tauri-release-kit

Publish signed Tauri 2 releases built on your own machine.

The CLI builds the Windows installers on the host and the Linux packages (AppImage, deb, rpm) in Docker. It signs them with your Tauri updater key, writes the `latest.json` the Tauri updater reads, and creates the GitHub release in a public repository. The private key never leaves your machine, and nothing runs in CI.

It checks for the mistakes that break an updater in the field: a signing key that does not match the key of the version users already have, installers of an older version left in the bundle folder, a half-finished publish.

## Requirements

- Node.js 20 or later.
- Git and the GitHub CLI (`gh`), signed in with `gh auth login`.
- A Tauri 2 app with the updater plugin configured and a Tauri signing key (`tauri signer generate`).
- Windows, to build Windows installers. They cannot be built elsewhere.
- Docker, to build Linux packages. It must be running.
- A public GitHub repository that hosts the releases (it can be the app repo itself or a separate one).

macOS, Android and Authenticode code signing are out of scope.

## Install

```sh
npm i -D tauri-release-kit
```

Run it from the root of the app repo:

```sh
npx tauri-release-kit init
```

`init` writes a starter `tauri-release.config.json`. It never overwrites an existing one. It finds `src-tauri/tauri.conf.json` (or the first `apps/*/src-tauri/tauri.conf.json`), detects the package manager from the lockfile and picks a build command: a `tauri:build` script (or any script that runs `tauri build`) in the root `package.json`, else the same kind of script in the app's own `package.json` (run with `--prefix`, `--dir` or `--cwd`), else `<pm> tauri build` (`npx tauri build` for npm). The Linux build installs dependencies with pnpm or `npm ci` only, so with Yarn or Bun `init` writes no `build.linux` and says so. Fill in `publicRepo` and `signing.key`, then run `check`.

Add the output folder to `.gitignore`:

```
release-out/
```

## Configuration

The file is `tauri-release.config.json` at the app repo root. Unknown keys are errors. Every command prints all configuration problems at once.

| Field | Default | Meaning |
| --- | --- | --- |
| `publicRepo` | none, required | `owner/name` of the public repo that hosts the releases. |
| `signing.key` | none, required | Path to the Tauri signing key. A leading `~` is expanded. The public key must sit next to it as `<key>.pub`. |
| `tauriConf` | `src-tauri/tauri.conf.json` | Path to `tauri.conf.json`, relative to the repo root. |
| `releaseTarget` | `main` | Branch or commit the GitHub release is created against (`--target`). |
| `releaseTitle` | `{productName} v{version}` | Release title. `{productName}` comes from `tauri.conf.json`. |
| `requireBranch` | `main` | Releases are only made from this branch. |
| `requireInSyncWithRemote` | `true` | Require the branch to equal its upstream (after `git fetch`). |
| `versionFiles` | `["package.json"]` | Files that carry the app version. `tauriConf` and the `Cargo.toml` next to it are always included. |
| `preflight` | `[]` | Commands `release` runs before building (tests, lint). Each runs through the shell at the repo root (`sh -c`, or `cmd.exe /d /s /c "<command>"` on Windows, so quotes inside the command reach it as written) and must exit with 0. |
| `build.windows` | not set | Command that builds the signed Windows installers, run on the host at the repo root through the shell, like `preflight`. |
| `build.linux` | not set | Linux build in Docker, see below. |
| `env` | `{}` | Extra environment variables (name and value) for the builds. They are passed to Docker as names only. |
| `bundleDir` | from `cargo metadata` | Folder with the Tauri bundles (`.../release/bundle`). Set it only if `cargo metadata` cannot find it. |

`build.linux` fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `command` | none, required | Build command, run inside the container at the repo root. |
| `packageManager` | `npm` | `pnpm`, `pnpm@9.12.2`, `npm` or `npm@10.8.0`. Anything else (Yarn, Bun) is a config error. |
| `node` | `22` | Node.js major version in the image. |
| `rust` | `stable` | Rust toolchain in the image. |
| `aptPackages` | `[]` | Extra apt packages to bake into the image. |
| `env` | `[]` | Names of host environment variables to pass into the container. Names only, no `NAME=value`. Each must be set when you build. |

`init` writes `build.windows` and `build.linux.command` with the same command. Change them if the Linux build needs something else.

Example for a pnpm monorepo with the app in `apps/my-app`:

```json
{
  "tauriConf": "apps/my-app/src-tauri/tauri.conf.json",
  "publicRepo": "you/my-app-releases",
  "versionFiles": ["package.json", "apps/my-app/package.json"],
  "preflight": ["pnpm test", "pnpm --filter my-app typecheck"],
  "build": {
    "windows": "pnpm --filter my-app tauri build",
    "linux": {
      "command": "pnpm --filter my-app tauri build",
      "packageManager": "pnpm@9.12.2",
      "node": "22",
      "rust": "stable",
      "aptPackages": [],
      "env": []
    }
  },
  "signing": { "key": "~/.tauri/my-app.key" }
}
```

## Commands

```
tauri-release-kit <command> [options]
```

| Command | What it does |
| --- | --- |
| `init` | Write a starter `tauri-release.config.json`. |
| `check [<version>]` | Run every check and change nothing. |
| `bump <version>` | Set the version in every version file, update `Cargo.lock` (`cargo update -p <crate> --offline`, only when it edited `Cargo.toml`), set the two versions of the `package-lock.json` next to each bumped `package.json` when it had the same version as that `package.json` (what `npm install` would write; a stale lockfile is left alone) and commit `chore: release v<version>`. Does nothing if the files already have that version. |
| `build [--windows] [--linux]` | Build and sign the installers into `release-out/v<version>/`. The version comes from `tauri.conf.json`. Without flags it builds every configured platform that can run here (Windows only on Windows). Refuses to start with uncommitted changes in tracked files. Deletes `release-out/v<version>/latest.json`, which no longer matches the new installers. |
| `manifest` | Write `release-out/v<version>/latest.json` from the installers of the platforms listed in `build.json`. Refuses if `build.json` was made from another commit than `HEAD`. |
| `publish` | Tag, push and create (or update) the GitHub release with the installers of the platforms listed in `build.json` and `latest.json`. |
| `release <version>` | `check`, `bump`, preflight, `build`, `manifest` and `publish` in one go. |

Versions are plain `MAJOR.MINOR.PATCH`: no leading `v`, no leading zeros, no `-prerelease` or `+build` suffix (`release`, `check` and `bump` reject them). `build`, `manifest` and `publish` take no version: they read it from `tauri.conf.json`, reject a positional one, and stop if the version in `tauri.conf.json` is not plain `MAJOR.MINOR.PATCH`. Exit code: 0 success, 1 a check or step failed, 2 usage error.

| Option | Applies to | Meaning |
| --- | --- | --- |
| `--dry-run` | `release`, `bump`, `publish` | Show the plan and change nothing. No password is asked. `release --dry-run` still runs the checks, including `git fetch` and `git fetch --tags`; those only update your local remote-tracking refs and tags, never your branch or working tree. On `build` and `manifest` it is a usage error: `build` itself is the rehearsal, it only writes to `release-out/`. On `init` too, since `init` only writes the config file. |
| `--skip-preflight` | `release` | Do not run the `preflight` commands. |
| `--skip-windows` | `release`, `check` | Do not build Windows installers. |
| `--skip-linux` | `release`, `check` | Do not build Linux packages. |
| `--windows`, `--linux` | `build` | Build only these platforms. |
| `--notes-file <md>` | `manifest`, `publish`, `release` | Release notes. They are also the `notes` of `latest.json`. Without it GitHub generates the notes and `notes` is empty. |
| `--key <path>` | `check`, `build`, `release` | Signing key to use instead of `signing.key`. |
| `--previous-ref <ref>` | `check`, `build`, `release` | Commit of the published version, when its tag is not in this repo (see the key rule). |
| `--merge <latest.json\|auto>` | `manifest` | Add the platforms of an existing `latest.json` of the same version. `auto` downloads the one already published for this version. The merged entries must be signed with the key of the build, and when there is no `--notes-file` the merged `notes` are kept. |
| `--base-url <url>` | `manifest` | Download URL base instead of the GitHub release. |
| `--allow-test-build` | `manifest` | Accept the placeholder updater pubkey (`REPLACE_WITH_UPDATER_PUBLIC_KEY`) for a local test. |
| `--yes`, `-y` | `publish`, `release` | Do not ask for confirmation. |
| `--help`, `-h` | | Show the help. |
| `--version`, `-v` | | Show the version of the tool. |

### What `release` does, in order

1. Checks the repo: required branch, no uncommitted changes in tracked files, branch in sync with its remote, Docker running (if Linux is built), `gh` signed in, signing key file and its `.pub` readable, updater pubkey not the placeholder, no tag `v<version>` on another commit, and the files named by `--notes-file` and `--merge <file>` exist. All problems are listed together.
2. Checks the signing key against the published release (the key rule below).
3. With `--dry-run` it prints the plan and stops here.
4. Runs the `preflight` commands. If one fails or changes tracked files, it stops with no version commit made.
5. Sets the version in the version files and commits `chore: release v<version>`.
6. Loads the signing key and asks for its password once, then builds Windows and Linux. If the Windows build changes tracked files it stops before Linux and names them: commit and push them (`tauri build` regenerates `src-tauri/gen/schemas`, for example), then run it again.
7. Writes `latest.json`.
8. Publishes: tag `v<version>`, push of the branch and the tag, GitHub release marked as latest. It shows the plan and asks you to type `publish`, unless you passed `--yes`.

Prereleases are never published. Nothing is published while any check reports a problem.

An uncommitted change is a tracked file whose content differs from the commit. Files that only changed line endings (`git status` lists them on Windows) do not count.

### Output

Everything goes to `release-out/v<version>/`: `windows/` and `linux/` with the installers and their `.sig` files, `latest.json`, and `build.json` (the commit, key id and files of the build). Add `release-out/` to `.gitignore`.

`build.json` decides what is released. `manifest` and `publish` only use the platforms it lists, never whatever else is in the folder. Building one platform of the same version and commit keeps the other in `build.json`; building from another commit replaces the record and deletes the folders of the platforms not rebuilt, so installers of an older commit can never be published. Every build deletes `latest.json`, and `publish` checks that each signature in `latest.json` is the one in the `.sig` next to the installer it points at (`latest.json is stale: run manifest` otherwise).

Only installers whose file name contains the version are used, so older installers in the Tauri bundle folder are ignored. Download URLs replace spaces in file names with dots, the way GitHub stores uploaded assets. The `latest.json` platform entries are:

| File | Updater platforms |
| --- | --- |
| `-setup.exe` | `windows-x86_64`, `windows-x86_64-nsis` |
| `.msi` | `windows-x86_64-msi` |
| `.AppImage` | `linux-x86_64`, `linux-x86_64-appimage` |
| `.deb` | `linux-x86_64-deb` |
| `.rpm` | `linux-x86_64-rpm` |

## The key rule

The updater of an installed app verifies the next update with the public key inside the version it has installed. A release signed with any other key is rejected, and those users are stuck.

So before building, the tool reads the published `latest.json` (`https://github.com/<publicRepo>/releases/latest/download/latest.json`) to get the previous version, runs `git fetch --tags`, and reads the updater `pubkey` from `tauri.conf.json` at tag `v<previous version>`. The key you sign with must be that key. If it is not, the tool stops and says so.

- If the tag of the previous version is not in this repo (you published from another machine and never pushed it), the tool stops and asks for `--previous-ref <ref>`: any commit whose `tauri.conf.json` is the published one. It never falls back to the current config.
- If nothing is published yet (first release), the signing key must match the pubkey in the current `tauri.conf.json`.
- If the published version is the one you are building (adding a platform to it later), its own tag is the reference. That is only wrong after a rotation: the transitional release carries the new pubkey but was signed with the old key, so the tool stops, says `v<version> is already published`, and asks for `--previous-ref` pointing at the tag of the version published before it.

### Rotating the key

1. Put the new public key in `plugins.updater.pubkey` of `tauri.conf.json` and commit it.
2. Release with the old key: `tauri-release-kit release 1.2.0 --key ~/.tauri/old.key`. The tool recognises the rotation, prints a notice, and signs this transitional release with the old key while it carries the new pubkey. Users on the previous version can verify it, and from then on they trust the new key.
3. Release the next version with the new key: `tauri-release-kit release 1.3.0 --key ~/.tauri/new.key` (or point `signing.key` at it).

## Signing key and password

- The key file is read when a build starts. Its content is put in `TAURI_SIGNING_PRIVATE_KEY` in the environment of the build process only.
- The password is read from `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if it is set, otherwise prompted for without echo, once per run.
- Neither the key nor the password is written to a file, logged or put in a command line. The tool's own messages and error messages mask them. The output of your build commands (`build.windows`, `build.linux.command`, preflight) goes straight to the terminal and is not masked, so make sure your build does not print the environment.
- Docker gets them as `-e TAURI_SIGNING_PRIVATE_KEY` and `-e TAURI_SIGNING_PRIVATE_KEY_PASSWORD` with no value, so docker reads them from its own environment and they do not appear in `docker run` arguments. The same goes for `env` and `build.linux.env`.
- Installers signed with another key than the one the build was checked against are rejected before anything is published.

## Linux builds in Docker

The Linux packages are built in an Ubuntu 22.04 image that the tool builds the first time and reuses until the recipe changes (`node`, `rust`, `packageManager`, `aptPackages`). It carries the Tauri 2 system libraries (webkit2gtk 4.1, GTK 3 and so on), Node.js, Rust, and the package manager: pnpm through `corepack`, or the npm version of `packageManager` (without a version, the npm that ships with Node).

- The build runs from `git archive` of the commit being released, so uncommitted files are not in it.
- The archive is the whole repo. Install and the build command both run at the repo root. An app in a subfolder needs a command that works from the root, for example a root pnpm workspace with `pnpm --filter my-app tauri build`.
- Install is `pnpm install --frozen-lockfile` when `packageManager` starts with `pnpm` (through corepack), otherwise `npm ci`. Yarn and Bun are not supported in the Linux build. The install runs with `TAURI_SIGNING_PRIVATE_KEY` and its password removed from the environment, so the install scripts of your dependencies never see them; only `build.linux.command` gets them.
- Which packages are built follows `bundle.targets` in `tauri.conf.json`. If it is an array, only the listed `appimage`, `deb` and `rpm` are built and published; an array with none of them makes the Linux build fail. If it is `"all"` or absent, all three are.
- The Rust target folder, the cargo registry and the pnpm store live in Docker named volumes (`trk-<app>-target`, `-cargo`, `-store`), so later builds are fast.
- Secrets reach the container as `-e NAME` only. Variables from `env` and `build.linux.env` are passed the same way; `build.linux.env` names must be set in your shell.

## Reruns after a failure

Every step can be repeated. A rerun continues where the failure stopped:

- `release <version>` again: version files that already have the version are left alone and the bump commit is not repeated. If the bump commit is the only commit ahead of upstream (the push failed), that is accepted, because publishing pushes it.
- A tag `v<version>` on the same commit is reused. A tag on another commit stops the run and names the fix.
- If the GitHub release already exists, `publish` uploads the files with `--clobber` instead of creating it. If it is a draft (an interrupted `gh release create` can leave one), `publish` uploads the files and then publishes the draft as latest (`gh release edit --draft=false --latest`). The plan says so.
- `build.json` keeps the platforms already built for the same version and commit, so building one platform later does not forget the other.
- `publish` refuses if `HEAD` is not the commit the build was made from, if tracked files have uncommitted changes (the installers would not match the tagged commit), if `HEAD` is detached or on another branch than `requireBranch` (it pushes the branch), or if `latest.json` is stale.

To add a platform to a release that is already published (for example Linux after Windows):

```sh
tauri-release-kit release 1.2.0 --skip-linux
# later, with HEAD still at the release commit, on requireBranch
tauri-release-kit build --linux
tauri-release-kit manifest --merge auto
tauri-release-kit publish
```

`--merge auto` takes the platforms of the published `latest.json` and adds the new ones, so the manifest ends up with both. `HEAD` must still be the commit tagged `v1.2.0`: `publish` refuses a tag on another commit. `--previous-ref` is needed only if 1.2.0 was the transitional release of a key rotation (see the key rule): then build with the old key and point at the tag published before it, for example `tauri-release-kit build --linux --key ~/.tauri/old.key --previous-ref v1.1.0`.

## Try it first

`docs/e2e.md` is a manual run against a throwaway app and a throwaway repo.

## License

MIT
