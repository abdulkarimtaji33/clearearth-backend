/**
 * PDF Service - Converts HTML templates to PDF using Puppeteer
 */
const path = require('path');
const fs = require('fs');
const db = require('../models');
const config = require('../config');
const { amountInWords } = require('../utils/numberToWords');

const DEFAULT_BANK_DETAILS = {
  beneficiary: 'Clear Earth Recycling LLC',
  bankName: 'Abu Dhabi Commercial Bank',
  branch: 'Al Riqqah Road',
  swift: 'ADCBAEAAXXX',
  accountAed: '128 8280 3820 001 [AED]',
  ibanAed: 'AE07 0030 0128 8280 3820 001 [AED]',
  accountUsd: '128 8280 3830 001 [USD]',
  ibanUsd: 'AE55 0030 0128 8280 3830 001 [USD]',
};

// Bank details printed on proforma invoices.
const PFI_BANK_DETAILS = {
  accountTitle: 'CLEAR EARTH RECYCLING LLC',
  iban: 'AE070030012882803820001',
  accountNumber: '12882803820001',
  swift: 'ADCBAEAAXXX',
  bankName: 'ABU DHABI COMMERCIAL BANK',
  branch: '751 / IBD-AL RIGGAH ROAD',
};

const CURRENCY_SYMBOLS = { AED: 'AED', USD: '$', EUR: '€', GBP: '£', SAR: 'SAR', KWD: 'KWD' };

let cachedLogoDataUri = null;
function getLogoDataUri() {
  if (cachedLogoDataUri) return cachedLogoDataUri;
  const logoPath = path.join(__dirname, '../templates/logo.png');
  const buf = fs.readFileSync(logoPath);
  cachedLogoDataUri = `data:image/png;base64,${buf.toString('base64')}`;
  return cachedLogoDataUri;
}

let cachedStampDataUri = null;
function getStampDataUri() {
  if (cachedStampDataUri) return cachedStampDataUri;
  try {
    const stampPath = path.join(__dirname, '../templates/stamp.png');
    const buf = fs.readFileSync(stampPath);
    cachedStampDataUri = `data:image/png;base64,${buf.toString('base64')}`;
  } catch (e) {
    cachedStampDataUri = '';
  }
  return cachedStampDataUri;
}

function getBankDetails(tenant) {
  const configured = tenant?.settings?.bankDetails;
  return { ...DEFAULT_BANK_DETAILS, ...(configured || {}) };
}

const SIGNATURE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

/**
 * Inline the tenant's uploaded signature as a data URI. Unlike the logo/stamp this is
 * per-tenant and user-replaceable, so it is read fresh rather than cached for the
 * process lifetime. Returns '' when no signature is configured.
 */
function getSignatureDataUri(owner) {
  const relativePath = owner?.signature;
  if (!relativePath) return '';
  try {
    const uploadRoot = config.upload.path;
    const absolute = path.resolve(uploadRoot, relativePath);
    // Guard against a stored path escaping the upload directory.
    if (!absolute.startsWith(path.resolve(uploadRoot))) return '';
    const mime = SIGNATURE_MIME_BY_EXT[path.extname(absolute).toLowerCase()];
    if (!mime) return '';
    return `data:${mime};base64,${fs.readFileSync(absolute).toString('base64')}`;
  } catch (e) {
    // A missing/unreadable signature file must not break the document.
    return '';
  }
}

/**
 * Only emit the <img> when a signature exists, so the signing line stays clean
 * otherwise. The document is signed by the person who prepared it; the tenant-level
 * signature is a fallback for users who have not uploaded one.
 */
function buildSignatureImgHtml(preparer, tenant) {
  const dataUri = getSignatureDataUri(preparer) || getSignatureDataUri(tenant);
  return dataUri ? `<img class="signature" src="${dataUri}">` : '';
}

/**
 * Line items store the raw UOM value ("kg"); documents must show the catalog display
 * name ("Kilograms (kg)"). The catalog is tiny and global, so it is loaded once per
 * PDF and handed to the row builders as a lookup map.
 */
async function loadUomMap() {
  try {
    const units = await db.UnitOfMeasure.findAll({ attributes: ['value', 'display_name'] });
    return new Map(units.map((u) => [String(u.value), u.display_name || String(u.value)]));
  } catch (e) {
    // A catalog lookup failure must not block the document — fall back to raw values.
    return new Map();
  }
}

/** Resolve a stored UOM value for display, falling back to the raw value. */
function formatUom(uomMap, value) {
  if (value == null || value === '') return '';
  const raw = String(value);
  return (uomMap && uomMap.get(raw)) || raw;
}

function formatMoneyWithSymbol(currency, amount) {
  const symbol = CURRENCY_SYMBOLS[String(currency).toUpperCase()] || String(currency).toUpperCase();
  return `${symbol}${formatNum(amount)}`;
}

function paymentTermsLabel(invoiceDateStr, dueDateStr) {
  if (!dueDateStr) return 'Immediate';
  const inv = new Date(`${invoiceDateStr}T00:00:00`);
  const due = new Date(`${dueDateStr}T00:00:00`);
  const days = Math.round((due - inv) / 86400000);
  if (days <= 0) return 'Immediate';
  return `Net ${days}`;
}

let puppeteer;
try {
  puppeteer = require('puppeteer');
} catch (e) {
  puppeteer = null;
}

