"use client";

import type { EvalReportSnapshot, EvalReportVisuals } from "@/contracts/evalops-execution";
import { formatLatency, formatPct } from "../exec-format";
import {
  DenominatorFunnelChart,
  EfficiencyScatterChart,
  PartBreakdownChart,
  QualityRadarChart,
  RubricBreakdownChart,
  ScoreHistogramChart,
  StabilityBreakdownChart,
  StratumBreakdownChart,
} from "./report-charts";

function methodPanelTitle(kind: EvalReportVisuals["scoringKind"]) {
  switch (kind) {
    case "rubric":
      return {
        title: "量规维度档位分布",
        subtitle: "按 2 档 / 1 档 / 0 档 / N/A 拆解各评分维度短板",
      };
    case "weighted_metrics":
      return {
        title: "检索分项得分剖析",
        subtitle: "对比召回、精确率与排序的均值与配置权重",
      };
    case "binary_match":
      return {
        title: "意图分流阶段命中率",
        subtitle: "对比初判 (JEV) 与终判 (Final) 精确匹配表现",
      };
    case "checklist":
      return {
        title: "检查项通过率分布",
        subtitle: "逐项核对规则检查清单的满足比例",
      };
    default:
      return {
        title: "方法判分剖析",
        subtitle: "当前评测集绑定方法的分项统计",
      };
  }
}

