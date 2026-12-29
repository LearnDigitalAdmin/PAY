// Landlord Management Agreement (agency <-> landlord) as print-ready HTML. All figures are filled in; the page footer
// ("Powered by SAMUHIA", centred, every page) is added by the PDF renderer. Pure: no imports.
export interface Brand { displayName: string; address?: string; phone?: string; email?: string; accent?: string; logo?: string; whiteLabel?: boolean }
export interface AgreementInput {
  ref: string; date: string; brand: Brand; agency: { name: string; phone?: string; email?: string; address?: string };
  landlord: { name: string; phone: string; email?: string; idNo?: string; kraPin?: string; address?: string };
  property: { id: string | number; pid?: string; name: string; address?: string; units?: number };
  fixedFees?: { name: string; amount: number; payer: "tenant" | "landlord"; shortfall: "landlord" | "tenant" }[];
  mode: "direct" | "legacy"; selfPaid?: boolean; feeSplit?: { tenantPct: number; agencyPct: number }; commissionPct: number; startDate: string; termMonths: number; noticeDays: number;
  payout: { channel: string; accountMasked: string; accountName?: string };
  settlement: { collectByDay: number; settleWithinDays?: number; settleOnDay?: number; cycle?: { firstDay: number; finalDay: number } };
  deductions: { label: string; totalMinor: number }[]; extraTerms?: string;
  /** Plot Yangu logo (data: URI) used in the letterhead when the agency has no logo of its own. */
  defaultLogo?: string;
}
const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
const kes = (m: number): string => `KES ${(m / 100).toLocaleString("en-KE", { minimumFractionDigits: m % 100 ? 2 : 0 })}`;
const ord = (n: number): string => `${n}${[, "st", "nd", "rd"][((n % 100) - 20) % 10] || [, "st", "nd", "rd"][n % 100] || "th"}`;
const fmtD = (iso: string): string => { const d = new Date(iso + "T00:00:00Z"); return Number.isNaN(+d) ? iso : d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }); };

