/**
 * client 面板 bundle 构建（tsdown）：tsdown 不可用时降级为警告并跳过，
 * 保证默认 `npm run build` 在没装 devDeps 的机器上仍然成功（host bundle 不受影响）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const local = join(process.cwd(), 'node_modules', '.bin', 'tsdown')
const localCmd = `${local}.cmd`
const tscShim = join(process.cwd(), 'node_modules', 'tsdown', 'package.json')

if (!existsSync(tscShim)) {
  console.warn('build:client: tsdown 未安装（npm install 后可用），跳过 client 面板 bundle；host bundle 不受影响')
  process.exit(0)
}

const result = spawnSync(process.platform === 'win32' ? localCmd : local, ['-c', 'tsdown.config.ts'], { stdio: 'inherit' })
process.exit(result.status ?? 1)
