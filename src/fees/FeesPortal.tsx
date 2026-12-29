import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import NavDock from '../nav/NavDock';
import BrandLogo from '../theme/BrandLogo';
import { useSession } from '../session/session';
import { signOut, type User as FirebaseUser } from 'firebase/auth';
import { Plus, Download, LogOut, Receipt as ReceiptIcon, ArrowLeft, House, LayoutDashboard, Users, School, Banknote } from 'lucide-react';
import { auth, AuthService } from '../Firebase';
import { type Child, type FeeMe, e164, errText, feeMe, feeUnlinkChild, kes } from './api';
import PayFees from './PayFees';
import LinkChild from './LinkChild';
import SchoolFees from './SchoolFees';

type Tab = 'overview' | 'children' | 'school';

/** /fees: parents see and pay their children's fees; school admins and teachers see collections. Sign in with the phone code. */
export default function FeesPortal() {
  const [user, setUser] = useState<FirebaseUser | null | undefined>(undefined);
  useEffect(() => AuthService.onAuthChange(setUser), []);
  // Same frame as the rent dashboards, so school fees reads as one section of the app.
  const { role } = useSession();
  const home = role === 'agent' ? '/agent' : role === 'tenant' ? '/tenant' : '/';
  return (
    <div className="min-h-screen bg-gradient-to-br from-indigo-50 to-purple-100 pb-24 md:pb-8">
      <header className="bg-white shadow-sm sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 flex items-center justify-between gap-3">
          <div>
            <BrandLogo variant="lockup" className="h-8 w-auto mb-2" />
            <h1 className="text-xl sm:text-2xl font-bold text-gray-900">School Fees</h1>
          </div>
          <div className="flex items-center gap-2 text-sm">
            <Link to={home} className="inline-flex items-center gap-1 px-3 py-2 rounded-lg text-gray-700 hover:bg-gray-100"><ArrowLeft className="w-4 h-4" />{role ? 'Dashboard' : 'Home'}</Link>
            {user && <button onClick={() => signOut(auth)} className="hidden md:inline-flex items-center gap-1 px-3 py-2 rounded-lg text-gray-700 hover:bg-gray-100"><LogOut className="w-4 h-4" />Sign out</button>}
          </div>
        </div>
      </header>
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5">
        {user === undefined ? <p className="text-gray-500">Loading…</p> : user ? <Portal uid={user.uid} home={home} /> : <SignIn />}
      </main>
    </div>
  );
}

function SignIn() {
  const [phone, setPhone] = useState(''); const [code, setCode] = useState(''); const [conf, setConf] = useState<{ confirm: (c: string) => Promise<unknown> } | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  async function send() { setErr(''); setBusy(true); try { setConf(await AuthService.sendVerificationCode(e164(phone))); } catch (e) { setErr(errText(e)); } setBusy(false); }
  async function confirm() { setErr(''); setBusy(true); try { await conf!.confirm(code.trim()); } catch (e) { setErr(errText(e) || 'That code is not right.'); } setBusy(false); }
  return (
    <div className="max-w-sm mx-auto bg-white rounded-2xl shadow p-6 mt-6">
      <h1 className="text-xl font-bold text-gray-900 mb-1">Pay school fees</h1>
      <p className="text-sm text-gray-600 mb-4">Sign in with your phone number. If it is the number the school has for you, your children appear automatically.</p>
      {!conf ? (<>
        <input className="w-full border border-gray-300 rounded-lg px-3 py-3 mb-3" inputMode="tel" placeholder="07XX XXX XXX" value={phone} onChange={(e) => setPhone(e.target.value.replace(/[^\d+\s]/g, ''))} />
        <button disabled={busy || phone.replace(/\D/g, '').length < 9} onClick={send} className="w-full bg-green-600 text-white py-3 rounded-lg font-semibold disabled:opacity-50">{busy ? 'Sending…' : 'Send me a code'}</button>
      </>) : (<>
        <p className="text-sm text-gray-700 mb-2">We sent a 6-digit code to {phone}.</p>
        <input className="w-full border border-gray-300 rounded-lg px-3 py-3 mb-3 tracking-widest text-center text-lg" inputMode="numeric" maxLength={6} placeholder="------" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
        <button disabled={busy || code.length !== 6} onClick={confirm} className="w-full bg-green-600 text-white py-3 rounded-lg font-semibold disabled:opacity-50">{busy ? 'Checking…' : 'Sign in'}</button>
        <button className="w-full text-sm text-gray-600 mt-3 underline" onClick={() => { setConf(null); setCode(''); }}>Use a different number</button>
      </>)}
      {err && <p className="text-sm text-red-600 mt-3">{err}</p>}
    </div>
  );
}

