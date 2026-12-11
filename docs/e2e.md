# Manual end-to-end run

This is a human-run check of the whole flow against a throwaway app and a throwaway public repo. Nothing in it touches a real project. It takes about an hour, most of it the first Linux image build.

You need Windows, Node.js 20+, pnpm, Rust, Docker (running), Git and the GitHub CLI signed in (`gh auth login`).

The signing password is never part of a command in this guide. You type it at the `Signing key password:` prompt. Do not set `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` for this run, so you also see the prompt.

## 1. Set up the throwaway app and repos

Create a Tauri 2 app and call it `trk-demo`:

```sh
pnpm create tauri-app trk-demo
cd trk-demo
pnpm install
git init -b main
```

Create two empty public GitHub repos, `you/trk-demo` (the app) and `you/trk-demo-releases` (the releases), and connect the app:

```sh
gh repo create you/trk-demo --public --source . --remote origin
gh repo create you/trk-demo-releases --public
```

Generate a signing key. When it asks, type a password and remember it:

```sh
pnpm tauri signer generate -w ~/.tauri/trk-demo.key
```

Install the updater plugin if the template does not have it, then in `src-tauri/tauri.conf.json` set:

- `plugins.updater.pubkey` to the content of `~/.tauri/trk-demo.key.pub`.
- `plugins.updater.endpoints` to `["https://github.com/you/trk-demo-releases/releases/latest/download/latest.json"]`.
- `bundle.createUpdaterArtifacts` to `true`.
- `bundle.targets` to `["nsis", "appimage", "deb", "rpm"]`.

Add the output folder to `.gitignore`, commit and push:

```sh
echo "release-out/" >> .gitignore
git add -A
git commit -m "chore: demo app"
git push -u origin main
```

Install the tool:

```sh
pnpm add -D tauri-release-kit
```

If you are testing an unpublished build, use `pnpm add -D <path to the tauri-release-kit folder>` or `pnpm link` instead.

## 2. init

```sh
pnpm exec tauri-release-kit init
```

Expected: it writes `tauri-release.config.json` and says to fill in `publicRepo` and `signing.key`. Open the file and set:

- `publicRepo` to `you/trk-demo-releases`.
- `signing.key` to `~/.tauri/trk-demo.key`.
- `build.linux.packageManager` to `pnpm` (or leave the value `init` detected if it already says `pnpm@...`).

Check that `build.windows` and `build.linux.command` run `tauri build`. Then run `init` again:

```sh
pnpm exec tauri-release-kit init
```

Expected: it refuses and says the config already exists. Commit the config:

```sh
git add tauri-release.config.json package.json pnpm-lock.yaml
git commit -m "chore: release config"
git push
```

## 3. check

```sh
pnpm exec tauri-release-kit check 0.0.1
```

Expected: `All checks passed.` If it lists problems, fix each one (branch, uncommitted files, Docker not running, `gh` not signed in, wrong key path) and run it again. The key rule step prints nothing special for a first release.

Also try one failure on purpose: stop Docker and run `check` again. Expected: a problem saying Docker is not running. Start Docker again.

## 4. release 0.0.1 --dry-run

```sh
pnpm exec tauri-release-kit release 0.0.1 --dry-run
```

Expected: the plan (version files, preflight, builds, manifest, tag, release title) and no password prompt. Confirm nothing changed:

```sh
git status
git log --oneline -3
```

Expected: a clean tree and no `chore: release v0.0.1` commit.

## 5. release 0.0.1

```sh
pnpm exec tauri-release-kit release 0.0.1
```

Expected, in order:

1. The repo and key checks pass.
2. The bump commit `chore: release v0.0.1`.
3. The prompt `Signing key password:`. Type the password (nothing is shown).
4. The Windows build, then the first Linux image build (slow) and the Linux build.
5. `Wrote release-out/v0.0.1/latest.json`.
6. The publish plan and the prompt `Type "publish" to continue:`. Type `publish`.

Then check the result:

```sh
gh release view v0.0.1 -R you/trk-demo-releases
gh release download v0.0.1 -R you/trk-demo-releases -p latest.json -O -
```

Expected: a release marked latest with the Windows installer, the AppImage, the deb, the rpm, their `.sig` files and `latest.json`. The `latest.json` has `windows-x86_64`, `windows-x86_64-nsis`, `linux-x86_64`, `linux-x86_64-appimage`, `linux-x86_64-deb` and `linux-x86_64-rpm`, each with a `signature` and a `url` under `https://github.com/you/trk-demo-releases/releases/download/v0.0.1/`. Search the terminal output and `release-out/` for your password: it must not appear.

## 6. release 0.0.2 without Linux, then add Linux

Change something small in the app, commit and push:

```sh
git commit -am "feat: small change"
git push
```

Release without Linux:

```sh
pnpm exec tauri-release-kit release 0.0.2 --skip-linux
```

Expected: the key rule step finds `v0.0.1` published, reads the pubkey at tag `v0.0.1` and accepts your key. Type the password at the prompt and `publish` at the confirmation. The release `v0.0.2` has only Windows files and a `latest.json` with the two Windows platforms.

Now add Linux to the same release:

```sh
pnpm exec tauri-release-kit build --linux
pnpm exec tauri-release-kit manifest --merge auto
pnpm exec tauri-release-kit publish
```

Expected:

- `build --linux` asks for the password and builds only Linux. The image is reused, so it is faster.
- `manifest --merge auto` writes `release-out/v0.0.2/latest.json` with the Windows and Linux platforms.
- `publish` shows `already done: tag v0.0.2`, then says it will update the existing release with `--clobber`. Type `publish`.

Check:

```sh
gh release view v0.0.2 -R you/trk-demo-releases
gh release download v0.0.2 -R you/trk-demo-releases -p latest.json -O -
```

Expected: Windows and Linux files in one release, and a `latest.json` with all six platforms.

## 7. Optional failure checks

- Wrong key: generate a second key with `pnpm tauri signer generate -w ~/.tauri/other.key`, then run `pnpm exec tauri-release-kit check 0.0.3 --key ~/.tauri/other.key`. Expected: a problem saying the signing key does not match the key of the published `v0.0.2`.
- Tag on another commit: create a tag `v0.0.3` on an older commit, then run `pnpm exec tauri-release-kit check 0.0.3`. Expected: a problem naming the tag and both commits. Delete the tag afterwards with `git tag -d v0.0.3`.

## 8. Clean up

```sh
gh repo delete you/trk-demo-releases --yes
gh repo delete you/trk-demo --yes
docker volume rm trk-trk-demo-target trk-trk-demo-cargo trk-trk-demo-store
```

`gh repo delete` needs the `delete_repo` scope (`gh auth refresh -s delete_repo`). Delete the key files `~/.tauri/trk-demo.key`, `~/.tauri/trk-demo.key.pub` and `~/.tauri/other.key` if you made them.
