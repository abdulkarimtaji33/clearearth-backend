/**
 * Labels carry a QR code that opens the page of the batch / asset when scanned with a phone camera.
 * The site address comes from the page that asked for the label (?base=<origin>); without it FRONTEND_URL is used.
 */
function appOrigin(req) {
  const base = req.query && req.query.base;
  if (base) {
    try {
      const u = new URL(String(base));
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    } catch (e) { /* fall through */ }
  }
  const env = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  if (env) return env;
  return `${req.protocol}://${req.get('host')}`;
}

/** Full address of a page inside the web app, e.g. appLink(req, '/erp/assets/12'). */
const appLink = (req, pagePath) => `${appOrigin(req)}${pagePath}`;

module.exports = { appLink };
