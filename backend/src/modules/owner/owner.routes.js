const { Router } = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const { query, getClient } = require('../../config/db');
const config = require('../../config/config');
const AppError = require('../../utils/AppError');
const { success } = require('../../utils/response');
const { uploadSingle } = require('../../services/upload.service');
const { uploadToCloudinary, deleteFromCloudinary } = require('../../services/cloudinary.service');
const { sendOwnerTemporaryPasswordEmail } = require('../../services/email.service');
const {
  assertLoginAllowed,
  normalizeLoginEmail,
  recordLoginFailure,
  recordLoginSuccess,
} = require('../../services/auth-attempts.service');
const { newId } = require('../../utils/id');
const {
  clearRefreshCookie,
  getRefreshCookie,
  setRefreshCookie,
  validateSessionOrigin,
} = require('../../utils/session-cookies');

const router = Router();
const OWNER_ROLE_CODE = 'PROPIETARIO';

function cloudinaryPathPart(value, fallback = 'archivo') {
  const cleaned = String(value || fallback)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned || fallback;
}

function cloudinaryPath(value, fallback = 'condominio') {
  return String(value || fallback)
    .split('/')
    .map(part => cloudinaryPathPart(part, ''))
    .filter(Boolean)
    .join('/') || fallback;
}

function cloudinaryRootFolder() {
  const configured = cloudinaryPath(config.cloudinary.folder, 'condominio');
  return configured === 'nubbik' || configured.startsWith('nubbik/')
    ? configured
    : `nubbik/${configured}`;
}

function paymentProofFolder(...parts) {
  return [cloudinaryRootFolder(), 'comprobantes', ...parts.map(part => cloudinaryPathPart(part, ''))]
    .filter(Boolean)
    .join('/');
}

function paymentProofFilename(ownerUnit, originalFilename = 'comprobante') {
  const extension = String(originalFilename || '').match(/(\.[a-z0-9]+)$/i)?.[1] || '';
  const baseName = String(originalFilename || 'comprobante').replace(/\.[a-z0-9]+$/i, '');
  return `predio-${cloudinaryPathPart(ownerUnit, 'sin-predio')}-${cloudinaryPathPart(baseName, 'comprobante')}${extension}`;
}

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});
const DUMMY_PASSWORD_HASH = '$2a$12$J9AfqQbeOL9nlhMOjAQ4YubjzY4MlXhahTWAH3vAuZTaHAmHQCrAu';

const changePasswordSchema = z.object({
  currentPassword: z.string().min(6),
  newPassword: z.string().min(8),
});

const receiptSchema = z.object({
  amount: z.coerce.number().positive(),
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida'),
  notes: z.string().max(500).optional(),
});

const ownerProfileSelect = `
  co.id AS "ownerId",
  co.name AS "fullName",
  co.email,
  co.phone,
  co.unit_number AS "unitNumber",
  co.participation_pct::float AS "participationPct",
  co.mora_amount::float AS "moraAmount",
  co.is_active AS "ownerIsActive",
  oul.user_id AS "userId",
  oul.is_primary AS "isPrimary",
  u.email AS "loginEmail",
  cfg.name AS "condoName",
  cfg.module_label AS "moduleLabel",
  cfg.unit_label AS "unitLabel",
  cfg.unit_label_short AS "unitLabelShort"
`;

const trafficLightFor = (payment, moraAmount) => {
  if (!payment) {
    return {
      color: moraAmount > 0 ? 'red' : 'gray',
      label: moraAmount > 0 ? 'Mora pendiente' : 'Sin alícuota vigente',
    };
  }
  if (payment.status === 'PAID') return { color: 'green', label: 'Al día' };
  if (payment.status === 'PARTIAL') return { color: 'yellow', label: 'Pago parcial' };
  if (payment.status === 'OVERDUE' || moraAmount > 0) return { color: 'red', label: 'Pendiente con mora' };
  return { color: 'yellow', label: 'Pendiente' };
};

const issueOwnerSession = async (owner) => {
  const owners = await loadOwnerAccountsByUserId(owner.userId);
  const token = jwt.sign({ sub: owner.userId, type: 'owner' }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  });
  const refreshToken = jwt.sign({ sub: owner.userId, type: 'owner-refresh' }, config.jwtSecret, {
    expiresIn: '30d',
  });
  return { token, refreshToken, owner: owners[0], owners };
};

