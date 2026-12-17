# ADR-0026: The iPhone app is a native client of the same protocol and reaches computers at saved addresses

- Status: Accepted (2026-12-17)

## Context

The iPhone should exchange texts and files with Transfer on Windows and macOS. The desktop already speaks LocalSend v2 over HTTPS, so a phone that speaks it needs no change on the desktop. Discovery is the obstacle: Apple requires an entitlement, granted on request, for an app to send or receive multicast and broadcast on iOS.

## Options

1. **A native Swift app in `ios/` that speaks the existing protocol, registers directly with the computers it has saved, whose address the user can type, and also uses announcements where iOS allows them** — chosen.
2. Wait for the multicast entitlement and rely on announcements alone — rejected: discovery would rest on behaviour Apple does not promise until Apple agrees, and networks that filter announcements stay unusable.
3. Scan the subnet, as the official LocalSend app does when multicast finds nothing — rejected for ADR-0005's reason.
4. Announce the desktop over Bonjour, which iOS allows without the entitlement — deferred: it needs a desktop release on every computer. Reconsider if Apple refuses the entitlement.
5. Use the official LocalSend app on the phone — rejected: the owner asked for an app of Transfer's own, and interoperation with third-party LocalSend apps is not established.

## Decision

We choose **option 1**. The phone keeps every device it has met and registers with each at regular intervals while it is open; registering also lists the phone on the computer. A saved device is recognised by its certificate's fingerprint, whatever address it is found at. The desktop's code and protocol stay as they are.

## Consequences

- Positive: it works with the desktop versions already installed.
- Positive: registering over unicast works on networks that filter multicast.
- Positive: computers appear by themselves as long as iOS lets the phone's broadcasts out.
- Negative: depends on the phone's subnet broadcasts leaving without the entitlement (measured on iOS 27.2.1, not documented by Apple). An iOS update can end that, and the user then types each computer's address or name once.
- Negative: not yet verified: whether the phone hears the computers' announcements.
- Negative: the protocol now has two implementations, in TypeScript and in Swift.
- Neutral: with the entitlement the saved addresses remain as the fallback.

## Sources

- Spec: [ios-client](../specs/ios-client.md).
- Measured on 2026-12-17 with an iPhone 15 Pro on iOS 27.2.1 and a development-signed app without the entitlement: a listener on the LAN received the phone's subnet broadcasts and none of its multicasts, and computers appeared on the phone without their address being typed.
- Apple, `com.apple.developer.networking.multicast`: "Your app must have this entitlement to send or receive IP multicast or broadcast on iOS."
- LocalSend at commit c9c3e3f: `app/ios/Runner/Runner.entitlements` (the entitlement), `app/lib/provider/network/scan_facade.dart` (the staged scan).
