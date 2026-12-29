// A text message is drawn as several text nodes, one after the other in the same element (transfer-chat::REQ-018).
//
// The browser looks for the end of each line in the text node the line is in, and where the text offers no place to break it,
// such as a long key or token, it goes through the whole node for every line: 60,000 letters in one node stopped the window
// for 6 seconds and took 860 MB. In parts of 250 they take 0.1 seconds. The lines break at the same places, and selecting
// and copying see one text.

/** In UTF-16 code units */
const PART = 250

const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** The text in parts, none of which ends within what the reader sees as one character, unless that is longer than a part */
export function textParts(text: string): string[] {
  if (text.length <= PART) return [text]
  const parts: string[] = []
  const segments = characters.segment(text)
  let start = 0
  while (start < text.length) {
    let end = start + PART
    if (end < text.length) {
      const boundary = segments.containing(end)!.index
      if (boundary > start) end = boundary
      // The two halves of one code point stay together all the same
      else if (text.codePointAt(end - 1)! > 0xffff) end--
    }
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}
