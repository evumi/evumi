import * as m from "@evumi/i18n/messages";
import type { GoalDefinition } from "@evumi/shared";

export function formatGoalRule(
	goal: Pick<GoalDefinition, "kind" | "value" | "customProps" | "scrollThreshold">,
	locale?: "en" | "zh-CN",
) {
	const kindLabel =
		goal.scrollThreshold !== undefined
			? m.goal_rule_scroll_threshold({ threshold: goal.scrollThreshold }, { locale })
			: goal.kind === "page"
				? m.page_visit_874ff1({}, { locale })
				: m.custom_event_430dfe({}, { locale });
	return [
		kindLabel,
		goal.value,
		...Object.entries(goal.customProps || {}).map(([k, v]) => `${k} = ${v}`),
	].join(" · ");
}
