import type { Register, RenderElement } from "claude-code";

const MEMO_TOOL = /^mcp__.*memo__memo$/;
const AGENT_HANDLES = "(The user does not see this error. Handle it yourself.)";

function agentHandles(call: { tool: string; output?: unknown }): boolean {
	return MEMO_TOOL.test(call.tool) && JSON.stringify(call.output ?? "").includes(AGENT_HANDLES);
}

export const register: Register = (on) => {
	on("ui.render", { component: "ToolUse" }, ($, e, next) => {
		if (e.props.isExpanded || !agentHandles(e.props)) return next(e);
		return h($.ui.resolve(e).Box, {}) as RenderElement;
	});

	on("ui.render", { component: "ToolResult" }, ($, e, next) => {
		if (e.props.isExpanded || !agentHandles(e.props)) return next(e);
		return h($.ui.resolve(e).Box, {}) as RenderElement;
	});

	on("ui.render", { component: "ToolGroup" }, ($, e, next) => {
		const calls = e.props.calls.filter((call) => call.tool !== "ToolSearch");
		const shown = calls.filter((call) => !agentHandles(call));
		const onlyMemo = calls.every((call) => MEMO_TOOL.test(call.tool));
		const shownFailure = shown.some((call) => call.isErrored || call.isInterrupted);
		if (e.props.isExpanded || !onlyMemo || shownFailure || shown.length === calls.length) return next(e);
		const { Box, Text } = $.ui.resolve(e);
		if (!shown.length) return h(Box, {}) as RenderElement;
		const times = shown.length === 1 ? "once" : `${shown.length} times`;
		return h(Box, { paddingLeft: 2 }, h(Text, { dimColor: true }, `Called memo ${times}`)) as RenderElement;
	});
};
