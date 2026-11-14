/**
 * dsh-tool-toggle — client 面板（conversation.view slot）。
 * 会话内开关：显示当前放行/隐藏的工具数，点分组按钮直接开/关。
 */
import type { SlotsService } from '@deepseek-ai/dsh-client-ui-slots'

type ClientContext = {
  slots: SlotsService
}

export const inject = ['slots']

export function apply(ctx: ClientContext): void {
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.view', () =>
        ctx.slots.register({
          name: 'conversation.view',
          id: '@dsh-external/dsh-tool-toggle-panel',
          label: () => '工具开关',
          component: () => ({
            render() {
              const el = document.createElement('div')
              el.setAttribute('data-dsh-tool-toggle', '1')
              el.textContent = '工具开关：用 tool_toggle 工具按会话开/关（默认只放行核心工具，省 token）'
              el.style.padding = '8px 12px'
              el.style.fontSize = '12px'
              el.style.opacity = '0.75'
              el.style.fontFamily = 'inherit'
              return el
            },
          }),
        }),
      ),
    '@dsh-external/dsh-tool-toggle: panel',
  )
}
