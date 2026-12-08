'use client';
import { useState, type FormEvent } from 'react';
import type { TeamBrief } from '@/lib/contracts/event-brief';

// One short form that sets up a sponsor project: the brief the agents read,
// and the project they work in. Only what the demo needs; everything else the
// agents leave unknown instead of guessing.

export interface StudioSetup { brief: TeamBrief; goal: string; budget: number | null }

const today = () => new Date().toISOString().slice(0, 10);
const month = (date: string) => new Date(`${date}T12:00:00`).toLocaleString('en-US', { month: 'long', year: 'numeric' });

const GOALS = [
  { value: 'Product adoption', label: 'Meet buyers and users' },
  { value: 'Partnerships', label: 'Find partners' },
  { value: 'Community', label: 'Hear from our community' },
];

const DEFAULT_NOTES = 'We only sponsor events; we do not host our own. If a sponsorship price is not published, keep it unknown and ask the organizer. Search the live web for upcoming events; nearby Bay Area cities count.';

export function StudioOnboarding({ onSubmit, busy, error }: { onSubmit: (setup: StudioSetup) => Promise<void>; busy: boolean; error: string }) {
  const [form, setForm] = useState({
    website: '', description: '', audience: '', goal: 'Product adoption', city: 'San Francisco',
    from: '', to: '', budget: '5000', notes: DEFAULT_NOTES,
  });
  const [problem, setProblem] = useState('');
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => { setForm({ ...form, [key]: event.target.value }); setProblem(''); };

  function check(): string {
    try {
      const url = new URL(form.website.includes('://') ? form.website : `https://${form.website}`);
      if (!url.hostname.includes('.')) return 'Enter your company website, for example acme.dev.';
    } catch { return 'Enter your company website, for example acme.dev.'; }
    if (!form.audience.trim()) return 'Say who you want to meet at events.';
    if (!form.from || !form.to) return 'Choose the months you want to sponsor in.';
    if (form.from < today()) return 'The start date is in the past. Pick a date from today on.';
    if (form.to <= form.from) return 'The end date must come after the start date.';
    if (form.budget && !(Number(form.budget) > 0)) return 'The budget must be a positive number, or leave it empty if it is not decided.';
    return '';
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const found = check();
    if (found) { setProblem(found); return; }
    const budget = form.budget ? Number(form.budget) : null;
    const brief: TeamBrief = {
      website: form.website.trim(), goal: form.goal, audience: form.audience.trim(), budget: form.budget, city: form.city,
      from: form.from, to: form.to,
      preferences: { companyDescription: form.description.trim() || undefined, formats: 'Conference or meetup sponsorship', notes: form.notes.trim() || undefined },
    };
    const goal = `Sponsor 1–3 events in ${form.city} between ${month(form.from)} and ${month(form.to)} to meet ${form.audience.trim()}.`;
    await onSubmit({ brief, goal, budget });
  }

  return <main id="st-main" className="st-onboarding">
    <section className="st-onboarding-card">
      <p className="st-overline">GrowthX · event sponsorship</p>
      <h1>Find the events worth sponsoring.</h1>
      <p className="st-lede">Tell the team who you are and who you want to meet. Agents find real events, rank them against your budget and draft the outreach. Nothing is sent without your OK.</p>
      <form onSubmit={submit} className="st-form" noValidate>
        <label>Company website<input value={form.website} onChange={set('website')} placeholder="acme.dev" autoComplete="url" /></label>
        <label>What you do, in a sentence<input value={form.description} onChange={set('description')} placeholder="We build platform tooling that helps teams ship reliable AI services." maxLength={300} /></label>
        <label>Who you want to meet<input value={form.audience} onChange={set('audience')} placeholder="Platform and infrastructure engineering leads" maxLength={200} /></label>
        <div className="st-form-row">
          <label>What you want from events<select value={form.goal} onChange={set('goal')}>{GOALS.map(goal => <option key={goal.value} value={goal.value}>{goal.label}</option>)}</select></label>
          <label>City<select value={form.city} onChange={set('city')}>{['San Francisco', 'New York', 'Austin', 'London', 'Berlin'].map(city => <option key={city}>{city}</option>)}</select></label>
        </div>
        <div className="st-form-row">
          <label>From<input type="date" min={today()} value={form.from} onChange={set('from')} /></label>
          <label>To<input type="date" min={form.from || today()} value={form.to} onChange={set('to')} /></label>
          <label>Budget (USD)<input inputMode="numeric" value={form.budget} onChange={set('budget')} placeholder="Not decided" /></label>
        </div>
        <details className="st-form-more"><summary>Notes for the team</summary><textarea value={form.notes} onChange={set('notes')} rows={4} maxLength={800} /></details>
        {(problem || error) && <p className="st-error" role="alert">{problem || error}</p>}
        <button className="st-primary" type="submit" disabled={busy}>{busy ? 'Setting up your project…' : 'Start the project'}</button>
        <p className="st-fine">The team keeps anything it can’t confirm, like prices and dates, marked unknown.</p>
      </form>
    </section>
  </main>;
}