function formatDate(d) {
  if (!d) return '';
  const date = new Date(d);
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function formatNum(n) {
  const num = parseFloat(n);
  if (isNaN(num)) return '0.00';
  return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Compact number formatting for the quotation/order templates — trims trailing zeros (e.g. 1,050 / 12.5). */
function formatCompactNum(n) {
  const num = Math.round((parseFloat(n) || 0) * 100) / 100;
  return num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function personFullName(person) {
  if (!person) return '';
  return `${person.first_name || ''} ${person.last_name || ''}`.trim();
}

function buildMetaLinesHtml(lines) {
  return lines
    .filter((l) => l && l[1] != null)
    .map(([label, value]) => `<div class="doc-meta-line"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`)
    .join('');
}

function escapeHtml(value) {
  return String(value || '').replace(/</g, '&lt;');
}

function formatItemWithDescription(name, description) {
  const safeName = escapeHtml(name || '-');
  const safeDescription = description?.toString().trim();
  if (!safeDescription) return safeName;
  return `${safeName}<br><span style="font-size:0.9em;color:#555">${escapeHtml(safeDescription)}</span>`;
}

function isApprovedStatus(s) {
  return String(s || '').toLowerCase() === 'approved';
}

function resolvePdfAsApproved(recordApproved, options = {}, { allowOverride = true } = {}) {
  if (!allowOverride) return recordApproved;
  const variant = String(options.documentType || '').toLowerCase();
  if (variant === 'quotation' || variant === 'quote') return false;
  if (variant === 'order') return true;
  return recordApproved;
}

const { isVatApplicable } = require('./../utils/lineVat');
const { baseCurrency } = require('../utils/currency');

/** Tax registration number shown as "TRN: <digits>" (the label is in the template). */
function trnDigits(v) {
  const x = String(v || '').replace(/^\s*(TRN|VAT)\s*(No\.?)?\s*[:-]?\s*/i, '').trim();
  return x || '-';
}

function getVat(tenant) {
  return tenant?.trn_number || tenant?.vat_registration_number || '-';
}

function formatDealType(dealType) {
  if (!dealType) return '-';
  const labels = {
    offer_to_charge: 'Offer to Charge',
    offer_to_purchase: 'Offer to Purchase',
    free_of_charge: 'Free of Charge',
  };
  return labels[dealType] || String(dealType).replace(/_/g, ' ');
}

function getTermSortOrder(term) {
  return term.DealTerm?.sort_order ?? term.PurchaseOrderTerm?.sort_order ?? 0;
}

// Quote validity is shown as the quote expiry in the document details, never as a term (it makes no sense on invoices).
const isQuoteValidityTerm = (t) => /valid(ity)?\b[^.]*\bdays?|quot\w*\s+(is\s+)?valid|valid\s+for|validity/i.test(String(t.title || ''));

// Every term the user added is printed. Only invoices drop quote-validity wording (it makes no sense there).
function buildTermsSectionHtml(termsListAll, { hideQuoteValidity = false } = {}) {
  const termsList = (termsListAll || []).filter((t) => !(hideQuoteValidity && isQuoteValidityTerm(t)));
  if (!termsList.length) return '<ul><li>No specific terms and conditions.</li></ul>';
  const items = termsList
    .sort((a, b) => getTermSortOrder(a) - getTermSortOrder(b))
    .map((t) => `<li>${(t.title || '').replace(/</g, '&lt;')}</li>`)
    .join('');
  return `<ul>${items}</ul>`;
}

function buildRcmNoteHtml(isRcm) {
  if (!isRcm) return '';
  return '<div class="rcm-note">Note: VAT is applicable under Reverse Charge Mechanism. The recipient is liable to pay VAT directly to the government.</div>';
}

function renderTemplate(templatePath, data) {
  let html = fs.readFileSync(templatePath, 'utf8');
  const keys = Object.keys(data).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const placeholder = `{{${key}}}`;
    const val = String(data[key] ?? '');
    html = html.split(placeholder).join(val);
  }
  // Never leak unreplaced template variables into customer-facing PDFs
  html = html.replace(/\{\{[a-zA-Z0-9_]+\}\}/g, '');
  return html;
}

async function htmlToPdf(html) {
  if (!puppeteer) {
    throw Object.assign(new Error('Puppeteer not installed'), { statusCode: 503, expose: true, message: 'PDF generation is not available on the server right now. Please contact support.' });
  }
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true, margin: { top: '20mm', right: '15mm', bottom: '20mm', left: '15mm' } });
    return Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
  } finally {
    await browser.close();
  }
}

async function generateQuotationPdf(quotationId, tenantId, options = {}) {
  const quotation = await db.Quotation.findOne({
    where: { id: quotationId, tenant_id: tenantId },
    include: [
      {
        model: db.Deal,
        as: 'deal',
        include: [
          { model: db.Company, as: 'company' },
          { model: db.Contact, as: 'contact', required: false },
          {
            model: db.DealItem,
            as: 'items',
            include: [{ model: db.ProductService, as: 'productService' }],
            order: [['id', 'ASC']],
          },
          {
            model: db.TermsAndConditions,
            as: 'termsList',
            through: { attributes: ['sort_order'] },
            attributes: ['id', 'title', 'content'],
            required: false,
          },
        ],
      },
      { model: db.User, as: 'preparedByUser', required: false },
    ],
  });
  if (!quotation) return null;

  const tenant = await db.Tenant.findByPk(tenantId);
  if (!tenant) return null;
  const uomMap = await loadUomMap();

  const company = quotation.deal?.company;
  const items = quotation.deal?.items || [];
  const isFoc = quotation.deal?.deal_type === 'free_of_charge';
  const isRcm = !isFoc && (quotation.deal?.is_rcm_applicable || false);
  const vatPct = isFoc ? 0 : (isRcm ? 0 : (parseFloat(quotation.deal?.vat_percentage) || 5) / 100);
  const currency = quotation.currency || 'AED';
  const dealType = formatDealType(quotation.deal?.deal_type);

  let itemsHtml = '';
  let subtotal = 0;
  let totalVat = 0;

  if (items.length > 0) {
    items.forEach((item) => {
      const qty = parseFloat(item.quantity) || 0;
      const unitPrice = isFoc ? 0 : (parseFloat(item.unit_price) || 0);
      const amount = qty * unitPrice;
      const tax = isVatApplicable(item) ? amount * vatPct : 0;
      const total = amount + tax;
      subtotal += amount;
      totalVat += tax;
      const unit = formatUom(uomMap, item.unit_of_measure || item.productService?.unit_of_measure);
      const qtyDisplay = unit ? `${formatCompactNum(qty)} (${escapeHtml(unit)})` : formatCompactNum(qty);
      const vatDisplay = formatCompactNum(tax);
      itemsHtml += `<tr>
        <td>${formatItemWithDescription(item.productService?.name, item.notes)}</td>
        <td class="text-right">${formatCompactNum(unitPrice)}</td>
        <td class="text-right">${qtyDisplay}</td>
        <td class="text-right">${formatCompactNum(amount)}</td>
        <td class="text-right">${vatDisplay}</td>
        <td class="text-right">${formatCompactNum(total)}</td>
      </tr>`;
    });
  } else {
    const amount = isFoc ? 0 : (parseFloat(quotation.quotation_amount) || 0);
    const tax = amount * vatPct;
    const total = amount + tax;
    subtotal = amount;
    totalVat = tax;
    itemsHtml = `<tr>
      <td>${(quotation.deal?.title || 'Service').replace(/</g, '&lt;')}</td>
      <td class="text-right">${formatCompactNum(amount)}</td>
      <td class="text-right">1</td>
      <td class="text-right">${formatCompactNum(amount)}</td>
      <td class="text-right">${formatCompactNum(tax)}</td>
      <td class="text-right">${formatCompactNum(total)}</td>
    </tr>`;
  }

  const others = 0;
  const grandTotal = subtotal + totalVat + others;
  const vatLabel = isRcm ? 'Value-Added Tax' : `Value-Added Tax (${formatCompactNum(vatPct * 100)}%)`;
  const approved = resolvePdfAsApproved(isApprovedStatus(quotation.status), options);
  const quoteRefBase = quotation.reference_number ?? quotation.id;
  const quoteRef = quotation.version > 1 ? `${quoteRefBase}_v${quotation.version}` : quoteRefBase;
  const quoteNumber = approved ? `SO/SERV/${quoteRef}/1` : `QT/SERV/${quoteRef}/1`;
  const quoteDate = formatDate(quotation.quotation_date);
  const documentTitle = approved ? 'SERVICE ORDER' : 'SERVICE QUOTATION';
  const metaLinesHtml = buildMetaLinesHtml([
    [approved ? 'Order Number' : 'Quote Number', quoteNumber],
    [approved ? 'Order Date' : 'Quote Date', quoteDate],
    ...(!approved && quotation.expiry_date ? [['Quote Expiry', formatDate(quotation.expiry_date)]] : []),
  ]);
  const fromAddr = [tenant.address, tenant.city].filter(Boolean).join(', ') || '-';
  const toAddr = company ? [company.address, company.city].filter(Boolean).join(', ') || '-' : '-';

  const termsSectionHtml = buildTermsSectionHtml(quotation.deal?.termsList || []);

  const html = renderTemplate(path.join(__dirname, '../templates/quotation.html'), {
    logoDataUri: getLogoDataUri(),
    stampDataUri: getStampDataUri(),
    signatureImgHtml: buildSignatureImgHtml(quotation.preparedByUser, tenant),
    documentTitle,
    metaLinesHtml,
    fromContactName: personFullName(quotation.preparedByUser) || '-',
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromEmail: tenant.email || '-',
    fromPhone: tenant.phone || '-',
    fromAddress: fromAddr,
    fromVat: getVat(tenant),
    toContactName: personFullName(quotation.deal?.contact) || '-',
    toCompany: company?.company_name || '-',
    toEmail: company?.email || '-',
    toPhone: company?.phone || '-',
    toAddress: toAddr,
    toVat: company?.vat_number || '-',
    itemsHtml,
    currency,
    subtotal: formatCompactNum(subtotal),
    totalVat: formatCompactNum(totalVat),
    vatAmountDisplay: `${currency} ${formatCompactNum(totalVat)}`,
    others: formatCompactNum(others),
    grandTotal: formatCompactNum(grandTotal),
    vatLabel,
    dealType,
    termsSectionHtml,
    rcmNoteHtml: buildRcmNoteHtml(isRcm),
  });

  return htmlToPdf(html);
}