async function loadOwnerAccountsByUserId(userId) {
  await ensureOwnerLinksByEmail(userId);
  const { rows } = await query(
    `SELECT ${ownerProfileSelect}
     FROM condo_owners co
     JOIN owner_user_links oul ON oul.owner_id = co.id
     JOIN users u ON u.id = oul.user_id
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN condo_config cfg ON TRUE
     WHERE oul.user_id = $1
       AND co.is_active = TRUE
       AND u.is_active = TRUE
       AND r.code = $2
     ORDER BY oul.is_primary DESC, co.unit_number ASC`,
    [userId, OWNER_ROLE_CODE]
  );
  return rows;
}

async function ensureOwnerLinksByEmail(userId) {
  await query(
    `WITH owner_user AS (
       SELECT u.id, u.email
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.id = $1::varchar(36)
         AND u.is_active = TRUE
         AND r.code = $2
       LIMIT 1
     ),
     candidates AS (
       SELECT ou.id AS user_id, co.id AS owner_id,
              ROW_NUMBER() OVER (ORDER BY co.unit_number ASC, co.created_at ASC) AS row_num
       FROM owner_user ou
       JOIN condo_owners co ON LOWER(co.email) = LOWER(ou.email)
       WHERE co.is_active = TRUE
     ),
     existing AS (
       SELECT EXISTS(SELECT 1 FROM owner_user_links WHERE user_id = $1::varchar(36)) AS has_links
     )
     INSERT INTO owner_user_links (user_id, owner_id, is_primary)
     SELECT c.user_id, c.owner_id, (NOT e.has_links AND c.row_num = 1)
     FROM candidates c
     CROSS JOIN existing e
     ON CONFLICT (user_id, owner_id) DO NOTHING`,
    [userId, OWNER_ROLE_CODE]
  );
  await query(
    `UPDATE condo_owners co
     SET user_id = $1::varchar(36)
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1::varchar(36)
       AND r.code = $2
       AND u.is_active = TRUE
       AND co.is_active = TRUE
       AND co.user_id IS NULL
       AND LOWER(co.email) = LOWER(u.email)`,
    [userId, OWNER_ROLE_CODE]
  );
}

function pickOwnerAccount(accounts, ownerId = null) {
  if (!accounts.length) return null;
  if (!ownerId) return accounts[0];
  return accounts.find(owner => owner.ownerId === ownerId) || null;
}

async function authenticateOwner(req, _res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return next(new AppError('No autenticado', 401));
  }

  let payload;
  try {
    payload = jwt.verify(header.split(' ')[1], config.jwtSecret);
  } catch {
    return next(new AppError('Token inválido o expirado', 401));
  }

  const owners = await loadOwnerAccountsByUserId(payload.sub);
  if (!owners.length) {
    return next(new AppError('No tienes propiedades vinculadas al portal de propietario.', 403));
  }
  req.ownerUserId = payload.sub;
  req.ownerAccounts = owners;
  next();
}

async function getPaymentExtras(paymentId) {
  const { rows } = await query(
    `SELECT id, payment_id AS "paymentId", amount::float AS amount, notes, created_at AS "createdAt"
     FROM aliquot_payment_extras
     WHERE payment_id = $1
     ORDER BY created_at ASC`,
    [paymentId]
  );
  return rows;
}

async function getOwnerCurrentPayment(ownerId) {
  const { rows } = await query(
    `SELECT ap.id, ap.period_id AS "periodId", ap.owner_id AS "ownerId",
            ap.aliquot_amount::float AS "aliquotAmount",
            ap.mora_at_billing::float AS "moraAtBilling",
            ap.paid_amount::float AS "amountPaid",
            ap.payment_date AS "paymentDate",
            ap.status, ap.proof_url AS "proofUrl", ap.proof_uploaded_at AS "proofUploadedAt",
            ap.notes, ap.created_at AS "createdAt", ap.updated_at AS "updatedAt",
            cep.month, cep.year, cep.period_type AS "periodType", cep.period_concept AS "periodConcept", cep.status AS "periodStatus",
            cep.billing_mode AS "billingMode", cep.default_fixed_fee::float AS "defaultFixedFee",
            COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0)::float AS "extrasTotal"
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1
       AND cep.status <> 'DRAFT'
     ORDER BY cep.year DESC, cep.month DESC, cep.period_type ASC
     LIMIT 1`,
    [ownerId]
  );
  const payment = rows[0] || null;
  if (!payment) return null;
  payment.totalDue = Number(payment.aliquotAmount || 0) + Number(payment.extrasTotal || 0);
  payment.pendingAmount = Math.max(0, payment.totalDue - Number(payment.amountPaid || 0));
  payment.extras = await getPaymentExtras(payment.id);
  return payment;
}

