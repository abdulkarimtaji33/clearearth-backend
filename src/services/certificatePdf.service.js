/**
 * Certificate PDF generation service — new additive file, kept separate from
 * pdf.service.js (per this project's established low-risk-change pattern),
 * but following the exact same Puppeteer/HTML-render approach.
 */
const path = require('path');
const fs = require('fs');
const db = require('../models');
const config = require('../config');

let puppeteer;
try {
  puppeteer = require('puppeteer');
} catch (e) {
  puppeteer = null;
}

let cachedLogoDataUri = null;
function getLogoDataUri() {
  if (cachedLogoDataUri) return cachedLogoDataUri;
  const logoPath = path.join(__dirname, '../templates/logo.png');
  const buf = fs.readFileSync(logoPath);
  cachedLogoDataUri = `data:image/png;base64,${buf.toString('base64')}`;
  return cachedLogoDataUri;
}

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

/** Inline an uploaded attachment (stored under UPLOAD_PATH) as a base64 data URI for Puppeteer rendering. */
function fileToDataUri(relativeOrUrlPath) {
  if (!relativeOrUrlPath) return '';
  try {
    const cleaned = String(relativeOrUrlPath).replace(/^\/?uploads\//, '');
    const uploadRoot = config.upload.path;
    const absolute = path.resolve(uploadRoot, cleaned);
    if (!absolute.startsWith(path.resolve(uploadRoot))) return '';
    const mime = IMAGE_MIME_BY_EXT[path.extname(absolute).toLowerCase()] || 'image/jpeg';
    if (!fs.existsSync(absolute)) return '';
    return `data:${mime};base64,${fs.readFileSync(absolute).toString('base64')}`;
  } catch (e) {
    return '';
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatDate(d) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/** Renders a single date, or a "from – to" range when the two dates differ. */
function formatDateRange(from, to) {
  const fromStr = formatDate(from);
  const toStr = formatDate(to);
  if (toStr && toStr !== fromStr) return `${fromStr} - ${toStr}`;
  return fromStr;
}

function formatMonthYear(d) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`;
}

function capitalize(v) {
  const t = String(v || '').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

function formatNum(n) {
  const num = parseFloat(n);
  if (Number.isNaN(num)) return '0';
  return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/**
 * Fonts and artwork of the certificates live under src/templates (cert-fonts, cert-art). The pages ask for them at
 * https://assets.local/..., and htmlToPdf answers those requests straight from disk, so nothing is base64-inlined.
 */
const TEMPLATE_DIR = path.join(__dirname, '../templates');
const ASSET_BASE = 'https://assets.local/';
const ASSET_MIME = { '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };

const FONT_FACES = [
  ['Abril Fatface', 'AbrilFatface-Regular.ttf', '400', 'normal'],
  ['Assistant', 'Assistant-VF.ttf', '200 800', 'normal'],
  ['Antonio', 'Antonio-VF.ttf', '100 700', 'normal'],
  ['Roboto', 'Roboto-VF.ttf', '100 900', 'normal'],
  ['Alegreya Sans SC', 'AlegreyaSansSC-Regular.ttf', '400', 'normal'],
  ['Alegreya Sans SC', 'AlegreyaSansSC-Medium.ttf', '500', 'normal'],
  ['Lato', 'Lato-Regular.ttf', '400', 'normal'],
  ['Lato', 'Lato-Bold.ttf', '700', 'normal'],
  ['Lato', 'Lato-BoldItalic.ttf', '700', 'italic'],
  ['League Spartan', 'LeagueSpartan-VF.ttf', '100 900', 'normal'],
  ['Amaranth', 'Amaranth-Regular.ttf', '400', 'normal'],
  ['Anton', 'Anton-Regular.ttf', '400', 'normal'],
  ['Carlito', 'Carlito-Regular.ttf', '400', 'normal'],
  ['Carlito', 'Carlito-Bold.ttf', '700', 'normal'],
];
const FONT_CSS = FONT_FACES.map(([family, file, weight, style]) => `@font-face { font-family: '${family}'; src: url('${ASSET_BASE}cert-fonts/${file}') format('truetype'); font-weight: ${weight}; font-style: ${style}; }`).join('\n');

/**
 * Text that carries data-fit is resized to its box: "exact" scales it to data-w points (used for fixed wording so it
 * lines up with the artwork), "max" only shrinks it when it is wider than data-w (company names, addresses, quantities).
 */
const FIT_SCRIPT = `<script>
(function () {
  function run() {
    var PX = 96 / 72;
    document.querySelectorAll('[data-fit]').forEach(function (el) {
      var target = parseFloat(el.getAttribute('data-w')) * PX;
      var min = parseFloat(el.getAttribute('data-min') || '6') * PX;
      var holder = el.parentElement;
      var size = parseFloat(getComputedStyle(holder).fontSize);
      var width = el.getBoundingClientRect().width;
      if (!width || !target) return;
      var mode = el.getAttribute('data-fit');
      if (mode === 'max' && width <= target) return;
      var next = Math.max(size * target / width, min);
      holder.style.fontSize = next + 'px';
      // Still too wide at the smallest size: wrap instead of cutting the text off.
      if (el.hasAttribute('data-wrap') && el.getBoundingClientRect().width > target * 1.02) {
        el.style.whiteSpace = 'normal'; el.style.display = 'inline-block'; el.style.width = target + 'px'; el.style.lineHeight = '8.8pt';
      }
    });
    document.body.setAttribute('data-ready', '1');
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(run); else run();
})();
</script>`;

function renderTemplate(templatePath, data) {
  let html = fs.readFileSync(templatePath, 'utf8');
  data = { fontCss: FONT_CSS, fitScript: FIT_SCRIPT, ...data };
  const keys = Object.keys(data).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const placeholder = `{{${key}}}`;
    const val = String(data[key] ?? '');
    html = html.split(placeholder).join(val);
  }
  html = html.replace(/\{\{[a-zA-Z0-9_]+\}\}/g, '');
  return html;
}

async function htmlToPdfOnce(html) {
  if (!puppeteer) {
    throw Object.assign(new Error('Puppeteer not installed'), { statusCode: 503, expose: true, message: 'PDF generation is not available on the server right now. Please contact support.' });
  }
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (!url.startsWith(ASSET_BASE)) return req.continue();
      try {
        const abs = path.resolve(TEMPLATE_DIR, decodeURIComponent(url.slice(ASSET_BASE.length)));
        if (!abs.startsWith(TEMPLATE_DIR) || !fs.existsSync(abs)) return req.abort();
        return req.respond({
          status: 200,
          contentType: ASSET_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: fs.readFileSync(abs),
        });
      } catch (e) {
        return req.abort();
      }
    });
    await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
    // Wait for the fonts and every image directly (network-idle waiting can hang on a busy server).
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await Promise.all([...document.images].map((img) => (img.complete ? null : new Promise((resolve) => { img.onload = resolve; img.onerror = resolve; }))));
    });
    if (html.includes('data-fit=')) await page.waitForSelector('body[data-ready="1"]', { timeout: 20000 }).catch(() => {});
    const pdfBuffer = await page.pdf({
      format: 'A4',
      preferCSSPageSize: true,
      printBackground: true,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
    });
    return Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
  } finally {
    await browser.close();
  }
}

/** A headless-browser start can fail now and then under load; one more try almost always works. */
async function htmlToPdf(html) {
  try {
    return await htmlToPdfOnce(html);
  } catch (e) {
    if (e && e.statusCode) throw e;
    return htmlToPdfOnce(html);
  }
}

/** The address typed on the request; older requests fall back to the address of the deal's company. */
function buildCompanyAddress(request) {
  const typed = String(request.company_address || '').trim();
  if (typed) return typed;
  const c = request.deal?.company;
  if (!c) return '';
  return [c.address, c.city, c.country].map((p) => String(p || '').trim()).filter(Boolean).join(', ');
}

/** The tenant's authorised signature as an <img> placed over the signature line; empty when none is uploaded. */
function buildSignatureHtml(tenant, style) {
  const rel = tenant?.signature;
  if (!rel) return '';
  const uri = fileToDataUri(rel);
  return uri ? `<img src="${uri}" alt="" style="position:absolute; object-fit:contain; mix-blend-mode:multiply; ${style}">` : '';
}

async function loadCertificateWithContext(tenantId, certificateId) {
  const certificate = await db.Certificate.findOne({
    where: { id: certificateId, tenant_id: tenantId },
    include: [
      {
        model: db.CertificateRequest,
        as: 'request',
        include: [
          { model: db.MaterialType, as: 'materialType', required: false },
          { model: db.Deal, as: 'deal', required: false, attributes: ['id'], include: [{ model: db.Company, as: 'company', required: false, attributes: ['id', 'address', 'city', 'country'] }] },
          { model: db.CertificateRequestAttachment, as: 'attachments', separate: true },
        ],
      },
      { model: db.CertificateItem, as: 'items', separate: true, order: [['sl_no', 'ASC'], ['id', 'ASC']] },
    ],
  });
  if (!certificate) throw Object.assign(new Error('Certificate not found. It may have been deleted.'), { statusCode: 404 });
  const tenant = await db.Tenant.findByPk(tenantId);
  return { certificate, request: certificate.request, tenant };
}

function buildItemRowsHtml(items, { qtyUnit = null, itemized = false } = {}) {
  if (!items || !items.length) {
    return '<tr><td colspan="6" style="text-align:center;color:#999;">No items recorded</td></tr>';
  }
  return items
    .map((it, idx) => {
      if (itemized) {
        return `<tr>
          <td>${it.sl_no || idx + 1}</td>
          <td>${escapeHtml(it.description)}</td>
          <td>${escapeHtml(it.manufacturer || '-')}</td>
          <td>${escapeHtml(it.model_no || '-')}</td>
          <td>${escapeHtml(it.serial_no || '-')}</td>
          <td>${formatNum(it.qty)}</td>
        </tr>`;
      }
      return `<tr>
        <td>${it.sl_no || idx + 1}</td>
        <td>${escapeHtml(it.description)}</td>
        <td>${formatNum(it.qty)}${qtyUnit ? ` ${qtyUnit}` : ''}</td>
      </tr>`;
    })
    .join('');
}


/**
 * Item rows for the destruction certificates. The rows sit at fixed positions on the artwork, so only so many fit:
 * they are tightened first, and when there are still too many the first rows stay on the certificate and every
 * item is listed on a second page (annexure).
 */
function buildCertRows(items, { startTop, lastTop, qtyUnit }) {
  const list = items && items.length ? items : [];
  const nominal = 15.7;
  const capNominal = Math.floor((lastTop - startTop) / nominal) + 1;
  const tight = 11.6;
  const capTight = Math.floor((lastTop - startTop) / tight) + 1;
  let pitch = nominal; let fontPt = 11; let shown = list;
  let annexHtml = '';
  if (list.length > capNominal && list.length <= capTight) { pitch = Math.min(nominal, (lastTop - startTop) / (list.length - 1 || 1)); fontPt = 9.5; }
  else if (list.length > capTight) { pitch = tight; fontPt = 9.5; shown = list.slice(0, capTight - 1); }
  const qtyText = (it) => `${formatNum(it.qty)} ${qtyUnit}`;
  let rowsHtml = shown.map((it, i) => {
    const top = (startTop + i * pitch).toFixed(1);
    return `<div class="row" style="top:${top}pt; font-size:${fontPt}pt"><span class="n" style="font-size:${fontPt}pt">${it.sl_no || i + 1}.</span><span class="d" style="font-size:${fontPt}pt"><i data-fit="max" data-w="262" data-min="6" style="font-style:normal">${escapeHtml(it.description)}</i></span><span class="q" style="font-size:${fontPt}pt"><i data-fit="max" data-w="110" data-min="6" style="font-style:normal">${escapeHtml(qtyText(it))}</i></span></div>`;
  }).join('');
  if (list.length > capTight) {
    const top = (startTop + shown.length * pitch).toFixed(1);
    rowsHtml += `<div class="row" style="top:${top}pt"><span class="d" style="font-size:9.5pt; font-style:italic;">Continued on the next page: all ${list.length} items are listed there</span></div>`;
    const body = list.map((it, i) => `<tr><td style="width:44pt">${it.sl_no || i + 1}.</td><td>${escapeHtml(it.description)}</td><td style="width:110pt">${escapeHtml(qtyText(it))}</td></tr>`).join('');
    annexHtml = `<div class="page"><div class="annex-bar"></div><div class="annex-title">DETAILED REPORT OF MATERIAL RECYCLED</div><table class="annex-table"><thead><tr><th>Sl No.</th><th>Description</th><th>Qty</th></tr></thead><tbody>${body}</tbody></table></div>`;
  }
  return { rowsHtml, annexHtml };
}

async function generateGreenCertificate(certificate, request, tenant) {
  // Short waste types sit on the first line like in the layout; long ones move to the second line, in front of "COLLECTED FROM".
  const waste = escapeHtml(String(request.material_waste_details || '').toUpperCase());
  const wasteSpan = waste ? `<span style="color:#095d40">${waste}</span>` : '';
  const short = waste.length <= 22;
  const html = renderTemplate(path.join(__dirname, '../templates/green-certificate.html'), {
    certNo: certificate.certificate_number,
    tonsValue: formatNum(request.total_weight_quantity),
    uomLabel: escapeHtml(String(request.uom || 'tons').toUpperCase()),
    wasteInline: short && wasteSpan ? ` ${wasteSpan}` : '',
    wasteBreak: !short && wasteSpan ? `${wasteSpan} ` : '',
    companyName: escapeHtml(request.company_name),
    companyAddress: escapeHtml(buildCompanyAddress(request)),
    signatureHtml: buildSignatureHtml(tenant, 'left:262pt; top:437pt; width:150pt; height:46pt;'),
    monthYear: formatMonthYear(request.collection_date),
    collectionDate: formatDateRange(request.collection_date, request.collection_date_to),
    certificationDate: formatDate(certificate.issued_date),
  });
  return htmlToPdf(html);
}

async function generateCertificateOfDestruction(certificate, request, tenant) {
  const unit = capitalize(request.uom || 'Tons');
  const items = certificate.items?.length
    ? certificate.items
    : [{ sl_no: 1, description: request.material_waste_details, qty: request.total_weight_quantity }];
  const { rowsHtml, annexHtml } = buildCertRows(items, { startTop: 470.4, lastTop: 548, qtyUnit: unit });
  const html = renderTemplate(path.join(__dirname, '../templates/certificate-of-destruction.html'), {
    certNo: certificate.certificate_number,
    companyName: escapeHtml(request.company_name),
    companyAddress: escapeHtml(buildCompanyAddress(request)),
    material: escapeHtml(request.material_waste_details || 'Material Destruction'),
    totalTons: formatNum(request.total_weight_quantity),
    uomLabel: escapeHtml(unit),
    collectionDate: formatDateRange(request.collection_date, request.collection_date_to),
    certificationDate: formatDate(certificate.issued_date),
    itemRowsHtml: rowsHtml,
    signatureHtml: buildSignatureHtml(tenant, 'left:372pt; top:626pt; width:140pt; height:34pt;'),
    annexHtml,
  });
  return htmlToPdf(html);
}

async function generateCertificateOfDataDestruction(certificate, request, tenant) {
  const items = certificate.items?.length
    ? certificate.items
    : [{ sl_no: 1, description: request.material_waste_details, qty: request.total_weight_quantity }];
  const totalUnits = items.reduce((sum, it) => sum + (parseFloat(it.qty) || 0), 0);
  const unit = capitalize(request.uom || 'Tons');
  const { rowsHtml, annexHtml } = buildCertRows(items, { startTop: 466.6, lastTop: 552, qtyUnit: 'Nos' });
  const html = renderTemplate(path.join(__dirname, '../templates/certificate-of-data-destruction.html'), {
    certNo: certificate.certificate_number,
    companyName: escapeHtml(request.company_name),
    companyAddress: escapeHtml(buildCompanyAddress(request)),
    material: escapeHtml(request.material_waste_details || 'Material Destruction'),
    totalTons: formatNum(request.total_weight_quantity),
    totalUnits: formatNum(totalUnits || request.total_weight_quantity),
    uomLabel: escapeHtml(unit),
    collectionDate: formatDateRange(request.collection_date, request.collection_date_to),
    certificationDate: formatDate(certificate.issued_date),
    itemRowsHtml: rowsHtml,
    signatureHtml: buildSignatureHtml(tenant, 'left:372pt; top:626pt; width:140pt; height:34pt;'),
    annexHtml,
  });
  return htmlToPdf(html);
}

async function generateCarbonFootprintReport(certificate, request, tenant) {
  const html = renderTemplate(path.join(__dirname, '../templates/carbon-footprint-report.html'), {
    companyName: escapeHtml(request.company_name),
    totalTons: formatNum(request.total_weight_quantity),
    uomLabel: escapeHtml(String(request.uom || 'tons').toUpperCase()),
    co2SavedNos: formatNum(certificate.co2_saved),
    litersSaved: formatNum(certificate.liters_saved),
    kgSaved: formatNum(certificate.kg_saved),
  });
  return htmlToPdf(html);
}

function formatLongDate(d) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

function formatDashDate(d) {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()}`;
}

/** Company letterhead of the Word-style reports: header artwork, optional ISO strip, footer contact strip. */
function letterheadHtml({ iso }) {
  const img = (file, style) => `<img class="lh" src="${ASSET_BASE}cert-art/${file}" style="${style}" alt="">`;
  return [
    img('letter-top-right.png', 'left:320.4pt; top:0; width:291.6pt;'),
    iso ? img('letter-logo.png', 'left:0.7pt; top:0; width:179pt;') : img('letter-logo.png', 'left:2pt; top:5.8pt; width:158pt;'),
    iso ? img('iso-strip.png', 'left:187pt; top:26pt; width:239pt;') : '',
    img('letter-bottom-left.png', 'left:0; top:697pt; width:268pt;'),
    img('letter-footer.png', 'left:163pt; top:717pt; width:470pt;'),
    '<div class="lh" style="left:447.6pt; top:745.2pt; font-size:9pt; color:#9a9a9a;">P.O Box 1111</div>',
  ].join('');
}

const letterPage = (inner, iso) => `<div class="page">${letterheadHtml({ iso })}${inner}</div>`;

/** Evidence photos that follow an itemised report: four per page. */
function buildEvidenceAppendixHtml(photos) {
  if (!photos.length) return '';
  const pages = [];
  for (let i = 0; i < photos.length; i += 4) {
    const cells = photos.slice(i, i + 4).map((p) => `<div class="ev-cell"><div class="ev-frame"><img src="${fileToDataUri(p.file_path)}" alt="Evidence"></div><div class="ev-cap">${escapeHtml((p.photo_stage || 'other').replace(/_/g, ' '))}</div></div>`).join('');
    pages.push(letterPage(`<div class="ev-title">SUPPORTING EVIDENCE</div><div class="ev-grid">${cells}</div>`, false));
  }
  return pages.join('');
}

function disposalItemRows(items) {
  const fit = (value, w) => `<span data-fit="max" data-w="${w}" data-min="7" data-wrap="1">${escapeHtml(value)}</span>`;
  return items.map((it, idx) => `<tr>
    <td class="c">${it.sl_no || idx + 1}</td>
    <td class="c up">${fit(it.description, 68)}</td>
    <td class="c up">${fit(it.manufacturer || 'N/A', 80)}</td>
    <td class="c up">${fit(it.model_no || 'N/A', 114)}</td>
    <td class="c">${fit(it.serial_no || 'N/A', 112)}</td>
    <td class="c">${formatNum(it.qty)}</td>
  </tr>`).join('');
}

const DISPOSAL_THEAD = '<thead><tr><th style="width:33pt">NO.</th><th style="width:76pt">ITEM</th><th style="width:88pt">MFR.</th><th style="width:122pt">MODEL NO.</th><th style="width:120pt">SERIAL NO.</th><th style="width:29pt">QTY</th></tr></thead>';

async function generateDisposalReportItemized(certificate, request, tenant) {
  const items = certificate.items?.length
    ? certificate.items
    : [{ sl_no: 1, description: request.material_waste_details, qty: request.total_weight_quantity, manufacturer: null, model_no: null, serial_no: null }];
  const totalWeightKg = parseFloat(request.total_weight_quantity) * 1000;
  const photos = (request.attachments || []).filter((a) => a.file_type === 'destruction_photo');
  const issued = formatDashDate(certificate.issued_date);
  const from = escapeHtml(request.company_name);
  const fromLines = [buildCompanyAddress(request), request.contact_person, [request.contact_no, request.contact_email].filter(Boolean).join(' | ')]
    .filter(Boolean).map((l) => `<div>${escapeHtml(l)}</div>`).join('');

  const signature = `<table class="sig"><tr>
    <td style="width:227pt"><b>Received by:</b><div style="height:15pt"></div><div>Name<b>: Clear Earth Recycling LLC</b></div><div>Date: <b>${issued}</b></div></td>
    <td><b>Disposed by:</b><div style="height:15pt"></div><div>Name: <b>${from}</b></div><div>Date: <b>${issued}</b></div></td>
  </tr></table><img class="stamp" src="${ASSET_BASE}cert-art/stamp.png" alt="">`;
  const signatureBlock = `<div style="position:relative">${signature}</div>`;

  // Pagination by estimated height: a row is one line unless its text is too long for its column even at the
  // smallest size, in which case it wraps (the fit script does the same on the page).
  const rowHeight = (it) => {
    const lines = ([[it.description, 68], [it.manufacturer || 'N/A', 80], [it.model_no || 'N/A', 114], [it.serial_no || 'N/A', 112]])
      .reduce((m, [v, w]) => Math.max(m, Math.ceil(String(v || '').length / (w / 3.7)) || 1), 1);
    return lines === 1 ? 15.6 : 3.4 + 8.8 * lines;
  };
  const budget = (first) => (first ? 343 : 520); // room for table rows on a page, in points
  const withSigBudget = (first) => (first ? 250 : 427); // when the sign-off must follow on the same page
  const plan = [];
  let cur = { first: true, rows: [], used: 0, sig: false };
  items.forEach((it) => {
    const h = rowHeight(it);
    if (cur.rows.length && cur.used + h > budget(cur.first)) { plan.push(cur); cur = { first: false, rows: [], used: 0, sig: false }; }
    cur.rows.push(it); cur.used += h;
  });
  plan.push(cur);
  const lastPg = plan[plan.length - 1];
  if (lastPg.used <= withSigBudget(lastPg.first)) lastPg.sig = true;
  else plan.push({ first: false, rows: [], used: 0, sig: true });

  const pages = plan.map((pg) => {
    let inner = '';
    if (pg.first) {
      inner += `<div class="ttl" style="top:99.8pt">DISPOSAL REPORT</div>
      <table class="tf" style="top:128pt"><tr>
        <td style="width:235.6pt"><div>To,</div><div><b>Clear Earth Recycling LLC</b></div><div>Ware House No: B-03, Dubai Industrial City,<br>Dubai, United Arab Emirates</div><div>Ph: +971-42-414171 | Email: <u style="color:#0563c1">sales@clearearth.ae</u></div></td>
        <td><div>From,</div><div><b>${from}</b></div>${fromLines}</td>
      </tr></table>
      <div class="para" style="top:217.5pt">Thank you for ensuring the safe disposal of E-Waste for certified recycling. All items listed below have been processed and recycled in full compliance with WEEE (Waste Electrical and Electronic Equipment) Directive Standards.</div>
      <div class="ttl" style="top:271pt">LIST OF THE DISPOSED MATERIALS</div>
      <table class="tw" style="top:296pt"><tr><td class="a">Total Weight</td><td class="b">${formatNum(totalWeightKg)} Kgs</td></tr></table>`;
    }
    const top = pg.first ? 326.5 : 150;
    const table = pg.rows.length ? `<table class="items">${DISPOSAL_THEAD}<tbody>${disposalItemRows(pg.rows)}</tbody></table>` : '';
    inner += `<div class="flow" style="top:${top}pt">${table}${pg.sig ? `<div style="height:${pg.rows.length ? 36 : 0}pt"></div>${signatureBlock}` : ''}</div>`;
    return letterPage(inner, false);
  }).join('');

  const html = renderTemplate(path.join(__dirname, '../templates/disposal-report-itemized.html'), {
    pagesHtml: pages + buildEvidenceAppendixHtml(photos),
  });
  return htmlToPdf(html);
}

function buildPhotoPagesHtml(photos) {
  const stageLabels = {
    arrival: 'MONITORING PHOTOS | ARRIVAL OF THE MATERIALS',
    destruction_in_progress: 'MONITORING PHOTOS | DESTRUCTION IN PROGRESS',
    other: 'MONITORING PHOTOS',
  };
  return photos.map((p) => {
    const label = stageLabels[p.photo_stage] || stageLabels.other;
    return letterPage(`<div class="dp-title">DESTRUCTION PICTURES<br>${escapeHtml(label)}</div><div class="photo-frame"><img src="${fileToDataUri(p.file_path)}" alt="Destruction photo"></div>`, true);
  }).join('');
}

async function generateDisposalReportPhotos(certificate, request, tenant) {
  const photos = (request.attachments || []).filter((a) => a.file_type === 'destruction_photo').sort((a, b) => {
    const order = { arrival: 0, destruction_in_progress: 1, other: 2 };
    return (order[a.photo_stage] ?? 2) - (order[b.photo_stage] ?? 2) || a.id - b.id;
  });

  const sourceLine = [
    request.wds_ref_no ? `${request.wds_ref_no}` : null,
    request.doc_ref ? `DOC Ref: ${request.doc_ref}` : null,
    request.req_no ? `Req No.: ${request.req_no}` : null,
    request.boe_no ? `BOE No.: ${request.boe_no}` : null,
    request.barcode ? `Barcode: ${request.barcode}` : null,
  ].filter(Boolean).join(', ').replace(/^([^,]*), DOC/, '$1 | DOC');

  const contact = [request.contact_person, request.contact_no ? `Ph: ${request.contact_no}` : null, request.contact_email ? `Em: <u style="color:#0563c1">${escapeHtml(request.contact_email)}</u>` : null]
    .filter(Boolean).map((v, i) => (i === 0 && request.contact_person ? escapeHtml(v) : v)).join(' | ');

  const row = (label, value) => `<tr><td class="l">${label}</td><td class="v">${value}</td></tr>`;
  const details = `<div class="dp-title" style="top:103pt">DESTRUCTION PICTURES<br>DETAIL OF THE MATERIALS</div>
    <table class="dp" style="top:169pt">
      ${row('Company Name', escapeHtml(request.company_name))}
      ${row('Waste Location', escapeHtml(buildCompanyAddress(request) || '-'))}
      ${row('Item Description', escapeHtml(request.material_waste_details))}
      ${row('Client Contact Details', contact || '-')}
      ${row('Source', escapeHtml(sourceLine || '-'))}
      ${row('Date of Collection', escapeHtml(formatLongDate(request.collection_date)))}
      ${row('Date of Destruction', escapeHtml(formatLongDate(certificate.issued_date)))}
      ${row('Total Quantity', `${formatNum(request.total_weight_quantity)} ${escapeHtml(request.uom || 'Tons')}`)}
    </table>`;

  const html = renderTemplate(path.join(__dirname, '../templates/disposal-report-photos.html'), {
    pagesHtml: letterPage(details, true) + buildPhotoPagesHtml(photos),
  });
  return htmlToPdf(html);
}

async function generateDestructionReportEvidence(certificate, request, tenant) {
  if (request.destruction_report_variant === 'bulk_material') {
    return generateDisposalReportPhotos(certificate, request, tenant);
  }
  return generateDisposalReportItemized(certificate, request, tenant);
}

const GENERATORS = {
  green_certificate: generateGreenCertificate,
  certificate_of_destruction: generateCertificateOfDestruction,
  certificate_of_data_destruction: generateCertificateOfDataDestruction,
  carbon_footprint: generateCarbonFootprintReport,
  destruction_report_evidence: generateDestructionReportEvidence,
};

async function generateCertificatePdf(tenantId, certificateId) {
  const { certificate, request, tenant } = await loadCertificateWithContext(tenantId, certificateId);
  const generator = GENERATORS[certificate.type];
  if (!generator) throw Object.assign(new Error(`PDF is not available for certificate type "${certificate.type}".`), { statusCode: 400 });
  return generator(certificate, request, tenant);
}

module.exports = {
  generateCertificatePdf,
  // Exported individually for targeted testing.
  generateGreenCertificate,
  generateCertificateOfDestruction,
  generateCertificateOfDataDestruction,
  generateCarbonFootprintReport,
  generateDisposalReportItemized,
  generateDisposalReportPhotos,
};