async function generatePurchaseOrderPdf(poId, tenantId, options = {}) {
  const po = await db.PurchaseOrder.findOne({
    where: { id: poId, tenant_id: tenantId },
    include: [
      { model: db.Company, as: 'company', required: false },
      {
        model: db.Supplier,
        as: 'supplier',
        required: false,
        include: [{ model: db.Contact, as: 'primaryContact', required: false }],
      },
      {
        model: db.Deal,
        as: 'deal',
        attributes: ['id', 'deal_number', 'is_rcm_applicable', 'vat_percentage', 'deal_type'],
        required: false,
        include: [{ model: db.Contact, as: 'contact', required: false }],
      },
      {
        model: db.TermsAndConditions,
        as: 'terms',
        through: { attributes: ['sort_order'] },
        attributes: ['id', 'title', 'content'],
        required: false,
      },
      {
        model: db.PurchaseOrderItem,
        as: 'items',
        include: [{ model: db.ProductService, as: 'productService' }],
        order: [['sort_order', 'ASC'], ['id', 'ASC']],
      },
      { model: db.User, as: 'createdByUser', required: false },
    ],
  });
  if (!po) return null;

  const tenant = await db.Tenant.findByPk(tenantId);
  if (!tenant) return null;
  const uomMap = await loadUomMap();

  const party = po.company || po.supplier;
  const isFoc = po.deal?.deal_type === 'free_of_charge';
  const isRcm = !isFoc && (po.deal?.is_rcm_applicable || false);
  const vatPct = isFoc ? 0 : (isRcm ? 0 : (parseFloat(po.deal?.vat_percentage) || 5) / 100);
  const currency = po.currency || po.deal?.currency || 'AED';
  const dealType = formatDealType(po.deal?.deal_type);

  let itemsHtml = '';
  let subtotal = 0;
  let totalVat = 0;

  for (const item of (po.items || [])) {
    const qty = parseFloat(item.quantity) || 0;
    const price = isFoc ? 0 : (parseFloat(item.price) || 0);
    const amount = qty * price;
    // A line marked "No VAT" on the deal stays free of VAT here too.
    const vat = isRcm || !isVatApplicable(item) ? 0 : amount * vatPct;
    const total = amount + vat;
    subtotal += amount;
    totalVat += vat;
    const vatDisplay = formatCompactNum(vat);
    const unit = formatUom(uomMap, item.unit_of_measure || item.productService?.unit_of_measure);
    const qtyDisplay = unit ? `${formatCompactNum(qty)} (${escapeHtml(unit)})` : formatCompactNum(qty);
    itemsHtml += `<tr>
      <td>${formatItemWithDescription(item.productService?.name, item.item_description)}</td>
      <td class="text-right">${formatCompactNum(price)}</td>
      <td class="text-right">${qtyDisplay}</td>
      <td class="text-right">${formatCompactNum(amount)}</td>
      <td class="text-right">${vatDisplay}</td>
      <td class="text-right">${formatCompactNum(total)}</td>
    </tr>`;
  }

  const others = 0;
  const grandTotal = subtotal + totalVat + others;
  const vatLabel = isRcm ? 'Value-Added Tax' : `Value-Added Tax (${formatCompactNum(vatPct * 100)}%)`;

  const termsSectionHtml = buildTermsSectionHtml(po.terms || []);

  const isBill = String(po.document_type).toLowerCase() === 'bill';
  const approved = resolvePdfAsApproved(isApprovedStatus(po.status), options, { allowOverride: !isBill });
  const poRef = po.reference_number ?? po.id;
  const poNumber = isBill
    ? `PB/PURC/${poRef}/1`
    : (approved ? `PO/PURC/${poRef}/1` : `QT/PURC/${poRef}/1`);
  const poDate = formatDate(po.po_date);
  const documentTitle = isBill ? 'PURCHASE BILL' : (approved ? 'PURCHASE ORDER' : 'PURCHASE QUOTATION');
  const docRefLabel = isBill ? 'Bill' : (approved ? 'Order' : 'Quotation');
  const metaLinesHtml = buildMetaLinesHtml([
    [`${docRefLabel} Number`, poNumber],
    [`${docRefLabel} Date`, poDate],
  ]);
  const fromAddr = [tenant.address, tenant.city].filter(Boolean).join(', ') || '-';
  const toAddr = party ? [party.address, party.city].filter(Boolean).join(', ') || '-' : '-';

  const html = renderTemplate(path.join(__dirname, '../templates/purchase-order.html'), {
    logoDataUri: getLogoDataUri(),
    stampDataUri: getStampDataUri(),
    signatureImgHtml: buildSignatureImgHtml(po.createdByUser, tenant),
    documentTitle,
    metaLinesHtml,
    dealType,
    fromContactName: personFullName(po.createdByUser) || '-',
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromEmail: tenant.email || '-',
    fromPhone: tenant.phone || '-',
    fromAddress: fromAddr,
    fromVat: getVat(tenant),
    toContactName: personFullName(po.supplier?.primaryContact) || personFullName(po.deal?.contact) || '-',
    toCompany: party?.company_name || '-',
    toEmail: party?.email || '-',
    toPhone: party?.phone || '-',
    toAddress: toAddr,
    toVat: party?.vat_number || '-',
    itemsHtml,
    currency,
    subtotal: formatCompactNum(subtotal),
    totalVat: formatCompactNum(totalVat),
    vatAmountDisplay: `${currency} ${formatCompactNum(totalVat)}`,
    others: formatCompactNum(others),
    grandTotal: formatCompactNum(grandTotal),
    vatLabel,
    rcmNoteHtml: buildRcmNoteHtml(isRcm),
    termsSectionHtml,
  });

  return htmlToPdf(html);
}

