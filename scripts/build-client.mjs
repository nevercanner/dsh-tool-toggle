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

// Windows 上 .cmd 不能被 spawnSync 直接执行（EINVAL），必须 shell:true；
// 其它平台直接执行 JS 入口。错误显式打印，不再静默 exit 1。
const isWindows = process.platform === 'win32'
const result = spawnSync(isWindows ? localCmd : local, ['-c', 'tsdown.config.ts'], {
  stdio: 'inherit',
  shell: isWindows,
})
if (result.error) {
  console.error(`build:client failed: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
