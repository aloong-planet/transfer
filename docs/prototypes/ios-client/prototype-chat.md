# iPhone conversation

## Question

Target feature: a conversation where one's own messages stand out and sending a photo takes few taps.

1. Own messages are on the accent colour with white text; received ones are on white. They used to be two near-identical tints.
2. The time stands above a run of messages instead of under each. 已送达 / Delivered stands under the last message that arrived; a failure keeps its reason and 重新发送 / Send again under the message itself.
3. Send is a solid button as soon as there is something to send, and grey before.
4. "+" opens a panel in the keyboard's place: the latest photos, picked by tapping and numbered in the order they will be sent, then all photos and files.
5. The button at the top right opens the files this device has sent.

## Structure basis

The conversation keeps the app's structure. The panel follows the user's choice of a redesign on the pattern of established messaging apps. The tab bar is not shown in a conversation.

## Demo scaffolding

None; the page has no harness. It follows the gallery's language and mode settings.

## Open choices

Three motions (sending a message, a file finishing, opening a photo) are on `candidates-chat.html`. This page shows none of them.
