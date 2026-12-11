import { describe, expect, test } from "vitest";
import { filterHumanMessage } from "../../src/index.js";

describe("T02 verify filterHumanMessage noise and dispatch banner handling", () => {
  test("drops dispatch-meta, tool-output, and bare dispatch banners while preserving real prompt after banner", () => {
    expect(filterHumanMessage('<dispatch-meta id="d1">meta</dispatch-meta>')).toBeNull();
    expect(filterHumanMessage('<tool-output name="read">ok</tool-output>')).toBeNull();
    expect(filterHumanMessage("[Dispatched by Next | id=d1 | task=t1 | engine=codex | action=open_new | target=new]")).toBeNull();

    expect(
      filterHumanMessage("[Dispatched by Next | id=d1 | task=t1 | engine=codex | action=open_new | target=new]\n\n修复账本对账边界"),
    ).toBe("修复账本对账边界");
    expect(
      filterHumanMessage("[Dispatched by Next | id=d2 | task=t2 | engine=cc | action=resume_hot | target=s1]\n\nAdd unit tests for budget caps"),
    ).toBe("Add unit tests for budget caps");
    expect(filterHumanMessage("正常用户输入不变")).toBe("正常用户输入不变");
  });
});
