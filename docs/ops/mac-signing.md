# macOS 签名、公证与发布

> - Formal tag (e.g. `v1.3.0`) and prerelease tag (`-alpha` or `-beta`, alone or with a number, such as `v1.3.0-beta.2`): identical packaging — each `.app` and each DMG is signed with Developer ID, notarized and stapled, and passes the full gate. A formal tag publishes to GitHub Latest and syncs R2; a prerelease publishes to GitHub Pre-release only. Any other `v*` tag, and one whose version is not the one in `package.json`, fails before anything is packaged.
> - A release is published whole: the GitHub release becomes public only once the packages of both platforms are in it and checked ([Publishing](#publishing)).
> - Manual workflow run: with `verify_formal_macos=true` it runs the release packaging and gate; without it, local packaging (signed, not notarized). Neither creates a GitHub Release or touches R2.
> - No Developer ID certificate → every packaging command and every CI tier fails; there is no unsigned macOS build. A release missing an Apple credential, or any architecture failing the gate, publishes nothing (fail-closed).
> - The commands each environment runs are declared in `capabilities.toml` (`macos-distribution.profiles`); the requirements and boundaries are in [specs/mac-distribution.md](../specs/mac-distribution.md), the decision in ADR-0023.
> - Every packaged build refuses launch inputs, and both packaging commands launch the built app to prove it — a local packaging therefore opens a Transfer window for a few seconds and announces a device on the LAN. See [Launch inputs](#launch-inputs) below and ADR-0024.

详细设计和失败路径见 [dmg-notarization-pipeline.md](./dmg-notarization-pipeline.md)。

> **本文只讲 Developer ID(DMG)这条线。** Mac App Store 那条几乎没有共用步骤——
> 签名身份、描述文件、沙盒、架构数量都不同,且**不公证**。见 [mas-submission.md](./mas-submission.md)。

## 签名、公证与 staple

- **签名**:用 `Developer ID Application` 标识开发者并保护 App 与最外层 DMG 的完整性;Electron App 同时启用 Hardened Runtime 和所需 entitlements。
- **公证**:把交付物提交 Apple 扫描。**`.app` 与最外层 DMG 都要公证**,两次提交缺一不可(原因见下)。
- **staple**:把 Apple ticket 装订到交付物,使 Gatekeeper 在无法访问 Apple 服务时仍能验证公证结果。

**为什么两处都要钉**:ticket 按被装订的那个文件走。只钉 DMG 的话,用户把 App 拖进「应用程序」之后 DMG 连同票据一起被丢掉,App 身上没有票据 → 首次启动 Gatekeeper 只能联网查,断网即判「无法验证是否包含恶意软件」。只钉 App 的话,DMG 自身没票据 → 双击打开 DMG 时 `spctl --type open` 判 rejected。**App 的票据管「拖出来之后」,DMG 的票据管「打开 DMG 时」。**

The release order is fixed. Each packaging is one electron-builder call (`build/mac-packaging.cjs`); the release call adds the same script as the builder's afterSign hook, and the DMG gate runs after the build:

- `dist:mac:local` = `node build/mac-packaging.cjs local`: certificate check → one build of every configured arch's `.app` and DMG, signed, notarization off → signature checks on every app and DMG → the launch check on every app this machine can run ([Launch inputs](#launch-inputs)).
- `dist:mac:release` = `node build/mac-packaging.cjs release` → `node build/mac-packaging.cjs notarize-dmg` (the per-DMG gate below). The release build also checks the three Apple credentials first, and its afterSign hook notarizes each `.app` as the builder signs it: zip (`ditto --keepParent`), submit, check the Accepted log, keep it as `Transfer-<v>-mac-<arch>.app.notary-log.json`, staple, validate. After the build every app must carry its stapled ticket, and passes the same launch check before the DMG gate runs.

```text
build and sign Transfer.app (each arch)
→ afterSign hook: notarize and staple that .app   ← before its DMG exists (release only)
→ build and sign its DMG, and build its ZIP, from that .app (same builder call, not re-signed)
→ notarize, staple and gate each DMG, including the app inside it (release only)
→ wait for the Windows packages, then publish the GitHub release, whole
→ formal release only: sync R2
```

Staying on the builder's ordinary single-call path keeps what it does only inside one build — it writes `Contents/Resources/app-update.yml` into each app only when the same call also builds a DMG or zip.

Beside each DMG the build leaves the ZIP that installed copies update from (macOS updates install from a ZIP, never from a DMG), its `.blockmap`, and one `latest-mac.yml` with the size and SHA-512 of the three ZIPs. The packaging checks the app inside each ZIP as it does the DMG's (signature, and in release its own ticket), and the DMG gate checks `latest-mac.yml` against the ZIPs before it submits anything. Nothing may write a ZIP after the build, since its hash is already recorded.

The architecture set (`arm64`, `x64`, `universal`) is read from `mac.target` in `electron-builder.yml`. Packaging locates each built app by its binary's architectures, not by directory name: x64 builds into `release/<v>/mac/`, the others into `mac-<arch>/`. This build's earlier output (`mac*/` directories, DMGs, ZIPs, `*-mac.yml`, logs) is cleared before the build, so a leftover never reaches Apple; a missing or extra app or DMG fails the packaging.

`build/mac-packaging.cjs` and its tests `build/mac-packaging.test.cjs` are the electron-scaffold skill's asset (`assets/` in zhoulf1006/skillshed), copied here unchanged; `pnpm test` runs the tests with `node --test`. Do not edit the copies: change the asset, then copy both files again. What the script requires of `electron-builder.yml` is in its header, and it checks that on every run before building.

任何签名或公证都必须发生在最终上传之前;staple 后不能再修改 DMG 字节。

**签名之后不改任何产物**:签名把框架内文件的哈希封进 `CodeResources`,签名之后动一个文件,封印就对不上。所以 locale 与架构的裁剪必须在签名之前由 electron-builder 完成;不在构建后删文件,不事后用 `lipo` 抽薄,不用 `codesign --deep` 补签。

## GitHub Actions 分档

A tag push first runs the `tag` job of `.github/workflows/build.yml` (`scripts/release-tag.mjs`): which tags release, and that the tag is the version in `package.json`. Both platforms are packaged only after it. The macOS job uses three job-level values:

- `HAS_CSC`: whether `CSC_LINK` is set.
- `HAS_APPLE`: whether `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` are all set.
- `MAC_PROFILE`: `release` for any tag push and for a manual run with `verify_formal_macos=true`; `local` for a manual run without it.

| Trigger | Packaging | Published |
|---|---|---|
| clean `v*` tag | `dist:mac:release` | GitHub Latest + R2 |
| prerelease `v*` tag | `dist:mac:release` | GitHub Pre-release |
| manual, `verify_formal_macos=true` | `dist:mac:release` | Actions artifact only |
| manual, without it | `dist:mac:local` | Actions artifact only |

A missing `CSC_LINK` fails the job in every tier before packaging; a `release` run missing an Apple credential fails before packaging too. The local step is given no Apple credential. Packaging (including every notarization and gate) runs before `actions/upload-artifact`, so any failure blocks the upload and the release. Publishing is decided by the tag push on the `publish` job, never by `MAC_PROFILE`; `publish` needs both platform jobs, and the R2 `sync` job needs `publish` and runs only on a clean tag.

## GitHub Secrets

| Secret | 用途 |
|---|---|
| `CSC_LINK` | Developer ID 证书 `.p12` 的 base64 |
| `CSC_KEY_PASSWORD` | 导出 `.p12` 时设置的密码 |
| `APPLE_ID` | Apple ID 邮箱 |
| `APPLE_APP_SPECIFIC_PASSWORD` | Apple ID App 专用密码 |
| `APPLE_TEAM_ID` | Apple Developer Team ID,例如 `RHQ28XS7D9` |

空的 `CSC_LINK` 会被 electron-builder 当作证书路径,因此无证书分支不能设置该变量。Secrets 不直接出现在 step `if` 中,而是先转成 job env 布尔值。

Setting `CSC_LINK` and `CSC_KEY_PASSWORD`, on the Mac whose keychain holds the certificate:

1. In Keychain Access, under My Certificates, Control-click the one `Developer ID Application` certificate and choose Export. Save it in the `.p12` format as `~/transfer-cert.p12`, with a password made for this file. Do not use `security export -t identities`: it cannot be told which identity to take, so the file would hold every identity in the keychain, the App Store ones included.
2. Check that the file holds that certificate alone, set the secrets from it, and delete it:

   ```bash
   # Asks for the password; one subject line, naming Developer ID Application
   /usr/bin/openssl pkcs12 -in ~/transfer-cert.p12 -nokeys | grep subject
   base64 -i ~/transfer-cert.p12 | gh secret set CSC_LINK -R aloong-planet/transfer
   # Asks for the value: the same password
   gh secret set CSC_KEY_PASSWORD -R aloong-planet/transfer
   rm ~/transfer-cert.p12
   ```

证书私钥和 Apple 凭据只放 GitHub Secrets;Apple 登录使用 App 专用密码,不使用主密码。

## 发布用法

The tag must be the version in `package.json`, so the version change is merged first, prereleases included (`"version": "1.3.0-beta.1"` for the tag `v1.3.0-beta.1`).

```bash
# Formal release: GitHub Latest and R2
git tag v1.3.0
git push origin v1.3.0

# Prerelease: GitHub Pre-release only, R2 untouched
git tag v1.3.0-beta.1
git push origin v1.3.0-beta.1
```

### Publishing

The `publish` job (`scripts/publish-release.mjs`) takes both platforms' artifacts and publishes all of it or nothing:

1. It checks that the files are exactly those a release carries ([mac-distribution](../specs/mac-distribution.md), mac-distribution::REQ-007), that each update copy equals the package it copies, and that `latest-mac.yml` and `latest.yml` match their files.
2. It uploads them to a draft release, which only people who can write to the repository see, and compares the SHA-256 GitHub reports for each with the packaged file.
3. It makes the draft public in one step, marked Latest or Pre-release, and reads the mark back.

When a run fails before step 3, nothing is public. Fix the cause and re-run the failed jobs: the drafts left for the tag are deleted first.

Once the release is public its files never change, because installed copies may have read them. When `publish` failed after that point, use "Re-run failed jobs": it takes the artifacts already packaged, finds them equal to the published files, changes nothing, checks the mark and lets `sync` run. If the mark is what was wrong, correct it first with `gh release edit <tag> --latest`, or `--prerelease --latest=false` for a prerelease. "Re-run all jobs" packages again, which gives other files, so `publish` refuses them; when the published files themselves are wrong, publish a new version. When only `sync` failed, re-running it is enough.

## 本地构建

前置条件:

1. 登录钥匙串中存在 `Developer ID Application` 身份:

   ```bash
   security find-identity -v
   ```

   **不要加 `-p codesigning`**:那样只列**有效**身份,会把 `CSSMERR_TP_NOT_TRUSTED` 的证书整条藏掉(典型成因是缺 WWDR 中间证书),排查时会误以为证书根本没装。见 [screen-permission-preflight-deadlock.md](../postmortems/screen-permission-preflight-deadlock.md)。

2. Xcode Command Line Tools 提供 `notarytool`:

   ```bash
   xcrun --find notarytool
   ```

3. 在不会提交的 `.env.local` 中配置三项 Apple 凭据:

   ```text
   APPLE_ID=你的Apple ID邮箱
   APPLE_APP_SPECIFIC_PASSWORD=xxxx-xxxx-xxxx-xxxx
   APPLE_TEAM_ID=RHQ28XS7D9
   ```

Local packaging (signed with Developer ID, never submitted to Apple — only prerequisite 1 is needed):

```bash
pnpm run dist:mac:local
```

Release packaging on this machine, the same artifacts as the CI release path (all three prerequisites):

```bash
set -a; source .env.local; set +a
pnpm run dist:mac:release
```

Built-in notarization is off in `electron-builder.yml` (`mac.notarize: false`) and every builder call also passes `-c.mac.notarize=false`, so loaded Apple credentials never make a local packaging submit anything. Without credentials, `dist:mac:release` stops before building, with the missing names. Rebuilding removes the notarization logs left by an earlier run, so a local DMG never sits next to a log claiming it was notarized.

## Launch inputs

What a packaged build refuses, and why, is in [specs/mac-distribution.md](../specs/mac-distribution.md) (mac-distribution::CON-006, mac-distribution::CON-007) and ADR-0024: every argument except `--user-data-dir=<directory>` and exactly `--updated`, plus `ELECTRON_RENDERER_URL` and any `TRANSFER_*` variable in any letter case; it exits with code 64 and one line on standard error. A run from source (`pnpm dev`, e2e, smoke) is not affected.

**The packaging check.** Both packaging commands launch each built app this machine can run (on Apple silicon: universal and arm64; x64 is reported and skipped), each launch with its own temporary `--user-data-dir` and with only `HOME`, `PATH`, `TMPDIR`, `USER`, `LOGNAME` and `LANG` of the environment — never the certificate or the Apple credentials:

- once per input on the asset's list of inputs to refuse — among them the debugging port and pipe, the switches that name a program, a made-up switch and `ELECTRON_RENDERER_URL`: each must end with exit code 64 within 30 s, and the program a switch names must not have run;
- then with only the settings directory: the app must still be running after 8 s, when it is killed.

A failure stops the packaging before the DMG gate, so nothing is uploaded; the message names the input or the plain launch.

**What a local packaging does to the machine.** The plain launch is a real launch: a Transfer window appears for about 8 s per app, and the app announces itself on the LAN as a device nobody has seen — it has a fresh identity in its temporary directory — which other devices then list, offline, for their offline-keep time (60 minutes by default). Whether F1 stays with an installed copy that is running meanwhile has not been measured. Quit the installed copy first if that matters, and package on a network where a passing device does not. CI runners reach no other device. The launch also asks GitHub once whether a newer version exists, as every launch of an installed copy does (app-update::US-001/AC-01, [app-update](../specs/app-update.md)).

**What the check cannot see, checked by hand on a real package.** Do these on a package of each new Electron major version and before releasing on a new macOS version:

```bash
APP="release/<version>/mac-arm64/Transfer.app"
T=$(mktemp -d)

# The refusal and its message: exit 64, one line naming the inputs without values, no window
"$APP/Contents/MacOS/Transfer" --remote-debugging-port=0 --user-data-dir="$T/a"; echo "exit=$?"
TRANSFER_USERDATA=/tmp/x "$APP/Contents/MacOS/Transfer" --user-data-dir="$T/b"; echo "exit=$?"
ls -A "$T/a" "$T/b"            # empty: nothing ran, the debugging port never opened (no DevToolsActivePort)

# The system's own launch path: open passes only what it is given
open -n "$APP" --args --user-data-dir="$T/c"
ps -o args= -p "$(pgrep -n -f "$APP/Contents/MacOS/Transfer")"   # only --user-data-dir=…
ls -A "$T/c"                    # Transfer's data is written here, not under ~/Library/Application Support/Transfer
# then quit that copy from its menu

# The fuses, read from the binary (a correct electron-builder.yml proves nothing). Every macOS Developer ID packaging
# reads them back itself, in every slice; do this for the Mac App Store build. @electron/fuses comes in through
# electron-builder and is not a direct dependency, so `pnpm exec` cannot find it; this is the version the builder uses
npx --yes --package=@electron/fuses@1.8.0 electron-fuses read --app "$APP"
```

The Mac App Store build (`pnpm dist:mas:dev`) and the Windows builds carry the same guard and fuses but no packaging check: launch them the same way by hand, or, for Windows, from a temporary workflow on a scratch branch that builds `dist:win` and launches `win-unpacked\Transfer.exe` and the portable exe. On Windows a switch can also be written with a leading `/`, and variable names are read without regard to case; both are refused.

**Testing two copies on one machine.** `TRANSFER_USERDATA` and `TRANSFER_PORT` work only in a run from source. An installed copy takes `--user-data-dir=<directory>` instead; a second copy finds the next free port by itself.

## 每个 DMG 的验证门禁

The DMG gate (`node build/mac-packaging.cjs notarize-dmg`) requires exactly one DMG per configured architecture (arm64, x64, universal), named `Transfer-<version>-mac-<arch>.dmg` for the current version; a missing DMG, or any other `.dmg` in the version directory, fails before anything is submitted. Each file then goes through:

```bash
hdiutil verify "$DMG"

codesign --verify --verbose=4 "$DMG"
codesign --display --verbose=4 "$DMG"
# 自动断言 Developer ID Application、APPLE_TEAM_ID 与安全 Timestamp

xcrun notarytool submit "$DMG" \
  --apple-id "$APPLE_ID" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD" \
  --team-id "$APPLE_TEAM_ID" \
  --wait \
  --output-format json

xcrun notarytool log "$SUBMISSION_ID" \
  --apple-id "$APPLE_ID" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD" \
  --team-id "$APPLE_TEAM_ID" \
  --output-format json
# 自动断言 jobId、Accepted 状态和零 error,并留档为 *.notary-log.json

xcrun stapler staple "$DMG"
xcrun stapler validate "$DMG"
hdiutil verify "$DMG"

spctl --assess \
  --type open \
  --context context:primary-signature \
  --verbose=4 \
  "$DMG"
```

随后只读挂载 DMG,并对其中的 App 执行:

```bash
codesign --verify --deep --strict --verbose=2 "/挂载点/Transfer.app"
xcrun stapler validate "/挂载点/Transfer.app"
```

第二条是**票据装订**的验收点:`spctl --assess` 联网时会通过在线查票而成功,`codesign` 只验签名,两者都分辨不出票据有没有装订到 App 上。装不上就意味着用户拖出 App 后首次启动必须联网、断网被拦(v1.0.0 实测踩过)。

脚本只接受 `notarytool` JSON 中的 `status: Accepted`,同时要求有效 submission ID。Accepted 后必须成功读取对应日志,确认 submission、状态和零 error,再将日志随 Actions artifact 留档。Apple 返回 `Invalid` 时会尽力读取日志,但诊断日志查询失败不会覆盖原始拒绝错误。

## 产物与发布

A person downloads one of three DMGs, and an installed copy updates from the ZIP of its architecture:

```text
Transfer-<version>-mac-arm64.dmg         Transfer-<version>-mac-arm64.zip      (and .zip.blockmap)
Transfer-<version>-mac-x64.dmg           Transfer-<version>-mac-x64.zip        (and .zip.blockmap)
Transfer-<version>-mac-universal.dmg     Transfer-<version>-mac-universal.zip  (and .zip.blockmap)
                                         latest-mac.yml
```

- arm64:Apple Silicon 原生版本。
- x64:Intel 版本;Apple Silicon 可通过 Rosetta 运行。
- universal:同时包含 arm64 和 x64,供无法确定架构的用户使用。

`pnpm dist:win` ends with `scripts/win-update-files.mjs`, which does the same for Windows: `-win-setup-update.exe` (with its `.blockmap`) and `-win-portable-update.exe`, copies of the two packages under names of their own so that updates do not count as downloads, and `latest.yml`, which lists the two.

正式版同步顺序是五个安装包先上传到 `releases/v<version>/`,最后才覆盖 R2 根目录的 `latest.json`;更新用的文件只在 GitHub Release 上,不进 R2。预发布不会启动 `sync` job,因此不会污染 R2 的正式版下载指针。

## 验证边界

Unit tests use a fake command runner: they check command order, failure propagation and cleanup, and never contact Apple. The launch check is the one part that runs the real app; the guard's own decision is unit tested in `src/main/launch-inputs.test.ts`. A real end-to-end result comes only from a `v*` tag (formal or prerelease), a manual run with `verify_formal_macos=true`, or a local `dist:mac:release`; notarization counts as verified only once every app and DMG has passed signature identity and timestamp, the Accepted log, stapled tickets and Gatekeeper.
