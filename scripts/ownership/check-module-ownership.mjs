#!/usr/bin/env bun
// 用途：以本仓登记表检查模块归属、接口和验收。
import { resolve } from 'node:path'
import { checkModuleOwnership } from '../../engineering/lib/ownership.mjs'
import * as registry from './governed-modules.mjs'

process.exitCode = checkModuleOwnership({
  root: resolve(import.meta.dirname, '../..'),
  packages: 'packages',
  registry,
})