function Portal({ uid, home }: { uid: string; home: string }) {
  const navigate = useNavigate();
  const [me, setMe] = useState<FeeMe | null>(null); const [err, setErr] = useState(''); const [chosen, setTab] = useState<Tab | null>(null);
  const [pay, setPay] = useState<Child | null>(null); const [adding, setAdding] = useState(false);
  const load = useCallback(() => feeMe().then(setMe).catch((e) => setErr(errText(e))), []);
  useEffect(() => { void load(); }, [load]);
  if (err) return <p className="text-red-600">{err}</p>;
  if (!me) return <p className="text-gray-500">Loading…</p>;
  const hasSchool = me.schools.length > 0;
  // School staff with no children of their own land straight on their school.
  const tab: Tab = chosen ?? (hasSchool && me.children.length === 0 ? 'school' : 'overview');
  const show = (t: Tab) => { setTab(t); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  const owing = me.children.filter((c) => c.owedMinor > 0);
  const payActions = owing.map((c) => ({ label: `Pay fees for ${c.name}: ${kes(c.owedMinor)}`, icon: Banknote, needsNet: true, run: () => setPay(c) }));
  const tabs: [Tab, string][] = [['overview', 'Overview'], ['children', 'My children'], ...(hasSchool ? [['school', 'My school'] as [Tab, string]] : [])];
  const stat = (label: string, v: string, tone = 'text-gray-900') => <div className="bg-white rounded-xl shadow p-4"><p className="text-xs text-gray-500">{label}</p><p className={`text-xl font-bold ${tone}`}>{v}</p></div>;

  const childCard = (c: Child, full: boolean) => (
    <div key={c.studentId} className="bg-white rounded-xl shadow p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0"><p className="font-semibold text-gray-900">{c.name}</p><p className="text-sm text-gray-600">{c.classCode} · {c.schoolName}</p></div>
        <div className="text-right"><p className={`font-bold ${c.owedMinor > 0 ? 'text-red-600' : 'text-green-700'}`}>{c.owedMinor > 0 ? kes(c.owedMinor) : 'Paid up'}</p>{c.owedMinor > 0 && <p className="text-xs text-gray-500">owed</p>}</div>
      </div>
      <div className="flex flex-wrap gap-2 mt-3">
        {c.owedMinor > 0 && <button onClick={() => setPay(c)} className="bg-green-600 text-white px-4 py-2 rounded-lg text-sm font-semibold">Pay fees</button>}
        {full && c.via === 'linked' && <button onClick={async () => { if (window.confirm(`Remove ${c.name} from your account?`)) { await feeUnlinkChild({ studentId: c.studentId }).catch(() => undefined); void load(); } }} className="border border-gray-300 text-gray-700 px-3 py-2 rounded-lg text-sm">Remove</button>}
      </div>
      {full && c.receipts.length > 0 && (
        <div className="mt-3 border-t pt-2"><p className="text-xs text-gray-500 mb-1 inline-flex items-center gap-1"><ReceiptIcon className="w-3 h-3" />Recent receipts</p>
          {c.receipts.map((r) => <a key={r.receiptNo} href={r.link} className="flex justify-between text-sm py-1 text-green-700 hover:underline"><span className="inline-flex items-center gap-1"><Download className="w-3 h-3" />{r.receiptNo}</span><span>{kes(r.amountMinor)} · {new Date(r.paidAt).toLocaleDateString('en-KE')}</span></a>)}</div>
      )}
    </div>
  );

  return (
    <>
      <div className="hidden md:flex gap-2 mb-4">{tabs.map(([k, l]) => <button key={k} onClick={() => setTab(k)} className={`px-4 py-2 rounded-full text-sm font-medium whitespace-nowrap ${tab === k ? 'bg-indigo-600 text-white' : 'bg-white text-gray-700 shadow'}`}>{l}</button>)}</div>

      {tab === 'overview' && (<div className="space-y-4">
        {me.children.length > 0 && <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">{stat('Owed now', kes(me.totals.owedMinor), me.totals.owedMinor > 0 ? 'text-red-600' : 'text-green-700')}{stat('Due by month end', kes(me.totals.dueByMonthEndMinor))}{stat('Paid this month', kes(me.totals.paidMonthMinor), 'text-green-700')}{stat('Paid in total', kes(me.totals.paidTotalMinor))}</div>}
        {me.children.map((c) => childCard(c, false))}
        {me.children.length === 0 && (
          <div className="bg-white rounded-xl shadow p-6 text-center"><p className="font-semibold text-gray-900 mb-1">No children on this account yet</p>
            <p className="text-sm text-gray-600 mb-4">{hasSchool ? 'You are connected to a school. See the My school tab.' : 'We did not find this phone number on any school record. Connect a child with their school details.'}</p>
            <button onClick={() => setAdding(true)} className="bg-green-600 text-white px-5 py-2 rounded-lg font-semibold inline-flex items-center gap-2"><Plus className="w-4 h-4" />Add a child</button></div>
        )}
        <div className="bg-white rounded-xl shadow p-4 text-sm text-gray-700">Rent and chama payments are on your <Link className="text-green-700 underline" to={home}>dashboard</Link>. You can also pay fees on WhatsApp: <a className="text-green-700 underline" href="https://wa.me/254101716473">wa.me/254101716473</a>.</div>
      </div>)}

      {tab === 'children' && (<div className="space-y-4">{me.children.map((c) => childCard(c, true))}
        <button onClick={() => setAdding(true)} className="w-full border-2 border-dashed border-gray-300 rounded-xl py-4 text-gray-700 font-medium inline-flex items-center justify-center gap-2"><Plus className="w-4 h-4" />Add a child</button></div>)}

      {tab === 'school' && (<div className="space-y-8">{me.schools.map((s) => <SchoolFees key={s.schoolId} schoolId={s.schoolId} />)}</div>)}

      <NavDock userKey={`fees:${uid}`} active={tab} onSignOut={() => void signOut(auth)} recordsLabel="Children" placeholder="Child, class or section"
        entries={[
          { id: 'home', label: 'Home', icon: House, run: () => navigate(home) },
          { id: 'overview', label: 'Overview', icon: LayoutDashboard, run: () => show('overview') },
          { id: 'children', label: 'Children', icon: Users, run: () => show('children') },
          ...(hasSchool ? [{ id: 'school', label: 'My school', icon: School, run: () => show('school') }] : []),
          { id: 'add', label: 'Add child', icon: Plus, run: () => setAdding(true) },
        ]}
        actions={payActions} alerts={[]}
        records={me.children.map((c) => ({ id: c.studentId, title: c.name, sub: `${c.classCode} · ${c.schoolName}`, right: c.owedMinor > 0 ? kes(c.owedMinor) : 'Paid up', run: () => (c.owedMinor > 0 ? setPay(c) : show('children')) }))} />

      {pay && <PayFees child={pay} phone={me.phone} onClose={() => setPay(null)} onPaid={() => void load()} />}
      {adding && <LinkChild onClose={() => setAdding(false)} onLinked={() => void load()} />}
    </>
  );
}
