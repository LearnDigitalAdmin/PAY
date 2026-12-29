// pay.samuhia.co.ke/sign/<token> — read the document, confirm an SMS code, fill in, draw, confirm. No file uploads.
import { useEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { useParams } from 'react-router-dom';
import { httpsCallable } from 'firebase/functions';
import { functions } from './Firebase';

type Spec = { template: string; color: string; top: string; center: string; bottom: string };
type Ctx = { session: string; type: 'doc' | 'setup'; pdfLink: string | null; name: string; signed: boolean; savedSignature: string | null;
  stamp: { png: string; spec: Spec; applyUid: boolean } | null; canStamp: boolean; canEditStamp: boolean; isSchool: boolean };
const api = httpsCallable<Record<string, unknown>, any>(functions, 'signApi', { timeout: 120_000 });
const input = 'w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-gray-900';
const btn = 'rounded-lg bg-gray-900 px-4 py-2 font-semibold text-white disabled:opacity-40';
const png = (b: string) => `data:image/png;base64,${b}`;

function Pad({ onChange }: { onChange: (v: string | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null); const down = useRef(false);
  const at = (e: PointerEvent<HTMLCanvasElement>) => { const r = ref.current!.getBoundingClientRect(); return [(e.clientX - r.left) * (600 / r.width), (e.clientY - r.top) * (200 / r.height)] as const; };
  const end = () => { if (down.current) { down.current = false; onChange(ref.current!.toDataURL('image/png')); } };
  return (<div>
    <canvas ref={ref} width={600} height={200} aria-label="Draw your signature" className="w-full touch-none rounded-lg border-2 border-dashed border-gray-400 bg-white"
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); down.current = true; const c = ref.current!.getContext('2d')!; c.lineWidth = 4; c.lineCap = 'round'; c.lineJoin = 'round'; c.strokeStyle = '#111827'; c.beginPath(); c.moveTo(...at(e)); }}
      onPointerMove={(e) => { if (!down.current) return; const c = ref.current!.getContext('2d')!; c.lineTo(...at(e)); c.stroke(); }}
      onPointerUp={end} onPointerCancel={end} />
    <button type="button" className="text-sm underline" onClick={() => { ref.current!.getContext('2d')!.clearRect(0, 0, 600, 200); onChange(null); }}>Clear</button>
  </div>);
}