async function getOwnerPaymentHistory(ownerId) {
  const { rows } = await query(
    `SELECT ap.id, ap.period_id AS "periodId", ap.aliquot_amount::float AS "aliquotAmount",
            ap.paid_amount::float AS "amountPaid", ap.status,
            ap.proof_url AS "proofUrl", ap.proof_uploaded_at AS "proofUploadedAt",
            cep.month, cep.year, cep.period_type AS "periodType", cep.period_concept AS "periodConcept",
            COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0)::float AS "extrasTotal"
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1
     ORDER BY cep.year DESC, cep.month DESC, cep.period_type ASC
     LIMIT 18`,
    [ownerId]
  );
  return rows.map(row => {
    const totalDue = Number(row.aliquotAmount || 0) + Number(row.extrasTotal || 0);
    return {
      ...row,
      totalDue,
      pendingAmount: Math.max(0, totalDue - Number(row.amountPaid || 0)),
    };
  });
}

async function getOwnerMoraDebts(ownerId, ownerMoraAmount = 0) {
  const { rows } = await query(
    `SELECT ap.id AS "paymentId", cep.month, cep.year, cep.period_type AS "periodType", cep.period_concept AS "periodConcept",
            ap.aliquot_amount::float AS "aliquotAmount",
            COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0)::float AS "extrasTotal",
            ap.paid_amount::float AS "amountPaid",
            GREATEST(0, ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0) - ap.paid_amount)::float AS "pendingAmount"
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1
       AND ap.status IN ('OVERDUE', 'PARTIAL')
       AND GREATEST(0, ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0) - ap.paid_amount) > 0.01
     ORDER BY cep.year ASC, cep.month ASC`,
    [ownerId]
  );
  const debtTotal = rows.reduce((sum, row) => sum + Number(row.pendingAmount || 0), 0);
  const residual = Math.max(0, Number(ownerMoraAmount || 0) - debtTotal);
  if (residual > 0.01) {
    rows.push({ paymentId: null, month: null, year: null, pendingAmount: Math.round(residual * 100) / 100 });
  }
  return rows;
}

async function getOwnerPaymentRequests(ownerId) {
  const { rows } = await query(
    `SELECT opr.id, opr.payment_id AS "paymentId", opr.owner_id AS "ownerId",
            opr.period_id AS "periodId", opr.amount::float AS amount,
            opr.amount_for_period::float AS "amountForPeriod",
            opr.amount_for_mora::float AS "amountForMora",
            opr.payment_date AS "paymentDate", opr.proof_url AS "proofUrl",
            opr.notes, opr.status, opr.review_notes AS "reviewNotes",
            opr.reviewed_at AS "reviewedAt", opr.created_at AS "createdAt",
            cep.month, cep.year, cep.period_type AS "periodType", cep.period_concept AS "periodConcept"
     FROM owner_payment_requests opr
     JOIN condo_expense_periods cep ON cep.id = opr.period_id
     WHERE opr.owner_id = $1
     ORDER BY opr.created_at DESC
     LIMIT 10`,
    [ownerId]
  );
  return rows;
}

