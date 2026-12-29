// The system tool that turns a HEIC into a PNG or a JPEG, replaced here by a stand-in: what it is told, and what happens
// when it fails. The tool itself, on real HEIC files, is driven by e2e/image-formats.spec.ts on a Mac.
import { existsSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { convertHeif } from './heif'

// What another device may call a file. It has to stay one argument, whole
const NAME = "/received/it's; rm -rf $(HOME) `x` \"[1]\" --out 图.heic"

function standIn(alpha: boolean, write: (target: string) => void = (target) => writeFileSync(target, 'converted')) {
  const calls: Array<{ file: string; args: string[] }> = []
  const targets: string[] = []
  const run = async (file: string, args: string[]): Promise<{ stdout: string }> => {
    calls.push({ file, args })
    if (args[0] === '-g') return { stdout: `${args[2]}\n  hasAlpha: ${alpha ? 'yes' : 'no'}\n` }
    targets.push(args.at(-1)!)
    write(args.at(-1)!)
    return { stdout: '' }
  }
  return { calls, targets, run }
}

describe('convertHeif', () => {
  it('hands the tool the path as one argument of its own, and gives back what the tool wrote', async () => {
    const tool = standIn(false)
    const converted = await convertHeif(NAME, { platform: 'darwin', run: tool.run })
    expect(converted).toEqual({ bytes: Buffer.from('converted'), mime: 'image/jpeg' })
    expect(tool.calls.map(({ file }) => file)).toEqual(['/usr/bin/sips', '/usr/bin/sips'])
    for (const { args } of tool.calls) expect(args.filter((a) => a.includes('rm -rf'))).toEqual([NAME])
    expect(tool.calls[1]!.args).toEqual(['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', NAME, '--out', tool.targets[0]])
  })

  it('keeps transparency by asking for a PNG, and asks for one for every thumbnail', async () => {
    const clear = standIn(true)
    expect((await convertHeif(NAME, { platform: 'darwin', run: clear.run }))!.mime).toBe('image/png')
    const small = standIn(false)
    expect((await convertHeif(NAME, { platform: 'darwin', run: small.run, maxSide: 1080 }))!.mime).toBe('image/png')
    expect(small.calls.map(({ args }) => args)).toEqual([['-s', 'format', 'png', '-Z', '1080', NAME, '--out', small.targets[0]]])
  })

  it('gives null when the tool fails or writes nothing, and leaves no file of its own behind', async () => {
    const failing = standIn(false, () => {
      throw new Error('sips: Cannot extract image from file')
    })
    expect(await convertHeif(NAME, { platform: 'darwin', run: failing.run })).toBeNull()
    // sips ends without an error for a file it does not take for a picture
    const silent = standIn(false, () => {})
    expect(await convertHeif(NAME, { platform: 'darwin', run: silent.run })).toBeNull()
    const working = standIn(false)
    await convertHeif(NAME, { platform: 'darwin', run: working.run })
    for (const target of [failing.targets[0]!, silent.targets[0]!, working.targets[0]!]) {
      expect(existsSync(dirname(target))).toBe(false)
    }
  })

  it('starts nothing on a system without the tool', async () => {
    for (const platform of ['win32', 'linux']) {
      const tool = standIn(false)
      expect(await convertHeif(NAME, { platform, run: tool.run })).toBeNull()
      expect(tool.calls).toEqual([])
    }
  })
})
