# Research: Complexity metrics after McCabe cyclomatic complexity

## Summary

Pi-lens's `high-complexity` value is a tree-sitter McCabe-style cyclomatic count (plus a nesting-depth heuristic), which is useful for cheap triage and ratchets but weak as a standalone predictor of understandability or defects. Recent practice layers **cognitive complexity**, **maintainability index**, **change-frequency/hotspot prioritization**, **domain-specific thresholds**, and emerging **LLM/static refactoring suggestions** on top of it. The evidence supports keeping complexity as one prioritization signal, not as a universal quality gate; refactoring suggestions still need tests and human/automated verification.

## Findings

1. **McCabe cyclomatic complexity measures test paths.** **Claim:** Cyclomatic complexity is defined as the number of linearly independent paths through a control-flow graph (`V(G) = E − N + 2`); it directly predicts the minimum number of branch-covering test cases. **Sources:** [McCabe 1976, IEEE TSE](https://ieeexplore.ieee.org/document/1702388), [Microsoft code-metrics docs](https://learn.microsoft.com/en-us/visualstudio/code-quality/code-metrics-cyclomatic-complexity). **Support:** direct definition. **Confidence:** high. **Researcher inference:** this is its strongest, least disputed use.
2. **Cyclomatic complexity is a modest predictor of perceived code understandability, not a reliable one.** **Claim:** In a 2023/2024 empirical study with 216 early-career developers rating 12 Java classes, both cyclomatic and cognitive complexity were only modest predictors of perceived code understandability; low values indicate good understandability, but high values are unpredictable, and neither predicted perceived problem severity. **Sources:** [Lenarduzzi et al., arXiv:2303.07722](https://arxiv.org/abs/2303.07722). **Support:** direct evidence from abstract/results. **Confidence:** medium-high (single study, junior-developer population).

3. **Cognitive complexity improves on cyclomatic complexity for comprehension measures, but does not fully capture understandability.** **Claim:** A 2020 empirical validation found cognitive complexity correlates with comprehension time and subjective understandability ratings, with mixed results for task correctness and physiological measures. **Sources:** [Muñoz Barón et al., arXiv:2007.12520](https://arxiv.org/abs/2007.12520). **Support:** direct evidence from abstract/results. **Confidence:** medium-high. The metric was designed by SonarSource as a readability-oriented alternative to cyclomatic complexity ([Campbell, Cognitive Complexity white paper](https://www.sonarsource.com/docs/CognitiveComplexity.pdf)). **Pi-lens note:** pi-lens computes a cognitive counter in its `ComplexityClient`, but its `high-complexity` diagnostic uses cyclomatic complexity + nesting depth, not cognitive complexity.

4. **Size/LOC confounding is a serious limitation.** **Claim:** Empirical work and practitioner analyses report that cyclomatic complexity is strongly correlated with lines of code and often adds little discriminative information for defect prediction beyond size; a 1988 critique characterized it as a flawed software metric. **Sources:** [critique of cyclomatic complexity as a software metric](https://www.semanticscholar.org/paper/A-critique-of-cyclomatic-complexity-as-a-software-Shepperd/a4b522d7d55c0ed38c825c4fb9fe28c14d659c0a), [CodeScene: cyclomatic complexity — a fresh look](https://codescene.com/blog/bumpy-road-code-complexity-in-context). **Support:** direct evidence from secondary summary plus practitioner analysis. **Confidence:** medium. **Researcher inference:** a complexity score alone can mostly flag "big function" rather than "hard-to-modify function".

5. **Thresholds are contextual, not universal.** **Claim:** A case study on size/complexity thresholds found that risk thresholds should be used with caution: high-risk files had higher defect probability, but defect density did not increase monotonically at the very high end. **Sources:** [Yamashita et al., Thresholds for Size and Complexity Metrics (QRS 2016)](https://posl.ait.kyushu-u.ac.jp/~kamei/publications/Yamashita_QRS2016.pdf). **Support:** direct paper (search summary). **Confidence:** medium. Common 10/15/25 cutoffs are conventions, not laws.

6. **Change-frequency/hotspot analysis is a higher-value layer than complexity alone.** **Claim:** Combining complexity with change frequency (and ownership/defect history) focuses attention on code that is both messy and frequently modified; relative code churn has been shown to predict defect-prone components better than absolute size/churn in large industrial studies. **Sources:** [Nagappan & Ball, relative code churn study](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/icse05churn.pdf); [GitHub hotspot-tool](https://github.com/zubairriaz/hotspot-tool) as a practitioner implementation; [AlOmar et al., code review practices for refactoring changes (MSR 22)](https://emanalomar.github.io/AlOmarEA/Preprint/MSR22-preprint.pdf). **Support:** interpretation from multiple sources. **Confidence:** medium. **Researcher inference:** prioritize hotspots/complexity in churn-heavy paths over a global warning count.

7. **LLM refactoring suggestions are promising but not safe by themselves.** **Claim:** In an empirical study of 180 real Java refactorings, LLMs identified far fewer opportunities than humans without scoped prompts, but prompt scoping raised ChatGPT's opportunity-detection success from 15.6% to 86.7%; 63.6% of suggested solutions were comparable to or better than human ones, yet 13/176 ChatGPT and 9/137 Gemini solutions were unsafe (changed functionality or introduced syntax errors). A detect-and-reapply tactic mitigated the risk. **Sources:** [Liu et al., arXiv:2411.04444](https://arxiv.org/abs/2411.04444). **Support:** direct abstract evidence. **Confidence:** high for the study's sample; medium for generalization.

8. **Pi-lens's practical value is triage, not judgment.** **Claim:** pi-lens emits "consider breaking it up" with no specific refactoring plan; its `high-complexity` rule is an AST approximation (1 + decision nodes + `&&`/`||`/`??`; nesting depth ≥ 6; JS/TS only; default threshold 15, configurable). **Sources:** pi-lens 4.9.0 `dist/clients/metrics/function-metrics.js`, `dist/clients/dispatch/rules/high-complexity.js`, `docs/globalconfig.md`. **Support:** direct source inspection. **Confidence:** high. **Researcher inference:** the rule is best used with churn, duplication, criticality, and tests, or as a shrink-only ratchet; it should not be treated as proof that a refactor is needed.

## Contradictions

- Some systematic-review summaries report strong correlations between cyclomatic complexity and testing/maintenance effort, while empirical readability studies find only modest predictive power. Both can be true: cyclomatic complexity is a path-count/testability measure, not a direct readability or defect oracle.
- Pi-lens's own docs/implementation expose both cyclomatic and cognitive calculations, but the `high-complexity` warning uses cyclomatic + nesting; do not assume the displayed warning value is cognitive complexity.

## Missing evidence

- Few randomized or large industrial studies of **refactoring suggestions from complexity metrics**; most evidence is observational or student/junior-developer samples.
- No universal threshold or standardized adaptive-threshold calibration method; per-domain/per-language thresholds remain policy choices.
- LLM/GNN refactoring evidence is early; reported gains are task- and sample-specific, and unsafe-edit rates require independent verification.

## Sources

- Kept: [Lenarduzzi et al. (2023/2024), arXiv:2303.07722](https://arxiv.org/abs/2303.07722) — empirical understandability study.
- Kept: [Muñoz Barón et al. (2020), arXiv:2007.12520](https://arxiv.org/abs/2007.12520) — cognitive complexity validation.
- Kept: [Campbell, Cognitive Complexity white paper](https://www.sonarsource.com/docs/CognitiveComplexity.pdf) — metric origin/design.
- Kept: [Liu et al. (2024/2025), arXiv:2411.04444](https://arxiv.org/abs/2411.04444) — LLM refactoring empirical study.
- Kept: [Yamashita et al. (QRS 2016)](https://posl.ait.kyushu-u.ac.jp/~kamei/publications/Yamashita_QRS2016.pdf) — threshold caution.
- Kept: [critique of cyclomatic complexity as a software metric](https://www.semanticscholar.org/paper/A-critique-of-cyclomatic-complexity-as-a-software-Shepperd/a4b522d7d55c0ed38c825c4fb9fe28c14d659c0a) — longstanding limitations.
- Kept: pi-lens 4.9.0 bundled source/docs — exact rule behavior.
- Rejected/deprioritized: SEO-heavy complexity blogs and vendor guides; unverified “85% CI/CD effectiveness” claim from a non-peer-reviewed review.

## Next steps

- If tuning pi-lens: keep `high-complexity` as a ratchet/triage rule, add churn/fan-in or duplication context for prioritization, and rely on tests before accepting any LLM-proposed refactor.
- If evaluating thresholds: measure locally against defect/change data instead of adopting an external 10/15/25 cutoff.
