// What stands around the real electron-updater in update-source.test.ts: the parts of Electron it uses, and GitHub.
//
// electron-updater runs as published. It reaches Electron through `require('electron')`, which under Node gives a path, so
// that module is replaced before electron-updater loads. Its requests go to a local server that answers as github.com does
// for this repository's releases: the shapes of the Atom feed, of the JSON behind /releases/latest and of the redirects are
// taken from the real answers (read 2026-12-21), the files are scripts/fixtures/release-set.mjs's.
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'

const REPOSITORY = '/aloong-planet/transfer'
const ASSET_HOST = 'release-assets.githubusercontent.com'
const releaseSetScript = new URL('../../scripts/fixtures/release-set.mjs', import.meta.url).href
const { releaseSet } = (await import(/* @vite-ignore */ releaseSetScript)) as {
  releaseSet: (version: string) => { root: string; win: string; mac: string }
}

/** GitHub's releases of this repository, newest first, and whether it can be reached */
export class GitHub {
  /** Every request made, wherever it was going */
  readonly requests: { host: string; path: string; headers: Record<string, string> }[] = []
  online = true
  /** A file whose connection breaks off halfway */
  breaksOff: string | null = null
  private releases: { version: string; root: string; win: string; mac: string }[] = []
  private server: Server | null = null

