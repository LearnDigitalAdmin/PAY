import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { GraduationCap } from 'lucide-react';
import { type FeeMe, type SchoolOverview, feeMe, feeSchoolOverview, kes } from './api';

/**
 * School fees line for the rent and chama dashboards, so every stream of money sits in one place.
 *  tenant   : fees still owed / due this month / paid this month, for the children on this phone number
 *  landlord : fees collected this month, for a school this phone or email is the admin of
 * Shows nothing at all when there is nothing to show (or when the sign-in has no verified phone).
 */
export default function FeesSummaryCard({ mode }: { mode: 'tenant' | 'landlord' }) {
  const [me, setMe] = useState<FeeMe | null>(null); const [school, setSchool] = useState<SchoolOverview | null>(null);
  useEffect(() => {
    feeMe().then(async (m) => {
      setMe(m);
      const s = m.schools.find((x) => x.role === 'schoolAdmin');
      if (mode === 'landlord' && s) setSchool(await feeSchoolOverview({ schoolId: s.schoolId }).catch(() => null));
    }).catch(() => undefined);
  }, [mode]);
  const show = mode === 'tenant' ? !!me && me.children.length > 0 : !!school;
  if (!show) return null;
  const cell = (label: string, v: string, tone = 'text-gray-900') => <div><p className="text-xs text-gray-500">{label}</p><p className={`text-lg font-bold ${tone}`}>{v}</p></div>;
  return (
    <Link to="/fees" className="block bg-white rounded-xl shadow-lg p-4 sm:p-6 mb-6 hover:shadow-xl transition-shadow">
      <div className="flex items-center gap-2 mb-3"><GraduationCap className="w-5 h-5 text-green-600" /><h3 className="font-bold text-gray-900">School fees</h3><span className="ml-auto text-sm text-green-700">Open →</span></div>
      {mode === 'tenant' && me && (
        <div className="grid grid-cols-3 gap-3">{cell('Owed now', kes(me.totals.owedMinor), me.totals.owedMinor > 0 ? 'text-red-600' : 'text-green-700')}{cell('Due this month', kes(me.totals.dueByMonthEndMinor))}{cell('Paid this month', kes(me.totals.paidMonthMinor), 'text-green-700')}</div>
      )}
      {mode === 'landlord' && school && (
        <div className="grid grid-cols-3 gap-3">{cell('Collected this month', kes(school.totals.collectedMonthMinor), 'text-green-700')}{cell('Collected today', kes(school.totals.collectedTodayMinor))}{cell('Still owed', kes(school.totals.owedMinor), 'text-red-600')}</div>
      )}
    </Link>
  );
}