async function applyMoraPayment(client, {
  ownerId, amount, paymentDate, sourceAliquotPaymentId, proofUrl, proofPublicId, notes, registeredBy,
}) {
  const debtsRes = await client.query(
    `SELECT ap.id, ap.paid_amount::float AS paid_amount,
            (ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0))::float AS period_due
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1 AND ap.status IN ('OVERDUE', 'PARTIAL')
     ORDER BY cep.year ASC, cep.month ASC
     FOR UPDATE OF ap`,
    [ownerId]
  );

  let remaining = amount;
  const recordIds = [];
  for (const debt of debtsRes.rows) {
    const pending = Math.max(0, Number(debt.period_due || 0) - Number(debt.paid_amount || 0));
    if (pending <= 0.01 || remaining <= 0.01) continue;
    const applied = Math.min(remaining, pending);
    const newPaid = Number(debt.paid_amount || 0) + applied;
    const debtStatus = newPaid >= Number(debt.period_due || 0) - 0.01 ? 'PAID' : 'PARTIAL';
    await client.query(
      'UPDATE aliquot_payments SET paid_amount = $1, status = $2, payment_date = $3, updated_by = $4 WHERE id = $5',
      [newPaid, debtStatus, paymentDate, registeredBy, debt.id]
    );
    const recordId = newId();
    await client.query(
      `INSERT INTO mora_payment_records
         (id, owner_id, debt_payment_id, aliquot_payment_id, amount, payment_date, payment_type,
          proof_url, proof_public_id, notes, registered_by, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,'DIRECT',$7,$8,$9,$10,$10,$10)`,
      [recordId, ownerId, debt.id, sourceAliquotPaymentId, applied, paymentDate, proofUrl, proofPublicId, notes, registeredBy]
    );
    recordIds.push(recordId);
    remaining -= applied;
  }

  if (remaining > 0.01) {
    const recordId = newId();
    await client.query(
      `INSERT INTO mora_payment_records
         (id, owner_id, debt_payment_id, aliquot_payment_id, amount, payment_date, payment_type,
          proof_url, proof_public_id, notes, registered_by, created_by, updated_by)
       VALUES ($1,$2,NULL,$3,$4,$5,'DIRECT',$6,$7,$8,$9,$9,$9)`,
      [recordId, ownerId, sourceAliquotPaymentId, remaining, paymentDate, proofUrl, proofPublicId, notes, registeredBy]
    );
    recordIds.push(recordId);
  }

  await client.query(
    'UPDATE condo_owners SET mora_amount = GREATEST(0, mora_amount - $1), updated_by = $2 WHERE id = $3',
    [amount, registeredBy, ownerId]
  );
  return recordIds;
}

async function createAliquotPaymentRecord(client, {
  paymentId, ownerId, periodId, amount, amountForPeriod, amountForMora,
  paymentDate, proofUrl, proofPublicId, notes, registeredBy,
}) {
  const recordId = newId();
  await client.query(
    `INSERT INTO aliquot_payment_records
       (id, payment_id, owner_id, period_id, amount, amount_for_period,
        amount_for_mora, payment_date, proof_url, proof_public_id, notes,
        source_type, registered_by, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PROOF',$12,$12,$12)`,
    [recordId, paymentId, ownerId, periodId, amount, amountForPeriod, amountForMora,
     paymentDate, proofUrl, proofPublicId, notes, registeredBy]
  );
  return recordId;
}

async function buildDashboard(owner, owners = []) {
  const currentPayment = await getOwnerCurrentPayment(owner.ownerId);
  const [payments, moraDebts, paymentRequests] = await Promise.all([
    getOwnerPaymentHistory(owner.ownerId),
    getOwnerMoraDebts(owner.ownerId, owner.moraAmount),
    getOwnerPaymentRequests(owner.ownerId),
  ]);
  return {
    owner,
    owners: owners.length ? owners : [owner],
    selectedOwnerId: owner.ownerId,
    currentPayment,
    moraDebts,
    paymentRequests,
    payments,
    trafficLight: trafficLightFor(currentPayment, Number(owner.moraAmount || 0)),
  };
}

