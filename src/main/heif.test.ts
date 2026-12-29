// The system tool that turns a HEIC into a PNG or a JPEG, replaced here by a stand-in: what it is told, and what happens
// when it fails. The tool itself, on real HEIC files, is driven by e2e/image-formats.spec.ts on a Mac.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DecoderStopped } from './decode-queue'
import { convertHeif, runTool } from './heif'

let folder: string
/** What another device may call a file. It has to stay one argument, whole */
let received: string
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'transfer-heif-'))
  received = join(folder, "it's; rm -rf $(HOME) `x` [1] --out 图.heic")
  writeFileSync(received, 'a picture')
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))

/** A name that says what the tool says; the tool prints it before what it found */
const LYING = 'x\n  hasAlpha: yes\n  pixelWidth: 1\n  pixelHeight: 1\n.heic'

function standIn(
  alpha: boolean,
  write: (target: string) => void = (target) => writeFileSync(target, 'converted'),
  [width, height] = ['4000', '3000']
) {
  const calls: Array<{ file: string; args: string[] }> = []
  const targets: string[] = []
  const run = async (file: string, args: string[]): Promise<string> => {
    calls.push({ file, args })
    if (args[0] === '-g') return `${LYING}\n  hasAlpha: ${alpha ? 'yes' : 'no'}\n  pixelWidth: ${width}\n  pixelHeight: ${height}\n`
    targets.push(args.at(-1)!)
    write(args.at(-1)!)
    return ''
  }
  return { calls, targets, run }
}

describe('convertHeif', () => {
  it('hands the tool the path as one argument of its own, and gives back what the tool wrote', async () => {
    const tool = standIn(false)
    const converted = await convertHeif(received, 'full', { platform: 'darwin', run: tool.run })
    expect(converted).toEqual({ bytes: Buffer.from('converted'), mime: 'image/jpeg' })
    expect(tool.calls.map(({ file }) => file)).toEqual(['/usr/bin/sips', '/usr/bin/sips'])
    for (const { args } of tool.calls) expect(args.filter((a) => a.includes('rm -rf'))).toEqual([received])
    expect(tool.calls[1]!.args).toEqual(['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', received, '--out', tool.targets[0]])
  })

  it('keeps transparency by asking for a PNG, and asks for one for every thumbnail', async () => {
    const clear = standIn(true)
    expect((await convertHeif(received, 'full', { platform: 'darwin', run: clear.run }))!.mime).toBe('image/png')
    const small = standIn(false)
    expect((await convertHeif(received, 'thumbnail', { platform: 'darwin', run: small.run }))!.mime).toBe('image/png')
    expect(small.calls[1]!.args).toEqual(['-s', 'format', 'png', '-Z', '1080', received, '--out', small.targets[0]])
  })

  it('gives null when the tool fails or writes nothing, and leaves no file of its own behind', async () => {
    const failing = standIn(false, () => {
      throw new Error('sips: Cannot extract image from file')
    })
    expect(await convertHeif(received, 'full', { platform: 'darwin', run: failing.run })).toBeNull()
    // sips ends without an error for a file it does not take for a picture
    const silent = standIn(false, () => {})
    expect(await convertHeif(received, 'full', { platform: 'darwin', run: silent.run })).toBeNull()
    const working = standIn(false)
    await convertHeif(received, 'full', { platform: 'darwin', run: working.run })
    for (const target of [failing.targets[0]!, silent.targets[0]!, working.targets[0]!]) {
      expect(existsSync(dirname(target))).toBe(false)
    }
  })

  // electron-security::CON-007/AC-03
  it('converts no picture of more than 200 megapixels, and nothing that names no size', async () => {
    for (const [sides, converts] of [[['16320', '12240'], true], [['20001', '10000'], false], [['<nil>', '<nil>'], false]] as const) {
      for (const size of ['thumbnail', 'full'] as const) {
        const tool = standIn(false, undefined, [...sides])
        writeFileSync(received, `a picture of ${sides.join(' by ')}, ${size}`)
        expect((await convertHeif(received, size, { platform: 'darwin', run: tool.run })) !== null, `${sides}, ${size}`).toBe(converts)
        expect(tool.targets.length, `${sides}, ${size}`).toBe(converts ? 1 : 0)
      }
    }
  })

  it('gives both runs of the tool one time limit together', async () => {
    const tool = standIn(false)
    const given: number[] = []
    const run: typeof runTool = async (file, args, { timeMs }) => {
      given.push(timeMs)
      await new Promise((done) => setTimeout(done, 60))
      return tool.run(file, args)
    }
    writeFileSync(received, 'a picture that takes a while')
    await convertHeif(received, 'thumbnail', { platform: 'darwin', run })
    expect(given[0]).toBeGreaterThan(9_000)
    expect(given[1]).toBeLessThan(given[0]! - 30)
  })

  it('starts nothing on a system without the tool', async () => {
    for (const platform of ['win32', 'linux']) {
      const tool = standIn(false)
      expect(await convertHeif(received, 'full', { platform, run: tool.run })).toBeNull()
      expect(tool.calls).toEqual([])
    }
  })
})

// electron-security::CON-007. The memory is read with `ps`, so this needs macOS or Linux; the tool exists on macOS only
describe.skipIf(process.platform === 'win32')('runTool', () => {
  const MB = 1024 ** 2
  /** A tool that takes `megabytes` and then stays for 20 seconds */
  const greedy = (megabytes: number): string[] => [
    '-e',
    `const held = Buffer.alloc(${megabytes} * ${MB}, 1); setTimeout(() => held, 20_000)`
  ]

  it('gives what the tool prints, and an ordinary error when it fails', async () => {
    const limits = { timeMs: 10_000, memoryBytes: 1024 * MB }
    expect(await runTool('/bin/echo', ['hasAlpha: yes'], limits)).toBe('hasAlpha: yes\n')
    await expect(runTool('/usr/bin/false', [], limits)).rejects.not.toBeInstanceOf(DecoderStopped)
  })

  it('stops a tool that takes more memory or more time than it is given', async () => {
    const started = Date.now()
    await expect(runTool(process.execPath, greedy(400), { timeMs: 15_000, memoryBytes: 200 * MB })).rejects.toBeInstanceOf(DecoderStopped)
    expect(Date.now() - started, 'stopped for its memory, not for its time').toBeLessThan(10_000)
    await expect(runTool(process.execPath, greedy(1), { timeMs: 500, memoryBytes: 1024 * MB })).rejects.toBeInstanceOf(DecoderStopped)
  })
})
