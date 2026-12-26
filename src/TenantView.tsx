// TenantView.tsx - Tenant Dashboard (invoices, payments, and the tenant's own signed credit report)
import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  Receipt, 
  History, 
  LogOut, 
  Loader2, 
  AlertCircle, 
  CheckCircle,
  FileText,
  User,
  X
} from 'lucide-react';
import NavDock, { jumpTo } from './nav/NavDock';
import { House, ReceiptText, UserRound, ScrollText, Gauge, Users, GraduationCap, Banknote } from 'lucide-react';
import { AuthService, TenantService, type Invoice, type Payment } from './Firebase';

/** Payment history for every row this person holds (own ID plus the row ID of each extra unit / organisation), merged. */
async function loadAllPayments(invoices: Invoice[], idNumber: string | number, agentUserId?: string): Promise<Payment[]> {
  const keys = [...new Set([String(idNumber), ...invoices.map((i) => String(i.tenantId))])];
  const lists = await Promise.all(keys.map((k) => TenantService.getPaymentHistory(k, agentUserId).catch(() => [] as Payment[])));
  return lists.flat();
}
import PaymentModal from './PaymentModal';
import BrandLogo from './theme/BrandLogo';
import ChamaSection from './mychama/ChamaSection';
import LeaseCard from './LeaseCard';
import FeesSummaryCard from './fees/FeesSummaryCard';
import LipaMosMos from './LipaMosMos';
import { splitInvoiceOutstanding } from './mychama/calc';
import CreditReportPanel from './CreditReport';