router.post('/auth/login', validateSessionOrigin, async (req, res) => {
  const { email: rawEmail, password } = loginSchema.parse(req.body);
  const email = normalizeLoginEmail(rawEmail);
  await assertLoginAllowed('owner', email, req);

  const { rows } = await query(
    `SELECT u.id, u.password
     FROM users u
     JOIN owner_user_links oul ON oul.user_id = u.id
     JOIN condo_owners co ON co.id = oul.owner_id
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE LOWER(u.email) = LOWER($1)
       AND u.is_active = TRUE
       AND co.is_active = TRUE
       AND r.code = $2
     LIMIT 1`,
    [email, OWNER_ROLE_CODE]
  );
  const user = rows[0];
  const valid = await bcrypt.compare(password, user?.password || DUMMY_PASSWORD_HASH);
  if (!user || !valid) {
    await recordLoginFailure('owner', email, req, 'INVALID_CREDENTIALS');
    throw new AppError('Credenciales inválidas', 401);
  }
  await recordLoginSuccess('owner', email, req);
  const session = await issueOwnerSession({ userId: user.id });
  setRefreshCookie(req, res, 'owner', session.refreshToken);
  success(res, { token: session.token, owner: session.owner, owners: session.owners });
});

router.post('/auth/refresh', validateSessionOrigin, async (req, res) => {
  const refreshToken = getRefreshCookie(req, 'owner');
  if (!refreshToken) throw new AppError('Refresh token requerido', 401);

  let payload;
  try {
    payload = jwt.verify(refreshToken, config.jwtSecret);
  } catch {
    throw new AppError('Refresh token inválido o expirado', 401);
  }
  if (payload.type !== 'owner-refresh') throw new AppError('Token incorrecto', 401);
  const owners = await loadOwnerAccountsByUserId(payload.sub);
  if (!owners.length) throw new AppError('Propietario no encontrado o inactivo', 401);
  const session = await issueOwnerSession({ userId: payload.sub });
  setRefreshCookie(req, res, 'owner', session.refreshToken);
  success(res, { token: session.token, owner: session.owner, owners: session.owners });
});

router.post('/auth/logout', validateSessionOrigin, async (req, res) => {
  clearRefreshCookie(req, res, 'owner');
  success(res, null, 200, 'Sesión cerrada');
});

router.post('/auth/forgot-password', async (req, res) => {
  const { email } = z.object({ email: z.string().email() }).parse(req.body);
  const { rows } = await query(
    `SELECT u.id AS "userId", co.name AS "ownerName", co.email, cfg.name AS "condoName"
     FROM users u
     JOIN owner_user_links oul ON oul.user_id = u.id
     JOIN condo_owners co ON co.id = oul.owner_id
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN condo_config cfg ON TRUE
     WHERE LOWER(u.email) = LOWER($1)
       AND u.is_active = TRUE
       AND co.is_active = TRUE
       AND r.code = $2
     LIMIT 1`,
    [email, OWNER_ROLE_CODE]
  );

  if (rows[0]) {
    const temporaryPassword = Math.random().toString(36).slice(2, 6).toUpperCase() +
      Math.random().toString(36).slice(2, 8);
    await query('UPDATE users SET password = $1, updated_by = $2 WHERE id = $3', [
      await bcrypt.hash(temporaryPassword, 12),
      rows[0].userId,
      rows[0].userId,
    ]);
    await sendOwnerTemporaryPasswordEmail({
      email: rows[0].email,
      ownerName: rows[0].ownerName,
      temporaryPassword,
      condoName: rows[0].condoName,
    });
  }

  success(res, null, 200, 'Si el correo está registrado, enviaremos una clave temporal.');
});

router.use(authenticateOwner);

router.get('/auth/me', async (req, res) => {
  success(res, { owner: req.ownerAccounts[0], owners: req.ownerAccounts });
});

router.patch('/auth/change-password', async (req, res) => {
  const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);
  const { rows } = await query('SELECT password FROM users WHERE id = $1', [req.ownerUserId]);
  if (!rows[0] || !(await bcrypt.compare(currentPassword, rows[0].password))) {
    throw new AppError('Contraseña actual incorrecta', 400);
  }
  await query(
    'UPDATE users SET password = $1, updated_by = $2 WHERE id = $2',
    [await bcrypt.hash(newPassword, 12), req.ownerUserId]
  );
  success(res, null, 200, 'Contraseña actualizada');
});

router.get('/dashboard', async (req, res) => {
  const owner = pickOwnerAccount(req.ownerAccounts, req.query.ownerId);
  if (!owner) throw new AppError('Propiedad no encontrada para este usuario', 404);
  success(res, await buildDashboard(owner, req.ownerAccounts));
});

