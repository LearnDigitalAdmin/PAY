// CreditReport.tsx - the tenant's own credit report. Works for every tenant, whatever plan their landlord is on.
//   1. confirm the ID  2. a one-time code goes to the phone the landlord holds for that ID  3. (free)  4. signed report with QR.
// The server decides the price and whether the record is healthy enough; this component only shows what it is told.
import React, { useEffect, useRef, useState } from 'react';
import { httpsCallable } from 'firebase/functions';
import { AlertCircle, Award, BadgeCheck, Download, Loader2, Smartphone } from 'lucide-react';
import { functions } from './Firebase';

interface Summary { score: number; grade: string; risk: string; health: number; healthBand: string; months: number; validUntil: string; asOf: string }
interface Detail { metrics: { onTimeRate: number; earlyRate: number; lateRate: number; partialRate: number; maxDpd: number; openAmount: number; openCount: number; maxOpenDpd: number }; reasons: Array<{ code: string; text: string; impact: 'negative' | 'positive' }>; capped: string | null }
interface Order { orderId: string; state: 'otp_sent' | 'payment_required' | 'payment_pending' | 'paid' | 'generating' | 'ready' | 'failed'; priceKes: number; phoneMasked: string | null; error: { message: string } | null; message: string | null; code?: string; summary?: Summary; detail?: Detail; url?: string }

const STORE = 'pay.creditReport.last';
const POLL_MS = 3000, POLL_MAX_MS = 150_000;
const call = async <T,>(name: string, data: object): Promise<T> => {
  try { return (await httpsCallable<object, T>(functions, name)(data)).data; }
  catch (e) { const m = (e as { message?: string }).message; throw new Error(m && !/^internal$/i.test(m) ? m : 'Something went wrong. Check your connection and try again.'); }
};
const tone = (s: number) => (s >= 680 ? 'text-green-600' : s >= 560 ? 'text-yellow-600' : 'text-red-600');
const bg = (s: number) => (s >= 680 ? 'bg-green-50 border-green-300' : s >= 560 ? 'bg-yellow-50 border-yellow-300' : 'bg-red-50 border-red-300');

