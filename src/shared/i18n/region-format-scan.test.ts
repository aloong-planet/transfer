// language::REQ-004: every date and time the app shows is written the way the system's region writes it. The two
// formatters of `region-format.ts` do that; this file holds every other place to them, by scanning the source under
// `src` for a call that writes a date or a time in the platform's default format instead. The platform's default
// looks right on a machine whose language and region match, and wrong only for a user whose two settings differ, so
// nothing else would catch such a call before a user does.
//
// What the scan reports, outside `region-format.ts` and this module's own test (`region-format.test.ts`, which builds a
// formatter with no locale on purpose, to compare with the platform's default):
// - a call of `toLocaleString`, `toLocaleDateString` or `toLocaleTimeString`, whatever its arguments; a number written
//   with `toLocaleString` is reported too, and the scan does not tell the two apart;
// - a construction of `Intl.DateTimeFormat`, with or without `new`, whose first argument is missing, `undefined` or an
//   empty list.
// A type reference to `Intl.DateTimeFormat` and a construction given a locale are not reported. The scan reads the syntax
// tree, so a comment or a string that names one of these APIs does not count.
//
// There is no allowlist beyond the two files above. A place that needs one is added here by file, with its reason.
//
// Gap: a date or a time put together by hand from `getHours`, `getMinutes` and the like is not seen by the scan.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { describe, expect, test } from 'vitest'

const SRC = fileURLToPath(new URL('../../', import.meta.url))
const EXEMPT = new Set(['shared/i18n/region-format.ts', 'shared/i18n/region-format.test.ts'])
const LOCALE_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])

/** Every call in a source that writes a date or a time in the platform's default format, with its line (from 1). */
function defaultFormatCalls(text: string, fileName = 'source.ts'): Array<{ line: number; call: string }> {
  // The file name's extension decides whether the source is parsed as TSX.
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  const found: Array<{ line: number; call: string }> = []
  const report = (node: ts.Node): void => {
    found.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, call: node.getText(file) })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && LOCALE_METHODS.has(node.expression.name.text)) {
      report(node)
    } else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && isDateTimeFormat(node.expression) && !hasLocale(node.arguments?.[0])) {
      report(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function isDateTimeFormat(callee: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'DateTimeFormat' &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'Intl'
  )
}

function hasLocale(first: ts.Expression | undefined): boolean {
  if (first === undefined) return false
  if (ts.isIdentifier(first) && first.text === 'undefined') return false
  if (ts.isArrayLiteralExpression(first) && first.elements.length === 0) return false
  return true
}

/** Every TypeScript source under src, the two exempt files aside, by path relative to src. */
function scannedSources(): Array<{ path: string; text: string }> {
  return (readdirSync(SRC, { recursive: true }) as string[])
    .filter((path) => /\.tsx?$/.test(path) && !EXEMPT.has(path.split('\\').join('/')))
    .map((path) => ({ path: path.split('\\').join('/'), text: readFileSync(join(SRC, path), 'utf8') }))
}

describe('the scan for dates and times written in the default format (language::REQ-004)', () => {
  test.each([
    ['toLocaleString', 'const s = sent.toLocaleString()', 'sent.toLocaleString()'],
    ['toLocaleDateString, even given a locale', "const s = sent.toLocaleDateString('de-DE')", "sent.toLocaleDateString('de-DE')"],
    ['toLocaleTimeString, called optionally', 'const s = sent?.toLocaleTimeString()', 'sent?.toLocaleTimeString()']
  ])('reports a call of %s', (_name, line, call) => {
    expect(defaultFormatCalls(`const a = 1\n${line}\n`)).toEqual([{ line: 2, call }])
  })

  test.each([
    ['with no argument', 'new Intl.DateTimeFormat()'],
    ['given undefined', "new Intl.DateTimeFormat(undefined, { hour: '2-digit' })"],
    ['given an empty list', 'new Intl.DateTimeFormat([])'],
    ['called without new', 'Intl.DateTimeFormat()']
  ])('reports Intl.DateTimeFormat built %s', (_name, call) => {
    expect(defaultFormatCalls(`const a = 1\nconst f = ${call}\n`)).toEqual([{ line: 2, call }])
  })

  test.each([
    ['a type reference', 'let f: Intl.DateTimeFormat | undefined'],
    ['a construction given a locale variable', "const f = new Intl.DateTimeFormat(locale, { hour: '2-digit' })"],
    ['a construction given a locale string', "const f = new Intl.DateTimeFormat('de-DE')"],
    ['a comment naming the APIs', '// sent.toLocaleString() and new Intl.DateTimeFormat() are not used here'],
    ['a string naming them', "const s = 'sent.toLocaleTimeString()'"]
  ])('does not report %s', (_name, line) => {
    expect(defaultFormatCalls(`${line}\n`)).toEqual([])
  })

  test('a .tsx source is read as TSX', () => {
    expect(defaultFormatCalls('const e = <time>{sent.toLocaleTimeString()}</time>\n', 'view.tsx')).toEqual([
      { line: 1, call: 'sent.toLocaleTimeString()' }
    ])
  })

  test('finds nothing under src outside the two exempt files', () => {
    const sources = scannedSources()
    expect(sources.length).toBeGreaterThan(0)
    const found = sources.flatMap(({ path, text }) =>
      defaultFormatCalls(text, path).map(({ line, call }) => `src/${path}:${line}: ${call}`)
    )
    expect(found).toEqual([])
  })
})
