/**
 * Daily fleet reminders. Once a day per company, anyone who can edit fleet records gets one notification listing the
 * papers, licences, services and leases that need attention. The same item is announced again only when it moves to the
 * next stage (60, 30 or 7 days left, then every week once expired); fleet_alert_log remembers what was already sent.
 */
const { db, Op, today } = require('./common');
const insights = require('./insights.service');
const notificationService = require('../notification.service');
const logger = require('../../utils/logger');

const REMIND_TYPES = new Set(['doc', 'licence', 'service', 'lease']);
const HOUR = 3600000;

const runForTenant = async (tenantId) => {
  const alerts = (await insights.collectAlerts(tenantId)).filter((a) => REMIND_TYPES.has(a.type) && a.key);
  const fresh = [];
  for (const a of alerts) {
    const [, created] = await db.FleetAlertLog.findOrCreate({ where: { tenant_id: tenantId, alert_key: a.key.slice(0, 120), sent_on: today() }, defaults: {} });
    // The log row is per day, so check whether this key was ever sent before today.
    const earlier = await db.FleetAlertLog.count({ where: { tenant_id: tenantId, alert_key: a.key.slice(0, 120), sent_on: { [Op.lt]: today() } } });
    if (created && !earlier) fresh.push(a);
  }
  if (!fresh.length) return 0;
  const recipients = await notificationService.getUserIdsWithPermission(tenantId, 'fleet.update');
  if (!recipients.length) return 0;
  const top = fresh.slice(0, 5).map((a) => `${a.title}: ${a.detail}`).join(' | ');
  await notificationService.createForUsers(tenantId, recipients, {
    type: 'fleet_reminder',
    title: `Fleet: ${fresh.length} item${fresh.length === 1 ? '' : 's'} need attention`,
    message: `${top}${fresh.length > 5 ? ` and ${fresh.length - 5} more` : ''}`,
    entityType: 'fleet',
    entityId: null,
  });
  return fresh.length;
};

const runDaily = async () => {
  try {
    const tenants = await db.Vehicle.findAll({ attributes: [[db.sequelize.fn('DISTINCT', db.sequelize.col('tenant_id')), 'tenant_id']], raw: true });
    for (const t of tenants) {
      try { await runForTenant(t.tenant_id); } catch (e) { logger.error(`Fleet reminders failed for company ${t.tenant_id}: ${e.message}`); }
    }
    // Keep the log small: reminders older than 120 days are never looked at again.
    await db.FleetAlertLog.destroy({ where: { sent_on: { [Op.lt]: new Date(Date.now() - 120 * 24 * HOUR).toISOString().slice(0, 10) } } });
  } catch (e) { logger.error(`Fleet reminders failed: ${e.message}`); }
};

let timer = null;
let lastRun = null;

/** Checks hourly and runs once a day after the app has been up for a minute. */
const start = () => {
  if (timer) return;
  const tick = () => {
    if (lastRun === today()) return;
    lastRun = today();
    runDaily();
  };
  setTimeout(tick, 60 * 1000).unref?.();
  timer = setInterval(tick, HOUR);
  timer.unref?.();
};

module.exports = { runDaily, runForTenant, start };
