const cron = require('node-cron');
const { query } = require('../config/db');
const { sendAnnouncementEmail, sendAliquotReminder } = require('../services/email.service');

async function getCondoEmailContext() {
  const { rows } = await query('SELECT name, admin_email FROM condo_config LIMIT 1');
  return rows[0] || {};
}

async function getAnnouncementRecipients(ann) {
  if (ann.audience === 'OWNERS') {
    if (ann.delivery_mode === 'SINGLE') {
      if (!ann.single_owner_id) return [];
      const { rows } = await query(
        `SELECT email, name, unit_number
         FROM condo_owners
         WHERE id = $1 AND is_active = TRUE AND NULLIF(TRIM(COALESCE(email, '')), '') IS NOT NULL`,
        [ann.single_owner_id]
      );
      return rows;
    }
    const { rows } = await query(
      `SELECT email, name, unit_number
       FROM condo_owners
       WHERE is_active = TRUE AND NULLIF(TRIM(COALESCE(email, '')), '') IS NOT NULL`
    );
    return rows;
  }

  if (ann.target_all) {
    const { rows } = await query(
      `SELECT email, first_name, last_name FROM employees
       WHERE status = 'ACTIVE' AND email IS NOT NULL`
    );
    return rows;
  }

  const { rows } = await query(
    `SELECT e.email, e.first_name, e.last_name
     FROM announcement_recipients ar
     JOIN employees e ON e.id = ar.employee_id
     WHERE ar.announcement_id = $1 AND e.email IS NOT NULL`,
    [ann.id]
  );
  return rows;
}

async function getAnnouncementAttachments(announcementId) {
  const { rows } = await query(
    `SELECT file_name AS filename, file_url AS path, mime_type AS "contentType"
     FROM announcement_attachments
     WHERE announcement_id = $1
     ORDER BY created_at ASC`,
    [announcementId]
  );
  return rows;
}

const startCronJobs = () => {
  // ── Job 1: Enviar anuncios programados ──────────────────────
  // Corre cada minuto — busca anuncios SCHEDULED cuya scheduled_at <= ahora
  cron.schedule('* * * * *', async () => {
    try {
      const { rows: pending } = await query(
        `SELECT * FROM announcements
         WHERE status = 'SCHEDULED' AND scheduled_at <= NOW()`
      );

      for (const ann of pending) {
        const recipients = await getAnnouncementRecipients(ann);

        if (ann.send_email && recipients.length) {
          const context = await getCondoEmailContext();
          const attachments = await getAnnouncementAttachments(ann.id);
          await sendAnnouncementEmail(ann, recipients, {
            mode: ann.delivery_mode,
            replyToEmail: context.admin_email,
            senderName: context.name || 'HABBITA',
            attachments,
          });
        }

        await query(
          `UPDATE announcements SET status = 'SENT', sent_at = NOW() WHERE id = $1`,
          [ann.id]
        );
        console.log(`[cron] Comunicado enviado: "${ann.title}" → ${recipients.length} destinatarios`);
      }
    } catch (err) {
      console.error('[cron] Error en job de anuncios:', err.message);
    }
  });

  // ── Job 2: Recordatorio de alícuotas (día 5 de cada mes) ───
  cron.schedule('0 8 5 * *', async () => {
    console.log('[cron] Enviando recordatorios de alícuotas pendientes...');
    try {
      const { rows } = await query(
        `SELECT ap.*, o.name AS owner_name, o.email AS owner_email, o.unit_number,
                cep.month, cep.year,
                cfg.name AS condo_name, cfg.admin_email AS condo_admin_email,
                cfg.module_label, cfg.unit_label, cfg.unit_label_short, cfg.unit_placeholder
         FROM aliquot_payments ap
         JOIN condo_owners o ON o.id = ap.owner_id
         JOIN condo_expense_periods cep ON cep.id = ap.period_id
         LEFT JOIN condo_config cfg ON TRUE
         WHERE ap.status IN ('PENDING', 'PARTIAL', 'OVERDUE')
           AND o.email IS NOT NULL`
      );

      for (const payment of rows) {
        await sendAliquotReminder(payment);
      }
      console.log(`[cron] Recordatorios enviados: ${rows.length}`);
    } catch (err) {
      console.error('[cron] Error en job de alícuotas:', err.message);
    }
  });

  // ── Job 3: Actualizar mora (cada lunes a las 7am) ──────────
  // Marca como OVERDUE los pagos vencidos del período anterior cerrado
  // y acumula mora a los propietarios si no han pagado
  cron.schedule('0 7 * * 1', async () => {
    console.log('[cron] Actualizando mora de propietarios...');
    try {
      // Obtener config de mora
      const cfgRes = await query('SELECT mora_rate, mora_enabled, mora_grace_days FROM condo_config LIMIT 1');
      const cfg    = cfgRes.rows[0];
      if (!cfg || !cfg.mora_enabled) return;

      const graceDays = parseInt(cfg.mora_grace_days ?? 5, 10);

      // Propietarios con saldo vencido cuyo período cerró hace más de mora_grace_days
      const { rows: overdue } = await query(
        `SELECT ap.owner_id, SUM(ap.aliquot_amount + ap.mora_at_billing - ap.paid_amount) AS pending
         FROM aliquot_payments ap
         JOIN condo_expense_periods cep ON cep.id = ap.period_id
         WHERE ap.status = 'OVERDUE' AND cep.status = 'CLOSED'
           AND NOW() > cep.closed_at + ($1 * INTERVAL '1 day')
         GROUP BY ap.owner_id`,
        [graceDays]
      );

      for (const row of overdue) {
        const moraIncrement = Math.round(parseFloat(row.pending) * parseFloat(cfg.mora_rate) * 100) / 100;
        if (moraIncrement > 0) {
          await query(
            `UPDATE condo_owners SET mora_amount = mora_amount + $1 WHERE id = $2`,
            [moraIncrement, row.owner_id]
          );
        }
      }
      console.log(`[cron] Mora actualizada para ${overdue.length} propietarios`);
    } catch (err) {
      console.error('[cron] Error en job de mora:', err.message);
    }
  });

  console.log('✓ Cron jobs activos (anuncios, alícuotas, mora)');
};

module.exports = { startCronJobs };