export default function SignPage() {
  const { token } = useParams();
  const [info, setInfo] = useState<{ phone: string; title: string } | null>(null);
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [sent, setSent] = useState(false); const [code, setCode] = useState('');
  const [sig, setSig] = useState<string | null>(null); const [useSaved, setUseSaved] = useState(false); const [stamp, setStamp] = useState(false);
  const [name, setName] = useState(''); const [idNo, setIdNo] = useState(''); const [agree, setAgree] = useState(false);
  const [spec, setSpec] = useState<Spec>({ template: 'circle', color: 'blue', top: '', center: '', bottom: '' });
  const [preview, setPreview] = useState<string | null>(null); const [apply, setApply] = useState(false);
  const [ask, setAsk] = useState<null | { text: string; go: () => Promise<void> }>(null);
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState(''); const [done, setDone] = useState<string | null>(null);

  const call = async (op: string, data: Record<string, unknown> = {}) => (await api({ op, token, session: ctx?.session, ...data })).data;
  const run = async (f: () => Promise<void>) => { setBusy(true); setMsg(''); try { await f(); } catch (e) { setMsg((e as Error).message || 'Failed'); } finally { setBusy(false); } };
  useEffect(() => { void run(async () => setInfo(await call('open'))); }, [token]);   // eslint-disable-line react-hooks/exhaustive-deps

  const verify = () => run(async () => {
    const c: Ctx = await call('verify', { code }); setCtx(c); setName(c.name); setUseSaved(!!c.savedSignature);
    if (c.stamp) { setSpec(c.stamp.spec); setPreview(c.stamp.png); setApply(c.stamp.applyUid); }
  });
  const field = (k: keyof Spec, label: string, max: number) => <label className="block text-sm">{label}<input className={input} maxLength={max} value={spec[k]} onChange={(e) => { setSpec({ ...spec, [k]: e.target.value }); setPreview(null); }} /></label>;

  return (
    <div className="min-h-screen bg-gray-100 p-3 text-gray-900"><div className="mx-auto max-w-xl space-y-4 rounded-2xl bg-white p-5 shadow">
      <h1 className="text-xl font-bold capitalize">{info?.title ?? 'Signing'}</h1>
      {msg && <p role="alert" className="text-sm text-red-600">{msg}</p>}
      {done !== null ? <><p className="font-semibold text-green-700">Signed and submitted.</p><a className="underline" href={done}>Download your signed copy</a></>
      : !ctx ? info && <>
        <p className="text-sm">We will send a code to {info.phone} to confirm it is you.</p>
        <button className={btn} disabled={busy} onClick={() => run(async () => { await call('otp'); setSent(true); })}>{sent ? 'Resend code' : 'Send code'}</button>
        {sent && <div className="flex gap-2"><input className={input} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} /><button className={btn} disabled={busy || code.length !== 6} onClick={verify}>Verify</button></div>}
      </> : ctx.type === 'doc' ? (ctx.signed ? <><p>You have already signed this document.</p><a className="underline" href={ctx.pdfLink!}>View it</a></> : <>
        <a className="block underline" href={ctx.pdfLink!} target="_blank" rel="noreferrer">Read the full document first</a>
        <label className="block text-sm">Full name<input className={input} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="block text-sm">ID / passport / registration number<input className={input} value={idNo} onChange={(e) => setIdNo(e.target.value)} /></label>
        {ctx.savedSignature && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={useSaved} onChange={(e) => setUseSaved(e.target.checked)} />Use my saved signature<img src={png(ctx.savedSignature)} alt="" className="h-10 border" /></label>}
        {!useSaved && <Pad onChange={setSig} />}
        {ctx.canStamp && ctx.stamp && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={stamp} onChange={(e) => setStamp(e.target.checked)} />Also apply the official stamp<img src={png(ctx.stamp.png)} alt="" className="h-14" /></label>}
        <label className="flex gap-2 text-sm"><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />I have read this document and agree to sign it electronically.</label>
        <button className={btn} disabled={busy || !agree || name.trim().length < 3 || idNo.trim().length < 5 || (!useSaved && !sig)}
          onClick={() => setAsk({ text: 'Put your signature on this document? This cannot be undone.', go: async () => setDone((await call('sign', { confirm: true, name, idNo, useSaved, png: sig, stamp })).link) })}>Sign and submit</button>
      </>) : <>
        <section className="space-y-2"><h2 className="font-semibold">My signature</h2>
          {ctx.savedSignature && <img src={png(ctx.savedSignature)} alt="Saved signature" className="h-14 border" />}
          <Pad onChange={setSig} />
          <button className={btn} disabled={busy || !sig} onClick={() => setAsk({ text: 'Set this as your signature?', go: async () => { await call('saveSignature', { confirm: true, png: sig }); setCtx({ ...ctx, savedSignature: sig!.split(',')[1] }); setMsg('Signature saved.'); } })}>Save signature</button>
        </section>
        {ctx.canEditStamp && <section className="space-y-2 border-t pt-4"><h2 className="font-semibold">Official stamp</h2>
          <div className="flex gap-2">
            <select aria-label="Template" className={input} value={spec.template} onChange={(e) => { setSpec({ ...spec, template: e.target.value }); setPreview(null); }}><option value="circle">Circular</option><option value="oval">Oval</option><option value="rectangle">Rectangle</option></select>
            <select aria-label="Colour" className={input} value={spec.color} onChange={(e) => { setSpec({ ...spec, color: e.target.value }); setPreview(null); }}>{['blue', 'red', 'black', 'purple'].map((c) => <option key={c}>{c}</option>)}</select>
          </div>
          {field('top', 'Organisation name', 36)}{field('center', 'Centre text, e.g. OFFICIAL', 18)}{field('bottom', 'Bottom text, e.g. P.O. BOX / town', 36)}
          {preview && <img src={png(preview)} alt="Stamp preview" className="h-40" />}
          {ctx.isSchool && <label className="flex gap-2 text-sm"><input type="checkbox" checked={apply} onChange={(e) => setApply(e.target.checked)} />Print my signature and this stamp on fee structures</label>}
          <div className="flex gap-2">
            <button className={btn} disabled={busy || !spec.top} onClick={() => run(async () => setPreview((await call('previewStamp', { spec })).png))}>Preview</button>
            <button className={btn} disabled={busy || !preview} onClick={() => setAsk({ text: 'Set this as the official stamp?', go: async () => { await call('saveStamp', { confirm: true, spec, applyToSchoolDocs: apply }); setMsg('Stamp saved.'); } })}>Save stamp</button>
            {ctx.stamp && <button className="text-sm text-red-600 underline" onClick={() => setAsk({ text: 'Remove the official stamp?', go: async () => { await call('removeStamp'); setPreview(null); setCtx({ ...ctx, stamp: null }); } })}>Remove</button>}
          </div>
        </section>}
      </>}
      {ask && <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"><div className="space-y-3 rounded-xl bg-white p-4">
        <p>{ask.text}</p>{sig && !useSaved && <img src={sig} alt="Your signature" className="h-16 border" />}
        <div className="flex justify-end gap-2"><button onClick={() => setAsk(null)}>Cancel</button><button className={btn} disabled={busy} onClick={() => { const a = ask; setAsk(null); void run(a.go); }}>Yes, confirm</button></div>
      </div></div>}
    </div></div>
  );
}
