/**
 * 环境容错声明（仅类型层，不参与运行时）
 *
 * 背景：本项目在部分部署里只能拿到 DSH 的运行产物（app.asar），
 * `@deepseek-ai/cordis` 没有可解析的类型包；而 DSH 自己的 checkout
 * 里才会把 cordis 链到 node_modules。没有这份声明，`npm run check`
 * 会直接报 TS2307 而无法给出一条真实结论。
 *
 * 形状permissive：只保证 `Context` 存在且可被交叉类型使用（`Context & {...}`）。
 * 若真实 cordis 类型可解析，本声明与之做 interface 合并，不会覆盖真实成员。
 */
declare module '@deepseek-ai/cordis' {
  export interface Context {
    [key: string]: any
  }
}