async function generateTaxInvoicePdf(taxInvoiceId, tenantId) {
  const invoice = await db.TaxInvoice.findOne({
    where: { id: taxInvoiceId, tenant_id: tenantId },
    include: [
      {
        model: db.ProformaInvoice,
        as: 'proformaInvoice',
        include: [
          {
            model: db.Deal,
            as: 'deal',
            include: [{ model: db.Company, as: 'company' }],
          },
        ],
      },
      {
        model: db.TaxInvoiceItem,
        as: 'items',
        separate: true,
        order: [['sort_order', 'ASC'], ['id', 'ASC']],
        include: [{ model: db.ProductService, as: 'productService' }],
      },
    ],
  });
  if (!invoice) return null;

  const tenant = await db.Tenant.findByPk(tenantId);
  if (!tenant) return null;

  const company = invoice.proformaInvoice?.deal?.company;
  const dealTitle = invoice.proformaInvoice?.deal?.title;
  const items = invoice.items || [];
  const currency = invoice.currency || 'AED';
  const vatPct = parseFloat(invoice.vat_percentage) || 0;
  const showTax = vatPct > 0.005;

  let subtotal = 0;
  let totalTax = 0;
  let totalQty = 0;
  let rowsHtml = '';

  items.forEach((item, i) => {
    const qty = parseFloat(item.quantity) || 0;
    const rate = parseFloat(item.unit_price) || 0;
    const taxable = qty * rate;
    const lineHasVat = showTax && isVatApplicable(item);
    const tax = lineHasVat ? (taxable * vatPct) / 100 : 0;
    const amount = taxable + tax;
    subtotal += taxable;
    totalTax += tax;
    totalQty += qty;
    const desc = (item.description || item.productService?.name || '-').replace(/</g, '&lt;');
    rowsHtml += `<tr>
      <td>${i + 1}</td>
      <td>${desc}</td>
      <td class="text-right">${formatNum(qty)}</td>
      <td class="text-right">${formatNum(rate)}</td>
      <td class="text-right">${formatNum(taxable)}</td>
      ${showTax ? `<td class="text-right">${formatNum(tax)}${lineHasVat ? `<br>${vatPct.toFixed(2)}%` : ''}</td>` : ''}
      <td class="text-right">${formatNum(amount)}</td>
    </tr>`;
  });

  const total = subtotal + totalTax;

  const headerCols = showTax
    ? '<th style="width:5%">#</th><th style="width:32%">Item &amp; Description</th><th style="width:10%">Qty</th><th style="width:12%">Rate</th><th style="width:15%">Taxable Amount</th><th style="width:11%">Tax</th><th style="width:15%">Amount</th>'
    : '<th style="width:5%">#</th><th style="width:37%">Item &amp; Description</th><th style="width:11%">Qty</th><th style="width:13%">Rate</th><th style="width:17%">Taxable Amount</th><th style="width:17%">Amount</th>';

  const subtotalRow = showTax
    ? `<tr class="subtotal-row"><td colspan="4">Sub Total</td><td class="text-right">${formatNum(subtotal)}</td><td class="text-right">${formatNum(totalTax)}</td><td class="text-right">${formatNum(total)}</td></tr>`
    : `<tr class="subtotal-row"><td colspan="4">Sub Total</td><td class="text-right">${formatNum(subtotal)}</td><td class="text-right">${formatNum(total)}</td></tr>`;

  const itemsTableHtml = `<table class="items-table">
<thead><tr>${headerCols}</tr></thead>
<tbody>${rowsHtml}${subtotalRow}</tbody>
</table>`;

  const projectLineHtml = dealTitle ? `<div class="project-line">${dealTitle.replace(/</g, '&lt;')}</div>` : '';

  const fromAddr = tenant.address || '-';
  const fromCity = [tenant.city, tenant.country].filter(Boolean).join(', ') || '-';
  const toAddr = company?.address || '-';
  const toCity = [company?.city, company?.country].filter(Boolean).join(', ') || '-';

  const bank = getBankDetails(tenant);

  const html = renderTemplate(path.join(__dirname, '../templates/tax-invoice.html'), {
    logoDataUri: getLogoDataUri(),
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromAddress: fromAddr,
    fromCity,
    fromPhone: tenant.phone || '-',
    fromEmail: tenant.email || '-',
    fromVat: getVat(tenant),
    invoiceNumber: invoice.tax_invoice_number,
    toCompany: company?.company_name || '-',
    toAddress: toAddr,
    toCity,
    toVat: company?.vat_number || '-',
    invoiceDate: formatDate(invoice.invoice_date),
    paymentTerms: paymentTermsLabel(invoice.invoice_date, invoice.due_date),
    dueDate: invoice.due_date ? formatDate(invoice.due_date) : '-',
    refNo: invoice.reference_no || invoice.proformaInvoice?.deal?.deal_number || '-',
    projectLineHtml,
    itemsTableHtml,
    itemsInTotalLabel: `Items in Total ${formatNum(totalQty)}`,
    totalDisplay: formatMoneyWithSymbol(currency, total),
    amountInWords: amountInWords(total, currency),
    bankBeneficiary: bank.beneficiary,
    bankName: bank.bankName,
    bankBranch: bank.branch,
    bankSwift: bank.swift,
    bankAccountAed: bank.accountAed,
    bankIbanAed: bank.ibanAed,
    bankAccountUsd: bank.accountUsd,
    bankIbanUsd: bank.ibanUsd,
  });

  return htmlToPdf(html);
}

