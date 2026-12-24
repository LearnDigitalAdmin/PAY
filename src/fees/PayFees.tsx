import { useEffect, useRef, useState } from 'react';
import { X, CheckCircle2, Loader2, Download } from 'lucide-react';
import { type Child, type Quote, errText, feePayChild, feePayStatus, feeQuoteChild, kes, local, toMinor } from './api';

/** Pay one child's fees: amount, the exact cost, the M-PESA number, then wait for approval. */
export default function PayFees({ child, phone, onClose, onPaid }: { child: Child; phone: string | null; onClose: () => void; onPaid: () => void }) {
  const [step, setStep] = useState<'amount' | 'confirm' | 'wait' | 'done' | 'failed'>('amount');
  const [part, setPart] = useState(false); const [amt, setAmt] = useState('');
  const [q, setQ] = useState<Quote | null>(null); const [num, setNum] = useState(local(phone));
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [link, setLink] = useState<string | null>(null);
  const alive = useRef(true); useEffect(() => () => { alive.current = false; }, []);

  async function quote() {
    setErr(''); setBusy(true);
    try { const minor = part ? toMinor(amt) : undefined; setQ(await feeQuoteChild({ studentId: child.studentId, ...(minor ? { amountMinor: minor } : {}) })); setStep('confirm'); }
    catch (e) { setErr(errText(e)); }
    setBusy(false);
  }
  async function pay() {
    setErr(''); setBusy(true);
    try {
      const r = await feePayChild({ studentId: child.studentId, amountMinor: q!.feeMinor, payPhone: num });
      setStep('wait');
      for (let i = 0; i < 30 && alive.current; i++) {
        await new Promise((res) => setTimeout(res, 4000));
        const s = await feePayStatus({ reference: r.reference });
        if (s.status === 'success') { setLink(s.link); setStep('done'); onPaid(); setBusy(false); return; }
        if (s.status === 'failed' || s.status === 'rejected_amount') { setStep('failed'); setBusy(false); return; }
      }
      if (alive.current) { setErr('Still waiting. If you approved the payment, your receipt will arrive by SMS.'); setStep('failed'); }
    } catch (e) { setErr(errText(e)); }
    setBusy(false);
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl p-5 max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between mb-3">
          <div><h3 className="text-lg font-bold text-gray-900">Pay school fees</h3><p className="text-sm text-gray-600">{child.name} · {child.classCode} · {child.schoolName}</p></div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-500"><X className="w-5 h-5" /></button>
        </div>
        {step === 'amount' && (<>
          <p className="text-sm text-gray-700 mb-3">Balance due: <b>{kes(child.owedMinor)}</b></p>
          <div className="grid grid-cols-2 gap-2 mb-3">
            <button className={`py-2 rounded-lg border text-sm font-medium ${!part ? 'bg-green-600 text-white border-green-600' : 'border-gray-300 text-gray-700'}`} onClick={() => setPart(false)}>Full balance</button>
            <button className={`py-2 rounded-lg border text-sm font-medium ${part ? 'bg-green-600 text-white border-green-600' : 'border-gray-300 text-gray-700'}`} onClick={() => setPart(true)}>Part payment</button>
          </div>
          {part && <input className="w-full border border-gray-300 rounded-lg px-3 py-2 mb-3" inputMode="decimal" placeholder="Amount in KES" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^\d.]/g, ''))} />}
          <button disabled={busy || (part && !amt)} onClick={quote} className="w-full bg-green-600 text-white py-3 rounded-lg font-semibold disabled:opacity-50">{busy ? 'Checking…' : 'Continue'}</button>
        </>)}
        {step === 'confirm' && q && (<>
          <div className="bg-gray-50 rounded-lg p-3 text-sm mb-3 space-y-1">
            <div className="flex justify-between"><span>School fees</span><b>{kes(q.feeMinor)}</b></div>
            {q.parentExtraMinor > 0 && <div className="flex justify-between"><span>Transaction cost</span><b>{kes(q.parentExtraMinor)}</b></div>}
            <div className="flex justify-between border-t pt-1 text-base"><span>You pay</span><b>{kes(q.chargeMinor)}</b></div>
          </div>
          <label className="text-sm text-gray-700">M-PESA number to pay from</label>
          <input className="w-full border border-gray-300 rounded-lg px-3 py-2 mb-3 mt-1" inputMode="tel" value={num} onChange={(e) => setNum(e.target.value.replace(/[^\d+]/g, '').slice(0, 14))} />
          <div className="flex gap-2"><button className="flex-1 border border-gray-300 rounded-lg py-3 text-gray-700" onClick={() => setStep('amount')}>Back</button>
            <button disabled={busy || num.length < 10} onClick={pay} className="flex-[2] bg-green-600 text-white py-3 rounded-lg font-semibold disabled:opacity-50">{busy ? 'Sending…' : `Pay ${kes(q.chargeMinor)}`}</button></div>
        </>)}
        {step === 'wait' && <div className="text-center py-6"><Loader2 className="w-10 h-10 mx-auto animate-spin text-green-600 mb-3" /><p className="font-semibold">Check your phone</p><p className="text-sm text-gray-600">Enter your M-PESA PIN to approve. We’ll confirm here when it’s done.</p></div>}
        {step === 'done' && <div className="text-center py-4"><CheckCircle2 className="w-12 h-12 mx-auto text-green-600 mb-2" /><p className="font-bold text-lg">Payment received</p><p className="text-sm text-gray-600 mb-4">Thank you. A receipt has also been sent by SMS.</p>
          {link && <a href={link} className="inline-flex items-center gap-2 bg-green-600 text-white px-4 py-2 rounded-lg font-semibold"><Download className="w-4 h-4" />Download receipt</a>}</div>}
        {step === 'failed' && <div className="text-center py-4"><p className="font-semibold text-gray-900 mb-1">{err || 'The payment was not completed.'}</p><p className="text-sm text-gray-600 mb-4">You have not been charged unless you approved on your phone.</p><button className="border border-gray-300 rounded-lg px-4 py-2" onClick={() => { setErr(''); setStep('amount'); }}>Try again</button></div>}
        {err && step !== 'failed' && <p className="text-sm text-red-600 mt-3">{err}</p>}
      </div>
    </div>
  );
}