const TenantView: React.FC = () => {
  const navigate = useNavigate();
  
  const [loading, setLoading] = useState(true);
  const [tenantData, setTenantData] = useState<any>(null);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [activeTab, setActiveTab] = useState<'invoices' | 'payments'>('invoices');
  const [error, setError] = useState('');

  useEffect(() => {
    const unsubscribe = AuthService.onAuthChange(async (user) => {
      if (!user) {
        navigate('/');
        return;
      }

      try {
        setLoading(true);
        
        const tenant = await TenantService.getTenant(user.uid);
        if (!tenant) {
          navigate('/signup', { state: { fromAuth: true } });
          return;
        }
        
        setTenantData(tenant);

        const fetchedInvoices = await TenantService.findTenantInvoices(tenant.idNumber);
        setInvoices(fetchedInvoices);

        const agentUserId = fetchedInvoices.length > 0 ? fetchedInvoices[0].agentUserId : undefined;
        const fetchedPayments = await loadAllPayments(fetchedInvoices, tenant.idNumber, agentUserId);
        setPayments(fetchedPayments);
        
      } catch (err: any) {
        console.error('Error loading tenant data:', err);
        setError(err.message || 'Failed to load data');
      } finally {
        setLoading(false);
      }
    });

    return () => unsubscribe();
  }, [navigate]);

  const handleSignOut = async () => {
    try {
      await AuthService.signOut();
      navigate('/');
    } catch (err) {
      console.error('Sign out error:', err);
    }
  };

  const handlePayNow = (invoice: Invoice) => {
    setSelectedInvoice(invoice);
    setShowPaymentModal(true);
  };

  const handlePaymentSuccess = async () => {
    if (tenantData) {
      const fetchedInvoices = await TenantService.findTenantInvoices(tenantData.idNumber);
      setInvoices(fetchedInvoices);
      
      const agentUserId = fetchedInvoices.length > 0 ? fetchedInvoices[0].agentUserId : undefined;
      const fetchedPayments = await loadAllPayments(fetchedInvoices, tenantData.idNumber, agentUserId);
      setPayments(fetchedPayments);
    }
  };

  const formatCurrency = (value: number) => {
    return new Intl.NumberFormat('en-KE', {
      style: 'currency',
      currency: 'KES',
      minimumFractionDigits: 2
    }).format(value);
  };

  const formatDate = (dateString: string | any) => {
    try {
      let date: Date;
      if (typeof dateString === 'string') {
        date = new Date(dateString);
      } else if (dateString?.toDate) {
        date = dateString.toDate();
      } else {
        return 'N/A';
      }
      
      return date.toLocaleDateString('en-KE', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
    } catch {
      return 'N/A';
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-12 h-12 text-blue-600 animate-spin mx-auto mb-4" />
          <p className="text-gray-600">Loading your dashboard...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-xl p-8 max-w-md w-full">
          <AlertCircle className="w-12 h-12 text-red-600 mx-auto mb-4" />
          <h2 className="text-xl font-bold text-gray-900 text-center mb-2">Error Loading Data</h2>
          <p className="text-gray-600 text-center mb-6">{error}</p>
          <button
            onClick={() => window.location.reload()}
            className="w-full bg-blue-600 text-white py-3 rounded-lg font-semibold hover:bg-blue-700 transition-colors"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const totalOutstanding = invoices
    .filter(inv => !inv.isPaid)
    .reduce((sum, inv) => sum + (inv.totalAmount - inv.amountPaid), 0);

  const totalPaid = payments
    .filter(p => p.status === 'success')
    .reduce((sum, payment) => sum + payment.amount, 0);

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 pb-20 md:pb-0">
      {(() => {
        const due = (i: Invoice) => { const d = splitInvoiceOutstanding([i]); return d.rentDue + d.billsDue; };
        const show = (t: 'invoices' | 'payments') => { setActiveTab(t); jumpTo('nav-list'); };
        const unpaid = invoices.filter((i) => !i.isPaid);
        const pay = unpaid[0] ? [{ label: `Pay ${unpaid[0].billingMonth}: KES ${due(unpaid[0]).toLocaleString()}`, icon: Banknote, needsNet: true, run: () => handlePayNow(unpaid[0]) }] : [];
        return (
          <NavDock userKey={`tenant:${tenantData?.idNumber ?? ''}`} active="" onSignOut={handleSignOut}
            entries={[
              { id: 'home', label: 'Home', icon: House, run: () => window.scrollTo({ top: 0, behavior: 'smooth' }) },
              { id: 'invoices', label: 'Invoices', icon: FileText, run: () => show('invoices') },
              { id: 'receipts', label: 'Payments', icon: ReceiptText, run: () => show('payments') },
              { id: 'profile', label: 'Profile', icon: UserRound, run: () => setShowProfileModal(true) },
              { id: 'lease', label: 'Lease', icon: ScrollText, anchor: 'nav-lease', run: () => jumpTo('nav-lease') },
              { id: 'credit', label: 'Credit report', icon: Gauge, anchor: 'nav-credit', run: () => jumpTo('nav-credit') },
              { id: 'chama', label: 'MyChama', icon: Users, anchor: 'nav-chama', run: () => jumpTo('nav-chama') },
              { id: 'fees', label: 'School fees', icon: GraduationCap, anchor: 'nav-fees', run: () => jumpTo('nav-fees') },
            ]}
            actions={pay} alerts={[]}
            records={invoices.map((i) => ({ id: i.id, title: i.billingMonth, sub: i.isPaid ? 'Paid' : 'Unpaid', right: i.isPaid ? '' : `KES ${due(i).toLocaleString()}`, run: () => (i.isPaid ? show('invoices') : handlePayNow(i)) }))} />
        );
      })()}
      {/* Header */}
      <header className="bg-white shadow-sm">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex items-center justify-between">
            <div>
              <BrandLogo variant="lockup" className="h-8 w-auto mb-2" />
              <h1 className="text-2xl font-bold text-gray-900">Tenant Portal</h1>
              <p className="text-sm text-gray-600 mt-1">Welcome, {tenantData?.fullName}</p>
            </div>
            <button
              onClick={() => setShowProfileModal(true)}
              className="flex items-center space-x-2 px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
            >
              <User className="w-5 h-5" />
              <span>Profile</span>
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Payment Score Banner */}
        <div id="nav-credit"><CreditReportPanel idNumber={String(tenantData?.idNumber ?? '')} /></div>

        {/* Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
          <div className="bg-white rounded-xl shadow-md p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-gray-600">Total Outstanding</p>
                <p className="text-2xl font-bold text-red-600 mt-1">
                  {formatCurrency(totalOutstanding)}
                </p>
              </div>
              <div className="w-12 h-12 bg-red-100 rounded-full flex items-center justify-center">
                <Receipt className="w-6 h-6 text-red-600" />
              </div>
            </div>
          </div>

          <div className="bg-white rounded-xl shadow-md p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-gray-600">Total Paid</p>
                <p className="text-2xl font-bold text-green-600 mt-1">
                  {formatCurrency(totalPaid)}
                </p>
              </div>
              <div className="w-12 h-12 bg-green-100 rounded-full flex items-center justify-center">
                <CheckCircle className="w-6 h-6 text-green-600" />
              </div>
            </div>
          </div>

          <div className="bg-white rounded-xl shadow-md p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-gray-600">Unpaid Invoices</p>
                <p className="text-2xl font-bold text-orange-600 mt-1">
                  {invoices.filter(inv => !inv.isPaid).length}
                </p>
              </div>
              <div className="w-12 h-12 bg-orange-100 rounded-full flex items-center justify-center">
                <FileText className="w-6 h-6 text-orange-600" />
              </div>
            </div>
          </div>
        </div>

        {/* MyChama (chama obligations next to rent; rent figures are passed in, never queried) */}
        <div id="nav-lease"><LeaseCard /></div>
        <div id="nav-chama"><ChamaSection
          role="tenant"
          rentDue={splitInvoiceOutstanding(invoices).rentDue}
          billsDue={splitInvoiceOutstanding(invoices).billsDue}
        /></div>
        <div id="nav-fees"><FeesSummaryCard mode="tenant" /></div>

        {/* Lipa Mdogo Mdogo: pay rent a little at a time (shown while something is owed) */}
        {(() => {
          const openAll = invoices.filter((inv) => !inv.isPaid);
          const open = openAll[0];
          // Lipa Mdogo Mdogo is set up per landlord: with open invoices from several organisations it would be ambiguous, so it is offered only when there is one.
          if (open && new Set(openAll.map((inv) => inv.agentUserId)).size > 1) return null;
          return open ? <LipaMosMos agentId={open.agentUserId} tenantId={open.tenantId} phone={tenantData?.phone || ''} onPaid={handlePaymentSuccess} /> : null;
        })()}

        {/* Tabs */}
        <span id="nav-list" />
        <div className="bg-white rounded-xl shadow-md overflow-hidden">
          <div className="border-b border-gray-200">
            <div className="flex">
              <button
                onClick={() => setActiveTab('invoices')}
                className={`flex-1 px-6 py-4 text-sm font-semibold transition-colors ${
                  activeTab === 'invoices'
                    ? 'text-blue-600 border-b-2 border-blue-600 bg-blue-50'
                    : 'text-gray-600 hover:text-gray-900 hover:bg-gray-50'
                }`}
              >
                <Receipt className="w-5 h-5 inline-block mr-2" />
                Invoices ({invoices.length})
              </button>
              <button
                onClick={() => setActiveTab('payments')}
                className={`flex-1 px-6 py-4 text-sm font-semibold transition-colors ${
                  activeTab === 'payments'
                    ? 'text-blue-600 border-b-2 border-blue-600 bg-blue-50'
                    : 'text-gray-600 hover:text-gray-900 hover:bg-gray-50'
                }`}
              >
                <History className="w-5 h-5 inline-block mr-2" />
                Payment History ({payments.length})
              </button>
            </div>
          </div>

          {/* Invoices Tab */}
          {activeTab === 'invoices' && (
            <div className="p-6">
              {invoices.length === 0 ? (
                <div className="text-center py-12">
                  <Receipt className="w-16 h-16 text-gray-300 mx-auto mb-4" />
                  <p className="text-gray-600">No invoices found</p>
                  <p className="text-sm text-gray-500 mt-2">
                    Your invoices will appear here once generated by your property manager
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {invoices.map((invoice) => (
                    <div
                      key={invoice.id}
                      className={`border rounded-lg p-4 transition-all hover:shadow-md ${
                        invoice.isPaid ? 'bg-green-50 border-green-200' : 'bg-white border-gray-200'
                      }`}
                    >
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <div className="flex items-center space-x-3 mb-2">
                            <h3 className="font-semibold text-gray-900">
                              Invoice #{invoice.localId}
                            </h3>
                            {(invoice.propertyName || invoice.unitNumber) && (
                              <span className="text-xs font-medium text-gray-500">
                                {[invoice.propertyName, invoice.unitNumber].filter(Boolean).join(' · ')}
                              </span>
                            )}
                            <span
                              className={`px-2 py-1 text-xs font-semibold rounded-full ${
                                invoice.isPaid
                                  ? 'bg-green-100 text-green-800'
                                  : invoice.amountPaid > 0
                                    ? 'bg-amber-100 text-amber-800'
                                    : 'bg-red-100 text-red-800'
                              }`}
                            >
                              {invoice.isPaid ? 'Paid' : invoice.amountPaid > 0 ? 'Partial' : 'Unpaid'}
                            </span>
                          </div>

                          <div className="grid grid-cols-2 gap-4 text-sm">
                            <div>
                              <p className="text-gray-600">Billing Month</p>
                              <p className="font-semibold text-gray-900">{invoice.billingMonth}</p>
                            </div>
                            <div>
                              <p className="text-gray-600">Due Date</p>
                              <p className="font-semibold text-gray-900">
                                {formatDate(invoice.dueDate)}
                              </p>
                            </div>
                            <div>
                              <p className="text-gray-600">Total Amount</p>
                              <p className="font-semibold text-gray-900">
                                {formatCurrency(invoice.totalAmount)}
                              </p>
                            </div>
                            <div>
                              <p className="text-gray-600">Outstanding</p>
                              <p className={`font-semibold ${
                                invoice.isPaid ? 'text-green-600' : 'text-red-600'
                              }`}>
                                {formatCurrency(invoice.totalAmount - invoice.amountPaid)}
                              </p>
                            </div>
                          </div>

                          <details className="mt-3">
                            <summary className="text-sm text-blue-600 cursor-pointer hover:underline">
                              View Breakdown
                            </summary>
                            <div className="mt-2 pl-4 border-l-2 border-gray-200 space-y-1 text-sm">
                              <div className="flex justify-between">
                                <span className="text-gray-600">Rent:</span>
                                <span className="font-semibold">{formatCurrency(invoice.rentAmount)}</span>
                              </div>
                              {invoice.waterCurrentReading > 0 && (
                                <div className="flex justify-between">
                                  <span className="text-gray-600">
                                    Water ({invoice.waterCurrentReading - invoice.waterPreviousReading} units):
                                  </span>
                                  <span className="font-semibold">
                                    {formatCurrency(
                                      (invoice.waterCurrentReading - invoice.waterPreviousReading) * 
                                      invoice.waterUnitPrice + invoice.waterStandingFee
                                    )}
                                  </span>
                                </div>
                              )}
                              {invoice.powerCurrentReading > 0 && (
                                <div className="flex justify-between">
                                  <span className="text-gray-600">
                                    Power ({invoice.powerCurrentReading - invoice.powerPreviousReading} units):
                                  </span>
                                  <span className="font-semibold">
                                    {formatCurrency(
                                      (invoice.powerCurrentReading - invoice.powerPreviousReading) * 
                                      invoice.powerUnitPrice
                                    )}
                                  </span>
                                </div>
                              )}
                              {invoice.otherCharges > 0 && (
                                <div className="flex justify-between">
                                  <span className="text-gray-600">
                                    {invoice.otherChargesDescription || 'Other'}:
                                  </span>
                                  <span className="font-semibold">{formatCurrency(invoice.otherCharges)}</span>
                                </div>
                              )}
                            </div>
                          </details>
                        </div>

                        {!invoice.isPaid && (
                          <button
                            onClick={() => handlePayNow(invoice)}
                            className="ml-4 px-6 py-2 bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-700 transition-colors whitespace-nowrap"
                          >
                            Pay Now
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Payments Tab */}
          {activeTab === 'payments' && (
            <div className="p-6">
              {payments.length === 0 ? (
                <div className="text-center py-12">
                  <History className="w-16 h-16 text-gray-300 mx-auto mb-4" />
                  <p className="text-gray-600">No payment history</p>
                  <p className="text-sm text-gray-500 mt-2">
                    Your payment records will appear here
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {payments.map((payment, index) => (
                    <div
                      key={payment.reference || index}
                      className="border border-gray-200 rounded-lg p-4 bg-white hover:shadow-md transition-all"
                    >
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <div className="flex items-center space-x-3 mb-2">
                            <h3 className="font-semibold text-gray-900">
                              Payment {payment.reference ? `#${payment.reference.substring(0, 8)}` : `#${index + 1}`}
                            </h3>
                            <span
                              className={`px-2 py-1 text-xs font-semibold rounded-full ${
                                payment.status === 'success'
                                  ? 'bg-green-100 text-green-800'
                                  : payment.status === 'pending'
                                  ? 'bg-yellow-100 text-yellow-800'
                                  : 'bg-red-100 text-red-800'
                              }`}
                            >
                              {payment.status.charAt(0).toUpperCase() + payment.status.slice(1)}
                            </span>
                          </div>

                          <div className="grid grid-cols-2 gap-4 text-sm">
                            <div>
                              <p className="text-gray-600">Amount Paid</p>
                              <p className="font-bold text-green-600">
                                {formatCurrency(payment.amount)}
                              </p>
                            </div>
                            {payment.tenantFee != null && (
                              <div>
                                <p className="text-gray-600">Transaction Fee</p>
                                <p className="font-semibold text-gray-900">{formatCurrency(payment.tenantFee)}</p>
                              </div>
                            )}
                            <div>
                              <p className="text-gray-600">Billing Month</p>
                              <p className="font-semibold text-gray-900">
                                {payment.billingMonth || 'N/A'}
                              </p>
                            </div>
                            <div>
                              <p className="text-gray-600">Date</p>
                              <p className="font-semibold text-gray-900">
                                {formatDate(payment.completedAt || payment.initiatedAt)}
                              </p>
                            </div>
                            <div>
                              <p className="text-gray-600">Reference</p>
                              <p className="font-mono text-xs text-gray-700">
                                {payment.reference || 'N/A'}
                              </p>
                            </div>
                          </div>

                          {payment.arrears > 0 && (
                            <div className="mt-2 p-2 bg-orange-50 border border-orange-200 rounded text-sm">
                              <p className="text-orange-800">
                                <strong>Note:</strong> Partial payment. Arrears: {formatCurrency(payment.arrears)}
                              </p>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </main>

      {/* Profile Modal */}
      {showProfileModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
            <div className="sticky top-0 bg-white border-b border-gray-200 px-6 py-4 flex items-center justify-between">
              <h2 className="text-2xl font-bold text-gray-900">Your Payment Profile</h2>
              <button
                onClick={() => setShowProfileModal(false)}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-6 h-6" />
              </button>
            </div>

            <div className="p-6 space-y-6">
              {/* Tenant Info */}
              <div className="bg-blue-50 rounded-xl p-4">
                <h3 className="font-semibold text-gray-900 mb-3">Personal Information</h3>
                <div className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <p className="text-gray-600">Name</p>
                    <p className="font-semibold">{tenantData?.fullName}</p>
                  </div>
                  <div>
                    <p className="text-gray-600">Phone</p>
                    <p className="font-semibold">{tenantData?.phone || 'N/A'}</p>
                  </div>
                  <div>
                    <p className="text-gray-600">Email</p>
                    <p className="font-semibold text-xs">{tenantData?.email || 'N/A'}</p>
                  </div>
                  <div>
                    <p className="text-gray-600">Unit</p>
                    <p className="font-semibold">{tenantData?.unitNumber || 'N/A'}</p>
                  </div>
                </div>
              </div>

              {/* Sign Out Button */}
              <button
                onClick={handleSignOut}
                className="w-full flex items-center justify-center space-x-2 px-6 py-3 bg-red-600 text-white rounded-lg font-semibold hover:bg-red-700 transition-colors"
              >
                <LogOut className="w-5 h-5" />
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Payment Modal */}
      {showPaymentModal && selectedInvoice && (
        <PaymentModal
          invoice={selectedInvoice}
          onClose={() => {
            setShowPaymentModal(false);
            setSelectedInvoice(null);
          }}
          onSuccess={handlePaymentSuccess}
          initiatorRole="tenant"
        />
      )}
    </div>
  );
};

export default TenantView;