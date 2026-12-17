# Building and installing the iPhone app

The app is the Xcode project `ios/Transfer.xcodeproj`, with no third-party dependencies. Behaviour: [ios-client](../specs/ios-client.md).

`xcode-select` may point at the command line tools; then set `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` for the `xcrun` and `xcodebuild` commands below; the `pnpm` scripts use that path unless `DEVELOPER_DIR` is set.

## Install on an iPhone

Connect the iPhone by cable (or have it on the same network and unlocked, once paired), with Developer Mode on.

```bash
xcrun devicectl list devices
xcodebuild -project ios/Transfer.xcodeproj -scheme Transfer -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath /tmp/transfer-ios -allowProvisioningUpdates build
xcrun devicectl device install app --device <UDID> /tmp/transfer-ios/Build/Products/Release-iphoneos/Transfer.app
```

- Signing is automatic, with the team's development certificate and the wildcard development profile. The app stops opening when that profile expires: build and install again. `security cms -D -i <Transfer.app>/embedded.mobileprovision` shows the date.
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

## The multicast entitlement

Apple requires it for announcing on the LAN. The app works without it, and computers currently find the phone even so, but an iOS update can end that (ADR-0026).

1. The account holder requests it at <https://developer.apple.com/contact/request/networking-multicast>.
2. Once granted: register the App ID `com.aloongplanet.transfer.ios` with the Multicast Networking capability. The wildcard profile cannot carry it.
3. Add `ios/Config/Transfer.entitlements` with `com.apple.developer.networking.multicast` set to true, name it in the target's `CODE_SIGN_ENTITLEMENTS`, then build and install. The code needs no change.
