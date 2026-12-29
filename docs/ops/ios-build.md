# Building and installing the iPhone app

The app is the Xcode project `ios/Transfer.xcodeproj`. Its one dependency is the Swift package [ui-kit-ios](https://github.com/aloong-planet/ui-kit-ios), which has the colours and the parts the interface shares with other iPhone apps; Xcode fetches it from GitHub at the first build. The project names it by commit: to take a newer one, change `revision` in `project.pbxproj`, run `xcodebuild -resolvePackageDependencies -project ios/Transfer.xcodeproj -scheme Transfer`, and commit `Package.resolved` with it. When the package's `.accent` changes, `accent.colorset` in the asset catalog takes the same values. Behaviour: [ios-client](../specs/ios-client.md).

`xcode-select` may point at the command line tools; then set `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` for the `xcrun` and `xcodebuild` commands below; the `pnpm` scripts use that path unless `DEVELOPER_DIR` is set.

## Install on an iPhone

Connect the iPhone by cable (or have it on the same network and unlocked, once paired), with Developer Mode on. Xcode must be signed in to the team (Settings > Accounts): the app's entitlement needs a profile of its own, which Xcode makes and renews.

```bash
xcrun devicectl list devices
xcodebuild -project ios/Transfer.xcodeproj -scheme Transfer -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath /tmp/transfer-ios -allowProvisioningUpdates build
xcrun devicectl device install app --device <UDID> /tmp/transfer-ios/Build/Products/Release-iphoneos/Transfer.app
```

- Signing is automatic, with the team's development certificate and a development profile for the App ID. Take the app to stop opening when the profile or the certificate in it expires, whichever is first: make a new certificate in Xcode, then build and install again. `security cms -D -i <Transfer.app>/embedded.mobileprovision` shows the profile's date, and `security find-certificate -c "Apple Development" -p | openssl x509 -noout -enddate` the certificate's.
- Without access to the team, set your own `DEVELOPMENT_TEAM` and `PRODUCT_BUNDLE_IDENTIFIER` and an empty `CODE_SIGN_ENTITLEMENTS=` on the `xcodebuild` command line: Apple grants the entitlement to one App ID only.
- Installing over the old version keeps the devices and conversations.
- At the first connection iOS asks for the Local Network permission; without it nothing connects.

## TestFlight

```bash
pnpm dist:ios      # archive, export and check the package; uploads nothing
pnpm upload:ios    # send that archive to App Store Connect
```

Both run on a Mac whose Xcode is signed in to the team (Settings > Accounts). App Store Connect holds the app under the bundle id `com.aloongplanet.transfer.ios`, apart from the Mac App Store version.

- `pnpm dist:ios` refuses uncommitted changes under `ios/`. It leaves the archive and `export/Transfer.ipa` in `release/ios/`, and fails when the package lacks the multicast entitlement or the privacy manifest. `pnpm upload:ios` repeats that check first.
- The build number is the UTC day and time of the build, `20261222.905` for 09:05 on 22 December 2026, so every build is higher than the last. The version is the target's `MARKETING_VERSION`.
- An uploaded build cannot be deleted or replaced. To withdraw one, expire it in TestFlight; to correct it, upload another.
- After the upload App Store Connect processes the build; then it shows in the app's TestFlight tab. Read the mail Apple sends to the account: it names what is wrong with a build that was refused.
- **Internal testers** (up to 100, members of the App Store Connect team) install a processed build without a review. **External testers** (up to 10,000, by mail or a public link) need an internal group to exist first, a beta description, a feedback address and a review contact; the first build of each version waits for Apple's beta review.
- In every tester group, keep "Test iPhone and iPad apps on Apple silicon Macs" (the group's settings) off: running on a Mac is out of scope, and there the app crashes at its first start.
- A build stops opening 90 days after its upload, so upload another before that.

`ios/Transfer/Resources/PrivacyInfo.xcprivacy` states why the app uses each of Apple's [required reason APIs](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api). Code that begins to use another of them (file dates, free disk space, time since boot, active keyboards, user defaults) adds its reason there in the same change; Apple refuses the upload otherwise.

## Tests

```bash
pnpm test:ios            # the app's own tests in a simulator
pnpm test:ios-interop    # the app in a simulator against the desktop's own code
```

CI runs neither. Both use the iPhone 17e simulator; `IOS_DESTINATION` picks another. Run the second after any change to the protocol on either side.

- Setting `TRANSFER_QUIET` keeps a debug build from announcing on the LAN. Without it, an app in the simulator appears on everyone's device list.
- The simulator has no Local Network permission and no limit on multicast, so discovery that works there proves nothing about an iPhone.

## Background transfers

The simulator does not run them; check on an iPhone. Begin a transfer of more than a minute, switch to another app, and see that it completes. A file sent to the phone with a wrong checksum leaves nothing there, and iOS then reports the transfer as failed.

## The multicast entitlement

Apple requires it for announcing on the LAN and granted it to the team on request (<https://developer.apple.com/contact/request/networking-multicast>). `ios/Config/Transfer.entitlements` holds it, and the App ID `com.aloongplanet.transfer.ios` must have the Multicast Networking capability ticked. The wildcard profile cannot carry it.

When signing fails with a profile that "doesn't include the com.apple.developer.networking.multicast entitlement", tick the capability on the App ID and build again.

## The local push entitlement

It is what notifications need while the app is closed ([ADR-0027](../adr/0027-ios-background-transfers-and-notifications.md)).

1. The account holder requests it at <https://developer.apple.com/contact/request/local-push-connectivity>. Development and the App Store can be granted separately.
2. Once granted: register App IDs for the app and for its extension, both with Network Extensions and one App Group, and check on an iPhone whether the extension can listen for connections before building on it.
