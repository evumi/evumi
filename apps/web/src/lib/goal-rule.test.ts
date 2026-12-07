import { describe, expect, test } from "bun:test";
import { formatGoalRule } from "./goal-rule";

describe("formatGoalRule", () => {
	test("formats page, event, and scroll goals in English without Chinese characters", () => {
		expect(formatGoalRule({ kind: "page", value: "/pricing" }, "en")).toBe("Page visit · /pricing");
		expect(formatGoalRule({ kind: "event", value: "Signup", customProps: { plan: "pro" } }, "en")).toBe(
			"Custom event · Signup · plan = pro",
		);
		expect(formatGoalRule({ kind: "page", value: "/docs*", scrollThreshold: 75 }, "en")).toBe(
			"Scroll ≥ 75% · /docs*",
		);
	});

	test("formats page, event, and scroll goals in zh-CN", () => {
		expect(formatGoalRule({ kind: "page", value: "/pricing" }, "zh-CN")).toBe("页面访问 · /pricing");
		expect(formatGoalRule({ kind: "event", value: "Signup", customProps: { plan: "pro" } }, "zh-CN")).toBe(
			"自定义事件 · Signup · plan = pro",
		);
		expect(formatGoalRule({ kind: "page", value: "/docs*", scrollThreshold: 75 }, "zh-CN")).toBe(
			"滚动 ≥ 75% · /docs*",
		);
	});
});
