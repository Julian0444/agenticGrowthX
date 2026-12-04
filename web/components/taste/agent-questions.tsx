'use client';
import { useState } from 'react';
import { workspaceHeaders } from '@/lib/client/workspace-request';
import { ROLE_ACTIVITY, TEAM_PERSONAS, type AgentQuestion } from '@/lib/contracts/agent-activity';

// Questions the team is waiting on, answered with one click on a suggested
// option or in the user's own words. The answer resumes the waiting work.

const personaFor = (role: string) => TEAM_PERSONAS.find(persona => (persona.roles as readonly string[]).includes(role)) ?? TEAM_PERSONAS[0];

async function sendAnswer(taskId: string, answer: string) {
  const response = await fetch('/api/questions/answer', { method: 'POST', headers: { ...workspaceHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId, answer }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((body as { error?: string }).error || 'The answer could not be sent.');
}

function QuestionCard({ item, onAnswered }: { item: AgentQuestion; onAnswered: () => void }) {
  const persona = personaFor(item.role);
  const [own, setOwn] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function answer(text: string) {
    if (!text.trim()) return;
    setBusy(true); setError('');
    try { await sendAnswer(item.taskId, text.trim()); onAnswered(); } catch (caught) { setError(caught instanceof Error ? caught.message : 'The answer could not be sent.'); } finally { setBusy(false); }
  }
  const about = item.opportunityTitle ?? item.projectGoal;
  return <div className="tg-question" role="group" aria-label={`${persona.name} asks`}>
    <header><img src={persona.photo} alt="" width={28} height={28} /><div><strong>{persona.name} asks</strong><small>{ROLE_ACTIVITY[item.role].job}{about ? ` · ${about}` : ''}</small></div></header>
    <p>{item.question}</p>
    {item.options.length > 0 && <div className="tg-question-options">{item.options.map(option => <button key={option.label} type="button" className="tg-secondary" disabled={busy} title={option.answer} onClick={() => answer(option.answer)}>{option.label}</button>)}</div>}
    <form className="tg-question-own" onSubmit={event => { event.preventDefault(); void answer(own); }}>
      <input value={own} onChange={event => setOwn(event.target.value)} placeholder={item.options.length ? 'Or write your own answer…' : 'Write your answer…'} maxLength={1200} disabled={busy} aria-label="Your answer" />
      <button type="submit" className="tg-primary" disabled={busy || !own.trim()}>{busy ? 'Sending…' : 'Answer'}</button>
    </form>
    {error && <p className="tg-question-error" role="alert">{error}</p>}
  </div>;
}

export function AgentQuestions({ questions, onAnswered }: { questions: AgentQuestion[]; onAnswered: () => void }) {
  const [hidden, setHidden] = useState<string[]>([]);
  const shown = questions.filter(item => !hidden.includes(item.taskId));
  if (!shown.length) return null;
  return <div className="tg-questions">{shown.slice(0, 2).map(item => <QuestionCard key={item.taskId} item={item} onAnswered={() => { setHidden(list => [...list, item.taskId]); onAnswered(); }} />)}{shown.length > 2 && <p className="tg-questions-more">{shown.length - 2} more question{shown.length - 2 === 1 ? '' : 's'} waiting</p>}</div>;
}