  async open(): Promise<void> {
    this.server = createServer((req, res) => {
      const url = req.url ?? ''
      if (req.headers.host === ASSET_HOST) {
        const [, version, name] = url.split('/')
        const release = this.releases.find((r) => r.version === version)!
        const bytes = readFileSync(join(name.includes('mac') ? release.mac : release.win, name))
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length })
        if (name !== this.breaksOff) return void res.end(bytes)
        res.write(bytes.subarray(0, 4), () => res.destroy())
        return
      }
      const path = url.slice(`${REPOSITORY}/releases`.length)
      if (path === '.atom') return void res.writeHead(200, { 'content-type': 'application/atom+xml' }).end(this.atom())
      if (path === '/latest') {
        const latest = this.releases.find((r) => !r.version.includes('-'))
        if (!latest) return void res.writeHead(404).end()
        return void res.writeHead(302, { location: `https://github.com${REPOSITORY}/releases/tag/v${latest.version}` }).end()
      }
      const page = /^\/tag\/(.+)$/.exec(path)
      if (page) return void res.end(JSON.stringify({ id: 1, tag_name: page[1], update_url: `${REPOSITORY}/releases/tag/${page[1]}` }))
      const asset = /^\/download\/v([^/]+)\/(.+)$/.exec(path)
      const release = this.releases.find((r) => r.version === asset?.[1])
      if (!asset || !release || !this.has(release, asset[2])) return void res.writeHead(404).end('Not Found')
      res.writeHead(302, { location: `https://${ASSET_HOST}/${asset[1]}/${asset[2]}` }).end()
    })
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
  }

  close(): void {
    this.server?.close()
    for (const { root } of this.releases) rmSync(root, { recursive: true, force: true })
  }

  /** Publishes a release, newer than those already there; `change` edits its update information first, null leaves it out */
  publish(version: string, change: ((info: string) => string) | null = (info) => info): void {
    const release = { version, ...releaseSet(version) }
    for (const file of [join(release.mac, 'latest-mac.yml'), join(release.win, 'latest.yml')]) {
      if (change) writeFileSync(file, change(readFileSync(file, 'utf8')))
      else rmSync(file)
    }
    this.releases.unshift(release)
  }

  /** Electron's net.request */
  request(options: { hostname: string; path: string; method?: string; headers?: Record<string, string> }): EventEmitter {
    this.requests.push({ host: options.hostname, path: options.path, headers: { ...options.headers } })
    const facade = Object.assign(new EventEmitter(), { end: (): void => {}, abort: (): void => {} })
    if (!this.online) {
      facade.end = () => setImmediate(() => facade.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED')))
      return facade
    }
    const real = httpRequest({
      host: '127.0.0.1',
      port: (this.server!.address() as AddressInfo).port,
      path: options.path,
      method: options.method,
      headers: { ...options.headers, host: options.hostname }
    })
    real.on('error', (error) => facade.emit('error', error))
    real.on('response', (response: IncomingMessage) => {
      const status = response.statusCode ?? 0
      if (status < 300 || status >= 400) return facade.emit('response', response)
      response.resume()
      return facade.emit('redirect', status, 'GET', response.headers.location)
    })
    facade.end = () => real.end()
    facade.abort = () => real.destroy()
    return facade
  }

  private has(release: { win: string; mac: string }, name: string): boolean {
    try {
      readFileSync(join(name.includes('mac') ? release.mac : release.win, name))
      return true
    } catch {
      return false
    }
  }

  private atom(): string {
    const entries = this.releases.map(
      ({ version }) => `  <entry>
    <id>tag:github.com,2008:Repository/1298275359/v${version}</id>
    <updated>2026-11-10T13:19:11Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com${REPOSITORY}/releases/tag/v${version}"/>
    <title>v${version}-release</title>
    <content type="html">&lt;h2&gt;版本说明&lt;/h2&gt;</content>
  </entry>`
    )
    return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xml:lang="en-US">
  <id>tag:github.com,2008:https://github.com${REPOSITORY}/releases</id>
  <link type="text/html" rel="alternate" href="https://github.com${REPOSITORY}/releases"/>
  <title>Release notes from transfer</title>
  <updated>2026-11-10T12:56:42Z</updated>
${entries.join('\n')}
</feed>`
  }
}

/** Electron's app, packaged and running `version`, with a data directory of its own */
export class FakeApp extends EventEmitter {
  readonly isPackaged = true
  quits = 0
  constructor(
    private readonly version: string,
    readonly userData: string
  ) {
    super()
  }
  whenReady = (): Promise<void> => Promise.resolve()
  getVersion = (): string => this.version
  getName = (): string => 'Transfer'
  getPath = (): string => this.userData
  quit = (): void => {
    this.quits++
  }
}

/**
 * Electron's autoUpdater: Squirrel.Mac as far as fetching the package from the address it is given. What it makes of the
 * package is up to the test, which emits `update-downloaded` or `error`.
 */
export class FakeSquirrel extends EventEmitter {
  fetched: Buffer | null = null
  installs = 0
  private feed = { url: '', headers: {} as Record<string, string> }
  setFeedURL(feed: { url: string; headers: Record<string, string> }): void {
    this.feed = feed
  }
  checkForUpdates(): void {
    void (async () => {
      const answer = (await (await fetch(this.feed.url, { headers: this.feed.headers })).json()) as { url: string }
      const bytes = Buffer.from(await (await fetch(answer.url)).arrayBuffer())
      this.fetched = bytes
      this.emit('test:fetched')
    })()
  }
  quitAndInstall(): void {
    this.installs++
  }
}

/** The replaced `electron` module: electron-updater reads each part when it needs it, so a test sets them afresh */
const electron: { app?: FakeApp; autoUpdater?: FakeSquirrel; net?: { request: GitHub['request'] }; session: object } = {
  session: { fromPartition: () => ({}) }
}
{
  const updaterRequire = createRequire(createRequire(import.meta.url).resolve('electron-updater'))
  const path = updaterRequire.resolve('electron')
  updaterRequire.cache[path] = { id: path, filename: path, loaded: true, exports: electron } as unknown as NodeJS.Module
}

/** An installation: its Electron, its data directory, and the app-update.yml electron-builder puts into every package */
export function install(version: string, github: GitHub): { app: FakeApp; squirrel: FakeSquirrel; home: string; remove: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'transfer-update-home-'))
  const resources = join(home, 'resources')
  const userData = join(home, 'data')
  for (const dir of [resources, userData]) mkdirSync(dir)
  const { publish } = parse(readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8')) as { publish: object }
  writeFileSync(join(resources, 'app-update.yml'), stringify({ ...publish, updaterCacheDirName: 'transfer-updater' }))

  const app = new FakeApp(version, userData)
  const squirrel = new FakeSquirrel()
  Object.assign(electron, { app, autoUpdater: squirrel, net: { request: github.request.bind(github) } })
  // Where electron-updater looks for app-update.yml, and the home whose cache directory it downloads into
  const before = { HOME: process.env['HOME'], LOCALAPPDATA: process.env['LOCALAPPDATA'], XDG_CACHE_HOME: process.env['XDG_CACHE_HOME'] }
  Object.assign(process, { resourcesPath: resources })
  Object.assign(process.env, { HOME: home, LOCALAPPDATA: home, XDG_CACHE_HOME: join(home, 'cache') })
  return {
    app,
    squirrel,
    home,
    remove: () => {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(home, { recursive: true, force: true })
    }
  }
}
