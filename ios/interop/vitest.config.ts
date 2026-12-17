import { resolve } from 'node:path'
import { defineConfig, mergeConfig } from 'vitest/config'
import base from '../../vitest.config'

// Kept out of `pnpm test`: it needs Xcode and an iOS simulator.
const config = mergeConfig(base, defineConfig({}))
config.root = resolve(__dirname, '../..')
config.test!.include = ['ios/interop/*.test.ts']
export default config
