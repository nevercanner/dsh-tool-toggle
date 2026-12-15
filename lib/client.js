window.__ModuleLoader__.load({
	id: "@dsh-external/dsh-tool-toggle",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		//#region src/client/index.ts
		const inject = ["slots"];
		/** 面板组件：iframe 加载失败（路由 404/未启用）时渲染降级文案 */
		function createPanel(sessionId) {
			return { render() {
				const root = document.createElement("div");
				root.style.cssText = "width:100%;height:100%";
				const iframe = document.createElement("iframe");
				iframe.src = "/tool-toggle/dashboard?sessionId=" + encodeURIComponent(sessionId);
				iframe.style.cssText = "width:100%;height:100%;border:none";
				iframe.setAttribute("data-dsh-tool-toggle-dashboard", "1");
				iframe.addEventListener("load", () => {
					try {
						const doc = iframe.contentDocument;
						if (doc && doc.body && doc.body.textContent && doc.body.textContent.indexOf("unknown tool-toggle route") !== -1) renderFallback(root);
					} catch {
						renderFallback(root);
					}
				});
				root.appendChild(iframe);
				return root;
			} };
		}
		function renderFallback(root) {
			root.textContent = "";
			const note = document.createElement("div");
			note.textContent = "诊断未开启或本会话无数据（diagnostics.dashboard.enabled）";
			note.style.cssText = "padding:16px;color:var(--dsw-muted,#888);font-size:12px";
			root.appendChild(note);
		}
		function apply(ctx) {
			ctx.effect(() => ctx.slots.inject("conversation.view", () => ctx.slots.register({
				name: "conversation.view",
				id: "@dsh-external/dsh-tool-toggle-panel",
				label: () => "工具开关",
				component: () => ({ render() {
					const el = document.createElement("div");
					el.setAttribute("data-dsh-tool-toggle", "1");
					el.textContent = "工具开关：用 tool_toggle 工具按会话开/关（默认只放行核心工具，省 token）";
					el.style.padding = "8px 12px";
					el.style.fontSize = "12px";
					el.style.opacity = "0.75";
					el.style.fontFamily = "inherit";
					return el;
				} })
			})), "@dsh-external/dsh-tool-toggle: panel");
			try {
				if (!ctx.sidebarRightTabs) return;
				ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => {
					ctx.sidebarRightTabs.register({
						id: "tool-toggle/dashboard",
						kind: "tool-toggle",
						title: "工具节省"
					});
					const sessionId = new URLSearchParams(location.search).get("sessionId") ?? "";
					return ctx.slots.register({
						name: "sidebar.right.pane.tab",
						key: "tool-toggle/dashboard",
						component: () => createPanel(sessionId)
					});
				}), "@dsh-external/dsh-tool-toggle: dashboard tab");
			} catch {}
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map