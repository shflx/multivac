import { useEffect, useState } from 'react';
import type { DailyItem } from '@multivac/contracts';
import { dailyPage } from './daily-api.js';
import './daily.css';

const tabs = { today: '今天', later: '之后', done: '已完成' } as const;

export function DailyApp({ active }: { active: boolean }) {
  const [view, setView] = useState<keyof typeof tabs>('today');
  const [items, setItems] = useState<DailyItem[]>([]);
  const [error, setError] = useState('');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    dailyPage(view, zone, 0, controller.signal).then(result => {
      setItems(result.items);
      setError('');
    }, (error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [active, view, zone]);

  return <div className="daily-layout">
    <section className="daily-main">
      <header className="daily-heading"><h2>{tabs[view]}</h2><nav aria-label="日常视图">
        {Object.entries(tabs).map(([id, label]) => <button type="button" key={id} aria-pressed={view === id}
          onClick={() => { setItems([]); setView(id as typeof view); }}>{label}</button>)}
      </nav></header>
      <div className="daily-list">{error && <p role="alert">{error}</p>}{items.map(item => <div key={item.id}>{item.title}</div>)}</div>
    </section>
    <aside className="daily-bugs"><h2>bug 收集</h2></aside>
  </div>;
}
