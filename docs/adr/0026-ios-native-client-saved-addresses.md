# ADR-0026: The iPhone app is a native client of the same protocol and reaches computers at saved addresses

- Status: Accepted (2026-12-30)

## Context

The iPhone should exchange texts and files with Transfer on Windows and macOS. The desktop already speaks LocalSend v2 over HTTPS, so a phone that speaks it needs no change on the desktop. Discovery is the obstacle: Apple requires an entitlement, granted on request, for an app to send or receive multicast and broadcast on iOS.

## Options

1. **A native Swift app in `ios/` that speaks the existing protocol, registers directly with the computers it has saved, whose address the user can type, and also uses announcements where iOS allows them** — chosen.
2. Wait for the multicast entitlement and rely on announcements alone — rejected: discovery would rest on behaviour Apple does not promise until Apple agrees, and networks that filter announcements stay unusable.
3. Scan the subnet, as the official LocalSend app does when multicast finds nothing — rejected for ADR-0005's reason.
4. Announce the desktop over Bonjour, which iOS allows without the entitlement — deferred: it needs a desktop release on every computer. Reconsider if Apple withdraws the entitlement.
5. Use the official LocalSend app on the phone — rejected: the owner asked for an app of Transfer's own, and interoperation with third-party LocalSend apps is not established.
6. Keep every device the phone has met — rejected: any device on the network can put itself, and made-up ones, in the list, which would grow without end and be called every few seconds.

## Decision

We choose **option 1**. The phone keeps the devices it meets, 500 at most unless the user adds more by address, and registers with each at regular intervals while it is open; registering also lists the phone on the computer. When the list is full, a new device takes the place of one the user has never used; one the user added or whose conversation they opened stays until they remove it. A saved device is recognised by its certificate's fingerprint, whatever address it is found at. The desktop's code and protocol stay as they are.

## Consequences

- Positive: it works with the desktop versions already installed.
- Positive: registering over unicast works on networks that filter multicast.
- Positive: computers appear by themselves on networks that carry the announcements.
- Negative: announcements depend on an entitlement that Apple grants to one App ID. Where they fail, the user types each computer's address or name once.
- Negative: not yet verified: that with the entitlement the phone's multicasts go out and it hears the computers' announcements.
- Negative: the protocol now has two implementations, in TypeScript and in Swift.
- Negative: once every device of a full list is one the user has used, a new computer is not listed by itself and what it sends is refused, until the user types its address.
- Neutral: the saved addresses remain as the fallback.

## Sources

- Spec: [ios-client](../specs/ios-client.md).
- Measured on 2026-12-17 with an iPhone 15 Pro on iOS 27.2.1 and a development-signed app without the entitlement: a listener on the LAN received the phone's subnet broadcasts and none of its multicasts, and computers appeared on the phone without their address being typed.
- Apple, `com.apple.developer.networking.multicast`: "Your app must have this entitlement to send or receive IP multicast or broadcast on iOS."
- LocalSend at commit c9c3e3f: `app/ios/Runner/Runner.entitlements` (the entitlement), `app/lib/provider/network/scan_facade.dart` (the staged scan).