export function agreementHtml(a: AgreementInput): string {
  const accent = /^#[0-9a-f]{6}$/i.test(a.brand.accent || "") ? (a.brand.accent as string) : "#1f3a5f";
  const who = a.agency.name, ll = a.landlord.name, pr = a.property.name;
  const s = a.settlement;
  const settleTxt = s.cycle ? `on the ${ord(s.cycle.firstDay)} day of the month if no Tenant of the Property is in arrears, and otherwise on the ${ord(s.cycle.finalDay)} day of the month, when the Agent remits all Rent collected up to that date (the Landlord's share, after the Commission and Agreed Deductions)` : s.settleOnDay ? `on or before the ${ord(s.settleOnDay)} day of each month` : `within ${s.settleWithinDays ?? 3} (${s.settleWithinDays ?? 3}) days after the Rent is received`;
  const dedRows = a.deductions.length
    ? a.deductions.map((d, i) => `<tr><td>${i + 1}</td><td>${esc(d.label)}</td><td>${kes(d.totalMinor)}</td></tr>`).join("")
    : `<tr><td colspan="3">None at the date of this Agreement.</td></tr>`;
  const direct = a.mode === "direct";
  const modeClause = direct
    ? [`<b>Direct Payment Mode.</b> Rent is paid by Tenants through the Samuhia payment platform and is split automatically at the moment of payment. The Landlord's net share (Rent less the Commission, less any Agreed Deductions then due, and less any transaction cost the Landlord has expressly agreed to bear) is settled by the payment provider straight into the Landlord's Settlement Account in the Schedule. The Agent receives only its Commission and Agreed Deductions, and does not hold the Landlord's share of Rent at any time.`,
       `Settlement to the Landlord follows the payment provider's settlement cycle, which is ordinarily two (2) business days after the Tenant pays. Delays by the provider, the bank or the mobile-money operator are not a breach by the Agent.`]
    : [`<b>Agency Collection Mode.</b> Rent is collected into the Agent's account. The Agent shall hold all collected Rent on trust for the Landlord, shall not mix it with its own funds beyond the time needed to account for it, and shall remit to the Landlord's Settlement Account, ${settleTxt}, the Rent received less the Commission and Agreed Deductions.`,
       `Rent collected after the Collection Date is remitted at the next settlement date. Where Rent is received but the Agent fails to remit by the settlement date without a valid reason under this Agreement, the unremitted sum bears interest at one percent (1%) per month until paid.`];
  const arts: [string, string[]][] = [
    ["Definitions and Interpretation", [
      `In this Agreement: <b>"Agent"</b> means ${esc(who)}; <b>"Landlord"</b> means ${esc(ll)}; <b>"Property"</b> means ${esc(pr)}${a.property.address ? `, situated at ${esc(a.property.address)}` : ""}, with all units, common areas and fixtures; <b>"Rent"</b> means all rent and charges payable by Tenants for the Property; <b>"Commission"</b> means the fee in Article 6; <b>"Agreed Deductions"</b> means the sums in Schedule B and any later sums the Landlord approves in writing (including by SMS reply or in the Platform); <b>"Platform"</b> means the Samuhia rent collection and property management software used by the Agent; <b>"Tenant"</b> means any person occupying a unit under a tenancy agreement.`,
      `Headings are for convenience only. A reference to the law is to Kenyan law as amended from time to time.`]],
    ["Appointment and Scope", [
      `The Landlord appoints the Agent as sole and exclusive managing agent of the Property for the Term, and the Agent accepts. The Agent shall act with reasonable skill, care and diligence and in the Landlord's lawful best interests.`,
      `The Agent's services are: marketing and letting vacant units; screening prospective Tenants; preparing and signing tenancy agreements on the Landlord's behalf within the authority in this Agreement; collecting Rent and other charges; issuing receipts and statements; arranging routine maintenance; keeping records; dealing with Tenant queries and complaints; serving notices; and, where needed, instructing advocates or licensed auctioneers for recovery with the Landlord's prior consent.`]],
    ["Term and Renewal", [
      `This Agreement starts on ${fmtD(a.startDate)} and continues for ${a.termMonths} (${a.termMonths}) months (the <b>"Term"</b>). It renews automatically for further periods of twelve (12) months unless either party gives the other not less than ${a.noticeDays} (${a.noticeDays}) days' written notice before the end of the then-current period.`]],
    ["Rent Collection and Payment Structure", [...modeClause,
      `Tenants are required to pay Rent on or before day ${s.collectByDay} of each month (the <b>"Collection Date"</b>). Rent shall be collected only through the Platform's approved channels. The Agent shall not accept cash, and shall not direct Tenants to pay into any personal account.`,
      `The Landlord may, by written notice of at least thirty (30) days, ask to change between Direct Payment Mode and Agency Collection Mode. The change takes effect from the next full rent month after the Agent confirms in writing. Rent already collected remains governed by the mode in force when it was paid.`]],
    ["Landlord Settlement Account", [
      `The Landlord's Settlement Account is the ${esc(a.payout.channel)} account <b>${esc(a.payout.accountMasked)}</b>${a.payout.accountName ? ` in the name of ${esc(a.payout.accountName)}` : ""}. ${a.selfPaid ? "The Agent pays the Landlord from its own account by transfer to this account; paybill payouts are not used." : "Payouts are made through the payment provider's transfer service; paybill and till-with-account-reference payouts are not used."}`,
      `The Landlord warrants that the account is the Landlord's own (or that of a person the Landlord has authorised in writing). To change the account, the Landlord shall give the Agent a signed written request and confirm it by a one-time code sent to the Landlord's registered phone. A change takes effect after verification and is not retroactive. The Agent is not liable for payment made to the account on record before a change is verified.`]],
    ["Commission and Fees", [
      `The Agent's Commission is <b>${a.commissionPct}%</b> of the base rent actually collected, calculated on each payment when it is received. Commission is never charged on bills or other charges collected with the Rent (water, electricity, garbage and similar): those are passed through untouched, in full, though the Agent bears the cost of moving them. No commission is payable on uncollected Rent or on refundable deposits.`,
      `The Agent bears its own office costs, staff costs and the full cost of collecting Rent through the Platform (the payment provider's charges, currently about 1.5% of each payment, and any platform fee), out of the Commission. ${a.feeSplit && a.feeSplit.tenantPct > 0 ? `The payment cost of 1.5% is shared: Tenants pay ${a.feeSplit.tenantPct}% on top of the invoiced amount and the Agent bears ${a.feeSplit.agencyPct}%.` : "Tenants pay only the invoiced amount: no collection fee is added to a Tenant's payment."} None of it is deducted from the Landlord's share. These costs shall not be deducted from the Landlord's share of Rent unless the Landlord agrees in writing.`,
      `Any extra fee (for example a letting fee for a new Tenant or a fee for supervising major works) applies only if listed in Schedule B or approved by the Landlord in writing beforehand.`]],
    ["Agreed Deductions and Carry-Over", [
      `The Agent may deduct from Rent only: (a) the Commission; (b) the Agreed Deductions in Schedule B or approved later; and (c) amounts the law requires to be withheld. The Agent shall give the Landlord written (SMS or in-Platform) notice, with the amount and the reason, before any new Agreed Deduction is first applied, and shall attach the supporting invoice or receipt on request.`,
      `Deductions are taken from the first Rent payment that can cover them. If a payment is too small, the Agent takes only what the payment can cover after the Commission and carries the balance forward to the next payment(s) until cleared. <i>Example: where Agreed Deductions of ${kes(500000)} are outstanding and a Rent payment of ${kes(600000)} is received, the full ${kes(500000)} is taken from it (after Commission); if the payment is ${kes(300000)}, ${kes(300000)} (after Commission) is taken and the balance carries over.</i> The Landlord is never paid less than zero, and the Agent shall not recover deductions from the Landlord's own funds except by agreement.`,
      `Disputed deductions: the Landlord may dispute a deduction within fourteen (14) days of notice. The Agent shall pause recovery of the disputed part until the parties agree or a mediator decides.`]],
    ...(a.fixedFees?.length ? [["Fixed Property Charges", [
      `The Property has fixed monthly charges that the Agent collects and pays to the service provider: ${a.fixedFees.map((f) => `${esc(f.name)} (${kes(f.amount * 100)} a month, paid by ${f.payer === "landlord" ? "the Landlord" : "Tenants"})`).join("; ")}.`,
      `Where Tenants pay a fixed charge, each unit's share is added to its invoice under other charges with a description. ${a.fixedFees.some((f) => f.payer === "tenant" && f.shortfall === "landlord") ? "Where fewer Tenants than units share a charge, each unit's share is the total divided by the number of units and the unrecovered balance is borne by the Landlord. " : ""}${a.fixedFees.some((f) => f.payer === "tenant" && f.shortfall === "tenant") ? "Where fewer Tenants than units share a charge, the occupied units share the whole amount, so each share rises while units are vacant. " : ""}Any amount borne by the Landlord is shown as a separate line on the monthly statement and the transcript, and is deducted from the Landlord's Rent before payout; it is not Commission and the Agent earns nothing on it.`]]] as [string, string[]][] : []),
    ["Notifications and Statements", [
      `The Agent shall notify the Landlord by SMS to ${esc(a.landlord.phone)} and through the Landlord Watch facility of: each Rent payment received (amount, unit, Commission, deductions applied and net share); each upcoming or newly added deduction; each settlement made; arrears; notices of vacating; and significant property events.`,
      `The Agent shall provide a monthly statement by the 7th day of each month showing Rent billed, collected, arrears, Commission, deductions, balance of any carried-over deductions and amounts settled, and shall give the Landlord read access to the same data through the Platform at all times.`]],
    ["Tenancy Agreements, Deposits and Vacating", [
      `The Agent shall use a written tenancy agreement for every unit in a form that complies with the law and, as a minimum, covers rent, deposit, use of premises, subletting, termination, default and vacating. The Agent may sign tenancy agreements for periods up to twelve (12) months; longer terms or a rent below the rate in Schedule A require the Landlord's written approval.`,
      `Tenant deposits are held as client funds for the Tenant's benefit, are not the Agent's money, and shall not be used for Commission, Agent costs or the Landlord's own purposes. They may only be applied to unpaid rent, utilities and damage beyond fair wear and tear when a Tenant vacates.`,
      `No sitting on deposits: within seven (7) days after a Tenant vacates and returns keys, the Agent shall inspect the unit and, within fourteen (14) days after vacating, shall refund the deposit with an itemised statement of any lawful deductions (with supporting evidence). Any sum not refunded or accounted for within that time bears interest at one percent (1%) per month in favour of the Tenant, and the party at fault (the Agent, or the Landlord if the Landlord withheld funds or consent) shall bear it.`,
      `Where the Landlord holds the deposits directly, the Landlord shall refund them within the same period and indemnifies the Agent against any claim from a Tenant for failure to do so.`]],
    ["Arrears, Default and Eviction", [
      `The Agent shall follow up arrears promptly and enforce the tenancy agreement's late-payment terms. Where a Tenant remains in default after written notice, the Agent shall report to the Landlord and, with the Landlord's written consent, may start lawful recovery steps.`,
      `Eviction, distress for rent, or closure of a unit shall be carried out only as the law allows, with a valid notice, and through a court order or a licensed auctioneer where the law requires. The Agent shall not use force, lock out Tenants, cut off utilities or remove belongings outside the law, and the Landlord shall not instruct it to.`]],
    ["Repairs and Maintenance", [
      `The Agent may approve and pay for urgent repairs needed to protect people or property, and routine repairs up to ${kes(500000)} per job and ${kes(2000000)} per month, without further consent. Larger works need the Landlord's prior written approval, except in an emergency, in which case the Agent shall tell the Landlord as soon as practicable.`,
      `The Agent shall obtain a fair price (two quotes for works over ${kes(1000000)} where practicable), shall not take undisclosed rebates, and shall keep invoices. Repair costs are Agreed Deductions once notified under Article 7.`]],
    ["Insurance, Taxes and Compliance", [
      `The Landlord is responsible for land rent, rates, insurance of the building and any income tax on rental income, and shall give the Agent a valid KRA PIN${a.landlord.kraPin ? ` (${esc(a.landlord.kraPin)})` : ""}. Where the law requires the Agent to withhold or account for tax on rental income, the Agent shall do so and give the Landlord the certificate.`,
      `Each party shall comply with the Data Protection Act, 2019, and shall use Tenant and Landlord personal data only to perform this Agreement, run the Platform, prevent fraud, and meet legal duties. The Landlord consents to the Agent and Samuhia processing rent payment records for these purposes, including building rent-payment histories.`]],
    ["Records, Access and Audit", [
      `The Agent shall keep accurate records for at least seven (7) years. The Landlord may inspect them on seven (7) days' notice, at the Landlord's cost for any copies, and may appoint an accountant to audit once per year. If an audit shows an undisclosed shortfall over five percent (5%) of any period's Rent, the Agent shall bear the audit cost and repay the shortfall with interest.`]],
    ["Landlord's Duties", [
      `The Landlord shall: keep the Property in a lettable and safe condition; carry out structural repairs promptly; give the Agent vacant possession of vacant units and keys; not deal with Tenants over Rent or tenancy matters except through the Agent while this Agreement runs; refer all Tenant enquiries to the Agent; and promptly pass on any notice or correspondence received about the Property.`,
      `The Landlord warrants that they own, or are lawfully authorised to let, the Property, and that the information in the Schedule is correct.`]],
    ["Limits on the Agent's Authority", [
      `Without the Landlord's written consent the Agent shall not: sell, charge or mortgage the Property; let for more than twelve (12) months; accept surrender of a lease that causes a loss of more than one month's Rent; start court proceedings; change the use of the Property; or take on borrowing in the Landlord's name.`]],
    ["Liability and Indemnity", [
      `The Agent is liable for losses caused by its negligence, fraud, wilful default or breach of this Agreement. The Landlord shall indemnify the Agent against claims arising from the Agent's proper acts within its authority, except where caused by the Agent's own negligence, fraud or breach.`,
      `Neither party is liable for delay caused by events outside its reasonable control, including payment network outages, but shall take reasonable steps to limit their effect.`]],
    ["Termination", [
      `Either party may end this Agreement during the Term by giving ${a.noticeDays} (${a.noticeDays}) days' written notice. Either party may end it immediately by written notice if the other commits a material breach and, where it can be remedied, fails to remedy it within fourteen (14) days of notice; or becomes insolvent or is the subject of insolvency proceedings.`,
      `On termination the Agent shall within fourteen (14) days: account for and pay over all Rent and other money held for the Landlord; hand over keys, records, tenancy agreements, deposit records and Tenant contact information; and tell Tenants in writing of the new arrangement. The Landlord shall pay the Agent's Commission and Agreed Deductions that accrued up to the date of termination. Rent paid by Tenants after termination, to the Agent in error, shall be forwarded within seven (7) days.`,
      `Articles on records, confidentiality, liability, deposits and payment of accrued sums survive termination.`]],
    ["Dispute Resolution and Governing Law", [
      `The parties shall first try to settle any dispute by good-faith discussion for fourteen (14) days. If unresolved, it shall be referred to mediation, and failing that, to arbitration in Nairobi by a single arbitrator agreed by the parties (or appointed by the Chairman of the Chartered Institute of Arbitrators, Kenya Branch) under the Arbitration Act, 1995. Either party may seek urgent relief from the High Court. This Agreement is governed by the laws of Kenya.`]],
    ["General", [
      `<b>Entire agreement:</b> this Agreement, with its Schedules, is the whole agreement on its subject and replaces earlier discussions. <b>Changes:</b> only in writing signed (or accepted electronically) by both parties. <b>Notices:</b> by SMS, email or in-Platform message to the contacts in the Schedule, deemed received 24 hours after sending, or by hand on delivery. <b>Waiver, severability and assignment:</b> a delay in enforcing a right is not a waiver; if a provision is unenforceable the rest continues; neither party may assign without the other's consent. <b>Electronic signature:</b> the parties agree this Agreement may be signed and accepted electronically (including by one-time code or by accepting it in the Platform) and that an electronic signature or acceptance has the same effect as a handwritten one, in accordance with the Kenya Information and Communications Act and the Evidence Act. <b>Counterparts:</b> it may be signed in counterparts.`,
      ...(a.extraTerms ? [`<b>Special terms:</b> ${esc(a.extraTerms)}`] : [])]],
  ];
  const body = arts.map(([t, ps], i) => `<section><h3>${i + 1}. ${esc(t)}</h3>${ps.map((p, j) => `<p><span class="n">${i + 1}.${j + 1}</span>${p}</p>`).join("")}</section>`).join("");
  const okLogo = (u?: string): u is string => !!u && /^data:image\/(png|jpeg|webp);base64,/.test(u);
  const logoSrc = okLogo(a.brand.logo) ? a.brand.logo : okLogo(a.defaultLogo) ? a.defaultLogo : "";
  const head = logoSrc ? `<img class="logo" src="${logoSrc}"/>` : "";
  const sign = (role: string, name: string, p = "") => `<div class="sig"><b>${role}</b><div class="line">${p ? `<!--sig:${p}-->` : ""}</div><div>Name: ${esc(name)}</div><div>ID/Reg No.: ${p ? `<!--id:${p}-->` : ""}${role === "THE LANDLORD" ? esc(a.landlord.idNo || "______________") : "______________"}</div><div>Date: ${p ? `<!--date:${p}-->` : ""}______________</div></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{font:10.5pt/1.5 "Times New Roman",Georgia,serif;color:#111;margin:0}
.hd{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid ${accent};padding-bottom:8px;margin-bottom:14px}.logo{max-height:56px;max-width:180px}
.hd .nm{font:700 15pt Arial,sans-serif;color:${accent}}.hd .ct{font:8.5pt Arial,sans-serif;color:#444;text-align:right}
h1{font:700 17pt Arial,sans-serif;text-align:center;color:${accent};margin:10px 0 2px;letter-spacing:.5px}.sub{text-align:center;color:#444;margin-bottom:12px;font-size:9.5pt}
h3{font:700 11pt Arial,sans-serif;color:${accent};margin:14px 0 4px;break-after:avoid}p{margin:4px 0;text-align:justify}.n{display:inline-block;min-width:34px;font:700 9pt Arial,sans-serif;color:#555}
table{width:100%;border-collapse:collapse;margin:6px 0;font:9.5pt Arial,sans-serif}td,th{border:1px solid #bbb;padding:5px 7px;text-align:left;vertical-align:top}th{background:#f0f3f7;width:32%}
.sigs{display:flex;gap:30px;margin-top:22px;break-inside:avoid}.sig{flex:1;font:9.5pt Arial,sans-serif}.line{border-bottom:1px solid #000;height:46px;margin:4px 0}section{break-inside:auto}.pb{break-before:page}
</style></head><body>
<div class="hd"><div>${head}<div class="nm">${esc(a.brand.displayName)}</div></div><div class="ct">${esc(a.brand.address || a.agency.address || "")}<br>${esc(a.brand.phone || a.agency.phone || "")} ${esc(a.brand.email || a.agency.email || "")}</div></div>
<h1>LANDLORD MANAGEMENT AGREEMENT</h1><div class="sub">Agreement ref ${esc(a.ref)} &middot; made on ${fmtD(a.date)}</div>
<p><b>BETWEEN</b> <b>${esc(ll)}</b> (ID/Passport ${esc(a.landlord.idNo || "not provided")}; KRA PIN ${esc(a.landlord.kraPin || "not provided")}; Phone ${esc(a.landlord.phone)}${a.landlord.email ? `; Email ${esc(a.landlord.email)}` : ""}${a.landlord.address ? `; Address ${esc(a.landlord.address)}` : ""}) (the <b>"Landlord"</b>) <b>AND</b> <b>${esc(who)}</b>${a.agency.address ? ` of ${esc(a.agency.address)}` : ""} (the <b>"Agent"</b>).</p>
<p>The Landlord owns or controls the Property and wishes the Agent to manage it. The parties agree as follows.</p>
<h3>Schedule A &mdash; Particulars</h3><table>
<tr><th>Property</th><td>${esc(pr)}${a.property.pid ? ` (Property ID ${esc(a.property.pid)})` : ""}</td></tr>
<tr><th>Location</th><td>${esc(a.property.address || "As described to the Agent")}</td></tr>
<tr><th>Units under management</th><td>${esc(a.property.units ?? "All units, present and future")}</td></tr>
<tr><th>Term / notice</th><td>${fmtD(a.startDate)} &middot; ${a.termMonths} months &middot; ${a.noticeDays} days' notice</td></tr>
<tr><th>Payment mode</th><td>${direct ? "Direct payment (split at payment, Landlord settled directly)" : "Agency collection (Agent collects, then remits)"}</td></tr>
<tr><th>Rent collection date</th><td>Day ${s.collectByDay} of each month</td></tr>
<tr><th>Settlement to Landlord</th><td>${direct ? "At payment, through the payment provider (about 2 business days)" : esc(settleTxt)}</td></tr>
<tr><th>Commission</th><td>${a.commissionPct}% of Rent collected</td></tr>
<tr><th>Settlement account</th><td>${esc(a.payout.channel)} ${esc(a.payout.accountMasked)}${a.payout.accountName ? ` (${esc(a.payout.accountName)})` : ""}</td></tr>
<tr><th>Notifications</th><td>SMS to ${esc(a.landlord.phone)} and Landlord Watch</td></tr></table>
<h3>Schedule B &mdash; Agreed Deductions at signing</h3><table><tr><th style="width:8%">#</th><th>Item</th><th style="width:22%">Amount</th></tr>${dedRows}</table>
${body}
<div class="pb"></div><h3>Execution</h3><p>Signed by the parties on the date written above.</p>
<div class="sigs">${sign("THE LANDLORD", ll, "landlord")}${sign("THE AGENT", who, "agency")}</div>
<div class="sigs">${sign("WITNESS FOR LANDLORD", "")}${sign("WITNESS FOR AGENT", "")}</div>
<p style="font:8pt Arial;color:#666;margin-top:16px">Document ref ${esc(a.ref)}. Generated by the Samuhia platform. The verified copy is kept in the Agent's account and the Landlord can request it at any time.</p>
</body></html>`;
}