export function ReportOverviewTab({
  snap,
  onInspectTrial,
}: {
  snap: EvalReportSnapshot;
  onInspectTrial?: (itemId: string) => void;
}) {
  const visuals = snap.analysis?.visuals;
  const scoringKind = visuals?.scoringKind ?? "unknown";
  const methodHeading = methodPanelTitle(scoringKind);
  const hasRubric = Boolean(visuals && visuals.rubricBreakdown.length > 0);
  const hasParts = Boolean(visuals && visuals.partBreakdown.length > 0);
  const hasStrata = Boolean(visuals && visuals.stratumBreakdown.length > 1);
  const hasScatter = Boolean(visuals && visuals.scatterPoints.length > 0);
  const stability = visuals?.stabilityBreakdown ?? null;
  const primaryBinding = snap.byMethod?.[0];
  const dimensions = snap.dimensions ?? [];

  return (
    <div className="rep-tab-stack">
      {/* 1. Sample Denominator Funnel */}
      <section className="rep-card" aria-label="样本分母与健康度">
        <div className="rep-card-head">
          <div>
            <h3>样本执行与判分健康度</h3>
            <p className="rep-card-sub">
              计划 {snap.denominator.totalPlanned} 试次
              {snap.gradingCoverage != null
                ? ` · 判分覆盖率 ${(snap.gradingCoverage * 100).toFixed(1)}%`
                : ""}
              {snap.analysis ? ` · 实际尝试 ${snap.analysis.attemptCount} 次` : ""}
            </p>
          </div>
          {snap.denominator.cancelledCount > 0 && (
            <span className="eval-tag" data-tone="B">
              已取消 {snap.denominator.cancelledCount}
            </span>
          )}
        </div>

        <DenominatorFunnelChart denominator={snap.denominator} />

        <div className="exec-denom-list rep-denom-strip">
          <div>
            <span>应测</span>
            <strong>{snap.denominator.eligibleCount}</strong>
          </div>
          <div>
            <span>有效</span>
            <strong>{snap.denominator.validCount}</strong>
          </div>
          <div>
            <span>已判</span>
            <strong>{snap.denominator.judgedCount}</strong>
          </div>
          <div>
            <span>待复核</span>
            <strong>{snap.denominator.reviewPendingCount}</strong>
          </div>
          <div>
            <span>无效</span>
            <strong>{snap.denominator.invalidCount}</strong>
          </div>
          <div>
            <span>基础设施失败</span>
            <strong>{snap.denominator.infraFailedCount}</strong>
          </div>
        </div>
      </section>

      {/* 2. 5-Dimension Quality Scorecard (Radar + Structured Rows) */}
      <section className="rep-card" aria-label="能力画像与分析快照">
        <div className="rep-card-head">
          <div>
            <h3>能力画像与分析快照</h3>
            <p className="rep-card-sub">
              五维独立评估，不折算综合总分，避免效率或安全短板被平均分掩盖
            </p>
          </div>
          {snap.analysis && (
            <span className="rep-card-meta">
              {snap.analysis.caseCount} 题 · {snap.analysis.trialCount} 试次
            </span>
          )}
        </div>

        <div className="rep-radar-layout">
          <div className="rep-radar-plot">
            <QualityRadarChart dimensions={dimensions} />
          </div>
          <div className="rep-dim-list">
            {dimensions.map((dim) => {
              const tone = dim.status === "pass" ? "A" : dim.status === "fail" ? "D" : "B";
              const statusText =
                dim.status === "pass"
                  ? "达标"
                  : dim.status === "fail"
                    ? "未达标"
                    : dim.status === "unknown"
                      ? "不可用"
                      : "待关注";
              const pct = dim.score !== null ? Math.max(0, Math.min(100, dim.score)) : 0;
              return (
                <div key={dim.id} className="exec-metric-col rep-dim-row">
                  <div className="rep-dim-row-top">
                    <span className="rep-dim-name">{dim.label}</span>
                    <span className="eval-tag" data-tone={tone}>
                      {statusText}
                    </span>
                    <strong className="rep-dim-score">
                      {dim.score !== null ? `${dim.score}` : "—"}
                    </strong>
                  </div>
                  <div className="rep-dim-gauge" aria-hidden="true">
                    <i data-status={dim.status} style={{ width: `${pct}%` }} />
                  </div>
                  <div className="exec-sub">{dim.summary}</div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* 3. Score Distribution + Method-Specific Diagnostics */}
      <div className="rep-grid-2">
        <section className="rep-card" aria-label="得分分布直方图">
          <div className="rep-card-head">
            <div>
              <h3>得分分布与通过线</h3>
              <p className="rep-card-sub">
                有效均分 {snap.avgScore ?? "—"}
                {visuals?.passScore != null ? ` · 通过线 ${visuals.passScore} 分` : ""}
                {" · "}高分标红代表被硬门槛拦截
              </p>
            </div>
          </div>
          {visuals ? (
            <ScoreHistogramChart buckets={visuals.scoreHistogram} passScore={visuals.passScore} />
          ) : (
            <p className="exec-sub">当前修订缺少逐题得分分布快照</p>
          )}
        </section>

        <section className="rep-card" aria-label={methodHeading.title}>
          <div className="rep-card-head">
            <div>
              <h3>{methodHeading.title}</h3>
              <p className="rep-card-sub">{methodHeading.subtitle}</p>
            </div>
          </div>
          {hasRubric && visuals ? (
            <RubricBreakdownChart rows={visuals.rubricBreakdown} />
          ) : hasParts && visuals ? (
            <PartBreakdownChart rows={visuals.partBreakdown} scoringKind={scoringKind} />
          ) : primaryBinding ? (
            <dl className="exec-kv-list">
              <div className="exec-kv-row">
                <dt>评测集</dt>
                <dd>
                  {primaryBinding.setName} v{primaryBinding.setVersion}（
                  {primaryBinding.partition === "test" ? "测试集" : "验证集"}）
                </dd>
              </div>
              <div className="exec-kv-row">
                <dt>通过 / 已判</dt>
                <dd>
                  {primaryBinding.passed} / {primaryBinding.judged}（
                  {formatPct(primaryBinding.passRate)}）
                </dd>
              </div>
              <div className="exec-kv-row">
                <dt>有效均分</dt>
                <dd>{primaryBinding.avgScore ?? "—"}</dd>
              </div>
              <div className="exec-kv-row">
                <dt>时延 P50 / P95</dt>
                <dd>
                  {formatLatency(primaryBinding.p50LatencyMs)} /{" "}
                  {formatLatency(primaryBinding.p95LatencyMs)}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="exec-sub">当前判分规则未产生分项明细</p>
          )}
        </section>
      </div>

      {/* 4. Repeated-Sampling Stability (when repeatCount > 1) */}
      {stability && (
        <section className="rep-card" aria-label="重复采样稳定性分布">
          <div className="rep-card-head">
            <div>
              <h3>重复采样稳定性（每题执行 {stability.repeatCount} 次）</h3>
              <p className="rep-card-sub">
                Pass@{stability.repeatCount} {formatPct(snap.passAtK)} · Pass^
                {stability.repeatCount} {formatPct(snap.passPowK)} · 波动题 {stability.flaky} /{" "}
                {stability.totalCases} 题
              </p>
            </div>
          </div>
          <StabilityBreakdownChart stability={stability} />
        </section>
      )}

      {/* 5. Stratum Slice Breakdown (when multiple strata exist) */}
      {hasStrata && visuals && (
        <section className="rep-card" aria-label="分层表现切片">
          <div className="rep-card-head">
            <div>
              <h3>分层通过率切片</h3>
              <p className="rep-card-sub">按评测集分层（stratum）由低到高排序，快速识别薄弱分组</p>
            </div>
          </div>
          <StratumBreakdownChart rows={visuals.stratumBreakdown} overallPassRate={snap.passRate} />
        </section>
      )}

      {/* 6. Efficiency vs Quality Quadrant Scatter (non-Holdout only) */}
      {hasScatter && visuals && (
        <section className="rep-card" aria-label="时延与得分分布象限">
          <div className="rep-card-head">
            <div>
              <h3>时延与得分象限</h3>
              <p className="rep-card-sub">
                气泡大小反映 Token
                消耗；定位“高耗时低分”或“高分被硬门槛拦截”的异常试次，点击圆点查看证据
              </p>
            </div>
            <span className="rep-card-meta">
              P50 {formatLatency(snap.p50LatencyMs)} · P95 {formatLatency(snap.p95LatencyMs)}
            </span>
          </div>
          <EfficiencyScatterChart
            points={visuals.scatterPoints}
            passScore={visuals.passScore}
            p50LatencyMs={snap.p50LatencyMs}
            onSelectTrial={onInspectTrial}
          />
        </section>
      )}
    </div>
  );
}