/** Credit note PDF, laid out like the tax invoice it corrects. */
async function generateCreditNotePdf(creditNoteId, tenantId) {
  const note = await db.CreditNote.findOne({ where: { id: creditNoteId, tenant_id: tenantId } });
  if (!note) return null;
  const invoice = await db.TaxInvoice.findOne({
    where: { id: note.tax_invoice_id, tenant_id: tenantId },
    include: [{ model: db.ProformaInvoice, as: 'proformaInvoice', include: [{ model: db.Deal, as: 'deal', include: [{ model: db.Company, as: 'company' }] }] }],
  });
  const tenant = await db.Tenant.findByPk(tenantId);
  if (!invoice || !tenant) return null;

  const company = invoice.proformaInvoice?.deal?.company;
  const currency = invoice.currency || 'AED';
  const subtotal = parseFloat(note.subtotal) || 0;
  const vat = parseFloat(note.vat_amount) || 0;
  const total = parseFloat(note.total) || 0;
  const vatPct = parseFloat(invoice.vat_percentage) || 0;
  const showTax = vat > 0.005;
  const desc = escapeHtml(`${note.reason}${note.notes ? ` — ${note.notes}` : ''} (credit against invoice ${invoice.tax_invoice_number})`);

  const headerCols = showTax
    ? '<th style="width:5%">#</th><th style="width:47%">Description</th><th style="width:16%">Taxable Amount</th><th style="width:16%">Tax</th><th style="width:16%">Amount</th>'
    : '<th style="width:5%">#</th><th style="width:61%">Description</th><th style="width:17%">Taxable Amount</th><th style="width:17%">Amount</th>';
  const row = showTax
    ? `<tr><td>1</td><td>${desc}</td><td class="text-right">${formatNum(subtotal)}</td><td class="text-right">${formatNum(vat)}<br>${vatPct.toFixed(2)}%</td><td class="text-right">${formatNum(total)}</td></tr>`
    : `<tr><td>1</td><td>${desc}</td><td class="text-right">${formatNum(subtotal)}</td><td class="text-right">${formatNum(total)}</td></tr>`;
  const refundRow = parseFloat(note.refund_amount) > 0.004
    ? `<tr class="subtotal-row"><td colspan="${showTax ? 4 : 3}">Refunded to customer</td><td class="text-right">${formatNum(note.refund_amount)}</td></tr>`
    : '';
  const itemsTableHtml = `<table class="items-table"><thead><tr>${headerCols}</tr></thead><tbody>${row}${refundRow}</tbody></table>`;

  const html = renderTemplate(path.join(__dirname, '../templates/credit-note.html'), {
    logoDataUri: getLogoDataUri(),
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromAddress: tenant.address || '-',
    fromCity: [tenant.city, tenant.country].filter(Boolean).join(', ') || '-',
    fromPhone: tenant.phone || '-',
    fromEmail: tenant.email || '-',
    fromVat: getVat(tenant),
    invoiceNumber: note.credit_note_number,
    toCompany: company?.company_name || '-',
    toAddress: company?.address || '-',
    toCity: [company?.city, company?.country].filter(Boolean).join(', ') || '-',
    toVat: company?.vat_number || '-',
    invoiceDate: formatDate(note.credit_date),
    refNo: invoice.tax_invoice_number,
    projectLineHtml: '',
    itemsTableHtml,
    itemsInTotalLabel: 'Credit note',
    totalDisplay: formatMoneyWithSymbol(currency, total),
    amountInWords: amountInWords(total, currency),
  });
  return htmlToPdf(html);
}

/** Printable pickup note: what the driver filled in for one pickup task. */
async function generatePickupNotePdf(taskId, tenantId) {
  const note = await require('./pickupReport.service').getNote(tenantId, taskId);
  const tenant = await db.Tenant.findByPk(tenantId);
  if (!note || !tenant) return null;
  const photos = (note.files || []).slice(0, 8).map((f) => {
    const rel = String(f.image_url || '').replace(/^\/+/, '');
    const abs = path.join(__dirname, '../..', rel);
    try {
      if (fs.existsSync(abs)) {
        const ext = path.extname(abs).toLowerCase().replace('.', '') || 'jpeg';
        return `<img src="data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${fs.readFileSync(abs).toString('base64')}">`;
      }
    } catch (_) { /* skip unreadable photo */ }
    return '';
  }).join('');
  const nd = note.noteDetails || {};
  const e = (v) => escapeHtml(v || '-');
  const lines = nd.items || [];
  const itemRows = (lines.length ? lines : [{ description: '', unit: '', weightKg: '' }]).map((it, i) => (
    `<tr><td class="c">${i + 1}</td><td>${escapeHtml(it.description || '')}</td><td class="c">${escapeHtml(it.unit || '')}</td><td class="r">${it.weightKg === '' || it.weightKg == null ? '' : formatNum(it.weightKg)}</td></tr>`
  )).join('');
  const totalWeight = lines.reduce((sum, it) => sum + (Number(it.weightKg) || 0), 0);
  const html = renderTemplate(path.join(__dirname, '../templates/pickup-note.html'), {
    logoDataUri: getLogoDataUri(),
    fromCompany: escapeHtml(tenant.company_name || 'Clear Earth Recycling L.L.C.'),
    fromAddress: escapeHtml([tenant.address, tenant.city].filter(Boolean).join(', ') || ''),
    noteNumber: e(nd.noteNumber),
    pickupDate: (nd.pickupDate || note.pickup_date) ? formatDate(nd.pickupDate || note.pickup_date) : '-',
    vehicleNo: e(nd.vehicleNo),
    referenceNo: e(nd.referenceNo),
    pickupType: nd.pickupType ? (nd.pickupType === 'individual' ? 'Individual' : 'Corporate') : '-',
    serviceType: e(nd.serviceType),
    serviceOffered: e(nd.serviceOffered),
    customerName: e(nd.customerName || note.client),
    customerAddress: e(nd.customerAddress),
    contactPerson: e(nd.contactPerson),
    contactNo: e(nd.contactNo),
    email: e(nd.email),
    itemRows,
    totalWeight: totalWeight ? formatNum(totalWeight) : '',
    specialRequest: escapeHtml(nd.specialRequest || ''),
    freeNote: escapeHtml(nd.freeNote || ''),
    driver: e(note.driver),
    helpers: escapeHtml((note.helpers || []).join(', ') || '-'),
    quantity: escapeHtml(note.quantity || '-'),
    uom: escapeHtml(note.uom || ''),
    condition: e(note.condition),
    grn: e(note.grn_number),
    facility: e(note.storage_facility),
    photos,
  });
  return htmlToPdf(html);
}

