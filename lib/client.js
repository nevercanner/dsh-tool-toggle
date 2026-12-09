window.__ModuleLoader__.load({
	id: "@dsh-external/dsh-tool-toggle",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		//#region src/client/index.ts
		const inject = ["slots"];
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
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map