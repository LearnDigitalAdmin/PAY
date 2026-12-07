// LeaseCard.tsx - tenant's lease(s): download the agreement, request renew / extend / move-out. Decisions happen in PMS.
import React, { useCallback, useEffect, useState } from 'react';
import { httpsCallable } from 'firebase/functions';
import { FileText, Loader2 } from 'lucide-react';
import { functions } from './Firebase';

interface L { id: string; unitNumber: string; propertyName: string; startDate: string; endDate: string; rent: number; status: string; daysLeft: number; link: string }
interface R { id: string; leaseId: string; kind: string; status: string; months: number | null; moveOutDate: string | null }
type Kind = 'renew' | 'extend' | 'moveout';
const call = httpsCallable(functions, 'payLease');
const label: Record<string, string> = { active: 'Active', expiring: 'Ending soon', expired: 'Expired' };
const tone: Record<string, string> = { active: 'bg-green-100 text-green-800', expiring: 'bg-amber-100 text-amber-800', expired: 'bg-red-100 text-red-800' };

const LeaseCard: React.FC = () => {
  const [leases, setLeases] = useState<L[]>([]); const [reqs, setReqs] = useState<R[]>([]);
  const [loading, setLoading] = useState(true); const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ leaseId: string; kind: Kind } | null>(null);
  const [months, setMonths] = useState(12); const [moveOut, setMoveOut] = useState(''); const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    try { const r: any = (await call({ op: 'mine' })).data; setLeases(r.leases || []); setReqs(r.requests || []); } catch { /* no lease yet */ } finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const submit = async () => {
    if (!form) return; setBusy(true); setMsg('');
    try {
      await call({ op: 'request', leaseId: form.leaseId, kind: form.kind, months, moveOutDate: moveOut, note });
      setForm(null); setNote(''); setMsg('Request sent. We will SMS you when it is decided.'); await load();
    } catch (e: any) { setMsg(e?.message || 'Could not send the request.'); } finally { setBusy(false); }
  };

  if (loading) return null;
  if (!leases.length) return null;
  return (
    <div className="bg-white rounded-lg shadow p-4 mb-6">
      <h2 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2"><FileText className="w-5 h-5" /> My lease</h2>
      {leases.map((l) => {
        const pending = reqs.filter((r) => r.leaseId === l.id && r.status === 'pending');
        return (
          <div key={l.id} className="border rounded-lg p-3 mb-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div><p className="font-semibold">{l.propertyName} - {l.unitNumber}</p>
                <p className="text-sm text-gray-600">{l.startDate} to {l.endDate} - KES {Number(l.rent).toLocaleString()}/month</p></div>
              <span className={`text-xs px-2 py-1 rounded-full ${tone[l.status] || ''}`}>{label[l.status] || l.status}{l.status !== 'expired' && l.daysLeft <= 60 ? ` (${l.daysLeft}d)` : ''}</span>
            </div>
            <div className="flex flex-wrap gap-2 mt-3">
              <a href={`${l.link}${String(l.link).includes('?') ? '&' : '?'}dl=1`} rel="noreferrer" className="px-3 py-1.5 text-sm rounded bg-gray-900 text-white">Download PDF</a>
              {(['renew', 'extend', 'moveout'] as Kind[]).filter((k) => !(l.status === 'expired' && k !== 'renew') && !pending.some((p) => p.kind === k)).map((k) => (
                <button key={k} onClick={() => { setForm({ leaseId: l.id, kind: k }); setMsg(''); }} className="px-3 py-1.5 text-sm rounded border">{k === 'moveout' ? 'Request move-out' : k === 'renew' ? 'Renew' : 'Extend'}</button>
              ))}
            </div>
            {pending.map((p) => <p key={p.id} className="text-sm text-amber-700 mt-2">Pending: {p.kind === 'moveout' ? `move-out on ${p.moveOutDate}` : `${p.kind} (${p.months} mo)`} - awaiting your landlord/agent</p>)}
            {form?.leaseId === l.id && (
              <div className="mt-3 p-3 bg-gray-50 rounded space-y-2">
                {form.kind === 'moveout'
                  ? <label className="block text-sm">Move-out date<input type="date" value={moveOut} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setMoveOut(e.target.value)} className="block mt-1 border rounded px-2 py-1" /></label>
                  : <label className="block text-sm">For how many months<select value={months} onChange={(e) => setMonths(Number(e.target.value))} className="block mt-1 border rounded px-2 py-1">{[3, 6, 12, 24].map((m) => <option key={m} value={m}>{m}</option>)}</select></label>}
                <input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="w-full border rounded px-2 py-1 text-sm" />
                <div className="flex gap-2">
                  <button disabled={busy || (form.kind === 'moveout' && !moveOut)} onClick={submit} className="px-3 py-1.5 text-sm rounded bg-gray-900 text-white disabled:opacity-50">{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Send request'}</button>
                  <button onClick={() => setForm(null)} className="px-3 py-1.5 text-sm rounded border">Cancel</button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {msg && <p className="text-sm text-gray-700">{msg}</p>}
    </div>
  );
};
export default LeaseCard;
