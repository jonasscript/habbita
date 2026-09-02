const { Router } = require('express');
const { z }      = require('zod');
const { query, getClient } = require('../../config/db');
const AppError   = require('../../utils/AppError');
const { success, paginated } = require('../../utils/response');
const { authenticate, authorizePermission } = require('../../middleware/auth.middleware');
const { sendAnnouncementEmail } = require('../../services/email.service');
const { uploadAnnouncementFiles } = require('../../services/upload.service');
const { uploadToCloudinary, deleteFromCloudinary } = require('../../services/cloudinary.service');
const { newId }  = require('../../utils/id');

const router = Router();
router.use(authenticate);

const sanitizeAnnouncementHtml = (html) => String(html || '')
  .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
  .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
  .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
  .replace(/\s+on[a-z]+\s*=\s*(['"]).*?\1/gi, '')
  .replace(/\s+on[a-z]+\s*=\s*[^\s>]+/gi, '')
  .replace(/\s+(href|src)\s*=\s*(['"])\s*javascript:[\s\S]*?\2/gi, '');

const boolish = (defaultValue = false) => z.preprocess((value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
  if (value === undefined || value === null || value === '') return defaultValue;
  return value;
}, z.boolean());

const nullableString = z.preprocess((value) => value === '' ? null : value, z.string().optional().nullable());
const stringArray = z.preprocess((value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [value];
  } catch {
    return [value];
  }
}, z.array(z.string()).optional());

const announcementSchema = z.object({
  title:       z.string().min(3),
  body:        z.string().min(5),
  type:        z.enum(['INFO', 'URGENT', 'REMINDER']).default('INFO'),
  sendEmail:   boolish(false),
  targetAll:   boolish(true).optional(),
  audience:    z.enum(['EMPLOYEES', 'OWNERS']).default('OWNERS'),
  deliveryMode: z.enum(['BULK', 'INDIVIDUAL', 'SINGLE']).default('INDIVIDUAL'),
  singleOwnerId: nullableString,
  recipientIds: stringArray,
  scheduledAt: nullableString,
});

async function getCondoEmailContext() {
  const { rows } = await query('SELECT name, admin_email, unit_label FROM condo_config LIMIT 1');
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
       WHERE is_active = TRUE AND NULLIF(TRIM(COALESCE(email, '')), '') IS NOT NULL
       ORDER BY unit_number ASC, name ASC`
    );
    return rows;
  }

  if (ann.target_all) {
    const { rows } = await query(
      `SELECT e.email, e.first_name, e.last_name
       FROM employees e WHERE e.status = 'ACTIVE' AND e.email IS NOT NULL`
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
    `SELECT file_name AS filename, file_url AS url, mime_type AS "contentType"
     FROM announcement_attachments
     WHERE announcement_id = $1
     ORDER BY created_at ASC`,
    [announcementId]
  );
  return rows;
}

async function sendAnnouncementIfNeeded(ann) {
  const recipients = await getAnnouncementRecipients(ann);
  if (ann.send_email && recipients.length) {
    const context = await getCondoEmailContext();
    const attachments = await getAnnouncementAttachments(ann.id);
    await sendAnnouncementEmail(ann, recipients, {
      mode: ann.delivery_mode,
      replyToEmail: context.admin_email,
      senderName: context.name || 'HABBITA',
      condoName: context.name,
      unitLabel: context.unit_label,
      attachments,
    });
  }
  return recipients.length;
}

// GET /announcements
router.get('/', authorizePermission('announcements.view'), async (req, res) => {
  const page   = parseInt(req.query.page  || '1',  10);
  const limit  = parseInt(req.query.limit || '20', 10);
  const offset = (page - 1) * limit;
  const status = req.query.status || null;

  const params = [];
  let idx = 1;
  let where = '1=1';
  if (status) { where += ` AND a.status = $${idx}`; params.push(status); idx++; }

  const countRes = await query(`SELECT COUNT(*) FROM announcements a WHERE ${where}`, params);
  const dataRes  = await query(
    `SELECT a.*, u.email AS created_by_email
     FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     WHERE ${where}
     ORDER BY a.created_at DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, limit, offset]
  );

  paginated(res, dataRes.rows, parseInt(countRes.rows[0].count, 10), page, limit);
});

// GET /announcements/owner-recipients
router.get('/owner-recipients', authorizePermission('announcements.create'), async (_req, res) => {
  const { rows } = await query(
    `SELECT id, name AS "fullName", unit_number AS "unitNumber", email
     FROM condo_owners
     WHERE is_active = TRUE AND NULLIF(TRIM(COALESCE(email, '')), '') IS NOT NULL
     ORDER BY unit_number ASC, name ASC`
  );
  success(res, rows);
});

// GET /announcements/:id
router.get('/:id', authorizePermission('announcements.view'), async (req, res) => {
  const { rows } = await query(
    `SELECT a.*, u.email AS created_by_email FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     WHERE a.id = $1`,
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Comunicado no encontrado', 404);
  success(res, rows[0]);
});

// POST /announcements
router.post('/', authorizePermission('announcements.create'), uploadAnnouncementFiles, async (req, res) => {
  const data = announcementSchema.parse(req.body);
  const body = sanitizeAnnouncementHtml(data.body);
  if (body.replace(/<[^>]*>/g, '').trim().length < 3) {
    throw new AppError('El cuerpo del comunicado es requerido', 400);
  }
  if (data.audience === 'OWNERS' && data.deliveryMode === 'SINGLE' && !data.singleOwnerId) {
    throw new AppError('Selecciona un propietario para el envío individual', 400);
  }

  const status = data.scheduledAt ? 'SCHEDULED' : 'DRAFT';
  const targetAll = data.audience === 'OWNERS' ? data.deliveryMode !== 'SINGLE' : data.targetAll !== false;
  const uploadedFiles = [];

  try {
    for (const file of req.files || []) {
      const uploaded = await uploadToCloudinary(
        file.buffer,
        'habbita/comunicados/adjuntos',
        file.mimetype,
        file.originalname
      );
      uploadedFiles.push({
        ...uploaded,
        fileName: file.originalname,
        mimeType: file.mimetype,
        fileSize: file.size || 0,
      });
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO announcements
           (id, title, body, type, status, send_email, target_all, audience, delivery_mode,
            single_owner_id, scheduled_at, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING *`,
        [
          newId(),
          data.title, body, data.type, status,
          data.sendEmail, targetAll, data.audience, data.deliveryMode,
          data.singleOwnerId || null, data.scheduledAt || null, req.user.id,
        ]
      );

      const ann = rows[0];

      for (const file of uploadedFiles) {
        await client.query(
          `INSERT INTO announcement_attachments
             (id, announcement_id, file_name, mime_type, file_size, file_url, public_id, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [newId(), ann.id, file.fileName, file.mimeType, file.fileSize, file.url, file.publicId, req.user.id]
        );
      }

      // Destinatarios específicos
      if (data.audience === 'EMPLOYEES' && !targetAll && data.recipientIds?.length) {
        for (const empId of data.recipientIds) {
          await client.query(
            `INSERT INTO announcement_recipients (id, announcement_id, employee_id, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $4) ON CONFLICT DO NOTHING`,
            [newId(), ann.id, empId, req.user.id]
          );
        }
      }

      await client.query('COMMIT');
      success(res, ann, 201, 'Comunicado creado');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    await Promise.allSettled(uploadedFiles.map(file => deleteFromCloudinary(file.publicId)));
    throw err;
  }
});

// POST /announcements/:id/send — enviar inmediatamente
router.post('/:id/send', authorizePermission('announcements.send_email'), async (req, res) => {
  const annRes = await query(
    'SELECT * FROM announcements WHERE id = $1',
    [req.params.id]
  );
  const ann = annRes.rows[0];
  if (!ann) throw new AppError('Comunicado no encontrado', 404);
  if (ann.status === 'SENT') throw new AppError('El comunicado ya fue enviado', 400);

  const recipientCount = await sendAnnouncementIfNeeded(ann);

  await query(
    `UPDATE announcements SET status = 'SENT', sent_at = NOW(), updated_by = $1 WHERE id = $2`,
    [req.user.id, ann.id]
  );

  success(res, null, 200, `Comunicado enviado a ${recipientCount} destinatarios`);
});

// DELETE /announcements/:id
router.delete('/:id', authorizePermission('announcements.delete'), async (req, res) => {
  const attachments = await query(
    'SELECT public_id FROM announcement_attachments WHERE announcement_id = $1',
    [req.params.id]
  );
  const { rows } = await query(
    `DELETE FROM announcements WHERE id = $1 AND status != 'SENT' RETURNING id`,
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('No se puede eliminar este comunicado', 404);
  await Promise.allSettled(attachments.rows.map(file => deleteFromCloudinary(file.public_id)));
  success(res, null, 200, 'Comunicado eliminado');
});

module.exports = router;
