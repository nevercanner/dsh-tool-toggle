/**
 * client 面板 bundle 构建（tsdown）：tsdown 不可用时降级为警告并跳过，
 * 保证默认 `npm run build` 在没装 devDeps 的机器上仍然成功（host bundle 不受影响）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const tscShim = join(process.cwd(), 'node_modules', 'tsdown', 'package.json')

if (!existsSync(tscShim)) {
  console.warn('build:client: tsdown 未安装（npm install 后可用），跳过 client 面板 bundle；host bundle 不受影响')
  process.exit(0)
}

// Windows 上 .cmd 不能被 spawnSync 直接执行（EINVAL），而 shell:true 走 cmd.exe /c 会按空格
// 切路径——项目放含空格目录（如 D:\桌面\我的项目）时同样失败。绕开 .cmd 与 shim，
// 直接用 Node 跑 tsdown 的 JS 入口（dist/run.mjs），全平台一致、含空格路径也安全。
// 错误显式打印，不再静默 exit 1。
const tsdownEntry = join(process.cwd(), 'node_modules', 'tsdown', 'dist', 'run.mjs')
const result = spawnSync(process.execPath, [tsdownEntry, '-c', 'tsdown.config.ts'], {
  stdio: 'inherit',
})
if (result.error) {
  console.error(`build:client failed: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