/** Gatepass for an outbound entry (sale -> client, disposed / free service -> vendor). */
async function generateGatepassPdf(outboundId, tenantId) {
  const outboundService = require('./outbound.service');
  const ob = await outboundService.getById(tenantId, outboundId);
  const tenant = await db.Tenant.findByPk(tenantId);
  if (!ob || !tenant || !ob.gatepass_number) return null;
  const isSale = ob.outbound_type === 'sale';
  let party = isSale ? ob.company : ob.supplier;
  if (party?.id) {
    party = (isSale ? await db.Company.findByPk(party.id) : await db.Supplier.findByPk(party.id)) || party;
  }
  const rows = (ob.items || []).map((it, i) => {
    const tags = (it.pdf_tags || it.batch_tags || []).map((name) => `<span class="tag">${escapeHtml(name)}</span>`).join('') || '-';
    // 25.00 reads as "25 Piece"; real decimals are kept.
    const quantity = `${Number(it.quantity).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${it.unit_of_measure || ''}`.trim();
    return `<tr><td>${i + 1}</td><td>${escapeHtml(it.item_name)}</td><td>${escapeHtml(it.batch?.grn?.grn_number || '-')}</td><td>${tags}</td><td class="r">${escapeHtml(quantity)}</td></tr>`;
  }).join('');
  const html = renderTemplate(path.join(__dirname, '../templates/gatepass.html'), {
    logoDataUri: getLogoDataUri(),
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromAddress: tenant.address || '-',
    fromCity: [tenant.city, tenant.country].filter(Boolean).join(', ') || '-',
    fromPhone: tenant.phone || '-',
    typeLabel: ob.outbound_type === 'sale' ? 'Sale' : ob.outbound_type === 'disposed' ? 'Disposed' : 'Free service',
    gatepassNumber: ob.gatepass_number,
    gatepassDate: formatDate(ob.gatepass_date),
    outboundNumber: ob.outbound_number,
    partyTitle: isSale ? 'Client' : 'Vendor',
    partyName: escapeHtml(party?.company_name || '-'),
    partyAddress: escapeHtml([party?.address, party?.city, party?.country].filter(Boolean).join(', ') || '-'),
    partyPhone: escapeHtml(party?.phone || ''),
    vehicleNo: escapeHtml(ob.vehicle_no || '-'),
    personInCharge: escapeHtml(ob.person_in_charge || '-'),
    itemRows: rows,
    description: escapeHtml(ob.description || '-'),
  });
  return htmlToPdf(html);
}

async function generateProformaInvoicePdf(proformaInvoiceId, tenantId) {
  const invoice = await db.ProformaInvoice.findOne({
    where: { id: proformaInvoiceId, tenant_id: tenantId },
    include: [
      {
        model: db.Deal,
        as: 'deal',
        include: [
          { model: db.Company, as: 'company' },
          { model: db.Contact, as: 'contact', required: false },
          {
            model: db.TermsAndConditions,
            as: 'termsList',
            through: { attributes: ['sort_order'] },
            attributes: ['id', 'title', 'content'],
            required: false,
          },
        ],
      },
      {
        model: db.ProformaInvoiceItem,
        as: 'items',
        separate: true,
        order: [['sort_order', 'ASC'], ['id', 'ASC']],
        include: [{ model: db.ProductService, as: 'productService' }],
      },
      { model: db.User, as: 'createdByUser', required: false },
    ],
  });
  if (!invoice) return null;

  const tenant = await db.Tenant.findByPk(tenantId);
  if (!tenant) return null;
  const uomMap = await loadUomMap();

  const company = invoice.deal?.company;
  const items = invoice.items || [];
  const isFoc = invoice.deal?.deal_type === 'free_of_charge';
  const isRcm = !isFoc && (invoice.deal?.is_rcm_applicable || false);
  const vatPct = isFoc ? 0 : (isRcm ? 0 : (parseFloat(invoice.vat_percentage) || 5) / 100);
  const currency = invoice.currency || 'AED';
  const dealType = formatDealType(invoice.deal?.deal_type);

  let itemsHtml = '';
  let subtotal = 0;
  let totalVat = 0;

  items.forEach((item) => {
    const qty = parseFloat(item.quantity) || 0;
    const unitPrice = isFoc ? 0 : (parseFloat(item.unit_price) || 0);
    const amount = qty * unitPrice;
    const tax = isVatApplicable(item) ? amount * vatPct : 0;
    const total = amount + tax;
    subtotal += amount;
    totalVat += tax;
    const unit = formatUom(uomMap, item.unit_of_measure || item.productService?.unit_of_measure);
    const qtyDisplay = unit ? `${formatNum(qty)} (${escapeHtml(unit)})` : formatNum(qty);
    const vatDisplay = formatNum(tax);
    itemsHtml += `<tr>
      <td>${formatItemWithDescription(item.productService?.name, item.description)}</td>
      <td class="text-right">${formatNum(unitPrice)}</td>
      <td class="text-right">${qtyDisplay}</td>
      <td class="text-right">${formatNum(amount)}</td>
      <td class="text-right">${vatDisplay}</td>
      <td class="text-right">${formatNum(total)}</td>
    </tr>`;
  });

  const others = 0;
  const grandTotal = subtotal + totalVat + others;
  const vatLabel = isRcm ? 'Value-Added Tax' : `Value-Added Tax (${formatNum(vatPct * 100)}%)`;
  const documentTitle = 'PROFORMA INVOICE';
  const metaLinesHtml = buildMetaLinesHtml([
    ['Invoice Number', invoice.proforma_number],
    ['Invoice Date', formatDate(invoice.invoice_date)],
  ]);
  const fromAddr = [tenant.address, tenant.city].filter(Boolean).join(', ') || '-';
  const toAddr = company ? [company.address, company.city].filter(Boolean).join(', ') || '-' : '-';

  const termsSectionHtml = buildTermsSectionHtml(invoice.deal?.termsList || [], { hideQuoteValidity: true });

  const html = renderTemplate(path.join(__dirname, '../templates/proforma-invoice.html'), {
    logoDataUri: getLogoDataUri(),
    stampDataUri: getStampDataUri(),
    signatureImgHtml: buildSignatureImgHtml(invoice.createdByUser, tenant),
    documentTitle,
    metaLinesHtml,
    fromContactName: personFullName(invoice.createdByUser) || '-',
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromEmail: tenant.email || '-',
    fromPhone: tenant.phone || '-',
    fromAddress: fromAddr,
    fromVat: trnDigits(getVat(tenant)),
    toContactName: personFullName(invoice.deal?.contact) || '-',
    toCompany: company?.company_name || '-',
    toEmail: company?.email || '-',
    toPhone: company?.phone || '-',
    toAddress: toAddr,
    toVat: trnDigits(company?.vat_number),
    itemsHtml,
    currency,
    subtotal: formatNum(subtotal),
    totalVat: formatNum(totalVat),
    vatAmountDisplay: `${currency} ${formatNum(totalVat)}`,
    grandTotal: formatNum(grandTotal),
    amountInWords: escapeHtml(amountInWords(grandTotal, currency)),
    bankAccountTitle: PFI_BANK_DETAILS.accountTitle,
    bankIban: PFI_BANK_DETAILS.iban,
    bankAccountNumber: PFI_BANK_DETAILS.accountNumber,
    bankSwift: PFI_BANK_DETAILS.swift,
    bankName: PFI_BANK_DETAILS.bankName,
    bankBranch: PFI_BANK_DETAILS.branch,
    vatLabel,
    dealType,
    termsSectionHtml,
    rcmNoteHtml: buildRcmNoteHtml(isRcm),
  });

  return htmlToPdf(html);
}

