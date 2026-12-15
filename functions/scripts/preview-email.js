// Writes the three sample emails as HTML files you can open in a browser (no sending). Run from functions/:
//   npm run build && node scripts/preview-email.js && start preview-agreement.html   (Windows)  |  open ... (mac)
const fs = require("fs"); const { emailHtml } = require("../lib/email/brevo.js");
const out = {
  agreement: emailHtml("Your management agreement is ready", ["Hi Jane,", "Samuhia has prepared the management agreement for Mwangaza Apartments. The signed-ready PDF is attached to this email."], { rows: [["Property", "Mwangaza Apartments"], ["Agreement ref", "LMA-12-261214"], ["Payment mode", "Direct pay"], ["Commission", "10% of rent collected"]], cta: { label: "View agreement", url: "https://pay.samuhia.co.ke/l/sample" } }),
  rent: emailHtml("Rent received", ["Rent was paid for unit B12, Mwangaza Apartments."], { rows: [["Rent", "KES 15,000"], ["Commission", "KES 1,500"], ["Deductions", "KES 2,000 (gate repair)"], ["Your share", "KES 11,500"], ["Settlement", "0712***678, about 2 business days"]] }),
  otp: emailHtml("Your verification code", ["Use this code to unlock your property details. It is valid for 5 minutes. Do not share it with anyone."], { rows: [["Code", "482 915"]] }),
};
for (const [k, v] of Object.entries(out)) { fs.writeFileSync(`preview-${k}.html`, v); console.log(`wrote preview-${k}.html`); }
