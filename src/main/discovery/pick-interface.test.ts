import { test, expect, describe } from 'vitest'
import {
  pickMulticastInterface,
  pickAllLanInterfaces,
  ownLanAddresses,
  subnetBroadcast,
  pickBroadcastTargets
} from './pick-interface'
import type { NetworkInterfaceInfo } from 'node:os'

function v4(address: string, internal = false, netmask = '255.255.255.0'): NetworkInterfaceInfo {
  return {
    address,
    netmask,
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`
  }
}

describe('pickMulticastInterface', () => {
  test('优先选真实局域网(192.168)而非代理隧道(198.18)', () => {
    // 复现用户环境:en0 真实 WiFi + utun4 代理隧道
    const ifaces = {
      en0: [v4('192.168.3.45')],
      utun4: [v4('198.18.0.1')],
      lo0: [v4('127.0.0.1', true)]
    }
    expect(pickMulticastInterface(ifaces)).toBe('192.168.3.45')
  })

  test('跳过 CGNAT(100.64/10 Tailscale)', () => {
    const ifaces = {
      en0: [v4('10.0.0.5')],
      tailscale0: [v4('100.100.100.100')]
    }
    expect(pickMulticastInterface(ifaces)).toBe('10.0.0.5')
  })

  test('忽略 internal(回环)', () => {
    const ifaces = { lo0: [v4('127.0.0.1', true)], en0: [v4('192.168.1.10')] }
    expect(pickMulticastInterface(ifaces)).toBe('192.168.1.10')
  })

  test('全是隧道段 → 返回 undefined(让 OS 决定)', () => {
    const ifaces = { utun0: [v4('198.18.0.1')], utun1: [v4('100.90.0.1')] }
    expect(pickMulticastInterface(ifaces)).toBeUndefined()
  })

  test('无外部接口 → undefined', () => {
    expect(pickMulticastInterface({ lo0: [v4('127.0.0.1', true)] })).toBeUndefined()
    expect(pickMulticastInterface({})).toBeUndefined()
  })

  test('多个真实局域网接口 → 选第一个私有段', () => {
    const ifaces = { en0: [v4('192.168.1.5')], en1: [v4('10.1.1.5')] }
    const picked = pickMulticastInterface(ifaces)
    expect(['192.168.1.5', '10.1.1.5']).toContain(picked)
  })

  test('172.16/12 私有段识别', () => {
    expect(pickMulticastInterface({ en0: [v4('172.16.0.9')] })).toBe('172.16.0.9')
    // 172.15 和 172.32 不在私有段,但作为唯一非隧道接口仍会被选(score 0)
    expect(pickMulticastInterface({ en0: [v4('172.15.0.9')] })).toBe('172.15.0.9')
  })
})

describe('pickAllLanInterfaces', () => {
  test('返回所有真实接口,排除隧道和回环', () => {
    // 复现用户 mac 环境:真实 WiFi + VM 网卡 + 代理隧道 + 回环
    const ifaces = {
      en0: [v4('192.168.3.45')],
      bridge100: [v4('192.168.64.1')],
      utun4: [v4('198.18.0.1')], // 代理隧道,应排除
      lo0: [v4('127.0.0.1', true)]
    }
    const all = pickAllLanInterfaces(ifaces)
    expect(all).toContain('192.168.3.45') // 真实 WiFi 必须在(关键:之前被隧道抢走)
    expect(all).toContain('192.168.64.1') // VM 网卡也加入(不赌哪个是真的)
    expect(all).not.toContain('198.18.0.1') // 隧道排除
    expect(all).not.toContain('127.0.0.1') // 回环排除
  })

  test('全隧道 → 空数组(回退 OS 默认)', () => {
    expect(pickAllLanInterfaces({ utun0: [v4('198.18.0.1')] })).toEqual([])
  })

  test('无接口 → 空数组', () => {
    expect(pickAllLanInterfaces({})).toEqual([])
  })
})

// discovery::REQ-007
describe('ownLanAddresses', () => {
  const PORT = 53317

  test('the address of the LAN, not of a proxy, a VPN, the loopback or a virtual machine', () => {
    const ifaces = {
      lo0: [v4('127.0.0.1', true)],
      utun4: [v4('198.18.0.1')],
      utun5: [v4('10.8.0.2')],
      ppp0: [v4('10.20.0.7', false, '255.255.255.255')],
      'Corp VPN': [v4('10.30.0.7', false, '255.255.255.255')],
      tailscale0: [v4('100.100.100.100')],
      bridge100: [v4('192.168.64.1')],
      'vEthernet (WSL)': [v4('172.20.0.1')],
      'VMware Network Adapter VMnet8': [v4('192.168.110.1')],
      en8: [v4('169.254.12.7', false, '255.255.0.0')],
      en0: [v4('192.168.3.45')]
    }
    expect(ownLanAddresses(ifaces, PORT)).toEqual(['192.168.3.45'])
  })

  test('every network the computer is on, in the order the system lists them', () => {
    expect(ownLanAddresses({ 'Wi-Fi': [v4('192.168.3.45')], 以太网: [v4('10.0.5.12')] }, PORT)).toEqual([
      '192.168.3.45',
      '10.0.5.12'
    ])
  })

  test('a virtual adapter that holds the only LAN address is shown', () => {
    // Hyper-V's external switch takes the address over from the network card it is bound to
    const ifaces = { 'vEthernet (External)': [v4('192.168.3.45')], en8: [v4('169.254.12.7')] }
    expect(ownLanAddresses(ifaces, PORT)).toEqual(['192.168.3.45'])
  })

  test('a self-assigned address is shown when there is no other: two computers on one cable', () => {
    expect(ownLanAddresses({ en8: [v4('169.254.12.7')], utun4: [v4('198.18.0.1')] }, PORT)).toEqual(['169.254.12.7'])
  })

  test('none without a network, or with a tunnel alone', () => {
    expect(ownLanAddresses({}, PORT)).toEqual([])
    expect(ownLanAddresses({ lo0: [v4('127.0.0.1', true)], utun4: [v4('198.18.0.1')] }, PORT)).toEqual([])
  })

  test('a port other than the usual one is part of the address', () => {
    expect(ownLanAddresses({ en0: [v4('192.168.3.45')] }, 53318)).toEqual(['192.168.3.45:53318'])
  })
})

describe('subnetBroadcast', () => {
  test('/24 → x.x.x.255', () => {
    expect(subnetBroadcast('192.168.3.45', '255.255.255.0')).toBe('192.168.3.255')
  })
  test('/16 → x.x.255.255', () => {
    expect(subnetBroadcast('10.0.5.12', '255.255.0.0')).toBe('10.0.255.255')
  })
  test('/25 非整字节掩码', () => {
    expect(subnetBroadcast('172.16.8.3', '255.255.255.128')).toBe('172.16.8.127')
  })
  test('非法 netmask/address → null', () => {
    expect(subnetBroadcast('192.168.3.45', '255.255.255')).toBeNull() // 段数不对
    expect(subnetBroadcast('192.168.3.45', '')).toBeNull()
    expect(subnetBroadcast('bad', '255.255.255.0')).toBeNull()
    expect(subnetBroadcast('192.168.3.45', '255.255.999.0')).toBeNull() // 越界
  })
})

describe('pickBroadcastTargets', () => {
  test('真实网卡 → {address, 子网广播}', () => {
    const ifaces = {
      en0: [v4('192.168.3.45', false, '255.255.255.0')],
      lo0: [v4('127.0.0.1', true)]
    }
    expect(pickBroadcastTargets(ifaces)).toEqual([
      { address: '192.168.3.45', broadcast: '192.168.3.255' }
    ])
  })

  test('排除隧道段(198.18)', () => {
    const ifaces = {
      en0: [v4('192.168.1.10', false, '255.255.255.0')],
      utun4: [v4('198.18.0.1', false, '255.255.255.0')]
    }
    expect(pickBroadcastTargets(ifaces)).toEqual([
      { address: '192.168.1.10', broadcast: '192.168.1.255' }
    ])
  })

  test('多真实网卡各算各的广播', () => {
    const ifaces = {
      en0: [v4('192.168.3.45', false, '255.255.255.0')],
      en1: [v4('10.0.5.12', false, '255.255.0.0')]
    }
    expect(pickBroadcastTargets(ifaces)).toEqual([
      { address: '192.168.3.45', broadcast: '192.168.3.255' },
      { address: '10.0.5.12', broadcast: '10.0.255.255' }
    ])
  })

  test('netmask 非法的网卡被跳过', () => {
    const ifaces = { en0: [v4('192.168.3.45', false, 'bad-mask')] }
    expect(pickBroadcastTargets(ifaces)).toEqual([])
  })

  test('无接口 → 空数组', () => {
    expect(pickBroadcastTargets({})).toEqual([])
  })
})
