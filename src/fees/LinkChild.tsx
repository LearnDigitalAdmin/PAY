import { useState } from 'react';
import { X, Search } from 'lucide-react';
import { errText, feeFindSchool, feeLinkChild } from './api';

/** Connect a child by hand: find the school (by name or school code), then give the admission number OR the parent phone the school has, plus the child's first name. */
export default function LinkChild({ onClose, onLinked }: { onClose: () => void; onLinked: () => void }) {
  const [byCode, setByCode] = useState(false); const [q, setQ] = useState(''); const [code, setCode] = useState('');
  const [schools, setSchools] = useState<{ schoolId: string; name: string }[] | null>(null);
  const [school, setSchool] = useState<{ schoolId: string; name: string } | null>(null);
  const [method, setMethod] = useState<'admission' | 'phone'>('admission'); const [adm, setAdm] = useState(''); const [pp, setPp] = useState(''); const [first, setFirst] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const field = 'w-full border border-gray-300 rounded-lg px-3 py-2';

  async function search() { setErr(''); setBusy(true); try { setSchools((await feeFindSchool({ q })).schools); } catch (e) { setErr(errText(e)); } setBusy(false); }
  async function link() {
    setErr(''); setBusy(true);
    try {
      await feeLinkChild({ ...(school ? { schoolId: school.schoolId } : { payCode: code }), firstName: first, ...(method === 'admission' ? { admissionNo: adm } : { parentPhone: pp }) });
      onLinked(); onClose();
    } catch (e) { setErr(errText(e)); }
    setBusy(false);
  }
  const ready = (school || (byCode && code.trim().length >= 6)) && first.trim().length >= 2 && (method === 'admission' ? adm.trim().length >= 2 : pp.replace(/\D/g, '').length >= 9);
  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl p-5 max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between mb-3"><div><h3 className="text-lg font-bold text-gray-900">Add a child</h3><p className="text-sm text-gray-600">Connect to your child’s school to see fees and pay.</p></div><button onClick={onClose} aria-label="Close" className="p-1 text-gray-500"><X className="w-5 h-5" /></button></div>
        {!school && !byCode && (<>
          <label className="text-sm font-medium text-gray-700">1. Find the school</label>
          <div className="flex gap-2 mt-1"><input className={field} placeholder="Start of the school’s name" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && q.trim().length >= 3 && search()} />
            <button onClick={search} disabled={busy || q.trim().length < 3} className="bg-green-600 text-white px-3 rounded-lg disabled:opacity-50" aria-label="Search"><Search className="w-5 h-5" /></button></div>
          {schools && (schools.length === 0 ? <p className="text-sm text-gray-600 mt-2">No school found. The school may not be collecting fees here yet.</p> :
            <div className="mt-2 border rounded-lg divide-y">{schools.map((s) => <button key={s.schoolId} onClick={() => setSchool(s)} className="w-full text-left px-3 py-2 hover:bg-green-50">{s.name}</button>)}</div>)}
          <button className="text-sm text-green-700 mt-3 underline" onClick={() => setByCode(true)}>I have a school code (SY-XXXXXX)</button>
        </>)}
        {!school && byCode && (<>
          <label className="text-sm font-medium text-gray-700">School code</label>
          <input className={`${field} mt-1 uppercase`} placeholder="SY-XXXXXX" value={code} onChange={(e) => setCode(e.target.value)} />
          <button className="text-sm text-green-700 mt-2 underline" onClick={() => setByCode(false)}>Search by name instead</button>
        </>)}
        {(school || (byCode && code.trim().length >= 6)) && (<div className="mt-3">
          {school && <p className="text-sm bg-green-50 border border-green-200 rounded-lg px-3 py-2 mb-3"><b>{school.name}</b> <button className="text-green-700 underline ml-2" onClick={() => setSchool(null)}>change</button></p>}
          <label className="text-sm font-medium text-gray-700">2. Which child?</label>
          <div className="grid grid-cols-2 gap-2 my-2">
            <button className={`py-2 rounded-lg border text-sm ${method === 'admission' ? 'bg-green-600 text-white border-green-600' : 'border-gray-300'}`} onClick={() => setMethod('admission')}>Admission number</button>
            <button className={`py-2 rounded-lg border text-sm ${method === 'phone' ? 'bg-green-600 text-white border-green-600' : 'border-gray-300'}`} onClick={() => setMethod('phone')}>Parent’s phone</button>
          </div>
          {method === 'admission' ? <input className={field} placeholder="Admission number" value={adm} onChange={(e) => setAdm(e.target.value)} /> : <input className={field} inputMode="tel" placeholder="Parent phone the school has on record" value={pp} onChange={(e) => setPp(e.target.value)} />}
          <input className={`${field} mt-2`} placeholder="Child’s first name" value={first} onChange={(e) => setFirst(e.target.value)} />
          <button disabled={busy || !ready} onClick={link} className="w-full bg-green-600 text-white py-3 rounded-lg font-semibold mt-4 disabled:opacity-50">{busy ? 'Connecting…' : 'Connect'}</button>
        </div>)}
        {err && <p className="text-sm text-red-600 mt-3">{err}</p>}
        <p className="text-xs text-gray-500 mt-4">If your phone number is already on your child’s school record, they appear on their own. No need to do this.</p>
      </div>
    </div>
  );
}
