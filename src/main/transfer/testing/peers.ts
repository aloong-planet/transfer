// Helpers shared by the transfer tests that run a real HTTPS receiver: its certificate, a device info,
// a hash, and a wait on a condition.
import { createHash } from 'node:crypto'
import selfsigned from 'selfsigned'
import { certFingerprint } from '@shared/identity'
import type { DeviceInfo } from '@shared/types'

/** 接收方证书(EC 自签名)+ 其指纹:发送方 target.fingerprint 必须 = 它,pinning 才通过 */
export async function makeReceiverTls(): Promise<{ tls: { key: string; cert: string }; fingerprint: string }> {
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'Transfer' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256'
  })
  return { tls: { key: pems.private, cert: pems.cert }, fingerprint: certFingerprint(pems.cert) }
}

export function selfInfo(alias: string, fp: string): DeviceInfo {
  return {
    alias,
    version: '2.0',
    deviceModel: 'macOS',
    deviceType: 'desktop',
    fingerprint: fp,
    port: 0,
    protocol: 'https',
    download: false
  }
}

export function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** 轮询直到条件成立(替代固定 sleep 猜时序,避免 flaky) */
export async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** POST JSON 到 https(接受自签名)。返回响应 JSON。测试直连 server 用。 */
export async function httpsPostJson(
  url: string,
  body: unknown
): Promise<{ status: number; json: () => Promise<Record<string, unknown>> }> {
  const https = await import('node:https')
  const payload = Buffer.from(JSON.stringify(body))
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        rejectUnauthorized: false,
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c as Buffer))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            json: async () => JSON.parse(text) as Record<string, unknown>
          })
        })
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}