async function generateReceivableReceiptPdf(paymentTransactionId, tenantId) {
  const payment = await db.PaymentTransaction.findOne({
    where: { id: paymentTransactionId, tenant_id: tenantId, source_type: 'receivable' },
  });
  if (!payment) return null;

  const invoice = await db.TaxInvoice.findOne({
    where: { id: payment.source_id, tenant_id: tenantId },
    include: [
      {
        model: db.ProformaInvoice,
        as: 'proformaInvoice',
        include: [
          { model: db.Deal, as: 'deal', include: [{ model: db.Company, as: 'company' }] },
        ],
      },
    ],
  });
  if (!invoice) return null;

  const tenant = await db.Tenant.findByPk(tenantId);
  if (!tenant) return null;

  const company = invoice.proformaInvoice?.deal?.company;
  const currency = invoice.currency || 'AED';
  const amount = parseFloat(payment.amount) || 0;

  const fromAddr = tenant.address || '-';
  const fromCity = [tenant.city, tenant.country].filter(Boolean).join(', ') || '-';
  const receivedFromAddr = company?.address || '-';
  const receivedFromCity = [company?.city, company?.country].filter(Boolean).join(', ') || '-';

  const html = renderTemplate(path.join(__dirname, '../templates/ar-receipt.html'), {
    logoDataUri: getLogoDataUri(),
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromAddress: fromAddr,
    fromCity,
    fromVat: getVat(tenant),
    fromEmail: tenant.email || '-',
    receiptNumber: payment.receipt_number || String(payment.id).padStart(7, '0'),
    receiptDate: formatDate(payment.paid_at),
    refNo: invoice.tax_invoice_number,
    amountDisplay: formatMoneyWithSymbol(currency, amount),
    amountInWords: amountInWords(amount, currency),
    receivedFromName: payment.received_from || company?.company_name || '-',
    receivedFromAddress: receivedFromAddr,
    receivedFromCity,
    invoiceNumber: invoice.tax_invoice_number,
    invoiceDate: formatDate(invoice.invoice_date),
    invoiceAmountDisplay: formatMoneyWithSymbol(currency, parseFloat(invoice.total) || 0),
  });

  return htmlToPdf(html);
}

async function generateStatementOfAccountPdf(tenantId, companyId, options = {}) {
  const receivablesService = require('./receivables.service');
  const statement = await receivablesService.getStatementOfAccount(tenantId, companyId, options);
  if (!statement) return null;

  const tenant = await db.Tenant.findByPk(tenantId);
  if (!tenant) return null;

  const { company, currency, openingBalance, transactions, balanceDue, aging, dateFrom, dateTo } = statement;

  let rowsHtml = '';
  // Always print the opening balance row — even at exactly zero — so the running balance
  // column always starts from a stated figure instead of implicitly assuming zero.
  rowsHtml += `<tr class="opening-row"><td>${formatDate(dateFrom)}</td><td colspan="4">***Opening Balance***</td><td class="text-right">${formatNum(openingBalance)}</td></tr>`;
  transactions.forEach((t) => {
    const details = String(t.details || '').replace(/</g, '&lt;').replace(/\n/g, '<br>')
      + (t.dueDate ? ` - due on ${formatDate(t.dueDate)}` : '');
    rowsHtml += `<tr>
      <td>${formatDate(t.date)}</td>
      <td>${t.docType}</td>
      <td>${details}</td>
      <td class="text-right">${t.amount ? formatNum(t.amount) : ''}</td>
      <td class="text-right">${t.receipts ? formatNum(t.receipts) : ''}</td>
      <td class="text-right">${formatNum(t.balance)}</td>
    </tr>`;
  });

  const fromAddr = tenant.address || '-';
  const fromCity = [tenant.city, tenant.country].filter(Boolean).join(', ') || '-';
  const toAddr = company.address || '-';
  const toCity = [company.city, company.country].filter(Boolean).join(', ') || '-';

  const html = renderTemplate(path.join(__dirname, '../templates/statement-of-account.html'), {
    logoDataUri: getLogoDataUri(),
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromAddress: fromAddr,
    fromCity,
    fromVat: getVat(tenant),
    fromEmail: tenant.email || '-',
    toCompany: company.company_name || '-',
    toAddress: toAddr,
    toCity,
    toVat: company.vat_number || '-',
    dateFrom: formatDate(dateFrom),
    dateTo: formatDate(dateTo),
    transactionRowsHtml: rowsHtml,
    balanceDueDisplay: formatMoneyWithSymbol(currency, balanceDue),
    agingCurrent: formatNum(aging.current),
    aging1_30: formatNum(aging.bucket_1_30),
    aging31_60: formatNum(aging.bucket_31_60),
    aging61_90: formatNum(aging.bucket_61_90),
    // Invoices with no due date have nowhere else to go on this five-column layout — fold them
    // into "Over 90" rather than silently dropping them from the printed total.
    agingOver90: formatNum(aging.bucket_over_90 + aging.bucket_no_due_date),
    agingTotal: formatNum(aging.current + aging.bucket_1_30 + aging.bucket_31_60 + aging.bucket_61_90 + aging.bucket_over_90 + aging.bucket_no_due_date),
  });

  return htmlToPdf(html);
}

async function generateGrnPdf(grnId, tenantId) {
  const grnService = require('./grn.service');
  const grn = await grnService.getById(tenantId, grnId);
  if (!grn) return null;

  const tenant = await db.Tenant.findByPk(tenantId);
  if (!tenant) return null;
  const uomMap = await loadUomMap();

  const fromAddr = tenant.address || '-';
  const fromCity = [tenant.city, tenant.country].filter(Boolean).join(', ') || '-';

  const deal = grn.deal;
  const dealLine = deal
    ? `${deal.deal_number || ''}${deal.title ? ` — ${deal.title}` : ''}`.trim() || '-'
    : '-';
  const workOrderLine = grn.workOrder?.title || (grn.work_order_id ? `Work Order #${grn.work_order_id}` : '-');
  const clientLine = deal?.company?.company_name
    || deal?.lead?.company?.company_name
    || personFullName(deal?.contact || deal?.lead?.contact)
    || '-';
  const createdByLine = personFullName(grn.createdByUser) || '-';
  const approvedByLine = grn.status === 'approved'
    ? `${personFullName(grn.approvedByUser) || '-'}${grn.approved_at ? ` (${formatDate(grn.approved_at)})` : ''}`
    : '-';

  const metaLinesHtml = buildMetaLinesHtml([
    ['GRN No.', grn.grn_number],
    ['Date', formatDate(grn.created_at || grn.createdAt)],
    ['Status', String(grn.status || '').replace(/_/g, ' ')],
  ]);

  const notesSectionHtml = grn.notes?.trim()
    ? `<div class="notes-box"><strong>General notes:</strong><br>${escapeHtml(grn.notes).replace(/\n/g, '<br>')}</div>`
    : '';

  const itemsList = grn.items || [];
  const totalQuantity = itemsList.reduce((s, it) => s + (parseFloat(it.quantity) || 0), 0);
  const totalUnits = itemsList.reduce((s, it) => s + (it.units != null ? parseInt(it.units, 10) || 0 : 0), 0);
  const statusClass = ['new', 'submitted', 'approved'].includes(grn.status) ? grn.status : 'new';

  let itemRowsHtml = '';
  itemsList.forEach((it, idx) => {
    const materialName = it.materialType?.display_name || it.materialType?.value || '-';
    itemRowsHtml += `<tr>
      <td class="text-center">${idx + 1}</td>
      <td class="item-name">${escapeHtml(it.item_name || '-')}</td>
      <td>${escapeHtml(materialName)}</td>
      <td>${escapeHtml(it.make || '-')}</td>
      <td>${escapeHtml(it.model || '-')}</td>
      <td>${escapeHtml(it.serial_number || '-')}</td>
      <td class="text-right">${formatCompactNum(it.quantity)}</td>
      <td>${escapeHtml(formatUom(uomMap, it.unit_of_measure) || '-')}</td>
      <td class="text-right">${it.units != null && it.units !== '' ? escapeHtml(it.units) : '<span class="muted">-</span>'}</td>
      <td>${escapeHtml(it.notes || '-')}</td>
    </tr>`;
  });
  if (!itemRowsHtml) {
    itemRowsHtml = '<tr><td colspan="10" class="text-center muted">No items</td></tr>';
  }

  const html = renderTemplate(path.join(__dirname, '../templates/grn.html'), {
    logoDataUri: getLogoDataUri(),
    metaLinesHtml,
    statusClass,
    statusLabel: String(grn.status || 'new').replace(/_/g, ' '),
    itemCount: itemsList.length,
    totalQuantity: formatCompactNum(totalQuantity),
    totalUnits: totalUnits > 0 ? totalUnits : '-',
    fromCompany: tenant.company_name || 'Clear Earth Recycling LLC',
    fromAddress: fromAddr,
    fromCity,
    fromVat: getVat(tenant),
    dealLine: escapeHtml(dealLine),
    workOrderLine: escapeHtml(workOrderLine),
    clientLine: escapeHtml(clientLine),
    createdByLine: escapeHtml(createdByLine),
    approvedByLine: escapeHtml(approvedByLine),
    notesSectionHtml,
    itemRowsHtml,
    generatedAt: formatDate(new Date()),
  });

  return htmlToPdf(html);
}

