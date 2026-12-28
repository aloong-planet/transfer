# Building and installing the iPhone app

The app is the Xcode project `ios/Transfer.xcodeproj`. Its one dependency is the Swift package [ui-kit-ios](https://github.com/aloong-planet/ui-kit-ios), which has the colours and the parts the interface shares with other iPhone apps; Xcode fetches it from GitHub at the first build. The project names it by commit: to take a newer one, change `revision` in `project.pbxproj`, run `xcodebuild -resolvePackageDependencies -project ios/Transfer.xcodeproj -scheme Transfer`, and commit `Package.resolved` with it. When the package's `.accent` changes, `accent.colorset` in the asset catalog takes the same values. Behaviour: [ios-client](../specs/ios-client.md).

`xcode-select` may point at the command line tools; then set `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` for the `xcrun` and `xcodebuild` commands below; the `pnpm` scripts use that path unless `DEVELOPER_DIR` is set.

## Install on an iPhone

Connect the iPhone by cable (or have it on the same network and unlocked, once paired), with Developer Mode on.

```bash
xcrun devicectl list devices
xcodebuild -project ios/Transfer.xcodeproj -scheme Transfer -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath /tmp/transfer-ios -allowProvisioningUpdates build
xcrun devicectl device install app --device <UDID> /tmp/transfer-ios/Build/Products/Release-iphoneos/Transfer.app
```

- Signing is automatic, with the team's development certificate and the wildcard development profile. Take the app to stop opening when the profile or the certificate in it expires, whichever is first: make a new certificate in Xcode, then build and install again. `security cms -D -i <Transfer.app>/embedded.mobileprovision` shows the profile's date, and `security find-certificate -c "Apple Development" -p | openssl x509 -noout -enddate` the certificate's. Only an app from the App Store needs no yearly installation.
- Installing over the old version keeps the devices and conversations.
- At the first connection iOS asks for the Local Network permission; without it nothing connects.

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

Apple requires it for announcing on the LAN. The app works without it, and computers currently find the phone even so, but an iOS update can end that (ADR-0026).

1. The account holder requests it at <https://developer.apple.com/contact/request/networking-multicast>.
2. Once granted: register the App ID `com.aloongplanet.transfer.ios` with the Multicast Networking capability. The wildcard profile cannot carry it.
3. Add `ios/Config/Transfer.entitlements` with `com.apple.developer.networking.multicast` set to true, name it in the target's `CODE_SIGN_ENTITLEMENTS`, then build and install. The code needs no change.

## The local push entitlement

It is what notifications need while the app is closed ([ADR-0027](../adr/0027-ios-background-transfers-and-notifications.md)).

1. The account holder requests it at <https://developer.apple.com/contact/request/local-push-connectivity>. Development and the App Store can be granted separately.
2. Once granted: register App IDs for the app and for its extension, both with Network Extensions and one App Group, and check on an iPhone whether the extension can listen for connections before building on it.