router.post('/payments/:paymentId/proof', uploadSingle, async (req, res) => {
  if (!req.file) throw new AppError('Archivo requerido', 400);
  const data = receiptSchema.parse(req.body);
  const selectedOwner = pickOwnerAccount(req.ownerAccounts, req.query.ownerId);
  if (!selectedOwner) throw new AppError('Propiedad no encontrada para este usuario', 404);
  const paymentId = req.params.paymentId === 'current'
    ? (await getOwnerCurrentPayment(selectedOwner.ownerId))?.id
    : req.params.paymentId;
  if (!paymentId) throw new AppError('No existe una alícuota vigente para cargar el comprobante', 404);

  const apRes = await query(
    `SELECT ap.*, cep.month, cep.year, cep.status AS period_status,
            o.mora_amount::float AS owner_mora_amount,
            o.unit_number
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     JOIN condo_owners o ON o.id = ap.owner_id
     WHERE ap.id = $1 AND ap.owner_id = ANY($2)`,
    [paymentId, req.ownerAccounts.map(owner => owner.ownerId)]
  );
  const ap = apRes.rows[0];
  if (!ap) throw new AppError('Pago no encontrado', 404);

  const pendingRequest = await query(
    `SELECT id
     FROM owner_payment_requests
     WHERE payment_id = $1 AND owner_id = $2 AND status = 'PENDING'
     LIMIT 1`,
    [ap.id, ap.owner_id]
  );
  if (pendingRequest.rows[0]) {
    throw new AppError('Ya existe una solicitud pendiente para esta alícuota. Espera la revisión de administración.', 409);
  }

  const extras = (await query(
    'SELECT COALESCE(SUM(amount),0)::float AS total FROM aliquot_payment_extras WHERE payment_id = $1',
    [ap.id]
  )).rows[0].total;
  const totalDue = Number(ap.aliquot_amount || 0) + Number(extras || 0);
  const periodPending = Math.max(0, totalDue - Number(ap.paid_amount || 0));
  const moraAvailable = Number(ap.owner_mora_amount || 0);
  const periodClosed = ap.period_status === 'CLOSED';
  const maxAllowed = periodClosed ? moraAvailable : periodPending + moraAvailable;
  if (data.amount > maxAllowed + 0.01) {
    throw new AppError(`El valor excede el saldo pendiente ($${maxAllowed.toFixed(2)})`, 400);
  }

  const expectedMonth = `${ap.year}-${String(ap.month).padStart(2, '0')}`;
  const proof = await uploadToCloudinary(
    req.file.buffer,
    paymentProofFolder(expectedMonth),
    req.file.mimetype,
    paymentProofFilename(ap.unit_number, req.file.originalname)
  );

  const suggestedAmountForMora = periodClosed ? data.amount : Math.min(data.amount, moraAvailable);
  const suggestedAmountForPeriod = periodClosed ? 0 : Math.min(Math.max(0, data.amount - suggestedAmountForMora), periodPending);
  const notes = [
    data.notes || null,
    `Solicitud creada por propietario: ${req.file.originalname}`,
    suggestedAmountForMora > 0 ? `Aplicación sugerida a mora: $${suggestedAmountForMora.toFixed(2)}` : null,
  ].filter(Boolean).join('\n');

  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO owner_payment_requests
         (id, payment_id, owner_id, period_id, amount, amount_for_period, amount_for_mora,
          payment_date, proof_url, proof_public_id, notes, status, requested_by, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING',$12,$12,$12)`,
      [
        newId(), ap.id, ap.owner_id, ap.period_id, data.amount,
        suggestedAmountForPeriod, suggestedAmountForMora, data.paymentDate,
        proof.url, proof.publicId, notes, req.ownerUserId,
      ]
    );
    await client.query('COMMIT');

    const refreshedOwners = await loadOwnerAccountsByUserId(req.ownerUserId);
    const refreshedOwner = pickOwnerAccount(refreshedOwners, ap.owner_id);
    success(res, await buildDashboard(refreshedOwner, refreshedOwners), 201, 'Solicitud de pago enviada');
  } catch (err) {
    await client.query('ROLLBACK');
    try { await deleteFromCloudinary(proof.publicId); } catch (_) { /* best-effort */ }
    throw err;
  } finally {
    client.release();
  }
});

module.exports = router;