/**
 * Payslip PDF (HRM) — simple employee/period/breakdown document reusing the same
 * company-header rendering approach (logo data URI, htmlToPdf) as the other document
 * types in this file. Additive only — does not touch any existing function above.
 */
async function generatePayslipPdf(payslipId, tenantId) {
  const payslip = await db.Payslip.findOne({
    where: { id: payslipId, tenant_id: tenantId },
    include: [
      { model: db.Employee, as: 'employee' },
      { model: db.PayrollRun, as: 'payrollRun' },
    ],
  });
  if (!payslip) throw Object.assign(new Error('Payslip not found. It may have been deleted.'), { statusCode: 404 });

  const tenant = await db.Tenant.findByPk(tenantId);
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const periodLabel = `${monthNames[(payslip.payrollRun.period_month || 1) - 1]} ${payslip.payrollRun.period_year}`;

  let logoHtml = '';
  try {
    logoHtml = `<img src="${getLogoDataUri()}" style="height:48px;" />`;
  } catch (e) {
    logoHtml = '';
  }

  const html = `
  <html>
  <head>
    <meta charset="utf-8" />
    <style>
      body { font-family: Arial, sans-serif; font-size: 12px; color: #222; margin: 0; padding: 0; }
      .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #1a7a4c; padding-bottom: 12px; margin-bottom: 16px; }
      .title { font-size: 18px; font-weight: bold; color: #1a7a4c; }
      table { width: 100%; border-collapse: collapse; margin-top: 8px; }
      td, th { padding: 6px 8px; border: 1px solid #ddd; font-size: 12px; }
      th { background: #f2f6f4; text-align: left; }
      .totals-row td { font-weight: bold; background: #f8faf9; }
      .meta { margin-bottom: 16px; }
      .meta div { margin-bottom: 4px; }
    </style>
  </head>
  <body>
    <div class="header">
      <div>${logoHtml}</div>
      <div class="title">Payslip — ${escapeHtml(periodLabel)}</div>
    </div>
    <div class="meta">
      <div><strong>Employee:</strong> ${escapeHtml(payslip.employee.first_name)} ${escapeHtml(payslip.employee.last_name)} (${escapeHtml(payslip.employee.employee_code)})</div>
      <div><strong>Pay Period:</strong> ${escapeHtml(periodLabel)} (${formatDate(payslip.payrollRun.period_start)} – ${formatDate(payslip.payrollRun.period_end)})</div>
      <div><strong>Payment Status:</strong> ${escapeHtml(payslip.payment_status)}</div>
    </div>
    <table>
      <tr><th>Earnings</th><th style="text-align:right;">Amount (${baseCurrency()})</th></tr>
      <tr><td>Basic Salary</td><td style="text-align:right;">${formatNum(payslip.basic_salary)}</td></tr>
      <tr><td>Housing Allowance</td><td style="text-align:right;">${formatNum(payslip.housing_allowance)}</td></tr>
      <tr><td>Transport Allowance</td><td style="text-align:right;">${formatNum(payslip.transport_allowance)}</td></tr>
      <tr><td>Other Allowance</td><td style="text-align:right;">${formatNum(payslip.other_allowance)}</td></tr>
      <tr><td>Commission</td><td style="text-align:right;">${formatNum(payslip.commission_amount)}</td></tr>
      <tr class="totals-row"><td>Gross Salary</td><td style="text-align:right;">${formatNum(payslip.gross_salary)}</td></tr>
    </table>
    <table>
      <tr><th>Deductions</th><th style="text-align:right;">Amount (${baseCurrency()})</th></tr>
      <tr><td>Absent Days</td><td style="text-align:right;">${payslip.absent_days}</td></tr>
      <tr><td>Unpaid Leave Days</td><td style="text-align:right;">${payslip.unpaid_leave_days}</td></tr>
      <tr><td>Proration Deduction</td><td style="text-align:right;">${formatNum(payslip.proration_deduction)}</td></tr>
      <tr><td>Other Deductions</td><td style="text-align:right;">${formatNum(payslip.other_deductions)}</td></tr>
      <tr class="totals-row"><td>Total Deductions</td><td style="text-align:right;">${formatNum(payslip.total_deductions)}</td></tr>
    </table>
    <table>
      <tr class="totals-row"><td>Net Salary</td><td style="text-align:right;">${baseCurrency()} ${formatNum(payslip.net_salary)}</td></tr>
    </table>
    <p style="margin-top:24px;font-size:10px;color:#888;">Generated on ${formatDate(new Date())}</p>
  </body>
  </html>`;

  return htmlToPdf(html);
}

module.exports = {
  generateQuotationPdf,
  generatePurchaseOrderPdf,
  generateProformaInvoicePdf,
  generateTaxInvoicePdf,
  generateCreditNotePdf,
  generateGatepassPdf,
  generatePickupNotePdf,
  generateReceivableReceiptPdf,
  generateStatementOfAccountPdf,
  generateGrnPdf,
  generatePayslipPdf,
};
