# iPhone conversation: three motions

## Question

The conversation page has almost no motion: a sent message is suddenly there, a progress bar turns into the file size, and a photo slides up from the bottom. Is it worth adding each of these?

1. A sent message rises from the input field, with a light tap of the phone.
2. A file's progress runs around its icon and ends in a drawn tick.
3. A photo grows out of its bubble and returns there.

Each is decided on its own. With Reduce Motion on in the phone's settings, the app would show the end state without the movement.

## Structure basis

The bubbles, the file card and the photo are those of the conversation page. The left half of each pair stands for the app as it is.

## Demo scaffolding

Not part of the design, do not implement:

- Play: send a message / a file arrives / open a photo. Clicking a picture plays the same pair.

## Open choices

The conversation page keeps the app's present behaviour until the user chooses.

1. Sending a message: as now, or rising (recommended).
2. A file finishing: as now, or ring and tick (recommended).
3. Opening a photo: as now, or growing from its bubble (recommended).
