import { useEffect, useState } from 'react';
import { type SchoolOverview, errText, feeSchoolOverview, kes } from './api';

/** Collection dashboard for a school's admin (and a read-only version for teachers). */
export default function SchoolFees({ schoolId }: { schoolId: string }) {
  const [d, setD] = useState<SchoolOverview | null>(null); const [err, setErr] = useState('');
  useEffect(() => { feeSchoolOverview({ schoolId }).then(setD).catch((e) => setErr(errText(e))); }, [schoolId]);
  if (err) return <p className="text-sm text-red-600">{err}</p>;
  if (!d) return <p className="text-sm text-gray-500">Loading…</p>;
  const admin = d.role === 'schoolAdmin';
  const stat = (label: string, v: string, tone = 'text-gray-900') => <div className="bg-white rounded-xl shadow p-4"><p className="text-xs text-gray-500">{label}</p><p className={`text-xl font-bold ${tone}`}>{v}</p></div>;
  return (
    <div className="space-y-4">
      <h3 className="font-bold text-gray-900">{d.schoolName}</h3>
      {d.collecting && (
        <div className={`rounded-lg px-3 py-2 text-sm border ${d.collecting.costChosen && d.collecting.settlement === 'verified' ? 'bg-green-50 border-green-200 text-green-900' : 'bg-amber-50 border-amber-200 text-amber-900'}`}>
          {d.collecting.costChosen && d.collecting.settlement === 'verified'
            ? <>Collecting fees. Parents pay with school code <b>SY-{d.collecting.payCode}</b> or on WhatsApp.</>
            : <>Fee collection is not on yet. Finish setup in the Register app (choose who pays the transaction cost and add the payout account).</>}
        </div>
      )}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {admin && stat('Collected today', kes(d.totals.collectedTodayMinor), 'text-green-700')}
        {admin && stat('Collected this month', kes(d.totals.collectedMonthMinor), 'text-green-700')}
        {admin && stat('Collected in total', kes(d.totals.collectedTotalMinor))}
        {stat('Still owed', kes(d.totals.owedMinor), 'text-red-600')}
        {stat('Students owing', `${d.totals.owing} of ${d.totals.students}`)}
      </div>
      <div className="bg-white rounded-xl shadow overflow-hidden">
        <div className="px-4 py-3 border-b font-semibold text-gray-900">By class</div>
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-gray-50 text-gray-500 text-xs"><tr><th className="text-left px-4 py-2">Class</th><th className="text-right px-4 py-2">Students</th><th className="text-right px-4 py-2">Owing</th><th className="text-right px-4 py-2">Owed</th></tr></thead>
          <tbody>{d.classes.map((c) => <tr key={c.classCode} className="border-t"><td className="px-4 py-2">{c.classCode}</td><td className="px-4 py-2 text-right">{c.students}</td><td className="px-4 py-2 text-right">{c.owing}</td><td className="px-4 py-2 text-right font-medium">{kes(c.owedMinor)}</td></tr>)}
            {d.classes.length === 0 && <tr><td colSpan={4} className="px-4 py-4 text-gray-500">No fee accounts yet.</td></tr>}</tbody></table></div>
      </div>
      {admin && (
        <div className="bg-white rounded-xl shadow overflow-hidden">
          <div className="px-4 py-3 border-b font-semibold text-gray-900">Recent payments</div>
          {d.recent.length === 0 && <p className="px-4 py-4 text-sm text-gray-500">No payments yet.</p>}
          {d.recent.map((p) => <div key={p.receiptNo} className="flex justify-between px-4 py-2 border-t text-sm"><span>{p.student || p.receiptNo}<span className="block text-xs text-gray-500">{p.receiptNo} · {new Date(p.paidAt).toLocaleDateString('en-KE')}</span></span><b>{kes(p.feeMinor)}</b></div>)}
        </div>
      )}
    </div>
  );
}
