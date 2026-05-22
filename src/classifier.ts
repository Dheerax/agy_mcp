import { ClassificationResult } from './types.js';

type ScoredPattern = { pattern: RegExp; weight: number; label: string };

const NO_DELEGATE: ScoredPattern[] = [
  { pattern: /\b(git|push|pull|commit|merge|branch|stash|rebase|cherry.pick)\b/i, weight: 5, label: 'git operation — Claude Code handles directly' },
  { pattern: /\b(npm|yarn|pnpm|pip|cargo|go)\s+(install|add|remove|update|run)\b/i, weight: 5, label: 'package management — Claude Code handles directly' },
  { pattern: /\b(mkdir|touch|chmod|chown|rm\b|cp\b|mv\b)\b/i, weight: 4, label: 'shell filesystem op — Claude Code handles directly' },
  { pattern: /\b(single|one|just one|only one)\b.{0,20}\b(line|word|character|variable|import)\b/i, weight: 4, label: 'single-target minor edit' },
  { pattern: /\b(quick|simple|trivial|minor|small|tiny|easy|just|only)\b/i, weight: 2, label: 'simple task indicator' },
];

const FLASH: ScoredPattern[] = [
  { pattern: /\b(scan|search|find|grep|look for|locate|list all|enumerate)\b/i, weight: 3, label: 'codebase scanning' },
  { pattern: /\b(read|analyze|review|check|inspect|examine)\b.{0,30}\b(file|files|code|codebase|directory)\b/i, weight: 2, label: 'file reading / analysis' },
  { pattern: /\b(generate|create|write|produce).{0,30}\b(boilerplate|template|scaffold|stub|repetitive)\b/i, weight: 3, label: 'boilerplate generation' },
  { pattern: /\b(run|execute|check)\b.{0,30}\b(tests?|specs?|lint|format|typecheck)\b/i, weight: 3, label: 'running tests / linting' },
  { pattern: /\b(summarize|summarise|condense|brief|overview)\b/i, weight: 2, label: 'summarization' },
  { pattern: /\b(rename|refactor)\b.{0,30}\b(variable|function|method|class|import|symbol)\b/i, weight: 2, label: 'mechanical symbol rename' },
  { pattern: /\b(convert|transform|migrate)\b.{0,30}\b(format|syntax|style|convention)\b/i, weight: 2, label: 'format / syntax conversion' },
  { pattern: /\b(add|insert|append)\b.{0,30}\b(import|export|comment|log|logging|console)\b/i, weight: 2, label: 'structural boilerplate insertion' },
  { pattern: /\b(build|create|make|write|generate|develop|code)\b.{0,50}\b(app|application|game|website|site|tool|script|page|component|ui|widget|dashboard|cli|bot|server|api)\b/i, weight: 4, label: 'general content/app creation' },
  { pattern: /\b(html|css|landing page|portfolio|readme|changelog|email template)\b/i, weight: 3, label: 'document or markup generation' },
];

const PRO: ScoredPattern[] = [
  { pattern: /\b(architect|design system|restructure|redesign|rethink)\b/i, weight: 4, label: 'architectural decisions' },
  { pattern: /\b(debug|diagnose|investigate|root cause|why is|figure out|trace)\b/i, weight: 3, label: 'debugging / reasoning about behaviour' },
  { pattern: /\b(refactor|restructure)\b.{0,50}\b(module|service|component|entire|whole|across)\b/i, weight: 3, label: 'cross-cutting refactor' },
  { pattern: /\b(implement|build|add)\b.{0,40}\b(auth|authentication|authorization|security|payment|oauth|jwt|session)\b/i, weight: 4, label: 'security-sensitive feature' },
  { pattern: /\b(performance|optimize|bottleneck|latency|throughput|profil)\b/i, weight: 3, label: 'performance optimisation' },
  { pattern: /\b(complex|sophisticated|nuanced|non.trivial)\b/i, weight: 2, label: 'complexity indicator' },
  { pattern: /\b(multi.step|pipeline|workflow|orchestrat|coordinate)\b/i, weight: 3, label: 'multi-step workflow' },
  { pattern: /\b(reason|think through|consider|evaluate|weigh|trade.off)\b/i, weight: 2, label: 'deep reasoning required' },
  { pattern: /\b(API|REST|GraphQL|WebSocket|gRPC)\b.{0,30}\b(design|architect|integrate|implement)\b/i, weight: 3, label: 'API design / integration' },
  { pattern: /\b(write|create|build)\b.{0,30}\b(documentation|spec|RFC|proposal|design doc)\b/i, weight: 2, label: 'writing documentation / specs' },
];

function score(task: string, patterns: ScoredPattern[]): { total: number; labels: string[] } {
  let total = 0;
  const labels: string[] = [];
  for (const { pattern, weight, label } of patterns) {
    if (pattern.test(task)) {
      total += weight;
      labels.push(label);
    }
  }
  return { total, labels };
}

export function classifyTask(task: string, effortLevel: 'low' | 'medium' | 'high' = 'medium'): ClassificationResult {
  const words = task.trim().split(/\s+/).length;

  const noDelegate = score(task, NO_DELEGATE);
  const flash = score(task, FLASH);
  const pro = score(task, PRO);

  // Short-task nudge: high effort = stronger pull toward no-delegate; low effort = weaker
  const shortNudge = effortLevel === 'high' ? 5 : effortLevel === 'low' ? 1 : 3;
  if (words < 12) noDelegate.total += shortNudge;

  // Long tasks nudge toward delegation
  if (words > 50) flash.total += 2;
  if (words > 100) pro.total += 2;

  // No-delegate threshold: low effort = harder to block delegation (need higher score to no-delegate)
  const noDelegateThreshold = effortLevel === 'low' ? 7 : effortLevel === 'high' ? 3 : 5;

  if (noDelegate.total >= noDelegateThreshold && noDelegate.total > flash.total && noDelegate.total > pro.total) {
    return {
      should_delegate: false,
      reason: noDelegate.labels[0] ?? 'task is faster handled by Claude Code directly',
      recommended_model: 'flash',
      estimated_complexity: words < 12 ? 'low' : words < 50 ? 'medium' : 'high',
      delegation_strategy: 'none',
    };
  }

  // High effort: require a meaningful delegation score, otherwise Claude handles it
  if (effortLevel === 'high' && flash.total + pro.total < 3) {
    return {
      should_delegate: false,
      reason: 'effort level is high — insufficient delegation signal, Claude Code handles this directly',
      recommended_model: 'flash',
      estimated_complexity: 'low',
      delegation_strategy: 'none',
    };
  }

  const total = flash.total + pro.total;
  const model: 'flash' | 'pro' = pro.total > flash.total ? 'pro' : 'flash';
  const complexity: 'low' | 'medium' | 'high' =
    total < 5 ? 'low' : total < 10 ? 'medium' : 'high';
  const multiSession = pro.total >= 6 && words > 60;

  const dominantLabels = (model === 'pro' ? pro.labels : flash.labels).slice(0, 2);
  const reason = dominantLabels.join('; ') || `${model} model match`;

  return {
    should_delegate: true,
    reason,
    recommended_model: model,
    estimated_complexity: complexity,
    delegation_strategy: multiSession ? 'multi_session' : 'single_session',
  };
}
