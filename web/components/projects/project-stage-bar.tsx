'use client';
import { Check, Circle } from 'lucide-react';
import type { ProjectSummary } from '@/lib/contracts/project';
import './projects.css';

export function projectKindLabel(kind: ProjectSummary['kind']): string {
  return kind === 'host' ? 'Host project' : 'Sponsor project';
}

/** Stage dots for one project: finished stages, the current stage, and what is left. */
export function StageTrack({ summary, compact = false }: { summary: ProjectSummary; compact?: boolean }) {
  return <ol className={`tg-stage-track${compact ? ' is-compact' : ''}`} aria-label={`Stage ${summary.stageIndex + 1} of ${summary.stages.length}`}>
    {summary.stages.map((stage, index) => <li key={stage.id} data-state={index < summary.stageIndex ? 'done' : index === summary.stageIndex ? 'current' : 'next'} title={stage.name}>
      <span className="sr-only">{stage.name}{index < summary.stageIndex ? ', done' : index === summary.stageIndex ? ', current stage' : ''}</span>
    </li>)}
  </ol>;
}

/** The focused project's stage and what it needs before the team can move on. */
export function ProjectStageBar({ summary, onOpen, onReport }: { summary: ProjectSummary; onOpen: () => void; onReport?: () => void }) {
  const stage = summary.stages[summary.stageIndex];
  const metCount = summary.criteria.filter(item => item.met).length;
  const final = summary.stageIndex === summary.stages.length - 1;
  return <section className="tg-stage-bar" aria-label="Project stage" data-project-id={summary.project.id}>
    <div className="tg-stage-head">
      <span className={`tg-kind tg-kind-${summary.kind}`}><i />{projectKindLabel(summary.kind)}{summary.project.status !== 'active' && ` · ${summary.project.status}`}</span>
      <span className="tg-stage-links">{summary.hasReport && onReport && <button className="tg-text-button" onClick={onReport}>View report</button>}<button className="tg-text-button" onClick={onOpen}>All projects</button></span>
    </div>
    <p className="tg-stage-goal">{summary.project.goal}</p>
    <StageTrack summary={summary} />
    <div className="tg-stage-now"><strong data-stage={stage?.id}>{stage?.name ?? summary.project.stage}</strong><span>Stage {summary.stageIndex + 1} of {summary.stages.length}</span></div>
    {summary.criteria.length > 0
      ? <ul className="tg-stage-criteria" aria-label={`To finish ${stage?.name ?? 'this stage'}: ${metCount} of ${summary.criteria.length} done`}>
        {summary.criteria.map(item => <li key={item.id} data-met={item.met}>{item.met ? <Check size={12} aria-label="Done" /> : <Circle size={10} aria-label="To do" />}<span>{item.detail}</span></li>)}
      </ul>
      : <p className="tg-stage-final">{final ? 'Final stage. Results and lessons are gathered here.' : 'No requirements for this stage.'}</p>}
  </section>;
}