const CreditReportPanel: React.FC<{ idNumber: string }> = ({ idNumber }) => {
  const [order, setOrder] = useState<Order | null>(null);
  const [code, setCode] = useState('');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const started = useRef(0);

  // after a page reload, pick the request up again (a payment may have gone through)
  useEffect(() => {
    const id = sessionStorage.getItem(STORE);
    if (!id) return;
    void call<Order>('creditTenantStatus', { orderId: id }).then(setOrder).catch(() => sessionStorage.removeItem(STORE));
  }, []);
  useEffect(() => {
    if (!order || !['payment_pending', 'paid', 'generating'].includes(order.state)) return;
    const t = setInterval(async () => {
      if (Date.now() - started.current > POLL_MAX_MS) { clearInterval(t); setErr('Still waiting. If you paid, reopen this page in a minute: your report is kept.'); return; }
      try { setOrder(await call<Order>('creditTenantStatus', { orderId: order.orderId })); } catch { /* keep polling */ }
    }, POLL_MS);
    return () => clearInterval(t);
  }, [order]);

  const run = async (f: () => Promise<void>) => { setBusy(true); setErr(null); try { await f(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  const begin = () => run(async () => { const o = await call<Order>('creditTenantStart', { idNumber }); sessionStorage.setItem(STORE, o.orderId); setOrder(o); });
  const verify = () => run(async () => { started.current = Date.now(); setOrder(await call<Order>('creditTenantVerify', { orderId: order!.orderId, code })); });
  const resend = () => run(async () => { await call('creditTenantResendOtp', { orderId: order!.orderId }); });
  const pay = () => run(async () => { started.current = Date.now(); setOrder(await call<Order>('creditTenantPay', { orderId: order!.orderId, phone })); });

  const s = order?.state === 'ready' ? order.summary : undefined, d = order?.detail;
  return (
    <div className="bg-white rounded-xl shadow-md p-6 mb-8">
      <div className="flex items-center mb-1"><Award className="w-6 h-6 mr-2 text-blue-600" /><h2 className="text-lg font-bold text-gray-900">My rent credit report</h2></div>
      <p className="text-sm text-gray-600 mb-4">A signed report of how you pay rent (early, on time, late, part-paid) that you can show a lender or a new landlord. It is free and is checked with a code sent to the phone your landlord has for you.</p>
      {err && <div role="alert" className="flex items-start gap-2 rounded-lg bg-red-50 p-3 text-sm text-red-700 mb-3"><AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />{err}</div>}

      {!order && <button onClick={() => void begin()} disabled={busy || !idNumber} className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white disabled:opacity-50">{busy && <Loader2 className="w-4 h-4 animate-spin" />} Get my credit report</button>}

      {order?.state === 'otp_sent' && (
        <div className="space-y-2">
          <p className="text-sm">We sent a 6-digit code to <b>{order.phoneMasked}</b>. If that number is no longer yours, ask your landlord to update it.</p>
          <div className="flex gap-2"><input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" placeholder="6-digit code" aria-label="Verification code" className="w-40 rounded-lg border px-3 py-2" />
            <button onClick={() => void verify()} disabled={busy || code.length !== 6} className="rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white disabled:opacity-50">Verify</button>
            <button onClick={() => void resend()} disabled={busy} className="rounded-lg border px-3 py-2 text-sm">Resend</button></div>
        </div>)}

      {order?.state === 'payment_required' && (
        <div className="space-y-2">
          {order.message && <p className="text-sm text-green-700">{order.message}</p>}{order.error && <p className="text-sm text-amber-700">{order.error.message}</p>}
          <div className="flex gap-2"><input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="M-Pesa number, e.g. 0712345678" aria-label="M-Pesa number" className="w-full rounded-lg border px-3 py-2" />
            <button onClick={() => void pay()} disabled={busy || phone.replace(/\D/g, '').length < 9} className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-green-600 px-4 py-2 font-semibold text-white disabled:opacity-50">{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Smartphone className="w-4 h-4" />} Pay KES {order.priceKes}</button></div>
        </div>)}

      {order && ['payment_pending', 'paid', 'generating'].includes(order.state) && (
        <div role="status" className="flex items-center gap-2 rounded-lg bg-blue-50 p-3 text-sm text-blue-800"><Loader2 className="w-4 h-4 animate-spin" />{order.state === 'payment_pending' ? (order.message || 'Check your phone for the M-Pesa prompt.') : 'Payment received. Preparing your signed report…'}</div>)}
      {order?.state === 'failed' && <div role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{order.error?.message}</div>}

      {s && order && (
        <div className={`${bg(s.score)} rounded-xl border-2 p-5`}>
          <div className="flex items-start justify-between gap-4">
            <div><p className="text-xs text-gray-600">CREDIT SCORE</p><p className={`text-5xl font-bold ${tone(s.score)}`}>{s.score}<span className="text-base font-normal text-gray-500"> / 850</span></p>
              <p className="mt-1 text-sm font-semibold">Grade {s.grade} · {s.risk} risk</p></div>
            <div className="text-right text-xs text-gray-600"><p>Data health {s.health}/100</p><p>{s.months} months of rent</p><p>Valid until {new Date(s.validUntil).toLocaleDateString('en-KE')}</p></div>
          </div>
          {d && <>
            <div className="mt-4 grid grid-cols-3 gap-3 text-sm">
              <div className="rounded-lg bg-white/70 p-2"><p className="text-xs text-gray-600">On time or early</p><p className="font-bold">{Math.round(d.metrics.onTimeRate * 100)}%</p></div>
              <div className="rounded-lg bg-white/70 p-2"><p className="text-xs text-gray-600">Paid late</p><p className="font-bold">{Math.round(d.metrics.lateRate * 100)}%</p></div>
              <div className="rounded-lg bg-white/70 p-2"><p className="text-xs text-gray-600">Overdue now</p><p className="font-bold">{d.metrics.openCount ? `KES ${Math.round(d.metrics.openAmount).toLocaleString('en-KE')}` : 'None'}</p></div>
            </div>
            <ul className="mt-3 space-y-1 text-sm">{d.reasons.slice(0, 6).map((r) => <li key={r.code} className={`border-l-4 pl-2 ${r.impact === 'negative' ? 'border-red-500' : 'border-green-600'}`}>{r.text}</li>)}</ul>
            {d.capped && <p className="mt-2 text-xs text-amber-700">Score limited: {d.capped}.</p>}
          </>}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            {order.url && <a href={order.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white"><Download className="w-4 h-4" /> Download signed report (PDF)</a>}
            {order.code && <span className="inline-flex items-center gap-1 text-xs text-gray-600"><BadgeCheck className="w-4 h-4" /> Verify at plot-check.samuhia.co.ke with <b className="font-mono">{order.code}</b></span>}
          </div>
        </div>)}
    </div>
  );
};
export default CreditReportPanel;
