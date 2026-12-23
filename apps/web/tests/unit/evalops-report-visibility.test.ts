import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { useRead, type ExecClient } from "../../src/features/evalops/client";
import { Reports } from "../../src/features/evalops/reports";

vi.mock("../../src/features/evalops/client", () => ({ useRead: vi.fn() }));

const report = {
  jobName: "实验记录",
  methods: ["run_search"],
  latestRevisionNo: 2,
  reportId: "report",
  jobId: "job",
  recommendation: "BLOCK",
  updatedAt: "2025-01-01T00:00:00Z",
  validCount: 17,
  eligibleCount: 19,
  passRate: 0.42,
  avgScore: 42,
  totalCostMicrousd: 0,
};

function render(value: unknown, reportId?: string) {
  vi.mocked(useRead).mockReturnValue({ value, error: undefined, retry: vi.fn() });
  return renderToStaticMarkup(createElement(Reports, { client: {} as ExecClient, reportId }));
}

function renderRevision(manifest: unknown) {
  const revision = {
    revisionNo: 1,
    recommendation: "BLOCK",
    note: "保留的修订说明",
    triggerReason: "manual_revision",
    createdAt: report.updatedAt,
    snapshot: {
      manifest,
      analysisValidity: "valid",
      passRate: report.passRate,
      denominator: { validCount: report.validCount, eligibleCount: report.eligibleCount },
      recommendationReasons: [],
      dimensions: [],
      topFailures: [],
      totalTokens: 0,
    },
  };
  return render({ report, revisions: [revision], selectedRevision: revision }, report.reportId);
}

describe("评测报告快照展示", () => {
  it("列表隐藏不完整快照的原建议、分数及有效样本数", () => {
    const html = render({ items: [{ ...report, snapshotIncomplete: true }] });
    expect(html).toContain("无效 · 快照不完整");
    expect(html).not.toMatch(/BLOCK · 阻断发布|42%|均分 42|17 \/ 19/);
    expect(html).toContain("查看报告");
  });

  it.each([
    undefined,
    {},
    { bindings: [{ metrics: ["pass_rate"] }] },
    { targetA: {}, bindings: [] },
    { targetA: {}, bindings: [{}] },
    { targetA: {}, bindings: [{ metrics: [] }] },
    { targetA: {}, bindings: [{ metrics: ["pass_rate"] }, { metrics: ["pass_rate"] }] },
    { targetA: {}, bindings: [{ metrics: ["unknown"] }] },
  ])("配置缺失或无法解析时保留导航和修订说明 %#", (manifest) => {
    const html = renderRevision(manifest);
    expect(html).toContain("无效 · 快照不完整");
    expect(html).toContain("保留的修订说明");
    expect(html).toContain("切换报告修订版本");
    expect(html).toContain("关联运行");
    expect(html).not.toMatch(
      /BLOCK · 阻断发布|VALID · 数据可用|新增修订|复制为新实验|导出 MD|导出 JSON/,
    );
  });

  it("完整单集修订保留真实的阻断结论和操作", () => {
    const html = renderRevision({
      targetA: {},
      bindings: [{ metrics: ["pass_rate"], repeatCount: 1, sampleStrategy: "full" }],
    });
    expect(html).toContain("BLOCK · 阻断发布");
    expect(html).toContain("42%");
    expect(html).toContain("新增修订");
    expect(html).toContain("导出 MD");
    expect(html).not.toContain("无效 · 快照不完整");
  });
});
