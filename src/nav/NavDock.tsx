// Phone navigation (hidden from md up): four tabs the user chooses, plus "Go" with search, actions, alerts and every section.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { LogOut, Search, SlidersHorizontal, WifiOff, type LucideIcon } from 'lucide-react';

export interface NavEntry { id: string; label: string; icon: LucideIcon; run: () => void; /** Element id: the entry is offered only while that section renders something. */ anchor?: string }
export interface NavAction { label: string; icon: LucideIcon; run: () => void; needsNet?: boolean }
export interface NavRecord { id: string; title: string; sub: string; right: string; run: () => void }

export const jumpTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

const subscribe = (cb: () => void) => {
  window.addEventListener('online', cb); window.addEventListener('offline', cb);
  return () => { window.removeEventListener('online', cb); window.removeEventListener('offline', cb); };
};
const read = (k: string): string[] => { try { const v = JSON.parse(localStorage.getItem(k) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const write = (k: string, v: string[]) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } };
const ROW = 'flex w-full items-center gap-3 border-b border-gray-100 px-1 py-3 text-left text-sm text-gray-900 disabled:opacity-50';
const HEAD = 'mb-1 mt-4 text-xs font-semibold text-gray-500';

interface Props { userKey: string; active: string; entries: NavEntry[]; actions: NavAction[]; alerts: NavAction[]; records: NavRecord[]; onSignOut: () => void; recordsLabel?: string; placeholder?: string }

export default function NavDock({ userKey, active, entries, actions, alerts, records, onSignOut, recordsLabel = 'Invoices', placeholder = 'Invoice, tenant ID or section' }: Props) {
  const online = useSyncExternalStore(subscribe, () => navigator.onLine);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [q, setQ] = useState('');
  const tabsKey = `navTabs:${userKey}`, recentKey = `navRecent:${userKey}`;
  const [saved, setSaved] = useState<string[]>(() => read(tabsKey));
  useEffect(() => { setSaved(read(tabsKey)); }, [tabsKey]);

  // Saved choice first, then the order the screen lists its entries, so there is never a gap.
  const tabs = [...new Set([...saved, ...entries.map((e) => e.id)])].filter((id) => entries.some((e) => e.id === id)).slice(0, 4);
  const byId = (id: string) => entries.find((e) => e.id === id)!;
  const needle = q.trim().toLowerCase();
  const has = (s: string) => s.toLowerCase().includes(needle);
  const present = entries.filter((e) => !e.anchor || !!document.getElementById(e.anchor)?.childElementCount);
  const close = () => { setOpen(false); setEditing(false); setQ(''); };
  const go = (run: () => void) => { close(); setTimeout(run, 0); };
  const openRecord = (r: NavRecord) => { write(recentKey, [r.id, ...read(recentKey).filter((x) => x !== r.id)].slice(0, 3)); go(r.run); };

  const action = (a: NavAction) => (
    <button key={a.label} type="button" className={ROW} disabled={a.needsNet && !online} onClick={() => go(a.run)}>
      <a.icon className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="flex-1">{a.label}</span>
      {a.needsNet && !online && <span className="text-xs text-gray-500">Needs internet</span>}
    </button>
  );
  const record = (r: NavRecord) => (
    <button key={r.id} type="button" className={ROW} onClick={() => openRecord(r)}>
      <span className="min-w-0 flex-1"><span className="block truncate">{r.title}</span><span className="block truncate text-xs text-gray-500">{r.sub}</span></span>
      <span className="text-xs font-semibold">{r.right}</span>
    </button>
  );
  const found = needle ? records.filter((r) => has(`${r.title} ${r.sub}`)).slice(0, 8) : [];
  const recent = read(recentKey).map((id) => records.find((r) => r.id === id)).filter((r): r is NavRecord => !!r);
  const tasks = actions.filter((a) => has(a.label));
  const pages = present.filter((e) => has(e.label));

  const tab = (id: string) => {
    const e = byId(id);
    return (
      <button key={id} type="button" onClick={e.run} aria-current={active === id ? 'page' : undefined}
        className={`flex h-16 min-w-0 flex-col items-center justify-center gap-1 text-[11px] ${active === id ? 'font-semibold text-indigo-700' : 'text-gray-500'}`}>
        <e.icon className="h-5 w-5" aria-hidden="true" /><span className="w-full truncate text-center">{e.label}</span>
      </button>
    );
  };

  return createPortal(
    <div className="md:hidden">
      <nav aria-label="Primary" className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-gray-200 bg-white pb-[env(safe-area-inset-bottom,0px)]">
        {tabs.slice(0, 2).map(tab)}
        <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={alerts.length ? `Go, ${alerts.length} need attention` : 'Go'} className="relative col-start-3 row-start-1 flex h-16 flex-col items-center justify-center gap-1 text-[11px] font-semibold text-gray-900">
          <span className="flex h-8 w-11 items-center justify-center rounded-xl bg-indigo-600 text-white"><Search className="h-4 w-4" aria-hidden="true" /></span>Go
          {alerts.length > 0 && <span className="absolute right-3 top-1 min-w-[1rem] rounded-full bg-red-600 px-1 text-center text-[10px] font-bold leading-4 text-white">{alerts.length}</span>}
        </button>
        {tabs.slice(2, 4).map(tab)}
      </nav>
      {open && (
        <div className="fixed inset-0 z-[45] flex flex-col justify-end bg-black/50" onClick={(ev) => { if (ev.target === ev.currentTarget) close(); }}>
          <div role="dialog" aria-modal="true" aria-label="Go" className="flex max-h-[85dvh] flex-col rounded-t-2xl bg-white">
            <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
              {!online && <p className="mt-3 flex items-center gap-2 text-xs text-gray-500"><WifiOff className="h-4 w-4" />Offline. Searching what is already loaded.</p>}
              {editing ? (
                <>
                  <p className={HEAD}>Choose your four tabs</p>
                  {tabs.map((id, i) => (
                    <select key={i} aria-label={`Tab ${i + 1}`} value={id} className="mb-2 w-full rounded-xl border border-gray-200 bg-gray-50 p-3 text-base text-gray-900"
                      onChange={(ev) => { const next = [...tabs]; const j = next.indexOf(ev.target.value); if (j >= 0) next[j] = next[i]; next[i] = ev.target.value; write(tabsKey, next); setSaved(next); }}>
                      {entries.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
                    </select>
                  ))}
                  <button type="button" className={ROW} onClick={() => setEditing(false)}>Done</button>
                </>
              ) : (
                <>
                  {found.length > 0 && <><p className={HEAD}>{recordsLabel}</p>{found.map(record)}</>}
                  {!needle && alerts.length > 0 && <><p className={HEAD}>Needs attention</p>{alerts.map(action)}</>}
                  {tasks.length > 0 && <><p className={HEAD}>Do</p>{tasks.map(action)}</>}
                  {!needle && recent.length > 0 && <><p className={HEAD}>Recent</p>{recent.map(record)}</>}
                  {pages.length > 0 && <p className={HEAD}>All sections</p>}
                  <div className="grid grid-cols-3 gap-2">
                    {pages.map((e) => (
                      <button key={e.id} type="button" onClick={() => go(e.run)} className="flex flex-col items-center gap-1 rounded-xl border border-gray-100 p-3 text-xs text-gray-700">
                        <e.icon className="h-4 w-4" aria-hidden="true" /><span className="w-full truncate text-center">{e.label}</span>
                      </button>
                    ))}
                  </div>
                  {needle && !found.length && !pages.length && !tasks.length && <p className="py-4 text-sm text-gray-500">No matches. Try a tenant ID, month or section.</p>}
                  {!needle && <>
                    <button type="button" className={ROW} onClick={() => setEditing(true)}><SlidersHorizontal className="h-4 w-4" />Customise tabs</button>
                    <button type="button" className={ROW} onClick={() => go(onSignOut)}><LogOut className="h-4 w-4" />Sign out</button>
                  </>}
                </>
              )}
            </div>
            <div className="flex gap-2 border-t border-gray-200 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]">
              <label className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-gray-100 px-3">
                <Search className="h-4 w-4 text-gray-400" aria-hidden="true" />
                <input value={q} onChange={(ev) => { setQ(ev.target.value); setEditing(false); }} placeholder={placeholder} aria-label="Search" className="min-w-0 flex-1 bg-transparent py-3 text-base text-gray-900 outline-none" />
              </label>
              <button type="button" onClick={close} className="px-2 text-sm text-gray-600">Close</button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
