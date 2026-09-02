const nodemailer = require('nodemailer');
const config     = require('../config/config');
const AppError   = require('../utils/AppError');

const transporter = nodemailer.createTransport({
  host: config.email.host,
  port: config.email.port,
  secure: config.email.port === 465,
  requireTLS: config.email.port === 587,
  auth: {
    user: config.email.user,
    pass: config.email.pass,
  },
});

const cleanAddressName = (name) => String(name || '')
  .replace(/["\r\n]/g, '')
  .trim();

const isValidEmailAddress = (email) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(String(email || '').trim());

const formatAddress = (name, email) => {
  const safeName = cleanAddressName(name) || 'Nubbik';
  return `"${safeName}" <${String(email || '').trim()}>`;
};

// Amazon SES exige una dirección completa del dominio verificado.
// El remitente sigue siendo no-reply@nubbik.com, pero las respuestas pueden ir al correo del condominio.
const fromAddress = (defaultName) => (
  formatAddress(config.email.ses.fromName || defaultName, config.email.ses.fromAddress)
);

const replyToAddress = (email, defaultName = 'Administración') => {
  if (!isValidEmailAddress(email)) return null;
  return formatAddress(defaultName, email);
};

const displayRecipientName = (recipient) => (
  recipient.name ||
  [recipient.first_name, recipient.last_name].filter(Boolean).join(' ') ||
  recipient.owner_name ||
  'Propietario'
);

const escapeHtml = (value) => String(value || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const isSafePublicUrl = (url) => /^https?:\/\//i.test(String(url || '').trim());

const MONTHS_ES = [
  '', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

const sendMail = async (message) => {
  if (!transporter) {
    throw new AppError('No hay transporte de Amazon SES configurado.', 500);
  }
  return transporter.sendMail(message);
};

// ── Comunicados ───────────────────────────────────────────────

const announcementTypeLabel = (type) => {
  if (type === 'URGENT') return 'URGENTE';
  if (type === 'REMINDER') return 'Recordatorio';
  return 'Información';
};

const announcementAttachmentsHtml = (attachments = []) => {
  const items = attachments
    .map((file) => {
      const url = file.url || file.href || file.path;
      if (!isSafePublicUrl(url)) return '';

      const filename = file.filename || file.fileName || 'Archivo adjunto';
      const contentType = String(file.contentType || file.mimeType || '').toLowerCase();
      const canRenderImage = /^image\/(png|jpe?g|gif|webp)$/i.test(contentType);

      if (canRenderImage) {
        return `
          <div style="margin:14px 0">
            <a href="${escapeHtml(url)}" style="color:#1e40af;text-decoration:none">${escapeHtml(filename)}</a>
            <div style="margin-top:8px">
              <img src="${escapeHtml(url)}" alt="${escapeHtml(filename)}" style="display:block;max-width:100%;height:auto;border:1px solid #e2e8f0;border-radius:8px">
            </div>
          </div>
        `;
      }

      return `
        <div style="margin:10px 0;padding:12px;border:1px solid #e2e8f0;border-radius:8px;background:#ffffff">
          <p style="margin:0 0 8px;color:#334155;font-weight:bold">${escapeHtml(filename)}</p>
          <a href="${escapeHtml(url)}" style="display:inline-block;color:#1e40af;text-decoration:none;font-weight:bold">Abrir archivo</a>
        </div>
      `;
    })
    .filter(Boolean)
    .join('');

  if (!items) return '';

  return `
    <div style="margin-top:18px">
      <h3 style="font-size:16px;color:#1e293b;margin:0 0 10px">Archivos relacionados</h3>
      ${items}
    </div>
  `;
};

const announcementHtml = (ann, greeting, context = {}) => {
  const condoName = context.condoName || context.senderName;
  const unitLabel = context.unitLabel || 'Propiedad';
  const unitNumber = context.unitNumber || context.property;
  const attachmentsHtml = announcementAttachmentsHtml(context.attachments);
  const metadataRows = [
    condoName ? `
      <tr>
        <td style="padding:6px 10px;color:#64748b;width:130px">Ciudadela</td>
        <td style="padding:6px 10px;font-weight:bold;color:#1e293b">${escapeHtml(condoName)}</td>
      </tr>
    ` : '',
    unitNumber ? `
      <tr>
        <td style="padding:6px 10px;color:#64748b;width:130px">${escapeHtml(unitLabel)}</td>
        <td style="padding:6px 10px;font-weight:bold;color:#1e293b">${escapeHtml(unitNumber)}</td>
      </tr>
    ` : '',
  ].filter(Boolean).join('');

  return `
    <div style="font-family:Arial,sans-serif;max-width:680px;margin:auto;color:#1e293b">
      <h2 style="color:#1e40af;margin-bottom:6px">${escapeHtml(ann.title)}</h2>
      <p style="margin-top:0;color:#64748b">${announcementTypeLabel(ann.type)}</p>
      ${metadataRows ? `
        <table style="width:100%;border-collapse:collapse;margin:12px 0 18px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px">
          ${metadataRows}
        </table>
      ` : ''}
      <p>${greeting}</p>
      <div style="background:#f8fafc;padding:18px;border-radius:8px;border:1px solid #e2e8f0;line-height:1.55">${ann.body}</div>
      ${attachmentsHtml}
      <hr style="margin-top:24px;border:none;border-top:1px solid #e2e8f0">
      <p style="font-size:12px;color:#64748b">Mensaje generado por la administración.</p>
    </div>
  `;
};

/**
 * Envía un comunicado a una lista de destinatarios.
 * @param {object} ann  — { title, body, type, delivery_mode }
 * @param {Array}  recipients — [{ email, first_name, last_name, name }]
 * @param {object} options — { mode, replyToEmail, senderName, condoName, unitLabel }
 */
const sendAnnouncementEmail = async (ann, recipients, options = {}) => {
  const badge = announcementTypeLabel(ann.type);
  const mode = options.mode || ann.delivery_mode || 'INDIVIDUAL';
  const replyTo = replyToAddress(options.replyToEmail, options.senderName || 'Administración');
  const validRecipients = recipients.filter(r => isValidEmailAddress(r.email));
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];
  if (!validRecipients.length) return;

  // Solo el modo BULK usa copia oculta. INDIVIDUAL y SINGLE se envían uno por
  // uno con el propietario como destinatario principal (`to`).
  if (mode === 'BULK') {
    try {
      await sendMail({
        from: fromAddress(options.senderName || 'HABBITA'),
        to: config.email.ses.fromAddress,
        bcc: validRecipients.map(r => r.email),
        ...(replyTo ? { replyTo } : {}),
        subject: `[${badge}] ${ann.title}`,
        html: announcementHtml(ann, 'Estimados propietarios,', {
          condoName: options.condoName,
          senderName: options.senderName,
          unitLabel: options.unitLabel,
          attachments,
        }),
      });
    } catch (err) {
      console.error('[email] Error al enviar comunicado masivo:', err.message);
    }
    return;
  }

  for (const r of validRecipients) {
    try {
      await sendMail({
        from: fromAddress(options.senderName || 'HABBITA'),
        to: r.email,
        ...(replyTo ? { replyTo } : {}),
        subject: `[${badge}] ${ann.title}`,
        html: announcementHtml(
          ann,
          `Estimado/a <strong>${escapeHtml(displayRecipientName(r))}</strong>,`,
          {
            condoName: options.condoName,
            senderName: options.senderName,
            unitLabel: options.unitLabel,
            unitNumber: r.unit_number,
            attachments,
          }
        ),
      });
    } catch (err) {
      console.error(`[email] Error al enviar comunicado a ${r.email}:`, err.message);
    }
  }
};

// ── Alícuotas ─────────────────────────────────────────────────

/**
 * Envía notificación de cobro de alícuota a un propietario.
 * @param {object} payment — { owner_name, owner_email, unit_number,
 *                             aliquot_amount, mora_at_billing, month, year }
 */
const sendAliquotEmail = async (payment, attachments = []) => {
  if (!payment.owner_email) return;

  const extrasTotal = Array.isArray(payment.extras)
    ? payment.extras.reduce((sum, extra) => sum + (parseFloat(extra.amount) || 0), 0)
    : 0;
  const moraAmount = Math.max(0, parseFloat(payment.owner_mora_amount ?? payment.mora_at_billing ?? 0) || 0);
  const periodTotal = (parseFloat(payment.aliquot_amount) + extrasTotal).toFixed(2);
  const monthName = MONTHS_ES[payment.month];
  const unitLabel = payment.unit_label || 'Unidad';
  const condoName = payment.condo_name || payment.name || 'Administración';
  const replyTo = replyToAddress(payment.condo_admin_email || payment.admin_email, condoName);

  await sendMail({
    from:    fromAddress('HABBITA'),
    to:      payment.owner_email,
    ...(replyTo ? { replyTo } : {}),
    subject: `Cobro de Alícuota — ${monthName} ${payment.year}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto">
        <h2 style="color:#1e40af">Notificación de Cobro</h2>
        <p>Estimado/a <strong>${payment.owner_name}</strong> (${unitLabel} <strong>${payment.unit_number}</strong>),</p>
        <p>Le informamos que su alícuota correspondiente al mes de <strong>${monthName} ${payment.year}</strong> está disponible:</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0">
          <tr style="background:#f1f5f9">
            <td style="padding:8px 12px;font-weight:bold">Alícuota</td>
            <td style="padding:8px 12px;text-align:right">$${parseFloat(payment.aliquot_amount).toFixed(2)}</td>
          </tr>
          ${extrasTotal > 0 ? `
          <tr>
            <td style="padding:8px 12px;color:#334155">Cargos extras</td>
            <td style="padding:8px 12px;text-align:right;color:#334155">$${extrasTotal.toFixed(2)}</td>
          </tr>` : ''}
          ${moraAmount > 0 ? `
          <tr>
            <td style="padding:8px 12px;color:#ef4444">Mora pendiente</td>
            <td style="padding:8px 12px;text-align:right;color:#ef4444">$${moraAmount.toFixed(2)}</td>
          </tr>
          <tr>
            <td colspan="2" style="padding:0 12px 8px;color:#64748b;font-size:12px">La mora se detalla por período pendiente en el PDF adjunto y no forma parte del valor del mes.</td>
          </tr>` : ''}
          <tr style="background:#1e40af;color:white">
            <td style="padding:8px 12px;font-weight:bold">TOTAL A PAGAR DEL MES</td>
            <td style="padding:8px 12px;text-align:right;font-weight:bold">$${periodTotal}</td>
          </tr>
        </table>
        <p>Por favor realice su pago puntualmente.</p>
        <hr style="margin-top:24px">
        <p style="font-size:12px;color:#64748b">Mensaje generado automáticamente.</p>
      </div>
    `,
    attachments,
  });
};

// ── Nómina ────────────────────────────────────────────────────

/**
 * Envía rol de pagos a un empleado.
 * @param {object} detail — detalle de nómina con datos del empleado
 * @param {Buffer} pdfBuffer
 */
const sendPayrollEmail = async (detail, pdfBuffer) => {
  if (!detail.email) return;

  const monthName = MONTHS_ES[detail.month];

  await sendMail({
    from:    fromAddress('HABBITA'),
    to:      detail.email,
    subject: `Rol de Pagos — ${monthName} ${detail.year}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto">
        <h2 style="color:#1e40af">Rol de Pagos</h2>
        <p>Estimado/a <strong>${detail.first_name} ${detail.last_name}</strong>,</p>
        <p>Adjunto encontrará su rol de pagos correspondiente al mes de <strong>${monthName} ${detail.year}</strong>.</p>
        <table style="width:100%;border-collapse:collapse">
          <tr style="background:#f1f5f9">
            <td style="padding:8px 12px">Salario bruto</td>
            <td style="padding:8px 12px;text-align:right">$${parseFloat(detail.gross_pay).toFixed(2)}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px">IESS empleado</td>
            <td style="padding:8px 12px;text-align:right;color:#ef4444">-$${parseFloat(detail.iess_employee).toFixed(2)}</td>
          </tr>
          <tr style="background:#1e40af;color:white">
            <td style="padding:8px 12px;font-weight:bold">Neto a recibir</td>
            <td style="padding:8px 12px;text-align:right;font-weight:bold">$${parseFloat(detail.net_pay).toFixed(2)}</td>
          </tr>
        </table>
        <hr style="margin-top:24px">
        <p style="font-size:12px;color:#64748b">Mensaje generado automáticamente.</p>
      </div>
    `,
    attachments: pdfBuffer
      ? [{ filename: `rol-${monthName}-${detail.year}.pdf`, content: pdfBuffer }]
      : [],
  });
};

const sendPaymentRecordEmail = async ({ record, condoName, unitLabel = 'Unidad', pdfBuffer }) => {
  if (!isValidEmailAddress(record.ownerEmail)) {
    throw new AppError('El propietario no tiene un correo valido para enviar el comprobante.', 400);
  }

  const replyTo = replyToAddress(record.condoAdminEmail, condoName || 'Administracion');
  const paymentDate = record.paymentDate || record.payment_date || '';
  const filename = `comprobante-pago-${String(record.unitNumber || 'unidad')}-${String(paymentDate || 'sin-fecha')}.pdf`
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-|-$/g, '');

  await sendMail({
    from: fromAddress('HABBITA'),
    to: record.ownerEmail,
    ...(replyTo ? { replyTo } : {}),
    subject: `Comprobante de pago — ${paymentDate || 'Pago registrado'}`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#1e293b">
        <h2 style="color:#1e40af">Comprobante de pago</h2>
        <p>Estimado/a <strong>${escapeHtml(record.ownerName || 'Propietario')}</strong>,</p>
        <p>Adjunto encontrará el comprobante del pago registrado para ${escapeHtml(unitLabel)} <strong>${escapeHtml(record.unitNumber || '—')}</strong>.</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0">
          <tr style="background:#f1f5f9">
            <td style="padding:8px 12px">Total pagado</td>
            <td style="padding:8px 12px;text-align:right;font-weight:bold">$${parseFloat(record.amount || 0).toFixed(2)}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px">Aplicado al período</td>
            <td style="padding:8px 12px;text-align:right">$${parseFloat(record.amountForPeriod || 0).toFixed(2)}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px">Aplicado a mora</td>
            <td style="padding:8px 12px;text-align:right">$${parseFloat(record.amountForMora || 0).toFixed(2)}</td>
          </tr>
        </table>
        <hr style="margin-top:24px;border:none;border-top:1px solid #e2e8f0">
        <p style="font-size:12px;color:#64748b">Mensaje generado automáticamente.</p>
      </div>
    `,
    attachments: pdfBuffer
      ? [{ filename: filename || 'comprobante-pago.pdf', content: pdfBuffer }]
      : [],
  });
};

// ── Portal propietarios ───────────────────────────────────────

const sendOwnerTemporaryPasswordEmail = async ({ email, ownerName, temporaryPassword, condoName }) => {
  if (!email || !temporaryPassword) return;

  await sendMail({
    from: fromAddress('Nubbik'),
    to: email,
    subject: 'Acceso al portal de propietarios',
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto">
        <h2 style="color:#1e40af">Acceso al portal de propietarios</h2>
        <p>Hola <strong>${ownerName || 'Propietario'}</strong>,</p>
        <p>Se generó una clave temporal para ingresar al portal de ${condoName || 'tu propiedad'}.</p>
        <div style="background:#f1f5f9;padding:16px;border-radius:8px;margin:16px 0">
          <p style="margin:0;color:#64748b;font-size:12px">Clave temporal</p>
          <p style="margin:6px 0 0;font-size:22px;font-weight:bold;color:#1e293b">${temporaryPassword}</p>
        </div>
        <p>Por seguridad, cambia esta clave después de iniciar sesión.</p>
        <hr style="margin-top:24px">
        <p style="font-size:12px;color:#64748b">Mensaje generado automáticamente.</p>
      </div>
    `,
  });
};

// ── Recordatorio alícuotas ────────────────────────────────────

/**
 * Envía recordatorio genérico de alícuota pendiente.
 * Usado por el cron job del día 5.
 */
const sendAliquotReminder = async (payment) => {
  await sendAliquotEmail(payment);
};

module.exports = {
  sendAnnouncementEmail,
  sendAliquotEmail,
  sendPayrollEmail,
  sendPaymentRecordEmail,
  sendOwnerTemporaryPasswordEmail,
  sendAliquotReminder,
};
