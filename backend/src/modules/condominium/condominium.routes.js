const { Router } = require('express');
const { z }      = require('zod');
const crypto     = require('crypto');
const multer     = require('multer');
const XLSX       = require('xlsx');
const ExcelJS    = require('exceljs');
const bcrypt     = require('bcryptjs');
const { query, getClient } = require('../../config/db');
const AppError   = require('../../utils/AppError');
const { success } = require('../../utils/response');
const { authenticate, authorizePermission, authorizeAnyPermission } = require('../../middleware/auth.middleware');
const { validateParsedInput } = require('../../middleware/input-validation.middleware');
const { isSafeUploadFilename, uploadSingle, uploadSingleWithXml, uploadAgreementDocuments } = require('../../services/upload.service');
const { uploadToCloudinary, deleteFromCloudinary } = require('../../services/cloudinary.service');
const { sendAliquotEmail, sendPaymentRecordEmail } = require('../../services/email.service');
const { hasPermission } = require('../../services/rbac.service');
const {
  generateAliquotEmailSummaryPdf,
  generatePeriodSummaryPdf,
  generateBalancePdf,
  generateNoDebtCertificatePdf,
  generateDebtCertificatePdf,
  generateMorosidadReportPdf,
  generatePaymentRecordReceiptPdf,
} = require('../../services/pdf.service');
const { newId }  = require('../../utils/id');
const { normalizeDateToIso } = require('../../utils/date-normalization');
const config     = require('../../config/config');

const MONTHS_ES = [
  '', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

// Multer en memoria solo para la importación de Excel (sin Cloudinary)
const uploadExcel = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    if (!isSafeUploadFilename(file.originalname)) {
      return cb(new AppError('Nombre de archivo inválido', 400), false);
    }
    const ok = /spreadsheetml|excel|openxmlformats|xls/.test(file.mimetype) ||
               /\.(xlsx|xls)$/i.test(file.originalname);
    cb(ok ? null : new AppError('Solo se aceptan archivos .xlsx o .xls', 400), ok);
  },
}).single('file');

const uploadAprovicBootstrapExcels = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, cb) => {
    if (!isSafeUploadFilename(file.originalname)) {
      return cb(new AppError('Nombre de archivo inválido', 400), false);
    }
    const ok = /spreadsheetml|excel|openxmlformats|xls/.test(file.mimetype) ||
               /\.(xlsx|xls)$/i.test(file.originalname);
    cb(ok ? null : new AppError('Solo se aceptan archivos .xlsx o .xls', 400), ok);
  },
}).any();

const router = Router();
router.use(authenticate);

const ALIQUOT_EMAIL_DELAY_MS = 10_000;
const ALIQUOT_EMAIL_STALE_MINUTES = 15;
const OWNER_ROLE_CODE = 'PROPIETARIO';
const DATA_ORIGIN_LEGACY = 'LEGACY';
const DATA_ORIGIN_NUBBIK = 'NUBBIK';
const LEGACY_DATA_NOTICE = 'Información histórica heredada; validar soporte en el sistema anterior.';
const CONDO_CONFIG_CACHE_TTL_MS = 30_000;
const CONDO_PERIODS_CACHE_TTL_MS = 1_000;
const aliquotEmailJobs = new Map();
let condoConfigCache = null;
let condoConfigCacheAt = 0;
let condoPeriodsCache = null;
let condoPeriodsCacheAt = 0;

function getExternalServiceErrorMessage(payload, fallback) {
  const value = payload?.error ?? payload?.detail ?? payload?.message;
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    const messages = value
      .map(item => item?.msg || item?.message)
      .filter(Boolean);
    if (messages.length) return messages.join('; ');
  }
  if (value && typeof value === 'object') {
    if (typeof value.msg === 'string') return value.msg;
    if (typeof value.message === 'string') return value.message;
  }
  return fallback;
}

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

function cloudinaryAgreementRootFolder() {
  const configured = cloudinaryPath(config.cloudinary.agreementsFolder, 'vicrieel');
  return configured === 'nubbik' || configured.startsWith('nubbik/')
    ? configured
    : `nubbik/${configured}`;
}

function paymentProofFolder(...parts) {
  return [cloudinaryRootFolder(), 'comprobantes', ...parts.map(part => cloudinaryPathPart(part, ''))]
    .filter(Boolean)
    .join('/');
}

function movementProofFolder(periodId) {
  return [cloudinaryRootFolder(), 'movimientos', cloudinaryPathPart(periodId, 'periodo')]
    .join('/');
}

function paymentProofFilename(ownerUnit, originalFilename = 'comprobante') {
  const extension = String(originalFilename || '').match(/(\.[a-z0-9]+)$/i)?.[1] || '';
  const baseName = String(originalFilename || 'comprobante').replace(/\.[a-z0-9]+$/i, '');
  return `predio-${cloudinaryPathPart(ownerUnit, 'sin-predio')}-${cloudinaryPathPart(baseName, 'comprobante')}${extension}`;
}

function agreementUnitPathPart(ownerUnit) {
  const cleaned = String(ownerUnit || 'sin-predio')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || 'sin-predio';
}

function agreementDocumentFolder(ownerUnit) {
  return [cloudinaryAgreementRootFolder(), 'convenios', agreementUnitPathPart(ownerUnit)]
    .filter(Boolean)
    .join('/');
}

function agreementDocumentFilename(ownerUnit, registeredAt = new Date()) {
  const registrationDate = registeredAt.toISOString().slice(0, 10);
  return `convenio_${agreementUnitPathPart(ownerUnit)}_${registrationDate}.pdf`;
}

function agreementDocumentPublicId(ownerUnit, registeredAt = new Date()) {
  return agreementDocumentFilename(ownerUnit, registeredAt).replace(/\.pdf$/i, '');
}

const OCR_IGNORED_NAME_WORDS = new Set(['DEL', 'DE', 'LA', 'LAS', 'LOS', 'Y', 'EL']);
let condoBrandingConfigSchemaReady = null;

function nameTokens(value) {
  return String(value || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(token => token.length >= 3 && !OCR_IGNORED_NAME_WORDS.has(token));
}

function findOwnerMatches(senderName, payments) {
  const senderTokens = [...new Set(nameTokens(senderName))];
  if (!senderTokens.length) return [];
  return payments.filter(payment => {
    const ownerTokens = new Set(nameTokens(payment.ownerName));
    const commonTokens = senderTokens.filter(token => ownerTokens.has(token)).length;
    if (senderTokens.length === 1) return commonTokens === 1;
    return commonTokens >= 2 && commonTokens / senderTokens.length >= 0.5;
  });
}

function uniquePaymentsByOwner(payments) {
  const ownerIds = new Set();
  return payments.filter(payment => {
    if (!payment?.ownerId || ownerIds.has(payment.ownerId)) return false;
    ownerIds.add(payment.ownerId);
    return true;
  });
}

// Las salvaguardas de migración se mantienen para instalaciones antiguas,
// pero sus ALTER/CREATE deben ejecutarse de a uno incluso cuando existen dos
// procesos Node o dos conexiones atendiendo la primera carga a la vez.
async function runCondominiumSchemaSafeguard(sql) {
  const client = await getClient();
  let locked = false;
  try {
    await client.query('SELECT pg_advisory_lock(79420381)');
    locked = true;
    return await client.query(sql);
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(79420381)');
    } finally {
      client.release();
    }
  }
}

async function ensureCondoBrandingConfigSchema() {
  if (!condoBrandingConfigSchemaReady) {
    condoBrandingConfigSchemaReady = runCondominiumSchemaSafeguard(`
      ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS legal_name VARCHAR(255);
      ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS logo_url TEXT;
      ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS logo_public_id TEXT;
      ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS operation_start_date DATE;
      ALTER TABLE IF EXISTS condo_expense_periods ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';
      ALTER TABLE IF EXISTS aliquot_payments ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';
      ALTER TABLE IF EXISTS aliquot_payment_transactions ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';
      ALTER TABLE IF EXISTS aliquot_payment_records ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';
      ALTER TABLE IF EXISTS aliquot_payment_transactions ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE IF EXISTS aliquot_payment_records ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE IF EXISTS aliquot_payments ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE IF EXISTS mora_payment_records ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';
    `).catch((err) => {
      condoBrandingConfigSchemaReady = null;
      throw err;
    });
  }
  return condoBrandingConfigSchemaReady;
}

function dataOriginForPeriod(month, year, operationStartDate) {
  if (!operationStartDate) return DATA_ORIGIN_NUBBIK;
  const periodStart = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
  return periodStart < String(operationStartDate).slice(0, 10) ? DATA_ORIGIN_LEGACY : DATA_ORIGIN_NUBBIK;
}

async function syncCondoDataOrigins(clientOrDb = { query }) {
  await clientOrDb.query(`
    WITH cfg AS (SELECT operation_start_date FROM condo_config LIMIT 1)
    UPDATE condo_expense_periods cep
    SET data_origin = CASE
      WHEN cfg.operation_start_date IS NOT NULL
       AND MAKE_DATE(cep.year::int, cep.month::int, 1) < cfg.operation_start_date
        THEN 'LEGACY'
      ELSE 'NUBBIK'
    END
    FROM cfg
  `);
  await clientOrDb.query(`
    UPDATE aliquot_payments ap
    SET data_origin = cep.data_origin
    FROM condo_expense_periods cep
    WHERE cep.id = ap.period_id
  `);
  await clientOrDb.query(`
    WITH cfg AS (SELECT operation_start_date FROM condo_config LIMIT 1)
    UPDATE aliquot_payment_transactions tx
    SET data_origin = CASE
      WHEN cfg.operation_start_date IS NOT NULL AND tx.payment_date < cfg.operation_start_date
        THEN 'LEGACY'
      ELSE 'NUBBIK'
    END
    FROM cfg
  `);
  await clientOrDb.query(`
    WITH cfg AS (SELECT operation_start_date FROM condo_config LIMIT 1)
    UPDATE aliquot_payment_records pr
    SET data_origin = CASE
      WHEN cfg.operation_start_date IS NOT NULL AND pr.payment_date < cfg.operation_start_date
        THEN 'LEGACY'
      ELSE 'NUBBIK'
    END
    FROM cfg
  `);
  await clientOrDb.query(`
    WITH cfg AS (SELECT operation_start_date FROM condo_config LIMIT 1)
    UPDATE mora_payment_records mr
    SET data_origin = CASE
      WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date
        THEN 'LEGACY'
      ELSE 'NUBBIK'
    END
    FROM cfg
  `);
}

function invalidateCondoConfigCache() {
  condoConfigCache = null;
  condoConfigCacheAt = 0;
}

function invalidateCondoPeriodsCache() {
  condoPeriodsCache = null;
  condoPeriodsCacheAt = 0;
}

async function getCondoConfigCached() {
  const now = Date.now();
  if (condoConfigCache && now - condoConfigCacheAt < CONDO_CONFIG_CACHE_TTL_MS) {
    return condoConfigCache;
  }

  const { rows } = await query('SELECT * FROM condo_config LIMIT 1');
  condoConfigCache = rows[0] || null;
  condoConfigCacheAt = now;
  return condoConfigCache;
}

function excelImageExtension(buffer, contentType = '', source = '') {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'jpeg';
  if (/image\/png/i.test(contentType) || /\.png(?:\?|$)/i.test(source)) return 'png';
  if (/image\/jpe?g/i.test(contentType) || /\.jpe?g(?:\?|$)/i.test(source)) return 'jpeg';
  return null;
}

async function loadExcelLogo(logoUrl) {
  const source = String(logoUrl || '').trim();
  if (!source) return null;

  const dataUri = source.match(/^data:image\/(png|jpe?g);base64,([a-z0-9+/=\s]+)$/i);
  if (dataUri) {
    const buffer = Buffer.from(dataUri[2], 'base64');
    const extension = excelImageExtension(buffer, `image/${dataUri[1]}`, source);
    return buffer.length > 0 && buffer.length <= 5 * 1024 * 1024 && extension ? { buffer, extension } : null;
  }

  try {
    const url = new URL(source);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let response;
    try {
      response = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) return null;

    const buffer = Buffer.from(await response.arrayBuffer());
    const extension = excelImageExtension(buffer, response.headers.get('content-type') || '', source);
    return buffer.length > 0 && buffer.length <= 5 * 1024 * 1024 && extension ? { buffer, extension } : null;
  } catch (_) {
    return null;
  }
}

async function getCondoPeriodsCached() {
  const now = Date.now();
  if (condoPeriodsCache && now - condoPeriodsCacheAt < CONDO_PERIODS_CACHE_TTL_MS) {
    return condoPeriodsCache;
  }

  const { rows } = await query(
    `WITH config_origin AS (
       SELECT operation_start_date FROM condo_config LIMIT 1
     ),
     payment_summary AS (
       SELECT
         period_id,
         COUNT(*)::int AS total_payments,
         COUNT(*) FILTER (WHERE status = 'PAID')::int AS paid_count,
         COALESCE(SUM(paid_amount), 0)::float AS total_collected
       FROM aliquot_payments
       GROUP BY period_id
     ),
     fixed_fee_summary AS (
       SELECT
         period_id,
         COALESCE(SUM(amount), 0)::float AS fixed_fee_total
       FROM condo_period_fixed_fees
       GROUP BY period_id
     )
     SELECT cep.*,
            CASE
              WHEN config_origin.operation_start_date IS NOT NULL
               AND MAKE_DATE(cep.year::int, cep.month::int, 1) < config_origin.operation_start_date
                THEN 'LEGACY'
              WHEN config_origin.operation_start_date IS NOT NULL THEN 'NUBBIK'
              ELSE cep.data_origin
            END AS "dataOrigin",
            CASE
              WHEN config_origin.operation_start_date IS NOT NULL
                THEN MAKE_DATE(cep.year::int, cep.month::int, 1) < config_origin.operation_start_date
              ELSE cep.data_origin = 'LEGACY'
            END AS "isLegacy",
            CASE
              WHEN config_origin.operation_start_date IS NOT NULL
               AND MAKE_DATE(cep.year::int, cep.month::int, 1) < config_origin.operation_start_date
                THEN $1
              ELSE NULL
            END AS "legacyNotice",
            COALESCE(ps.total_payments, 0) AS total_payments,
            COALESCE(ps.paid_count, 0) AS paid_count,
            COALESCE(ps.total_collected, 0)::float AS total_collected,
            COALESCE(ffs.fixed_fee_total, 0)::float AS fixed_fee_total
     FROM condo_expense_periods cep
     CROSS JOIN config_origin
     LEFT JOIN payment_summary ps ON ps.period_id = cep.id
     LEFT JOIN fixed_fee_summary ffs ON ffs.period_id = cep.id
     ORDER BY cep.year DESC, cep.month DESC, cep.period_type ASC`,
    [LEGACY_DATA_NOTICE]
  );
  condoPeriodsCache = rows;
  condoPeriodsCacheAt = now;
  return condoPeriodsCache;
}

const IMPORT_MONTHS_ES = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

function normalizeImportText(value) {
  return String(value || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function cleanImportText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function importRowValue(row, names) {
  const wanted = new Set(names.map(normalizeImportText));
  const wantedLoose = new Set(names.map(normalizeOwnerImportHeader));
  for (const [key, value] of Object.entries(row)) {
    if (wanted.has(normalizeImportText(key)) || wantedLoose.has(normalizeOwnerImportHeader(key))) return value;
  }
  return null;
}

function parseImportAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
  let normalized = String(value ?? '').trim().replace(/[$\s]/g, '');
  if (!normalized) return null;
  if (normalized.includes(',') && normalized.includes('.')) {
    normalized = normalized.lastIndexOf(',') > normalized.lastIndexOf('.')
      ? normalized.replace(/\./g, '').replace(',', '.')
      : normalized.replace(/,/g, '');
  } else if (normalized.includes(',')) {
    normalized = normalized.replace(',', '.');
  }
  const amount = Number(normalized);
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : null;
}

const OWNER_IMPORT_ALIASES = {
  unit: ['solar', 'dpto', 'depto', 'departamento', 'unidad', 'lote', 'villa', 'casa', 'apartamento', 'apto'],
  name: ['residente', 'nombre', 'nombres', 'propietario', 'copropietario', 'co propietario'],
  document: ['cedula_ruc', 'cedula ruc', 'cedula', 'ruc', 'identificacion', 'documento'],
  phone: ['celular', 'telefono', 'telefono celular', 'phone', 'movil'],
  email: ['correo', 'email', 'correo electronico', 'mail'],
  participationPct: ['participacion', '% participacion', 'participation_pct', 'porcentaje'],
  fixedFee: ['cuota fija', 'fixed_fee', 'fixed_fee_override', 'alicuota fija'],
  fixedNotes: ['notas', 'observacion', 'observaciones', 'fixed_fee_notes'],
};

function normalizeOwnerImportHeader(value) {
  return normalizeImportText(value).replace(/[^a-z0-9]+/g, ' ').trim();
}

function ownerHeaderMatches(value, aliases) {
  const normalized = normalizeOwnerImportHeader(value);
  return aliases.some(alias => normalized === normalizeOwnerImportHeader(alias));
}

function findOwnerImportHeader(allRows) {
  for (let rowIndex = 0; rowIndex < Math.min(allRows.length, 20); rowIndex++) {
    const row = allRows[rowIndex] || [];
    const unitIndex = row.findIndex(value => ownerHeaderMatches(value, OWNER_IMPORT_ALIASES.unit));
    const nameIndex = row.findIndex(value => ownerHeaderMatches(value, OWNER_IMPORT_ALIASES.name));
    if (unitIndex >= 0 && nameIndex >= 0) return { headerRow: rowIndex, headers: row };
  }
  return null;
}

function ownerImportIndex(headers, aliases) {
  return headers.findIndex(value => ownerHeaderMatches(value, aliases));
}

function ownerImportCell(row, index) {
  if (index === undefined || index === null || index < 0) return null;
  const value = row[index];
  return value === undefined ? null : value;
}

function normalizeOwnerDocument(value) {
  const cleaned = cleanImportText(value);
  return cleaned ? cleaned.replace(/\s+/g, '').slice(0, 20) : null;
}

function normalizeOwnerEmail(value) {
  const cleaned = cleanImportText(value).toLowerCase();
  return cleaned || null;
}

function buildOwnerImportMapping(allRows) {
  const header = findOwnerImportHeader(allRows);
  if (!header) {
    return {
      dataStart: 3,
      indexes: {
        unit: 0,
        name: 1,
        participationPct: 2,
        fixedFee: 3,
        fixedNotes: 4,
        document: -1,
        phone: -1,
        email: -1,
      },
      hasParticipationPct: true,
      hasFixedFee: true,
      hasFixedNotes: true,
    };
  }

  const indexes = {
    unit: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.unit),
    name: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.name),
    document: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.document),
    phone: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.phone),
    email: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.email),
    participationPct: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.participationPct),
    fixedFee: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.fixedFee),
    fixedNotes: ownerImportIndex(header.headers, OWNER_IMPORT_ALIASES.fixedNotes),
  };

  return {
    dataStart: header.headerRow + 1,
    indexes,
    hasParticipationPct: indexes.participationPct >= 0,
    hasFixedFee: indexes.fixedFee >= 0,
    hasFixedNotes: indexes.fixedNotes >= 0,
  };
}

function prepareOwnerImportRows(allRows, mapping, userId) {
  const preparedRows = [];
  const errors = [];
  const seenUnits = new Set();

  for (let i = mapping.dataStart; i < allRows.length; i++) {
    const row = allRows[i] || [];
    const rawUnit = ownerImportCell(row, mapping.indexes.unit);
    const rawName = ownerImportCell(row, mapping.indexes.name);

    if (rawUnit === null && rawName === null) continue;

    const rowNumber = i + 1;
    const unitNumber = cleanImportText(rawUnit);
    const name = cleanImportText(rawName);
    const documentNumber = normalizeOwnerDocument(ownerImportCell(row, mapping.indexes.document));
    const phone = cleanImportText(ownerImportCell(row, mapping.indexes.phone)) || null;
    const email = normalizeOwnerEmail(ownerImportCell(row, mapping.indexes.email));

    const rawPct = ownerImportCell(row, mapping.indexes.participationPct);
    const pct = mapping.hasParticipationPct ? parseImportAmount(rawPct) : null;
    const rawFixedFee = ownerImportCell(row, mapping.indexes.fixedFee);
    const fixedFee = mapping.hasFixedFee ? parseImportAmount(rawFixedFee) : null;
    const fixedNotes = mapping.hasFixedNotes
      ? cleanImportText(ownerImportCell(row, mapping.indexes.fixedNotes)) || null
      : null;

    if (!unitNumber || !name ||
        (mapping.hasParticipationPct && rawPct !== null && rawPct !== '' && (pct === null || pct < 0 || pct > 100)) ||
        (mapping.hasFixedFee && rawFixedFee !== null && rawFixedFee !== '' && (fixedFee === null || fixedFee < 0))) {
      errors.push({ row: rowNumber, unit: unitNumber || '—', reason: 'Datos incompletos o inválidos' });
      continue;
    }

    if (seenUnits.has(unitNumber)) {
      errors.push({ row: rowNumber, unit: unitNumber, reason: 'Unidad duplicada en el Excel' });
      continue;
    }
    seenUnits.add(unitNumber);

    preparedRows.push({
      id: newId(),
      name,
      documentNumber,
      email,
      phone,
      unitNumber,
      participationPct: pct,
      fixedFeeOverride: mapping.hasFixedFee ? fixedFee : null,
      fixedFeeNotes: mapping.hasFixedNotes ? fixedNotes : null,
      hasFixedFee: mapping.hasFixedFee,
      hasFixedNotes: mapping.hasFixedNotes,
      userId,
    });
  }

  return { preparedRows, errors };
}

async function bulkUpsertCondoOwners(client, ownerRows) {
  if (!ownerRows.length) return { inserted: 0, updated: 0 };

  const { rows } = await client.query(
    `WITH input AS (
       SELECT *
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id varchar(36),
         name varchar(200),
         document_number varchar(20),
         email varchar(255),
         phone varchar(30),
         unit_number varchar(20),
         participation_pct numeric,
         fixed_fee_override numeric,
         fixed_fee_notes text,
         has_fixed_fee boolean,
         has_fixed_notes boolean,
         user_id varchar(36)
       )
     ),
     updated AS (
       UPDATE condo_owners o
       SET name = i.name,
           document_number = NULLIF(i.document_number, ''),
           email = NULLIF(i.email, ''),
           phone = NULLIF(i.phone, ''),
           participation_pct = COALESCE(i.participation_pct, o.participation_pct),
           fixed_fee_override = CASE WHEN i.has_fixed_fee THEN i.fixed_fee_override ELSE o.fixed_fee_override END,
           fixed_fee_notes = CASE WHEN i.has_fixed_notes THEN i.fixed_fee_notes ELSE o.fixed_fee_notes END,
           is_active = TRUE,
           updated_by = i.user_id
       FROM input i
       WHERE o.unit_number = i.unit_number
       RETURNING o.unit_number
     ),
     inserted AS (
       INSERT INTO condo_owners
         (id, name, document_number, email, phone, unit_number, participation_pct,
          fixed_fee_override, fixed_fee_notes, created_by, updated_by)
       SELECT i.id,
              i.name,
              NULLIF(i.document_number, ''),
              NULLIF(i.email, ''),
              NULLIF(i.phone, ''),
              i.unit_number,
              COALESCE(i.participation_pct, 0),
              CASE WHEN i.has_fixed_fee THEN i.fixed_fee_override ELSE NULL END,
              CASE WHEN i.has_fixed_notes THEN i.fixed_fee_notes ELSE NULL END,
              i.user_id,
              i.user_id
       FROM input i
       WHERE NOT EXISTS (SELECT 1 FROM updated u WHERE u.unit_number = i.unit_number)
       RETURNING unit_number
     )
     SELECT
       (SELECT COUNT(*)::int FROM inserted) AS inserted,
       (SELECT COUNT(*)::int FROM updated) AS updated`,
    [
      JSON.stringify(ownerRows.map(row => ({
        id: row.id,
        name: row.name,
        document_number: row.documentNumber,
        email: row.email,
        phone: row.phone,
        unit_number: row.unitNumber,
        participation_pct: row.participationPct,
        fixed_fee_override: row.fixedFeeOverride,
        fixed_fee_notes: row.fixedFeeNotes,
        has_fixed_fee: row.hasFixedFee,
        has_fixed_notes: row.hasFixedNotes,
        user_id: row.userId,
      }))),
    ]
  );

  return {
    inserted: Number(rows[0]?.inserted || 0),
    updated: Number(rows[0]?.updated || 0),
  };
}

function parseImportMonth(value) {
  const normalized = normalizeImportText(value);
  const month = IMPORT_MONTHS_ES[normalized];
  if (!month) return null;
  return month;
}

function lastDayOfMonthISO(year, month) {
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function pickImportFile(files, preferredFieldNames, filenamePattern) {
  const byField = files.find(file => preferredFieldNames.includes(file.fieldname));
  if (byField) return byField;
  return files.find(file => filenamePattern.test(file.originalname));
}

function findPaymentAmountMatches(amount, payments) {
  if (!amount || amount <= 0) return [];
  return payments.filter(payment => {
    const pending = Math.max(0, Number(payment.totalDue) - Number(payment.amountPaid));
    return payment.paymentStatus !== 'PAID' && Math.abs(pending - amount) <= 0.01;
  });
}

const MOVEMENT_EXCEL_CLOUDINARY_FOLDER = `${cloudinaryRootFolder()}/movimientos/excel`;
const MAX_MOVEMENT_EXCEL_ROWS = 5000;
const MAX_MOVEMENT_EXCEL_COLUMNS = 80;
const MOVEMENT_REQUIRED_COLUMNS = ['Fecha', 'Tipo', 'Monto'];
let bankMovementSchemaReady = null;
let paymentTransactionSchemaReady = null;
let billingDataSchemaReady = null;
let advancePaymentSchemaReady = null;
let ownerBalanceSchemaReady = null;
let discountConfigurationSchemaReady = null;
let agreementInitialPaymentSchemaReady = null;
const MOVEMENT_COLUMN_WEIGHTS = {
  payer_name: 10,
  payer_token: 3,
};
const MOVEMENT_CONCEPT_PREFIXES = [
  /^TRANSFERENCIA\s+(?:DIRECTA|INTERBANCARIA)\s+DE\s+/i,
  /^TRANSFERENCIA\s+DE\s+/i,
  /^TRF\s+(?:DIRECTA|INTERBANCARIA)?\s*DE\s+/i,
  /^DEPOSITO\s+DE\s+/i,
  /^DEP[OÓ]SITO\s+DE\s+/i,
];
const MOVEMENT_NON_PERSON_WORDS = new Set([
  'BANCO', 'DINERS', 'CLUB', 'CORPORAC', 'CORPORACION', 'CIA', 'LTDA',
  'PAG', 'PAGO', 'CNB', 'MCP', 'GYE', 'IVA', 'COM',
]);

async function ensureBankMovementSchema() {
  if (!bankMovementSchemaReady) {
    bankMovementSchemaReady = runCondominiumSchemaSafeguard(`
      ALTER TABLE aliquot_payment_records
        DROP CONSTRAINT IF EXISTS aliquot_payment_records_source_type_check;

      ALTER TABLE aliquot_payment_records
        ADD CONSTRAINT aliquot_payment_records_source_type_check
        CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','BALANCE'));

      ALTER TABLE aliquot_payment_records
        ADD COLUMN IF NOT EXISTS source_reference VARCHAR(120);

      CREATE TABLE IF NOT EXISTS condo_bank_movement_patterns (
        id                VARCHAR(36)   NOT NULL PRIMARY KEY,
        owner_id          VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
        period_id         VARCHAR(36)   REFERENCES condo_expense_periods(id) ON DELETE SET NULL,
        column_name       VARCHAR(80)   NOT NULL,
        normalized_value  TEXT          NOT NULL,
        sample_value      TEXT,
        weight            NUMERIC(6,2)  NOT NULL DEFAULT 1,
        match_count       INTEGER       NOT NULL DEFAULT 1,
        last_matched_at   TIMESTAMPTZ,
        created_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
        updated_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
        created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
        UNIQUE (owner_id, column_name, normalized_value)
      );

      CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_value
        ON condo_bank_movement_patterns(normalized_value);
      CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_owner
        ON condo_bank_movement_patterns(owner_id);
      CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_column_value
        ON condo_bank_movement_patterns(column_name, normalized_value);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_bank_reference
        ON aliquot_payment_records(period_id, source_reference)
        WHERE source_type = 'BANK_MOVEMENT' AND source_reference IS NOT NULL;

      DO $$ BEGIN
        CREATE TRIGGER trg_condo_bank_movement_patterns_updated_at
          BEFORE UPDATE ON condo_bank_movement_patterns FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `).catch((err) => {
      bankMovementSchemaReady = null;
      throw err;
    });
  }
  return bankMovementSchemaReady;
}

async function ensurePaymentTransactionSchema() {
  if (!paymentTransactionSchemaReady) {
    paymentTransactionSchemaReady = runCondominiumSchemaSafeguard(`
      CREATE TABLE IF NOT EXISTS aliquot_payment_transactions (
        id                 VARCHAR(36)   NOT NULL PRIMARY KEY,
        owner_id           VARCHAR(36)   NOT NULL,
        amount             NUMERIC(10,2) NOT NULL CHECK (amount > 0),
        payment_date       DATE          NOT NULL,
        payment_method     VARCHAR(20)   NOT NULL DEFAULT 'UNKNOWN',
        proof_url          TEXT,
        proof_public_id    TEXT,
        notes              TEXT,
        source_type        VARCHAR(20)   NOT NULL DEFAULT 'MANUAL'
                             CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','AGREEMENT_INITIAL')),
        source_reference   VARCHAR(120),
        data_origin        VARCHAR(20)   NOT NULL DEFAULT 'NUBBIK'
                             CHECK (data_origin IN ('LEGACY','NUBBIK')),
        owner_payment_request_id VARCHAR(36),
        registered_by      VARCHAR(36),
        created_by         VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by         VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE SEQUENCE IF NOT EXISTS condo_payment_receipt_number_seq START WITH 1;
      ALTER TABLE aliquot_payment_records ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);
      ALTER TABLE mora_payment_records ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);
      ALTER TABLE owner_payment_requests ADD COLUMN IF NOT EXISTS payment_transaction_id VARCHAR(36);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_profile_id VARCHAR(36);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_profile_type VARCHAR(20);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_identification_type VARCHAR(20);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_identification_number VARCHAR(30);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_name VARCHAR(255);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_email VARCHAR(255);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_phone VARCHAR(30);
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_address TEXT;
      ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS receipt_number BIGINT;
      ALTER TABLE aliquot_payment_transactions ALTER COLUMN receipt_number
        SET DEFAULT nextval('condo_payment_receipt_number_seq');
      ALTER TABLE aliquot_payment_records ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';
      ALTER TABLE aliquot_payment_records ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE mora_payment_records ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';

      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_owner
        ON aliquot_payment_transactions(owner_id, payment_date DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_proof
        ON aliquot_payment_transactions(proof_public_id);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_request
        ON aliquot_payment_transactions(owner_payment_request_id);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_transaction
        ON aliquot_payment_records(transaction_id);
      CREATE INDEX IF NOT EXISTS idx_mora_payment_records_transaction
        ON mora_payment_records(transaction_id);
      CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_transaction
        ON owner_payment_requests(payment_transaction_id);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_data_origin
        ON aliquot_payment_transactions(data_origin);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_billing_profile
        ON aliquot_payment_transactions(billing_profile_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_aliquot_payment_transactions_receipt_number
        ON aliquot_payment_transactions(receipt_number)
        WHERE receipt_number IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_data_origin
        ON aliquot_payment_records(data_origin);
      CREATE INDEX IF NOT EXISTS idx_mora_payment_records_data_origin
        ON mora_payment_records(data_origin);

      DO $$ BEGIN
        CREATE TRIGGER trg_aliquot_payment_transactions_updated_at
          BEFORE UPDATE ON aliquot_payment_transactions FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `).catch((err) => {
      paymentTransactionSchemaReady = null;
      throw err;
    });
  }
  return paymentTransactionSchemaReady;
}

const BILLING_IDENTIFICATION_TYPES = ['CEDULA', 'RUC', 'PASSPORT'];

const billingDataInputSchema = z.object({
  mode: z.enum(['OWNER', 'OTHER']).default('OWNER'),
  identificationType: z.enum(BILLING_IDENTIFICATION_TYPES).nullable().optional(),
  identificationNumber: z.string().trim().max(30).nullable().optional(),
  legalName: z.string().trim().max(255).nullable().optional(),
  email: z.string().trim().max(255).nullable().refine(value => !value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value), 'Correo electrónico inválido').optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
});

function parseBillingDataInput(value) {
  if (value === undefined || value === null || value === '') return null;
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch (_) { throw new AppError('Datos de facturación inválidos.', 400); }
  }
  const data = billingDataInputSchema.parse(parsed);
  if (data.mode === 'OTHER') {
    if (!data.identificationType || !data.identificationNumber || !data.legalName) {
      throw new AppError('Para facturar a otra persona debe indicar tipo, número de identificación y nombre o razón social.', 400);
    }
  }
  return data;
}

function inferBillingIdentificationType(documentNumber) {
  const value = String(documentNumber || '').trim();
  if (/^\d{13}$/.test(value)) return 'RUC';
  if (/^\d{10}$/.test(value)) return 'CEDULA';
  return 'PASSPORT';
}

async function ensureBillingDataSchema() {
  if (!billingDataSchemaReady) {
    billingDataSchemaReady = runCondominiumSchemaSafeguard(`
      CREATE TABLE IF NOT EXISTS condo_billing_profiles (
        id                         VARCHAR(36) NOT NULL PRIMARY KEY,
        owner_id                   VARCHAR(36) NOT NULL UNIQUE REFERENCES condo_owners(id) ON DELETE CASCADE,
        profile_type               VARCHAR(20) NOT NULL DEFAULT 'OWNER' CHECK (profile_type IN ('OWNER','OTHER')),
        identification_type        VARCHAR(20) CHECK (identification_type IN ('CEDULA','RUC','PASSPORT')),
        identification_number      VARCHAR(30),
        legal_name                 VARCHAR(255),
        email                      VARCHAR(255),
        phone                      VARCHAR(30),
        address                    TEXT,
        created_by                 VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by                 VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_condo_billing_profiles_owner ON condo_billing_profiles(owner_id);
      DO $$ BEGIN
        CREATE TRIGGER trg_condo_billing_profiles_updated_at
          BEFORE UPDATE ON condo_billing_profiles FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `).catch((err) => {
      billingDataSchemaReady = null;
      throw err;
    });
  }
  return billingDataSchemaReady;
}

function billingProfilePayload(row) {
  if (!row) return null;
  return {
    id: row.id || null,
    ownerId: row.ownerId || row.owner_id,
    mode: row.profileType || row.profile_type || 'OWNER',
    identificationType: row.identificationType || row.identification_type || null,
    identificationNumber: row.identificationNumber || row.identification_number || null,
    legalName: row.legalName || row.legal_name || null,
    email: row.email || null,
    phone: row.phone || null,
    address: row.address || null,
    createdAt: row.createdAt || row.created_at || null,
    updatedAt: row.updatedAt || row.updated_at || null,
  };
}

async function resolveBillingData(client, { ownerId, input = null, registeredBy }) {
  await ensureBillingDataSchema();
  const [ownerRes, profileRes] = await Promise.all([
    client.query('SELECT id, name, document_number, email, phone FROM condo_owners WHERE id = $1', [ownerId]),
    client.query(`SELECT id, owner_id AS "ownerId", profile_type AS "profileType",
                         identification_type AS "identificationType", identification_number AS "identificationNumber",
                         legal_name AS "legalName", email, phone, address,
                         created_at AS "createdAt", updated_at AS "updatedAt"
                    FROM condo_billing_profiles WHERE owner_id = $1`, [ownerId]),
  ]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  const current = profileRes.rows[0];
  const parsed = parseBillingDataInput(input);

  let data;
  if (!parsed && current) {
    data = billingProfilePayload(current);
  } else if (!parsed || parsed.mode === 'OWNER') {
    const currentOwnerProfile = current?.profileType === 'OWNER' ? current : null;
    data = {
      mode: 'OWNER',
      identificationType: parsed?.identificationType || currentOwnerProfile?.identificationType || inferBillingIdentificationType(owner.document_number),
      identificationNumber: parsed?.identificationNumber || currentOwnerProfile?.identificationNumber || owner.document_number || null,
      legalName: parsed?.legalName || currentOwnerProfile?.legalName || owner.name || null,
      email: parsed?.email || currentOwnerProfile?.email || owner.email || null,
      phone: parsed?.phone || currentOwnerProfile?.phone || owner.phone || null,
      address: parsed?.address || currentOwnerProfile?.address || null,
    };
  } else {
    data = {
      mode: 'OTHER',
      identificationType: parsed.identificationType,
      identificationNumber: parsed.identificationNumber,
      legalName: parsed.legalName,
      email: parsed.email || null,
      phone: parsed.phone || null,
      address: parsed.address || null,
    };
  }

  const normalized = {
    mode: data.mode,
    identificationType: data.identificationType || null,
    identificationNumber: data.identificationNumber || null,
    legalName: data.legalName || null,
    email: data.email || null,
    phone: data.phone || null,
    address: data.address || null,
  };
  const profileId = current?.id || newId();
  await client.query(
    `INSERT INTO condo_billing_profiles
       (id, owner_id, profile_type, identification_type, identification_number, legal_name, email, phone, address, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
     ON CONFLICT (owner_id) DO UPDATE SET
       profile_type = EXCLUDED.profile_type,
       identification_type = EXCLUDED.identification_type,
       identification_number = EXCLUDED.identification_number,
       legal_name = EXCLUDED.legal_name,
       email = EXCLUDED.email,
       phone = EXCLUDED.phone,
       address = EXCLUDED.address,
       updated_by = EXCLUDED.updated_by`,
    [profileId, ownerId, normalized.mode, normalized.identificationType, normalized.identificationNumber,
      normalized.legalName, normalized.email, normalized.phone, normalized.address, registeredBy]
  );
  return { profileId, ...normalized };
}

// Compatibilidad para instalaciones existentes que todavía no han ejecutado
// la migración 045. La migración sigue siendo la fuente de verdad; esta
// salvaguarda evita que una operación financiera falle por tablas ausentes.
async function ensureAdvancePaymentSchema() {
  if (!advancePaymentSchemaReady) {
    advancePaymentSchemaReady = runCondominiumSchemaSafeguard(`
      CREATE TABLE IF NOT EXISTS condo_advance_payments (
        id VARCHAR(36) PRIMARY KEY,
        owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
        payment_date DATE NOT NULL,
        periods_total INTEGER NOT NULL CHECK (periods_total > 0),
        periods_used INTEGER NOT NULL DEFAULT 0 CHECK (periods_used >= 0 AND periods_used <= periods_total),
        base_amount NUMERIC(12,2) NOT NULL CHECK (base_amount > 0),
        gross_amount NUMERIC(12,2) NOT NULL CHECK (gross_amount > 0),
        discount_type VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (discount_type IN ('NONE','PERCENTAGE','FIXED')),
        discount_value NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
        discount_total NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
        final_amount NUMERIC(12,2) NOT NULL CHECK (final_amount >= 0),
        available_amount NUMERIC(12,2) NOT NULL CHECK (available_amount >= 0),
        proof_url TEXT, proof_public_id TEXT, source_reference VARCHAR(120), notes TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PARTIALLY_USED','CONSUMED','CANCELLED')),
        registered_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (discount_total <= base_amount), CHECK (final_amount = gross_amount - discount_total)
      );
      CREATE TABLE IF NOT EXISTS condo_advance_payment_details (
        id VARCHAR(36) PRIMARY KEY,
        advance_payment_id VARCHAR(36) NOT NULL REFERENCES condo_advance_payments(id) ON DELETE RESTRICT,
        payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
        period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
        original_amount NUMERIC(12,2) NOT NULL CHECK (original_amount >= 0),
        discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
        covered_amount NUMERIC(12,2) NOT NULL CHECK (covered_amount >= 0),
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        status VARCHAR(20) NOT NULL DEFAULT 'COVERED' CHECK (status IN ('COVERED','REVERSED')),
        created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(payment_id), UNIQUE(advance_payment_id, period_id),
        CHECK (discount_amount <= original_amount)
      );
      ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS paid_by_advance BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS advance_payment_id VARCHAR(36) REFERENCES condo_advance_payments(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_advance_payments_owner_status ON condo_advance_payments(owner_id, status, payment_date DESC);
      CREATE INDEX IF NOT EXISTS idx_advance_payment_details_advance ON condo_advance_payment_details(advance_payment_id);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payments_advance ON aliquot_payments(advance_payment_id) WHERE paid_by_advance = TRUE;
      DO $$ BEGIN
        CREATE TRIGGER trg_condo_advance_payments_updated_at BEFORE UPDATE ON condo_advance_payments FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
        CREATE TRIGGER trg_condo_advance_payment_details_updated_at BEFORE UPDATE ON condo_advance_payment_details FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `).catch((err) => {
      advancePaymentSchemaReady = null;
      throw err;
    });
  }
  return advancePaymentSchemaReady;
}

// Compatibilidad para instalaciones donde la migración 046 aún no fue
// ejecutada. La migración mantiene la definición canónica de estos objetos.
async function ensureOwnerBalanceSchema() {
  if (!ownerBalanceSchemaReady) {
    ownerBalanceSchemaReady = runCondominiumSchemaSafeguard(`
      CREATE TABLE IF NOT EXISTS condo_owner_balances (
        id VARCHAR(36) PRIMARY KEY,
        owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
        source_transaction_id VARCHAR(36) NOT NULL UNIQUE REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
        original_amount NUMERIC(12,2) NOT NULL CHECK (original_amount > 0),
        available_amount NUMERIC(12,2) NOT NULL CHECK (available_amount >= 0 AND available_amount <= original_amount),
        status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','REVERSED')),
        created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS condo_owner_balance_applications (
        id VARCHAR(36) PRIMARY KEY,
        balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
        payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
        period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
        payment_record_id VARCHAR(36) UNIQUE REFERENCES aliquot_payment_records(id) ON DELETE SET NULL,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        applied_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_condo_owner_balances_available
        ON condo_owner_balances(owner_id, status, created_at) WHERE available_amount > 0;
      CREATE INDEX IF NOT EXISTS idx_condo_owner_balance_applications_balance
        ON condo_owner_balance_applications(balance_id, applied_at DESC);
      CREATE INDEX IF NOT EXISTS idx_condo_owner_balance_applications_payment
        ON condo_owner_balance_applications(payment_id, applied_at DESC);
      ALTER TABLE aliquot_payment_records DROP CONSTRAINT IF EXISTS aliquot_payment_records_source_type_check;
      ALTER TABLE aliquot_payment_records ADD CONSTRAINT aliquot_payment_records_source_type_check
        CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','BALANCE'));
      DO $$ BEGIN
        CREATE TRIGGER trg_condo_owner_balances_updated_at
          BEFORE UPDATE ON condo_owner_balances FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `).catch((err) => {
      ownerBalanceSchemaReady = null;
      throw err;
    });
  }
  return ownerBalanceSchemaReady;
}

// Salvaguarda para instalaciones que aún no han ejecutado la migración 047.
// Una configuración no crea dinero: inmoviliza créditos existentes de saldo a
// favor hasta que se usen en los períodos ordinarios futuros.
async function ensureDiscountConfigurationSchema() {
  await ensurePaymentTransactionSchema();
  await ensureOwnerBalanceSchema();
  if (!discountConfigurationSchemaReady) {
    discountConfigurationSchemaReady = runCondominiumSchemaSafeguard(`
      CREATE TABLE IF NOT EXISTS condo_discount_configurations (
        id VARCHAR(36) PRIMARY KEY,
        owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
        periods_total INTEGER NOT NULL CHECK (periods_total > 0),
        periods_used INTEGER NOT NULL DEFAULT 0 CHECK (periods_used >= 0 AND periods_used <= periods_total),
        base_amount NUMERIC(12,2) NOT NULL CHECK (base_amount > 0),
        gross_amount NUMERIC(12,2) NOT NULL CHECK (gross_amount > 0),
        discount_type VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (discount_type IN ('NONE','PERCENTAGE','FIXED')),
        discount_value NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
        discount_total NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
        reserved_amount NUMERIC(12,2) NOT NULL CHECK (reserved_amount >= 0),
        available_reserved_amount NUMERIC(12,2) NOT NULL CHECK (available_reserved_amount >= 0 AND available_reserved_amount <= reserved_amount),
        notes TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PARTIALLY_USED','CONSUMED','CANCELLED')),
        created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (discount_total <= base_amount), CHECK (reserved_amount = gross_amount - discount_total)
      );
      CREATE TABLE IF NOT EXISTS condo_discount_configuration_reservations (
        id VARCHAR(36) PRIMARY KEY,
        configuration_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configurations(id) ON DELETE RESTRICT,
        balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
        reserved_amount NUMERIC(12,2) NOT NULL CHECK (reserved_amount > 0),
        consumed_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (consumed_amount >= 0 AND consumed_amount <= reserved_amount),
        status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','REVERSED')),
        created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(configuration_id, balance_id)
      );
      CREATE TABLE IF NOT EXISTS condo_discount_configuration_details (
        id VARCHAR(36) PRIMARY KEY,
        configuration_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configurations(id) ON DELETE RESTRICT,
        payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
        period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
        original_amount NUMERIC(12,2) NOT NULL CHECK (original_amount >= 0),
        discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
        covered_amount NUMERIC(12,2) NOT NULL CHECK (covered_amount >= 0),
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        status VARCHAR(20) NOT NULL DEFAULT 'COVERED' CHECK (status IN ('COVERED','REVERSED')),
        created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(payment_id), UNIQUE(configuration_id, period_id),
        CHECK (discount_amount <= original_amount)
      );
      CREATE TABLE IF NOT EXISTS condo_discount_configuration_reservation_applications (
        id VARCHAR(36) PRIMARY KEY,
        detail_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configuration_details(id) ON DELETE RESTRICT,
        reservation_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configuration_reservations(id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(detail_id, reservation_id)
      );
      ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS paid_by_discount_configuration BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS discount_configuration_id VARCHAR(36) REFERENCES condo_discount_configurations(id) ON DELETE SET NULL;
      ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE INDEX IF NOT EXISTS idx_discount_configurations_owner_status ON condo_discount_configurations(owner_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_discount_configuration_reservations_config ON condo_discount_configuration_reservations(configuration_id, status);
      CREATE INDEX IF NOT EXISTS idx_discount_configuration_details_config ON condo_discount_configuration_details(configuration_id, applied_at DESC);
      CREATE INDEX IF NOT EXISTS idx_aliquot_payments_discount_configuration ON aliquot_payments(discount_configuration_id) WHERE paid_by_discount_configuration = TRUE;
      DO $$ BEGIN
        CREATE TRIGGER trg_condo_discount_configurations_updated_at BEFORE UPDATE ON condo_discount_configurations FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
        CREATE TRIGGER trg_condo_discount_configuration_reservations_updated_at BEFORE UPDATE ON condo_discount_configuration_reservations FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
        CREATE TRIGGER trg_condo_discount_configuration_details_updated_at BEFORE UPDATE ON condo_discount_configuration_details FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `).catch((err) => {
      discountConfigurationSchemaReady = null;
      throw err;
    });
  }
  return discountConfigurationSchemaReady;
}

async function ensureAgreementInitialPaymentSchema() {
  await ensurePaymentTransactionSchema();
  await ensureOwnerBalanceSchema();
  if (!agreementInitialPaymentSchemaReady) {
    agreementInitialPaymentSchemaReady = runCondominiumSchemaSafeguard(`
      ALTER TABLE condo_payment_agreements
        ADD COLUMN IF NOT EXISTS original_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS initial_payment_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (initial_payment_amount >= 0),
        ADD COLUMN IF NOT EXISTS notarized_document_url TEXT,
        ADD COLUMN IF NOT EXISTS notarized_document_public_id VARCHAR(255);
      UPDATE condo_payment_agreements SET original_amount=total_amount WHERE original_amount=0;
      CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_balance_applications (
        id VARCHAR(36) PRIMARY KEY,
        agreement_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
        balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        applied_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(agreement_id,balance_id)
      );
      CREATE INDEX IF NOT EXISTS idx_agreement_initial_balance_agreement ON condo_payment_agreement_initial_balance_applications(agreement_id);
      CREATE INDEX IF NOT EXISTS idx_agreement_initial_balance_balance ON condo_payment_agreement_initial_balance_applications(balance_id);
      CREATE TABLE IF NOT EXISTS condo_payment_agreement_balance_applications (
        id VARCHAR(36) PRIMARY KEY,
        agreement_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
        installment_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreement_installments(id) ON DELETE RESTRICT,
        balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        applied_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_agreement
        ON condo_payment_agreement_balance_applications(agreement_id, applied_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_installment
        ON condo_payment_agreement_balance_applications(installment_id);
      CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_balance
        ON condo_payment_agreement_balance_applications(balance_id);
      ALTER TABLE aliquot_payment_transactions DROP CONSTRAINT IF EXISTS aliquot_payment_transactions_source_type_check;
      ALTER TABLE aliquot_payment_transactions ADD CONSTRAINT aliquot_payment_transactions_source_type_check
        CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','AGREEMENT_INITIAL'));
      CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_payment_transactions (
        id VARCHAR(36) PRIMARY KEY,
        agreement_id VARCHAR(36) NOT NULL UNIQUE REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
        transaction_id VARCHAR(36) NOT NULL UNIQUE REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        payment_date DATE NOT NULL,
        created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_transaction
        ON condo_payment_agreement_initial_payment_transactions(transaction_id);
      CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_payment_allocations (
        id VARCHAR(36) PRIMARY KEY,
        initial_payment_transaction_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreement_initial_payment_transactions(id) ON DELETE RESTRICT,
        payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
        period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(initial_payment_transaction_id, payment_id)
      );
      CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_allocation_transaction
        ON condo_payment_agreement_initial_payment_allocations(initial_payment_transaction_id);
      CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_allocation_period
        ON condo_payment_agreement_initial_payment_allocations(period_id);
    `).catch(error => {
      agreementInitialPaymentSchemaReady = null;
      throw error;
    });
  }
  return agreementInitialPaymentSchemaReady;
}

// Las salvaguardas de esquema ejecutan ALTER/CREATE para instalaciones que
// aún no aplicaron sus migraciones. Las pantallas del residente cargan varias
// consultas en paralelo; mantener este orden único evita que dos conexiones
// tomen locks sobre aliquot_payments y aliquot_payment_records en sentido
// contrario durante una primera carga.
async function ensureResidentFinancialSchemas() {
  await ensureCondoBrandingConfigSchema();
  await ensurePaymentTransactionSchema();
  await ensureBillingDataSchema();
  await ensureAdvancePaymentSchema();
  await ensureOwnerBalanceSchema();
  await ensureDiscountConfigurationSchema();
  await ensureAgreementInitialPaymentSchema();
}

function normalizeMovementColumnName(value) {
  return normalizeImportText(value)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function normalizeMovementPatternValue(value, columnName = '') {
  if (value === null || value === undefined) return '';
  return cleanImportText(value)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMovementDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (parsed?.y && parsed?.m && parsed?.d) {
      return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    }
  }
  return normalizeDateToIso(value);
}

function getMovementRowValue(row, names) {
  return importRowValue(row, names);
}

function normalizeMovementReference(value) {
  const reference = cleanImportText(value)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9-]+/g, '');
  return reference || null;
}

function movementReferenceFromRow(row) {
  return normalizeMovementReference(getMovementRowValue(row || {}, ['Documento', 'Referencia', 'Comprobante']));
}

function extractMovementPayerName(concept) {
  let payerName = cleanImportText(concept);
  if (!payerName) return '';
  for (const prefix of MOVEMENT_CONCEPT_PREFIXES) {
    payerName = payerName.replace(prefix, '');
  }
  payerName = payerName
    .replace(/\b(?:CTA|CTE|AHO|AHORROS|CORRIENTE)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = nameTokens(payerName);
  if (tokens.length < 2) return '';
  if (tokens.some(token => MOVEMENT_NON_PERSON_WORDS.has(token))) return '';
  if (tokens.some(token => /\d/.test(token))) return '';
  return payerName;
}

function buildMovementPatternFeatures(rawColumns, { includeTokens = true } = {}) {
  const features = [];
  const seen = new Set();
  const payerName = rawColumns?.payerName ||
    rawColumns?.NombrePagador ||
    extractMovementPayerName(getMovementRowValue(rawColumns || {}, ['Concepto']));
  const normalizedValue = normalizeMovementPatternValue(payerName, 'payer_name');
  if (!normalizedValue || normalizedValue.length < 5 || normalizedValue.length > 220) return features;

  const key = `payer_name\t${normalizedValue}`;
  seen.add(key);
  features.push({
    columnName: 'payer_name',
    normalizedValue,
    displayValue: cleanImportText(payerName),
    weight: MOVEMENT_COLUMN_WEIGHTS.payer_name,
  });

  if (includeTokens) {
    for (const token of nameTokens(payerName)) {
      const tokenKey = `payer_token\t${token}`;
      if (seen.has(tokenKey)) continue;
      seen.add(tokenKey);
      features.push({
        columnName: 'payer_token',
        normalizedValue: token,
        displayValue: token,
        weight: MOVEMENT_COLUMN_WEIGHTS.payer_token,
      });
    }
  }
  return features;
}

function parseMovementExcelTransactions(fileBuffer) {
  const wb = XLSX.read(fileBuffer, { type: 'buffer', cellDates: true, cellFormula: false, cellNF: false });
  const sheetName = wb.SheetNames.find(name => normalizeImportText(name) === 'movimientos') || wb.SheetNames[0];
  if (!sheetName) throw new AppError('El Excel no contiene hojas para importar', 422);

  const ws = wb.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: null, raw: false });
  if (!rows.length) throw new AppError('El Excel no contiene movimientos', 422);
  if (rows.length > MAX_MOVEMENT_EXCEL_ROWS) {
    throw new AppError(`El Excel supera el máximo de ${MAX_MOVEMENT_EXCEL_ROWS} filas`, 400);
  }
  if (Object.keys(rows[0] || {}).length > MAX_MOVEMENT_EXCEL_COLUMNS) {
    throw new AppError(`El Excel supera el máximo de ${MAX_MOVEMENT_EXCEL_COLUMNS} columnas`, 400);
  }
  for (const column of MOVEMENT_REQUIRED_COLUMNS) {
    if (!Object.keys(rows[0] || {}).some(key => normalizeImportText(key) === normalizeImportText(column))) {
      throw new AppError(`El Excel debe incluir la columna ${column}`, 422);
    }
  }

  return rows.map((row, index) => {
    const paymentDate = parseMovementDate(getMovementRowValue(row, ['Fecha']));
    const type = cleanImportText(getMovementRowValue(row, ['Tipo'])).toUpperCase();
    const amount = parseImportAmount(getMovementRowValue(row, ['Monto']));
    const description = cleanImportText(getMovementRowValue(row, ['Concepto']) || '');
    const documentNumber = cleanImportText(getMovementRowValue(row, ['Documento']) || '');
    const movementReference = normalizeMovementReference(documentNumber);
    const payerName = extractMovementPayerName(description);
    return {
      id: `excel-${index + 2}-${documentNumber || index + 1}`,
      rowNumber: index + 2,
      paymentDate,
      amount,
      description,
      movementReference,
      payerName,
      rawColumns: {
        ...Object.fromEntries(Object.entries(row).map(([key, value]) => [cleanImportText(key), value])),
        movementReference,
        payerName,
      },
      type,
    };
  }).filter(transaction =>
    transaction.type === 'C' &&
    /^\d{4}-\d{2}-\d{2}$/.test(transaction.paymentDate || '') &&
    Number.isFinite(transaction.amount) && transaction.amount > 0
  );
}

async function loadPeriodPaymentMatches(periodId) {
  const { rows } = await query(
    `SELECT ap.id AS "paymentId", ap.status AS "paymentStatus",
            ap.aliquot_amount::float AS "aliquotAmount",
            ap.mora_at_billing::float AS "moraAtBilling",
            ap.paid_amount::float AS "amountPaid",
            (ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0))::float AS "totalDue",
            o.id AS "ownerId", o.name AS "ownerName", o.unit_number AS "apartmentNumber"
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     WHERE ap.period_id = $1
     ORDER BY o.unit_number`,
    [periodId]
  );
  return rows;
}

async function loadMovementPatternsForTransactions(transactions) {
  await ensureBankMovementSchema();
  const values = [...new Set(transactions.flatMap(transaction =>
    buildMovementPatternFeatures(transaction.rawColumns).map(feature => feature.normalizedValue)
  ))];
  if (!values.length) return [];
  const { rows } = await query(
    `SELECT owner_id AS "ownerId", column_name AS "columnName",
            normalized_value AS "normalizedValue", weight::float,
            match_count::int AS "matchCount"
     FROM condo_bank_movement_patterns
     WHERE normalized_value = ANY($1)`,
    [values]
  );
  return rows;
}

async function findLearnedSenderMatches(senderName, payments, loadedPatterns = null) {
  const payerName = cleanImportText(senderName);
  if (!payerName) return [];

  const transaction = { rawColumns: { payerName } };
  const patterns = loadedPatterns || await loadMovementPatternsForTransactions([transaction]);
  return uniquePaymentsByOwner(
    scoreMovementPatternMatches(transaction, payments, patterns)
      .filter(candidate => candidate.score >= 2.5)
      .map(candidate => candidate.payment)
  );
}

async function loadExistingBankMovementReferences(periodId) {
  await ensureBankMovementSchema();
  const { rows } = await query(
    `SELECT pr.source_reference AS "sourceReference",
            pr.payment_id AS "paymentId",
            pr.amount::float AS amount,
            pr.payment_date AS "paymentDate",
            o.name AS "ownerName",
            o.unit_number AS "apartmentNumber"
     FROM aliquot_payment_records pr
     JOIN aliquot_payments ap ON ap.id = pr.payment_id
     JOIN condo_owners o ON o.id = pr.owner_id
     WHERE pr.period_id = $1
       AND pr.source_type = 'BANK_MOVEMENT'
       AND pr.source_reference IS NOT NULL`,
    [periodId]
  );
  return new Map(rows.filter(row => row.sourceReference).map(row => [row.sourceReference, row]));
}

function duplicateBankMovementMessage(reference, duplicate) {
  const owner = duplicate?.ownerName || 'un propietario';
  const unit = duplicate?.apartmentNumber || 'sin unidad';
  return `El movimiento con referencia ${reference} ya fue registrado en ${owner}, depa ${unit}.`;
}

function scoreMovementPatternMatches(transaction, payments, patterns) {
  const paymentByOwner = new Map(payments.map(payment => [payment.ownerId, payment]));
  const patternMap = new Map();
  const ownerCountByPattern = new Map();
  for (const pattern of patterns) {
    const key = `${pattern.columnName}\t${pattern.normalizedValue}`;
    if (!patternMap.has(key)) patternMap.set(key, []);
    patternMap.get(key).push(pattern);
    if (!ownerCountByPattern.has(key)) ownerCountByPattern.set(key, new Set());
    ownerCountByPattern.get(key).add(pattern.ownerId);
  }

  const scores = new Map();
  for (const feature of buildMovementPatternFeatures(transaction.rawColumns)) {
    const key = `${feature.columnName}\t${feature.normalizedValue}`;
    const ownerCount = ownerCountByPattern.get(key)?.size || 0;
    const isIdentitySignal = feature.columnName === 'payer_name' ||
      feature.columnName === 'payer_token';
    if (!isIdentitySignal && ownerCount > 3) continue;
    const matches = patternMap.get(key) || [];
    for (const pattern of matches) {
      if (!paymentByOwner.has(pattern.ownerId)) continue;
      const confidenceBoost = 1 + Math.min(1, Math.log1p(Number(pattern.matchCount || 0)) / 4);
      const score = feature.weight * Number(pattern.weight || 1) * confidenceBoost;
      scores.set(pattern.ownerId, (scores.get(pattern.ownerId) || 0) + score);
    }
  }

  return [...scores.entries()]
    .map(([ownerId, score]) => ({ payment: paymentByOwner.get(ownerId), score }))
    .filter(candidate => candidate.payment)
    .sort((first, second) => second.score - first.score);
}

function buildMovementMatches(transaction, payments, patterns) {
  const directMatches = transaction.payerName
    ? findOwnerMatches(transaction.payerName, payments)
    : [];
  if (directMatches.length === 1) {
    return {
      matches: directMatches.map(toOcrOwnerMatch),
      suggestedMatches: [],
      matchConfidence: 0.9,
      matchReason: 'Nombre encontrado en concepto',
    };
  }

  const patternCandidates = scoreMovementPatternMatches(transaction, payments, patterns);
  const top = patternCandidates[0];
  const second = patternCandidates[1];
  if (top && top.score >= 5 && (!second || top.score >= second.score + 1.5)) {
    return {
      matches: [top.payment].map(toOcrOwnerMatch),
      suggestedMatches: [],
      matchConfidence: Math.min(0.96, 0.6 + top.score / 30),
      matchReason: 'Nombre del pagador aprendido',
    };
  }
  if (top && top.score >= 2.5) {
    return {
      matches: [],
      suggestedMatches: [top.payment].map(toOcrOwnerMatch),
      matchConfidence: Math.min(0.82, 0.45 + top.score / 30),
      matchReason: 'Nombre del pagador similar',
    };
  }
  if (directMatches.length > 1) {
    return {
      matches: directMatches.map(toOcrOwnerMatch),
      suggestedMatches: [],
      matchConfidence: 0.55,
      matchReason: 'Coincidencia ambigua por nombre',
    };
  }

  const amountMatches = findPaymentAmountMatches(transaction.amount, payments);
  return {
    matches: [],
    suggestedMatches: amountMatches.map(toOcrOwnerMatch),
    matchConfidence: amountMatches.length === 1 ? 0.45 : 0.2,
    matchReason: amountMatches.length ? 'Coincidencia por monto pendiente' : 'Sin coincidencias previas',
  };
}

async function learnBankMovementPatterns(client, { ownerId, periodId, movementRowData, registeredBy }) {
  await ensureBankMovementSchema();
  const features = buildMovementPatternFeatures(movementRowData || {});
  for (const feature of features) {
    const weight = Math.max(0.1, Math.min(10, feature.weight));
    await client.query(
      `INSERT INTO condo_bank_movement_patterns
         (id, owner_id, period_id, column_name, normalized_value, sample_value,
          weight, match_count, last_matched_at, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,1,NOW(),$8,$8)
       ON CONFLICT (owner_id, column_name, normalized_value)
       DO UPDATE SET
         sample_value = EXCLUDED.sample_value,
         weight = GREATEST(condo_bank_movement_patterns.weight, EXCLUDED.weight),
         match_count = condo_bank_movement_patterns.match_count + 1,
         last_matched_at = NOW(),
         period_id = EXCLUDED.period_id,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [
        newId(), ownerId, periodId, feature.columnName, feature.normalizedValue,
        feature.displayValue || feature.normalizedValue, weight, registeredBy,
      ]
    );
  }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const isActiveAliquotEmailJob = (job) => job && ['QUEUED', 'RUNNING'].includes(job.status);

async function cleanupInterruptedAliquotEmailJobs(periodId) {
  await query(
    `UPDATE aliquot_payments
     SET email_send_status = 'FAILED',
         email_last_error = 'Proceso interrumpido',
         updated_at = NOW()
     WHERE period_id = $1
       AND email_send_status IN ('QUEUED', 'SENDING')
       AND COALESCE(email_last_attempt_at, updated_at) < NOW() - ($2 * INTERVAL '1 minute')`,
    [periodId, ALIQUOT_EMAIL_STALE_MINUTES]
  );
}

async function getAliquotEmailJobCounts(periodId, batchId = null) {
  const params = [periodId];
  const batchFilter = batchId ? 'AND email_batch_id = $2' : '';
  if (batchId) params.push(batchId);
  const { rows } = await query(
    `SELECT
       COUNT(*) FILTER (WHERE email_send_status = 'SENT')::int AS sent,
       COUNT(*) FILTER (WHERE email_send_status = 'FAILED')::int AS failed,
       COUNT(*) FILTER (WHERE email_send_status = 'QUEUED')::int AS queued,
       COUNT(*) FILTER (WHERE email_send_status = 'SENDING')::int AS sending,
       COUNT(*) FILTER (WHERE email_send_status = 'SKIPPED_NO_EMAIL')::int AS skipped,
       COUNT(*) FILTER (WHERE email_send_status = 'NOT_SENT')::int AS not_sent
     FROM aliquot_payments
     WHERE period_id = $1 ${batchFilter}`,
    params
  );
  const counts = rows[0] || {};
  return {
    sent: Number(counts.sent || 0),
    failed: Number(counts.failed || 0),
    queued: Number(counts.queued || 0),
    sending: Number(counts.sending || 0),
    skipped: Number(counts.skipped || 0),
    notSent: Number(counts.not_sent || 0),
  };
}

async function buildAliquotEmailJobStatus(periodId) {
  await cleanupInterruptedAliquotEmailJobs(periodId);
  const job = aliquotEmailJobs.get(periodId) || null;
  const counts = await getAliquotEmailJobCounts(periodId, job?.batchId || null);
  const activeTotal = job
    ? job.total
    : counts.sent + counts.failed + counts.queued + counts.sending + counts.skipped + counts.notSent;
  return {
    jobId: job?.jobId || null,
    batchId: job?.batchId || null,
    status: job?.status || 'IDLE',
    total: activeTotal,
    sent: counts.sent,
    failed: counts.failed,
    queued: counts.queued + counts.sending,
    skipped: counts.skipped,
    startedAt: job?.startedAt || null,
    finishedAt: job?.finishedAt || null,
  };
}

function retryDelayFromError(err) {
  if (err?.statusCode !== 429 && err?.responseCode !== 454 && err?.responseCode !== 421) return 0;
  const retryAfter = Number(err.retryAfterSeconds || 0);
  const seconds = retryAfter > 0 ? Math.min(retryAfter, 120) : 60;
  return seconds * 1000;
}

function safeAliquotEmailError(error) {
  const responseCode = Number(error?.responseCode || error?.statusCode || 0);

  if ([421, 429, 454].includes(responseCode)) {
    return 'El servicio de correo limitó temporalmente el envío. Intenta nuevamente en unos minutos.';
  }

  if ([534, 535].includes(responseCode)) {
    return 'No se pudo autenticar el servicio de correo. Contacta al administrador.';
  }

  if (responseCode >= 500) {
    return 'El proveedor de correo no pudo procesar el mensaje. Intenta nuevamente.';
  }

  if (responseCode >= 400) {
    return 'No se pudo enviar el correo al destinatario.';
  }

  return 'No se pudo enviar el correo. Intenta nuevamente.';
}

async function markAliquotEmailAttempt(paymentId, { dispatchId, batchId, senderUserId, recipient }) {
  await query(
    `UPDATE aliquot_payments
     SET email_send_status = 'SENDING',
         email_dispatch_id = $1,
         email_batch_id = $2,
         email_sent_by = $3,
         email_last_recipient = $4,
         email_last_attempt_at = NOW(),
         email_attempt_count = COALESCE(email_attempt_count, 0) + 1,
         email_last_error = NULL,
         updated_by = $3
     WHERE id = $5`,
    [dispatchId, batchId, senderUserId, recipient, paymentId]
  );
}

async function markAliquotEmailSuccess(paymentId, { dispatchId, batchId, senderUserId, recipient }) {
  await query(
    `UPDATE aliquot_payments
     SET email_send_status = 'SENT',
         email_dispatch_id = $1,
         email_batch_id = $2,
         email_sent_at = NOW(),
         email_last_error = NULL,
         email_sent_by = $3,
         email_last_recipient = $4,
         updated_by = $3
     WHERE id = $5`,
    [dispatchId, batchId, senderUserId, recipient, paymentId]
  );
}

async function markAliquotEmailFailure(paymentId, { dispatchId, batchId, senderUserId, recipient, error }) {
  await query(
    `UPDATE aliquot_payments
     SET email_send_status = 'FAILED',
         email_dispatch_id = $1,
         email_batch_id = $2,
         email_last_error = $3,
         email_sent_by = $4,
         email_last_recipient = $5,
         updated_by = $4
     WHERE id = $6`,
    [dispatchId, batchId, safeAliquotEmailError(error), senderUserId, recipient, paymentId]
  );
}

async function sendAliquotEmailWithTracking(payment, { senderUserId, batchId, sharedPeriodPdfs, includeBalance = true }) {
  const dispatchId = newId();
  const recipient = payment.owner_email;
  const attachments = await buildAliquotEmailAttachments(payment, sharedPeriodPdfs, { includeBalance });

  for (let attempt = 0; attempt < 2; attempt++) {
    await markAliquotEmailAttempt(payment.id, { dispatchId, batchId, senderUserId, recipient });
    try {
      await sendAliquotEmail(payment, attachments);
      await markAliquotEmailSuccess(payment.id, { dispatchId, batchId, senderUserId, recipient });
      return;
    } catch (err) {
      const retryDelay = attempt === 0 ? retryDelayFromError(err) : 0;
      if (retryDelay > 0) {
        await sleep(retryDelay);
        continue;
      }
      await markAliquotEmailFailure(payment.id, { dispatchId, batchId, senderUserId, recipient, error: err });
      throw err;
    }
  }
}

async function loadAliquotEmailBatchPayments(periodId, batchId) {
  const { rows } = await query(
    `SELECT ap.*, o.name AS owner_name, o.email AS owner_email, o.unit_number,
            o.participation_pct, o.mora_amount::float AS owner_mora_amount,
            cep.month, cep.year, cep.total_expenses,
            cep.total_provisions, cep.grand_total,
            cep.billing_mode, cep.default_fixed_fee,
            cfg.name AS condo_name, cfg.admin_email AS condo_admin_email,
            cfg.module_label, cfg.unit_label, cfg.unit_label_short, cfg.unit_placeholder
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     LEFT JOIN condo_config cfg ON TRUE
     WHERE ap.period_id = $1
       AND ap.email_batch_id = $2
       AND ap.email_send_status = 'QUEUED'
       AND o.email IS NOT NULL
       AND ap.status IN ('PENDING', 'PARTIAL', 'OVERDUE')
     ORDER BY o.unit_number`,
    [periodId, batchId]
  );
  return rows;
}

async function runAliquotEmailJob(periodId) {
  const job = aliquotEmailJobs.get(periodId);
  if (!job) return;

  job.status = 'RUNNING';
  try {
    const payments = await loadAliquotEmailBatchPayments(periodId, job.batchId);
    const includeBalance = job.includeBalance !== false;
    const sharedPeriodPdfs = payments.length
      ? {
          periodSummaryData: await getPeriodSummaryPdfData(payments[0].period_id),
          previousBalancePdf: includeBalance
            ? await buildBalancePdfBuffer(previousMonthOf(payments[0].year, payments[0].month))
            : null,
        }
      : null;

    for (const payment of payments) {
      try {
        await sendAliquotEmailWithTracking(payment, {
          senderUserId: job.senderUserId,
          batchId: job.batchId,
          sharedPeriodPdfs,
          includeBalance,
        });
      } catch (err) {
        console.error(`[aliquot-email-job] Error al enviar ${payment.id}:`, err.message);
      }
      if (payment !== payments[payments.length - 1]) await sleep(ALIQUOT_EMAIL_DELAY_MS);
    }

    const counts = await getAliquotEmailJobCounts(periodId, job.batchId);
    job.status = counts.failed > 0 ? 'DONE_WITH_ERRORS' : 'DONE';
  } catch (err) {
    job.status = 'FAILED';
    console.error(`[aliquot-email-job] Error en lote ${job.jobId}:`, err.message);
  } finally {
    job.finishedAt = new Date().toISOString();
  }
}

// Un PDF de movimientos puede respaldar varios pagos. Solo se elimina del
// bucket cuando ninguna alícuota ni abono a mora conserva una referencia.
async function deleteProofIfUnreferenced(publicId) {
  if (!publicId) return;
  const { rows } = await query(
     `SELECT EXISTS (
       SELECT 1 FROM aliquot_payments WHERE proof_public_id = $1
       UNION ALL
       SELECT 1 FROM aliquot_payment_transactions WHERE proof_public_id = $1
       UNION ALL
       SELECT 1 FROM aliquot_payment_records WHERE proof_public_id = $1
       UNION ALL
       SELECT 1 FROM mora_payment_records WHERE proof_public_id = $1
       UNION ALL
       SELECT 1 FROM owner_payment_requests WHERE proof_public_id = $1
     ) AS referenced`,
    [publicId]
  );
  if (!rows[0].referenced) await deleteFromCloudinary(publicId);
}

function toOcrOwnerMatch(row, matchReason = null) {
  return {
    paymentId: row.paymentId,
    paymentStatus: row.paymentStatus,
    aliquotAmount: row.aliquotAmount,
    moraAtBilling: row.moraAtBilling,
    amountPaid: row.amountPaid,
    totalDue: row.totalDue,
    owner: {
      id: row.ownerId,
      fullName: row.ownerName,
      apartmentNumber: row.apartmentNumber,
    },
    ...(matchReason ? { matchReason } : {}),
  };
}

// Aplica un abono a mora siguiendo FIFO: primero el período con deuda más
// antiguo. Cada tramo queda auditado y enlazado a la alícuota que lo originó.
async function applyMoraPayment(client, {
  ownerId, amount, paymentDate, paymentType, sourceAliquotPaymentId = null,
  aliquotPaymentRecordId = null,
  transactionId = null,
  proofUrl = null, proofPublicId = null, notes = null, registeredBy, dataOrigin = null,
}) {
  const debtsRes = await client.query(
    `SELECT ap.id, ap.aliquot_amount::float AS aliquot_amount, ap.paid_amount::float AS paid_amount,
            (ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0))::float AS period_due
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
      WHERE ap.owner_id = $1
       AND (ap.status = 'OVERDUE' OR (ap.status = 'PARTIAL' AND cep.status = 'CLOSED'))
     ORDER BY cep.year ASC, cep.month ASC
     FOR UPDATE OF ap`,
    [ownerId]
  );

  let remaining = amount;
  const recordIds = [];
  for (const debt of debtsRes.rows) {
    const pending = Math.max(0, debt.period_due - debt.paid_amount);
    if (pending <= 0.01 || remaining <= 0.01) continue;

    const applied = Math.min(remaining, pending);
    const newPaid = debt.paid_amount + applied;
    const debtStatus = newPaid >= debt.period_due - 0.01
      ? 'PAID'
      : 'PARTIAL';
    await client.query(
      'UPDATE aliquot_payments SET paid_amount = $1, status = $2, payment_date = $3, updated_by = $4 WHERE id = $5',
      [newPaid, debtStatus, paymentDate, registeredBy, debt.id]
    );

    const recordId = newId();
    await client.query(
      `INSERT INTO mora_payment_records
         (id, owner_id, transaction_id, debt_payment_id, aliquot_payment_id, aliquot_payment_record_id, amount, payment_date, payment_type,
          proof_url, proof_public_id, notes, data_origin, registered_by, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
         COALESCE($14::text, CASE
           WHEN (SELECT operation_start_date FROM condo_config LIMIT 1) IS NOT NULL
            AND $8::date < (SELECT operation_start_date FROM condo_config LIMIT 1) THEN 'LEGACY'
           ELSE 'NUBBIK'
         END),
         $13,$13,$13)`,
      [recordId, ownerId, transactionId, debt.id, sourceAliquotPaymentId,
       aliquotPaymentRecordId, applied, paymentDate, paymentType, proofUrl, proofPublicId, notes, registeredBy, dataOrigin]
    );
    recordIds.push(recordId);
    remaining -= applied;
  }

  // Puede existir mora ajustada manualmente y sin período fuente. Se conserva
  // el abono, explícitamente marcado como tal, en lugar de perder trazabilidad.
  if (remaining > 0.01) {
    const recordId = newId();
    await client.query(
      `INSERT INTO mora_payment_records
         (id, owner_id, transaction_id, debt_payment_id, aliquot_payment_id, aliquot_payment_record_id, amount, payment_date, payment_type,
          proof_url, proof_public_id, notes, data_origin, registered_by, created_by, updated_by)
       VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10,$11,
         COALESCE($13::text, CASE
           WHEN (SELECT operation_start_date FROM condo_config LIMIT 1) IS NOT NULL
            AND $7::date < (SELECT operation_start_date FROM condo_config LIMIT 1) THEN 'LEGACY'
           ELSE 'NUBBIK'
         END),
         $12,$12,$12)`,
      [recordId, ownerId, transactionId, sourceAliquotPaymentId, aliquotPaymentRecordId, remaining, paymentDate, paymentType,
       proofUrl, proofPublicId, [notes, 'Abono a mora sin período asociado'].filter(Boolean).join(' — '), registeredBy, dataOrigin]
    );
    recordIds.push(recordId);
  }

  await client.query(
    'UPDATE condo_owners SET mora_amount = GREATEST(0, mora_amount - $1), updated_by = $2 WHERE id = $3',
    [amount, registeredBy, ownerId]
  );
  invalidateCondoPeriodsCache();
  return recordIds;
}

// Aplica una transferencia únicamente a cuotas vencidas de convenio. El
// estado "VENCIDO" se deriva de la fecha límite al consultar; no depende de
// un cron ni modifica la deuda original que ya fue liquidada legalmente al
// crear el convenio.
async function applyAgreementPayment(client, { ownerId, amount, paymentDate, transactionId, registeredBy }) {
  if (amount <= 0.01) return [];
  const { rows } = await client.query(
    `SELECT i.*, a.agreement_number
     FROM condo_payment_agreement_installments i
     JOIN condo_payment_agreements a ON a.id = i.agreement_id
     WHERE a.owner_id = $1 AND a.status = 'ACTIVE'
       AND i.status IN ('PENDING', 'PARTIAL')
       AND i.due_date < CURRENT_DATE
     ORDER BY i.due_date ASC, i.installment_no ASC
     FOR UPDATE OF i, a`,
    [ownerId]
  );
  let remaining = Number(amount);
  const applications = [];
  for (const installment of rows) {
    if (remaining <= 0.01) break;
    const pending = Math.max(0, Number(installment.amount) - Number(installment.paid_amount));
    if (pending <= 0.01) continue;
    const applied = Math.min(remaining, pending);
    const paid = Number(installment.paid_amount) + applied;
    const status = paid >= Number(installment.amount) - 0.01 ? 'PAID' : 'PARTIAL';
    await client.query(
      `UPDATE condo_payment_agreement_installments
       SET paid_amount = $1, status = $2, updated_by = $3 WHERE id = $4`,
      [paid, status, registeredBy, installment.id]
    );
    const applicationId = newId();
    await client.query(
      `INSERT INTO condo_payment_agreement_applications
       (id, transaction_id, installment_id, amount, payment_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [applicationId, transactionId, installment.id, applied, paymentDate, registeredBy]
    );
    applications.push({ id: applicationId, installmentId: installment.id, amount: applied });
    remaining -= applied;
  }
  await client.query(
    `UPDATE condo_payment_agreements a SET status = 'COMPLETED', updated_by = $1
     WHERE a.owner_id = $2 AND a.status = 'ACTIVE'
       AND NOT EXISTS (
         SELECT 1 FROM condo_payment_agreement_installments i
         WHERE i.agreement_id = a.id AND i.paid_amount < i.amount - 0.01
       )`,
    [registeredBy, ownerId]
  );
  return applications;
}

// El saldo a favor ya corresponde a dinero recibido. Esta operación no crea
// otra transacción: consume créditos libres FIFO y los aplica, de forma
// explícita, a las cuotas del convenio FIFO, aun cuando no estén vencidas.
async function applyOwnerBalanceToAgreement(client, { agreementId, ownerId, amount, userId }) {
  const requestedAmount = roundMoney(amount);
  if (requestedAmount <= 0.01) throw new AppError('El monto a aplicar debe ser mayor a cero.', 400);

  const installmentsRes = await client.query(
    `SELECT id, installment_no, due_date, amount::float AS amount, paid_amount::float AS paid_amount
       FROM condo_payment_agreement_installments
      WHERE agreement_id=$1 AND status IN ('PENDING','PARTIAL')
      ORDER BY due_date ASC, installment_no ASC
      FOR UPDATE`,
    [agreementId]
  );
  const installments = installmentsRes.rows;
  const agreementPending = roundMoney(installments.reduce(
    (total, installment) => total + Math.max(0, Number(installment.amount) - Number(installment.paid_amount)), 0
  ));
  if (agreementPending <= 0.01) throw new AppError('El convenio no tiene cuotas pendientes.', 400);
  if (requestedAmount > agreementPending + 0.01) {
    throw new AppError(`El monto supera el saldo pendiente del convenio ($${agreementPending.toFixed(2)}).`, 400);
  }

  const balancesRes = await client.query(
    `SELECT id, available_amount::float AS available_amount
       FROM condo_owner_balances
      WHERE owner_id=$1 AND status='ACTIVE' AND available_amount > .01
      ORDER BY created_at ASC, id ASC
      FOR UPDATE`,
    [ownerId]
  );
  const balances = balancesRes.rows.map(balance => ({ ...balance, remaining: Number(balance.available_amount) }));
  const availableBalance = roundMoney(balances.reduce((total, balance) => total + balance.remaining, 0));
  if (requestedAmount > availableBalance + 0.01) {
    throw new AppError(`El saldo a favor disponible no cubre el monto indicado ($${availableBalance.toFixed(2)} disponible).`, 400);
  }

  let remaining = requestedAmount;
  let balanceIndex = 0;
  const applications = [];
  for (const installment of installments) {
    if (remaining <= 0.01) break;
    let installmentPending = roundMoney(Math.max(0, Number(installment.amount) - Number(installment.paid_amount)));
    let installmentApplied = 0;
    while (installmentPending > 0.01 && remaining > 0.01) {
      const balance = balances[balanceIndex];
      if (!balance) throw new AppError('No existe saldo a favor suficiente para completar la aplicación.', 409);
      const applied = roundMoney(Math.min(installmentPending, remaining, balance.remaining));
      if (applied <= 0.01) {
        balanceIndex += 1;
        continue;
      }
      balance.remaining = roundMoney(balance.remaining - applied);
      await client.query(
        `UPDATE condo_owner_balances
            SET available_amount=$1,status=$2,updated_by=$3
          WHERE id=$4`,
        [balance.remaining, balance.remaining <= 0.01 ? 'CONSUMED' : 'ACTIVE', userId, balance.id]
      );
      const applicationId = newId();
      await client.query(
        `INSERT INTO condo_payment_agreement_balance_applications
           (id,agreement_id,installment_id,balance_id,amount,applied_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [applicationId, agreementId, installment.id, balance.id, applied, userId]
      );
      applications.push({ id: applicationId, installmentId: installment.id, balanceId: balance.id, amount: applied });
      installmentPending = roundMoney(installmentPending - applied);
      installmentApplied = roundMoney(installmentApplied + applied);
      remaining = roundMoney(remaining - applied);
      if (balance.remaining <= 0.01) balanceIndex += 1;
    }
    if (installmentApplied <= 0.01) continue;
    const paidAmount = roundMoney(Number(installment.paid_amount) + installmentApplied);
    await client.query(
      `UPDATE condo_payment_agreement_installments
          SET paid_amount=$1,status=$2,updated_by=$3
        WHERE id=$4`,
      [paidAmount, paidAmount >= Number(installment.amount) - 0.01 ? 'PAID' : 'PARTIAL', userId, installment.id]
    );
  }

  await client.query(
    `UPDATE condo_payment_agreements
        SET status='COMPLETED',updated_by=$1
      WHERE id=$2 AND status='ACTIVE'
        AND NOT EXISTS (
          SELECT 1 FROM condo_payment_agreement_installments
           WHERE agreement_id=$2 AND paid_amount < amount - .01
        )`,
    [userId, agreementId]
  );
  return { applications, balanceUsed: roundMoney(requestedAmount - remaining), remainingBalance: roundMoney(availableBalance - requestedAmount) };
}

async function getPayableAgreementBalance(db, ownerId) {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(GREATEST(0, i.amount - i.paid_amount)), 0)::float AS amount
     FROM condo_payment_agreement_installments i
     JOIN condo_payment_agreements a ON a.id = i.agreement_id
     WHERE a.owner_id = $1 AND a.status = 'ACTIVE'
       AND i.status IN ('PENDING', 'PARTIAL')
       AND i.due_date < CURRENT_DATE`,
    [ownerId]
  );
  return Number(rows[0]?.amount || 0);
}

async function createAliquotPaymentTransaction(client, {
  ownerId, amount, paymentDate, paymentMethod = 'UNKNOWN',
  proofUrl = null, proofPublicId = null, notes = null,
  sourceType = 'MANUAL', sourceReference = null,
  ownerPaymentRequestId = null, registeredBy, dataOrigin = null, billingData = null,
}) {
  await ensurePaymentTransactionSchema();
  const billing = await resolveBillingData(client, {
    ownerId,
    input: billingData,
    registeredBy,
  });
  const transactionId = newId();
  await client.query(
    `INSERT INTO aliquot_payment_transactions
       (id, owner_id, amount, payment_date, payment_method, proof_url,
        proof_public_id, notes, source_type, source_reference,
        data_origin, owner_payment_request_id, registered_by, created_by, updated_by,
        billing_profile_id, billing_profile_type, billing_identification_type,
        billing_identification_number, billing_name, billing_email, billing_phone, billing_address)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
       COALESCE($13::text, CASE
         WHEN (SELECT operation_start_date FROM condo_config LIMIT 1) IS NOT NULL
          AND $4::date < (SELECT operation_start_date FROM condo_config LIMIT 1) THEN 'LEGACY'
         ELSE 'NUBBIK'
       END),
       $11,$12,$12,$12,$14,$15,$16,$17,$18,$19,$20,$21)`,
    [
      transactionId, ownerId, amount, paymentDate, paymentMethod, proofUrl,
      proofPublicId, notes, sourceType, sourceReference, ownerPaymentRequestId,
      registeredBy, dataOrigin, billing.profileId, billing.mode,
      billing.identificationType, billing.identificationNumber, billing.legalName,
      billing.email, billing.phone, billing.address,
    ]
  );
  return transactionId;
}

async function createAliquotPaymentRecord(client, {
  paymentId, ownerId, periodId, amount, amountForPeriod = 0, amountForMora = 0,
  paymentDate, proofUrl = null, proofPublicId = null, notes = null,
  sourceType = 'MANUAL', sourceReference = null, transactionId = null, registeredBy, dataOrigin = null,
}) {
  await ensurePaymentTransactionSchema();
  await ensureBankMovementSchema();
  const recordId = newId();
  await client.query(
    `INSERT INTO aliquot_payment_records
       (id, transaction_id, payment_id, owner_id, period_id, amount, amount_for_period,
        amount_for_mora, payment_date, proof_url, proof_public_id, notes,
        source_type, source_reference, data_origin, registered_by, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
       COALESCE($16::text, CASE
         WHEN (SELECT operation_start_date FROM condo_config LIMIT 1) IS NOT NULL
          AND $9::date < (SELECT operation_start_date FROM condo_config LIMIT 1) THEN 'LEGACY'
         ELSE 'NUBBIK'
       END),
       $15,$15,$15)`,
    [
      recordId, transactionId, paymentId, ownerId, periodId, amount, amountForPeriod,
      amountForMora, paymentDate, proofUrl, proofPublicId, notes,
      sourceType, sourceReference, registeredBy, dataOrigin,
    ]
  );
  invalidateCondoPeriodsCache();
  return recordId;
}

async function createOwnerBalance(client, { ownerId, sourceTransactionId, amount, userId }) {
  const creditAmount = roundMoney(amount);
  if (creditAmount <= 0.01) return null;
  await ensureOwnerBalanceSchema();
  const id = newId();
  await client.query(
    `INSERT INTO condo_owner_balances
       (id, owner_id, source_transaction_id, original_amount, available_amount, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$4,$5,$5)`,
    [id, ownerId, sourceTransactionId, creditAmount, userId]
  );
  return { id, amount: creditAmount };
}

async function getOwnerBalanceAvailable(db, ownerId) {
  await ensureOwnerBalanceSchema();
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(available_amount), 0)::float AS amount
       FROM condo_owner_balances
      WHERE owner_id = $1 AND status = 'ACTIVE' AND available_amount > .01`,
    [ownerId]
  );
  return Number(rows[0]?.amount || 0);
}

// Consume créditos de saldo a favor por antigüedad y deja tanto el abono a la
// alícuota como el vínculo de auditoría con el crédito de origen.
async function applyOwnerBalancesToPeriod(client, { periodId, userId }) {
  await ensureOwnerBalanceSchema();
  const payments = await client.query(
    `SELECT ap.id, ap.owner_id, ap.paid_amount::float AS paid_amount,
            (ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0))::float AS total_due
       FROM aliquot_payments ap
      WHERE ap.period_id = $1 AND ap.status IN ('PENDING', 'PARTIAL')
      ORDER BY ap.owner_id
      FOR UPDATE OF ap`,
    [periodId]
  );
  const paymentDate = new Date().toISOString().slice(0, 10);
  let applications = 0;
  for (const payment of payments.rows) {
    let pending = Math.max(0, Number(payment.total_due) - Number(payment.paid_amount));
    if (pending <= 0.01) continue;
    const balances = await client.query(
      `SELECT * FROM condo_owner_balances
        WHERE owner_id = $1 AND status = 'ACTIVE' AND available_amount > .01
        ORDER BY created_at, id
        FOR UPDATE`,
      [payment.owner_id]
    );
    for (const balance of balances.rows) {
      if (pending <= 0.01) break;
      const amount = roundMoney(Math.min(pending, Number(balance.available_amount || 0)));
      if (amount <= 0.01) continue;
      const paidAmount = roundMoney(Number(payment.paid_amount) + amount);
      const status = paidAmount >= Number(payment.total_due) - 0.01 ? 'PAID' : 'PARTIAL';
      const nextAvailable = roundMoney(Number(balance.available_amount) - amount);
      await client.query(
        `UPDATE aliquot_payments
            SET paid_amount = $1, payment_date = $2, status = $3,
                notes = CONCAT_WS(E'\\n', notes, 'Aplicado automáticamente desde saldo a favor'),
                updated_by = $4
          WHERE id = $5`,
        [paidAmount, paymentDate, status, userId, payment.id]
      );
      await client.query(
        `UPDATE condo_owner_balances
            SET available_amount = $1, status = $2, updated_by = $3
          WHERE id = $4`,
        [Math.max(0, nextAvailable), nextAvailable <= 0.01 ? 'CONSUMED' : 'ACTIVE', userId, balance.id]
      );
      const recordId = await createAliquotPaymentRecord(client, {
        paymentId: payment.id,
        ownerId: payment.owner_id,
        periodId,
        amount,
        amountForPeriod: amount,
        paymentDate,
        notes: 'Aplicación automática de saldo a favor.',
        sourceType: 'BALANCE',
        transactionId: balance.source_transaction_id,
        registeredBy: userId,
      });
      await client.query(
        `INSERT INTO condo_owner_balance_applications
           (id, balance_id, payment_id, period_id, payment_record_id, amount, applied_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [newId(), balance.id, payment.id, periodId, recordId, amount, userId]
      );
      payment.paid_amount = paidAmount;
      pending = Math.max(0, Number(payment.total_due) - paidAmount);
      applications += 1;
    }
  }
  return applications;
}

// Aplica primero las configuraciones activas. El dinero ya fue apartado de
// condo_owner_balances al crear la configuración, por lo que esta operación
// sólo consume las reservas y nunca mezcla saldo reservado con saldo libre.
async function applyDiscountConfigurationsToPeriod(client, {
  periodId,
  userId,
  ownerIds = null,
  paymentDate = new Date().toISOString().slice(0, 10),
  isHistorical = false,
}) {
  await ensureDiscountConfigurationSchema();
  const payments = await client.query(
    `SELECT ap.id, ap.owner_id, ap.paid_amount::float AS paid_amount,
            (ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0))::float AS total_due
       FROM aliquot_payments ap
      WHERE ap.period_id = $1
        AND (ap.status IN ('PENDING', 'PARTIAL') OR ($3::boolean AND ap.status = 'OVERDUE'))
        AND ap.paid_by_discount_configuration = FALSE
        AND ($2::text[] IS NULL OR ap.owner_id = ANY($2::text[]))
      ORDER BY ap.owner_id
      FOR UPDATE OF ap`,
    [periodId, ownerIds, isHistorical]
  );
  let applications = 0;
  for (const payment of payments.rows) {
    const configRes = await client.query(
      `SELECT dc.*,
              (SELECT tx.payment_date
                 FROM condo_discount_configuration_reservations r
                 JOIN condo_owner_balances b ON b.id=r.balance_id
                 JOIN aliquot_payment_transactions tx ON tx.id=b.source_transaction_id
                WHERE r.configuration_id=dc.id
                ORDER BY r.created_at, r.id
                LIMIT 1) AS source_payment_date
         FROM condo_discount_configurations dc
        WHERE dc.owner_id=$1 AND dc.status IN ('ACTIVE','PARTIALLY_USED')
          AND periods_used < periods_total AND available_reserved_amount > .01
        ORDER BY dc.created_at, dc.id
          LIMIT 1 FOR UPDATE OF dc`, [payment.owner_id]
    );
    const config = configRes.rows[0];
    if (!config) continue;
    const sourcePaymentDate = config.source_payment_date
      ? (config.source_payment_date instanceof Date ? config.source_payment_date.toISOString().slice(0, 10) : String(config.source_payment_date).slice(0, 10))
      : paymentDate;
    const applicationPaymentDate = isHistorical ? paymentDate : sourcePaymentDate;
    const original = roundMoney(Number(payment.total_due) - Number(payment.paid_amount || 0));
    if (original <= 0.01) continue;
    const alreadyDiscounted = await client.query(
      `SELECT COALESCE(SUM(discount_amount), 0)::float AS total
         FROM condo_discount_configuration_details
        WHERE configuration_id=$1 AND status='COVERED'`, [config.id]
    );
    const remainingSlots = Number(config.periods_total) - Number(config.periods_used);
    const remainingDiscount = Math.max(0, roundMoney(Number(config.discount_total) - Number(alreadyDiscounted.rows[0]?.total || 0)));
    const plannedDiscount = remainingSlots === 1
      ? Math.min(original, remainingDiscount)
      : Math.min(original, roundMoney(remainingDiscount / remainingSlots));
    const plannedReserved = Math.max(0, roundMoney(original - plannedDiscount));
    const reservedUsed = Math.min(plannedReserved, Number(config.available_reserved_amount || 0));
    if (reservedUsed <= 0.01) continue;
    // Si una cuota real es mayor a la proyección, el descuento se prorratea a
    // la parte realmente cubierta. El saldo libre podrá completar el remanente.
    const discountApplied = plannedReserved <= 0.01
      ? Math.min(original, plannedDiscount)
      : Math.min(plannedDiscount, roundMoney(plannedDiscount * reservedUsed / plannedReserved));
    const debtCovered = roundMoney(Math.min(original, reservedUsed + discountApplied));
    const detailId = newId();
    try {
      await client.query(
        `INSERT INTO condo_discount_configuration_details
           (id,configuration_id,payment_id,period_id,original_amount,discount_amount,covered_amount,created_by,updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
        [detailId, config.id, payment.id, periodId, original, discountApplied, reservedUsed, userId]
      );
    } catch (error) {
      if (error.code === '23505') continue;
      throw error;
    }
    let pendingReserve = reservedUsed;
    const reservations = await client.query(
      `SELECT r.*, b.source_transaction_id
         FROM condo_discount_configuration_reservations r
         JOIN condo_owner_balances b ON b.id = r.balance_id
        WHERE r.configuration_id=$1 AND r.status='ACTIVE' AND r.reserved_amount-r.consumed_amount > .01
        ORDER BY r.created_at, r.id FOR UPDATE`, [config.id]
    );
    for (const reservation of reservations.rows) {
      if (pendingReserve <= 0.01) break;
      const remaining = Math.max(0, Number(reservation.reserved_amount) - Number(reservation.consumed_amount));
      const amount = roundMoney(Math.min(pendingReserve, remaining));
      if (amount <= 0.01) continue;
      const consumed = roundMoney(Number(reservation.consumed_amount) + amount);
      await client.query(
        `UPDATE condo_discount_configuration_reservations
            SET consumed_amount=$1,status=$2,updated_by=$3 WHERE id=$4`,
        [consumed, consumed >= Number(reservation.reserved_amount) - .01 ? 'CONSUMED' : 'ACTIVE', userId, reservation.id]
      );
      await client.query(
        `INSERT INTO condo_discount_configuration_reservation_applications (id,detail_id,reservation_id,amount)
         VALUES ($1,$2,$3,$4)`, [newId(), detailId, reservation.id, amount]
      );
      pendingReserve = roundMoney(pendingReserve - amount);

      const recordId = await createAliquotPaymentRecord(client, {
        paymentId: payment.id,
        ownerId: payment.owner_id,
        periodId,
        amount,
        amountForPeriod: amount,
        paymentDate: applicationPaymentDate,
        notes: 'Aplicación de saldo reservado por configuración de descuento.',
        sourceType: 'BALANCE',
        sourceReference: config.id,
        transactionId: reservation.source_transaction_id,
        registeredBy: userId,
      });
      await client.query(
        `UPDATE aliquot_payment_records SET is_historical=$1 WHERE id=$2`,
        [isHistorical, recordId]
      );
    }
    const nextUsed = Number(config.periods_used) + 1;
    const nextAvailable = Math.max(0, roundMoney(Number(config.available_reserved_amount) - reservedUsed));
    const nextStatus = nextUsed >= Number(config.periods_total) || nextAvailable <= .01
      ? 'CONSUMED' : 'PARTIALLY_USED';
    await client.query(
      `UPDATE condo_discount_configurations
          SET periods_used=$1, available_reserved_amount=$2, status=$3, updated_by=$4
        WHERE id=$5`, [nextUsed, nextAvailable, nextStatus, userId, config.id]
    );
    const paidAmount = roundMoney(Number(payment.paid_amount || 0) + debtCovered);
    const paymentStatus = paidAmount >= Number(payment.total_due) - .01 ? 'PAID' : 'PARTIAL';
    await client.query(
      `UPDATE aliquot_payments
          SET paid_amount=$1,payment_date=$2,status=$3,paid_by_discount_configuration=TRUE,
              discount_configuration_id=$4,
              is_historical=CASE WHEN $6::boolean THEN TRUE ELSE is_historical END,
              notes=CONCAT_WS(E'\\n',notes,'Pagado por configuración de descuento'),updated_by=$5
        WHERE id=$7`, [paidAmount, applicationPaymentDate, paymentStatus, config.id, userId, isHistorical, payment.id]
    );
    applications += 1;
  }
  return applications;
}

async function getPaymentTotalDue(client, paymentId) {
  const { rows } = await client.query(
    `SELECT (ap.aliquot_amount + COALESCE((
       SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
     ), 0))::float AS total_due
     FROM aliquot_payments ap
     WHERE ap.id = $1`,
    [paymentId]
  );
  return Number(rows[0]?.total_due || 0);
}

async function updatePaymentStatusFromPaid(client, paymentId, periodStatus, updatedBy) {
  const totalDue = await getPaymentTotalDue(client, paymentId);
  const { rows } = await client.query(
    'SELECT paid_amount::float AS paid_amount FROM aliquot_payments WHERE id = $1',
    [paymentId]
  );
  const paid = Number(rows[0]?.paid_amount || 0);
  const status = paid >= totalDue - 0.01
    ? 'PAID'
    : periodStatus === 'CLOSED'
      ? 'OVERDUE'
      : paid > 0.01 ? 'PARTIAL' : 'PENDING';
  await client.query(
    'UPDATE aliquot_payments SET status = $1, updated_by = $2 WHERE id = $3',
    [status, updatedBy, paymentId]
  );
  invalidateCondoPeriodsCache();
  return status;
}

async function recalculateOwnerMoraAmount(client, ownerId, updatedBy) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
       SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
     ), 0) - ap.paid_amount)), 0)::numeric AS mora_amount
     FROM aliquot_payments ap
     WHERE ap.owner_id = $1
       AND ap.status IN ('OVERDUE', 'PARTIAL')`,
    [ownerId]
  );
  const moraAmount = rows[0]?.mora_amount || 0;
  await client.query(
    `UPDATE condo_owners
     SET mora_amount = $1, updated_by = $2
     WHERE id = $3`,
    [moraAmount, updatedBy, ownerId]
  );
  return Number(moraAmount || 0);
}

// Columnas camelCase reutilizables en todos los SELECT / RETURNING de propietarios
const OWNER_COLS = `
  id,
  name              AS "fullName",
  document_number   AS "documentNumber",
  email,
  phone,
  unit_number       AS "apartmentNumber",
  unit_label_override AS "unitLabelOverride",
  participation_pct::float AS "participationPct",
  fixed_fee_override::float AS "fixedFeeOverride",
  fixed_fee_notes    AS "fixedFeeNotes",
  mora_amount::float       AS "moraAmount",
  (
    SELECT oul.user_id
    FROM owner_user_links oul
    WHERE oul.owner_id = condo_owners.id
    ORDER BY oul.is_primary DESC, oul.created_at ASC
    LIMIT 1
  ) AS "userId",
  (
    SELECT u.email
    FROM owner_user_links oul
    JOIN users u ON u.id = oul.user_id
    WHERE oul.owner_id = condo_owners.id
    ORDER BY oul.is_primary DESC, oul.created_at ASC
    LIMIT 1
  ) AS "portalEmail",
  EXISTS(SELECT 1 FROM owner_user_links oul WHERE oul.owner_id = condo_owners.id) AS "portalEnabled",
  is_active         AS "isActive",
  created_at        AS "createdAt"
`;

async function getOwnerPortalRoleId(client = { query }) {
  const { rows } = await client.query(
    `SELECT id FROM roles WHERE code = $1 AND is_active = TRUE`,
    [OWNER_ROLE_CODE]
  );
  if (!rows[0]) throw new AppError('Rol de propietario no configurado. Ejecuta migraciones.', 500);
  return rows[0].id;
}

async function findOwnerPortalUserByEmail(client, email) {
  const { rows } = await client.query(
    `SELECT u.id, u.email
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE LOWER(u.email) = LOWER($1)
       AND r.code = $2
     LIMIT 1`,
    [email, OWNER_ROLE_CODE]
  );
  return rows[0] || null;
}

async function findAnyUserByEmail(client, email) {
  const { rows } = await client.query(
    'SELECT id, email FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
    [email]
  );
  return rows[0] || null;
}

async function linkOwnerPortalUser(client, { ownerId, userId, actorId }) {
  await client.query(
    `INSERT INTO owner_user_links (user_id, owner_id, is_primary, created_by, updated_by)
     SELECT
       $1::varchar(36),
       $2::varchar(36),
       NOT EXISTS(SELECT 1 FROM owner_user_links WHERE user_id = $1::varchar(36)),
       $3::varchar(36),
       $3::varchar(36)
     ON CONFLICT (user_id, owner_id) DO UPDATE SET updated_by = EXCLUDED.updated_by`,
    [userId, ownerId, actorId]
  );
  await client.query(
    `UPDATE condo_owners
     SET user_id = COALESCE(user_id, $1), updated_by = $2
     WHERE id = $3`,
    [userId, actorId, ownerId]
  );
}

async function createOwnerPortalUser(client, { ownerId, email, password, actorId }) {
  const roleId = await getOwnerPortalRoleId(client);
  const hashed = await bcrypt.hash(password, 12);
  const userId = newId();
  await client.query(
    `INSERT INTO users (id, email, password, role_id, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$5)`,
    [userId, email, hashed, roleId, actorId]
  );
  await linkOwnerPortalUser(client, { ownerId, userId, actorId });
  return userId;
}

async function updateOwnerPortalAccess(client, { owner, email, enabled, password, actorId }) {
  const shouldEnable = enabled === true;
  const shouldDisable = enabled === false;
  if (!shouldEnable && !shouldDisable && !password) return;

  if (shouldEnable && !email) throw new AppError('El correo del propietario es requerido para crear acceso al portal', 400);

  const currentLink = await client.query(
    `SELECT oul.user_id, u.email
     FROM owner_user_links oul
     JOIN users u ON u.id = oul.user_id
     WHERE oul.owner_id = $1
     ORDER BY oul.is_primary DESC, oul.created_at ASC
     LIMIT 1`,
    [owner.id]
  );
  const linkedUser = currentLink.rows[0] || null;

  if (shouldDisable) {
    await client.query('DELETE FROM owner_user_links WHERE owner_id = $1', [owner.id]);
    await client.query('UPDATE condo_owners SET user_id = NULL, updated_by = $1 WHERE id = $2', [actorId, owner.id]);
    return;
  }

  if (shouldEnable) {
    let user = await findOwnerPortalUserByEmail(client, email);
    if (!user) {
      const anyUser = await findAnyUserByEmail(client, email);
      if (anyUser) throw new AppError('El correo ya pertenece a un usuario administrativo. Usa otro correo.', 409);
      if (!password) throw new AppError('La contraseña inicial es requerida para crear un usuario nuevo', 400);
      await createOwnerPortalUser(client, { ownerId: owner.id, email, password, actorId });
      return;
    }
    await linkOwnerPortalUser(client, { ownerId: owner.id, userId: user.id, actorId });
    if (password) {
      await client.query(
        'UPDATE users SET password = $1, is_active = TRUE, updated_by = $2 WHERE id = $3',
        [await bcrypt.hash(password, 12), actorId, user.id]
      );
    } else {
      await client.query('UPDATE users SET is_active = TRUE, updated_by = $1 WHERE id = $2', [actorId, user.id]);
    }
    return;
  }

  if (password && linkedUser) {
    await client.query(
      'UPDATE users SET password = $1, updated_by = $2 WHERE id = $3',
      [await bcrypt.hash(password, 12), actorId, linkedUser.user_id]
    );
  }
}

function effectiveBillingMode(row) {
  return row?.billing_mode || row?.billingMode || 'EXPENSE_PERCENTAGE';
}

function effectivePeriodType(row) {
  return row?.period_type || row?.periodType || 'REGULAR';
}

function isExtraordinaryPeriod(row) {
  return effectivePeriodType(row) === 'EXTRAORDINARY';
}

function terminologyFromConfig(row = {}) {
  return {
    module_label: row.module_label || 'Condominio',
    unit_label: row.unit_label || 'Unidad',
    unit_label_short: row.unit_label_short || 'Unid.',
    unit_placeholder: row.unit_placeholder || 'Ej: 101, A-3',
  };
}

async function seedFixedFeesForPeriod(client, { periodId, defaultFixedFee, userId, replaceNonOverrides = false, useOwnerOverrides = true }) {
  const { rowCount } = await client.query(
    `INSERT INTO condo_period_fixed_fees
       (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
     SELECT
       md5('fixed-fee:' || $1::text || ':' || o.id),
       $1,
       o.id,
       ROUND((
         CASE
           WHEN $3::boolean = TRUE AND o.fixed_fee_override IS NOT NULL THEN o.fixed_fee_override
           ELSE $2::numeric
         END
       )::numeric, 2),
       CASE
         WHEN $3::boolean = TRUE AND o.fixed_fee_override IS NOT NULL THEN 'OWNER_OVERRIDE'
         ELSE 'DEFAULT'
       END,
       CASE
         WHEN $3::boolean = TRUE AND o.fixed_fee_override IS NOT NULL THEN o.fixed_fee_notes
         ELSE NULL
       END,
       $4,
       $4
     FROM condo_owners o
     WHERE o.is_active = TRUE
     ON CONFLICT (period_id, owner_id) DO UPDATE SET
       amount = CASE
         WHEN condo_period_fixed_fees.source = 'PERIOD_OVERRIDE' AND $5::boolean = FALSE
           THEN condo_period_fixed_fees.amount
         ELSE EXCLUDED.amount
       END,
       source = CASE
         WHEN condo_period_fixed_fees.source = 'PERIOD_OVERRIDE' AND $5::boolean = FALSE
           THEN condo_period_fixed_fees.source
         ELSE EXCLUDED.source
       END,
       notes = CASE
         WHEN condo_period_fixed_fees.source = 'PERIOD_OVERRIDE' AND $5::boolean = FALSE
           THEN condo_period_fixed_fees.notes
         ELSE EXCLUDED.notes
       END,
       updated_by = EXCLUDED.updated_by`,
    [periodId, Math.round(defaultFixedFee * 100) / 100, useOwnerOverrides, userId, replaceNonOverrides]
  );
  return rowCount;
}

async function upsertAliquotPaymentsFromFixedFees(client, { periodId, userId }) {
  const { rowCount } = await client.query(
    `INSERT INTO aliquot_payments
       (id, period_id, owner_id, aliquot_amount, mora_at_billing, data_origin, created_by, updated_by)
     SELECT
       md5('aliquot-payment:' || $1::text || ':' || pff.owner_id),
       $1,
       pff.owner_id,
       ROUND(pff.amount::numeric, 2),
       0,
       cep.data_origin,
       $2,
       $2
     FROM condo_period_fixed_fees pff
     JOIN condo_expense_periods cep ON cep.id = pff.period_id
     JOIN condo_owners o ON o.id = pff.owner_id
     WHERE pff.period_id = $1
       AND o.is_active = TRUE
     ON CONFLICT (period_id, owner_id) DO UPDATE SET
       aliquot_amount = EXCLUDED.aliquot_amount,
       mora_at_billing = EXCLUDED.mora_at_billing,
       data_origin = EXCLUDED.data_origin,
       updated_by = EXCLUDED.updated_by`,
    [periodId, userId]
  );
  return rowCount;
}

async function upsertAliquotPaymentsByParticipation(client, { periodId, baseAmount, userId }) {
  const { rowCount } = await client.query(
    `INSERT INTO aliquot_payments
       (id, period_id, owner_id, aliquot_amount, mora_at_billing, data_origin, created_by, updated_by)
     SELECT
       md5('aliquot-payment:' || $1::text || ':' || o.id),
       $1,
       o.id,
       ROUND(($2::numeric * o.participation_pct / 100)::numeric, 2),
       0,
       cep.data_origin,
       $3,
       $3
     FROM condo_owners o
     CROSS JOIN condo_expense_periods cep
     WHERE o.is_active = TRUE
       AND cep.id = $1
     ON CONFLICT (period_id, owner_id) DO UPDATE SET
       aliquot_amount = EXCLUDED.aliquot_amount,
       mora_at_billing = EXCLUDED.mora_at_billing,
       data_origin = EXCLUDED.data_origin,
       updated_by = EXCLUDED.updated_by`,
    [periodId, baseAmount, userId]
  );
  return rowCount;
}

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

// Aplica como máximo un adelanto a cada alícuota. El UNIQUE(payment_id) de
// detalle, el bloqueo de la cabecera y la transacción de generación hacen el
// proceso idempotente incluso si dos solicitudes intentan generar el período.
async function applyAdvancePaymentsToPeriod(client, { periodId, userId }) {
  await ensureAdvancePaymentSchema();
  const payments = await client.query(
    `SELECT ap.id, ap.owner_id, ap.aliquot_amount,
            COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0)::numeric AS extras
       FROM aliquot_payments ap
      WHERE ap.period_id = $1 AND ap.status = 'PENDING' AND ap.paid_by_advance = FALSE
      ORDER BY ap.owner_id`, [periodId]
  );
  let applied = 0;
  for (const payment of payments.rows) {
    // Sólo alícuotas ordinarias pueden consumir meses adelantados. El cobro
    // extraordinario no representa un mes prepagado.
    const advanceRes = await client.query(
      `SELECT * FROM condo_advance_payments
        WHERE owner_id = $1 AND status IN ('ACTIVE','PARTIALLY_USED')
          AND periods_used < periods_total AND available_amount > 0
        ORDER BY payment_date, created_at
        LIMIT 1 FOR UPDATE`, [payment.owner_id]
    );
    const advance = advanceRes.rows[0];
    if (!advance) continue;
    const original = roundMoney(Number(payment.aliquot_amount) + Number(payment.extras || 0));
    const remainingSlots = Number(advance.periods_total) - Number(advance.periods_used);
    const alreadyDiscounted = await client.query(
      `SELECT COALESCE(SUM(discount_amount), 0)::numeric AS total
         FROM condo_advance_payment_details WHERE advance_payment_id = $1 AND status = 'COVERED'`, [advance.id]
    );
    const remainingDiscount = roundMoney(Number(advance.discount_total) - Number(alreadyDiscounted.rows[0]?.total || 0));
    // División determinística: todas las aplicaciones salvo la última se
    // redondean a 2 decimales; la última absorbe la diferencia.
    const discount = remainingSlots === 1
      ? remainingDiscount
      : Math.min(original, roundMoney(remainingDiscount / remainingSlots));
    const covered = roundMoney(original - discount);
    if (covered < 0 || Number(advance.available_amount) + 0.01 < covered) continue;

    try {
      await client.query(
        `INSERT INTO condo_advance_payment_details
           (id, advance_payment_id, payment_id, period_id, original_amount, discount_amount, covered_amount, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
        [newId(), advance.id, payment.id, periodId, original, discount, covered, userId]
      );
    } catch (error) {
      // La restricción única ya consumió esa alícuota por otra ejecución.
      if (error.code === '23505') continue;
      throw error;
    }
    const nextUsed = Number(advance.periods_used) + 1;
    const nextAvailable = roundMoney(Number(advance.available_amount) - covered);
    const nextStatus = nextUsed >= Number(advance.periods_total) ? 'CONSUMED' : 'PARTIALLY_USED';
    await client.query(
      `UPDATE condo_advance_payments
          SET periods_used=$1, available_amount=$2, status=$3, updated_by=$4
        WHERE id=$5`, [nextUsed, Math.max(0, nextAvailable), nextStatus, userId, advance.id]
    );
    await client.query(
      `UPDATE aliquot_payments
          SET paid_amount = $1, payment_date = $2, status = 'PAID', paid_by_advance = TRUE,
              advance_payment_id = $3, notes = CONCAT_WS(E'\\n', notes, 'Pagado por adelanto'), updated_by = $4
        WHERE id = $5`, [original, advance.payment_date, advance.id, userId, payment.id]
    );
    applied += 1;
  }
  return applied;
}

async function getFixedFeesForPeriod(periodId) {
  const { rows } = await query(
    `SELECT
       pff.id,
       pff.period_id AS "periodId",
       pff.owner_id AS "ownerId",
       pff.amount::float AS amount,
       pff.source,
       pff.notes,
       pff.created_at AS "createdAt",
       pff.updated_at AS "updatedAt",
       JSON_BUILD_OBJECT(
         'id', o.id,
         'fullName', o.name,
         'apartmentNumber', o.unit_number,
         'participationPct', o.participation_pct::float,
         'fixedFeeOverride', o.fixed_fee_override::float,
         'fixedFeeNotes', o.fixed_fee_notes,
         'moraAmount', o.mora_amount::float,
         'email', o.email,
         'isActive', o.is_active
       ) AS owner
     FROM condo_period_fixed_fees pff
     JOIN condo_owners o ON o.id = pff.owner_id
     WHERE pff.period_id = $1
     ORDER BY o.unit_number`,
    [periodId]
  );
  return rows;
}

function parseAprovicAliquotWorkbook(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellNF: false, cellDates: true });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new AppError('El Excel de alícuotas no tiene hojas', 400);
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });
  const charges = [];
  const errors = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const concept = cleanImportText(importRowValue(row, ['Concepto']));
    const month = parseImportMonth(importRowValue(row, ['Mes']));
    const year = Number(importRowValue(row, ['Año', 'Anio', 'Year']));
    const amount = parseImportAmount(importRowValue(row, ['Monto', 'Valor']));

    if (!concept && !month && !year && amount == null) return;
    if (!concept || !month || !Number.isInteger(year) || year < 1990 || amount == null || amount <= 0) {
      errors.push({ row: rowNumber, reason: 'Concepto, mes, año o monto inválido' });
      return;
    }

    charges.push({
      sourceRow: rowNumber,
      sourceOrder: index,
      concept,
      periodType: normalizeImportText(concept).includes('extraordinaria') ? 'EXTRAORDINARY' : 'REGULAR',
      month,
      year,
      amount,
    });
  });

  if (!charges.length) errors.push({ row: null, reason: 'No se encontraron alícuotas para importar' });
  return { charges, errors };
}

function parseAprovicPortfolioWorkbook(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellNF: false, cellDates: true });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new AppError('El Excel de cartera no tiene hojas', 400);
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });
  const owners = [];
  const errors = [];
  const seenUnits = new Set();

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const unitNumber = cleanImportText(importRowValue(row, ['codigo', 'código', 'unidad', 'dpto', 'departamento']));
    const firstNames = cleanImportText(importRowValue(row, ['nombres', 'nombre']));
    const lastNames = cleanImportText(importRowValue(row, ['apellidos', 'apellido']));
    const email = cleanImportText(importRowValue(row, ['correo', 'email']));
    const phone = cleanImportText(importRowValue(row, ['telefono', 'teléfono', 'phone']));
    const debtAmount = parseImportAmount(importRowValue(row, ['valor_original', 'valor original', 'deuda', 'mora', 'saldo']));
    const fullName = cleanImportText(`${firstNames} ${lastNames}`);

    if (!unitNumber && !fullName && debtAmount == null) return;
    if (!unitNumber || !fullName || debtAmount == null || debtAmount < 0) {
      errors.push({ row: rowNumber, unit: unitNumber || '—', reason: 'Código, nombre o valor de cartera inválido' });
      return;
    }
    if (seenUnits.has(unitNumber)) {
      errors.push({ row: rowNumber, unit: unitNumber, reason: 'Código duplicado en el Excel de cartera' });
      return;
    }

    seenUnits.add(unitNumber);
    owners.push({
      sourceRow: rowNumber,
      unitNumber,
      fullName,
      email: email || null,
      phone: phone || null,
      debtAmount,
    });
  });

  if (!owners.length) errors.push({ row: null, reason: 'No se encontraron residentes para importar' });
  return { owners, errors };
}

function buildAprovicOwnerPaymentPlan(owner, charges) {
  let remainingDebt = Math.round(Number(owner.debtAmount || 0) * 100) / 100;
  const rows = [];
  const descendingCharges = [...charges].sort((a, b) => b.sourceOrder - a.sourceOrder);

  for (const charge of descendingCharges) {
    const chargeAmount = Number(charge.amount || 0);
    const unpaid = Math.min(remainingDebt, chargeAmount);
    const paidAmount = Math.round((chargeAmount - unpaid) * 100) / 100;
    const pendingAmount = Math.round(unpaid * 100) / 100;
    rows.push({
      ...charge,
      owner,
      paidAmount,
      pendingAmount,
      status: pendingAmount > 0.01 ? 'OVERDUE' : 'PAID',
      paymentDate: paidAmount > 0 ? lastDayOfMonthISO(charge.year, charge.month) : null,
    });
    remainingDebt = Math.round((remainingDebt - pendingAmount) * 100) / 100;
  }

  return {
    rows,
    unappliedDebt: Math.max(0, remainingDebt),
    allocatedDebt: Math.round((Number(owner.debtAmount || 0) - Math.max(0, remainingDebt)) * 100) / 100,
  };
}

function parseAprovicPeriodValue(value) {
  const text = cleanImportText(value);
  const match = text.match(/^(\d{4})[-/](\d{1,2})$/) || text.match(/^(\d{1,2})[-/](\d{4})$/);
  if (match) {
    const year = match[1].length === 4 ? Number(match[1]) : Number(match[2]);
    const month = match[1].length === 4 ? Number(match[2]) : Number(match[1]);
    if (!Number.isInteger(year) || !Number.isInteger(month) || year < 1990 || month < 1 || month > 12) return null;
    return { year, month };
  }

  const normalized = normalizeImportText(text);
  const yearMatch = normalized.match(/\b(19|20)\d{2}\b/);
  const month = Object.entries(IMPORT_MONTHS_ES).find(([name]) => normalized.includes(name))?.[1] || null;
  const year = yearMatch ? Number(yearMatch[0]) : null;
  if (!Number.isInteger(year) || !Number.isInteger(month) || year < 1990 || month < 1 || month > 12) return null;
  return { year, month };
}

function aprovicPeriodType(tipo, description) {
  const normalized = normalizeImportText(`${tipo || ''} ${description || ''}`);
  return normalized.includes('extraordinaria') ? 'EXTRAORDINARY' : 'REGULAR';
}

function aprovicPeriodKey(period) {
  return `${period.year}-${String(period.month).padStart(2, '0')}:${period.periodType}:${normalizeImportText(period.concept)}`;
}

function modeAmount(amounts) {
  const counts = new Map();
  for (const amount of amounts) {
    const key = Number(amount || 0).toFixed(2);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Number([...counts.entries()].sort((a, b) => b[1] - a[1] || Number(b[0]) - Number(a[0]))[0]?.[0] || 0);
}

function headerIndex(headers, aliases) {
  const wanted = new Set(aliases.map(normalizeOwnerImportHeader));
  return headers.findIndex(header => wanted.has(normalizeOwnerImportHeader(header)));
}

function mergeAprovicPeriods(...periodLists) {
  const periodsByKey = new Map();
  for (const periods of periodLists) {
    for (const period of periods || []) {
      const existing = periodsByKey.get(period.key);
      if (!existing) {
        periodsByKey.set(period.key, { ...period, amounts: [period.amount] });
      } else {
        existing.amounts.push(period.amount);
        existing.amount = modeAmount(existing.amounts);
      }
    }
  }
  return [...periodsByKey.values()]
    .map(({ amounts: _amounts, ...period }) => period)
    .sort((a, b) => a.sourceOrder - b.sourceOrder || a.concept.localeCompare(b.concept, 'es'));
}

function mergeAprovicObligations(...obligationMaps) {
  const merged = new Map();
  for (const obligationMap of obligationMaps) {
    for (const [unitNumber, obligations] of obligationMap || []) {
      if (!merged.has(unitNumber)) merged.set(unitNumber, new Map());
      const target = merged.get(unitNumber);
      for (const [key, obligation] of obligations) {
        if (!target.has(key)) target.set(key, obligation);
      }
    }
  }
  return merged;
}

function parseAprovicObligationSheets(workbook, { sourceLabel, required = true } = {}) {
  const errors = [];
  const periodsByKey = new Map();
  const obligationsByUnit = new Map();
  let obligationRows = 0;

  for (const sheetName of workbook.SheetNames.filter(name => normalizeImportText(name) !== 'indice')) {
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: false });
    const headerIndex = rows.findIndex(row => (row || []).some(value => normalizeOwnerImportHeader(value) === 'periodo'));
    if (headerIndex < 0) continue;

    const headers = (rows[headerIndex] || []).map(normalizeOwnerImportHeader);
    const indexes = {
      unit: headers.findIndex(header => ['predio', 'id predio', 'codigo', 'unidad'].includes(header)),
      obligationId: headers.findIndex(header => header === 'id obligacion'),
      period: headers.findIndex(header => header === 'periodo'),
      type: headers.findIndex(header => header === 'tipo'),
      description: headers.findIndex(header => header === 'descripcion'),
      amount: headers.findIndex(header => header === 'valor'),
      balance: headers.findIndex(header => header === 'saldo'),
    };

    for (let rowIndex = headerIndex + 1; rowIndex < rows.length; rowIndex++) {
      const row = rows[rowIndex] || [];
      const rawPeriod = ownerImportCell(row, indexes.period);
      const rawType = ownerImportCell(row, indexes.type);
      const rawDescription = ownerImportCell(row, indexes.description);
      const rawAmount = ownerImportCell(row, indexes.amount);
      if (!rawPeriod && !rawType && !rawDescription && !rawAmount) continue;

      const unitNumber = cleanImportText(ownerImportCell(row, indexes.unit)) || cleanImportText(sheetName);
      const parsedPeriod = parseAprovicPeriodValue(rawPeriod);
      const amount = parseImportAmount(rawAmount);
      const balance = parseImportAmount(ownerImportCell(row, indexes.balance));
      const concept = cleanImportText(rawDescription) || 'Gastos Comunes (Alicuota Ordinaria)';
      const periodType = aprovicPeriodType(rawType, concept);
      const rowNumber = rowIndex + 1;

      if (!parsedPeriod || amount == null || amount <= 0) {
        errors.push({ file: sourceLabel || sheetName, sheet: sheetName, row: rowNumber, unit: unitNumber, reason: 'Período o valor de obligación inválido' });
        continue;
      }

      const period = {
        ...parsedPeriod,
        periodType,
        concept,
        sourceOrder: parsedPeriod.year * 10000 + parsedPeriod.month * 100 + (periodType === 'EXTRAORDINARY' ? 2 : 1),
        amounts: [amount],
      };
      const key = aprovicPeriodKey(period);
      const existing = periodsByKey.get(key);
      if (existing) {
        existing.amounts.push(amount);
      } else {
        periodsByKey.set(key, { ...period, key });
      }

      if (!obligationsByUnit.has(unitNumber)) obligationsByUnit.set(unitNumber, new Map());
      const ownerObligations = obligationsByUnit.get(unitNumber);
      if (ownerObligations.has(key)) {
        errors.push({ file: sourceLabel || sheetName, sheet: sheetName, row: rowNumber, unit: unitNumber, reason: 'Obligación duplicada para el mismo período/concepto' });
        continue;
      }
      ownerObligations.set(key, {
        key,
        amount,
        balance: balance ?? amount,
        obligationId: cleanImportText(ownerImportCell(row, indexes.obligationId)) || null,
      });
      obligationRows++;
    }
  }

  const periods = [...periodsByKey.values()]
    .map(period => ({
      key: period.key,
      month: period.month,
      year: period.year,
      periodType: period.periodType,
      concept: period.concept,
      amount: modeAmount(period.amounts),
      sourceOrder: period.sourceOrder,
    }))
    .sort((a, b) => a.sourceOrder - b.sourceOrder || a.concept.localeCompare(b.concept, 'es'));

  if (required && !periods.length) {
    errors.push({ file: sourceLabel || 'alicuotas', row: null, unit: '—', reason: 'No se encontraron obligaciones de alícuotas' });
  }

  return { periods, obligationsByUnit, obligationRows, errors };
}

function parseAprovicCompleteWorkbook(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellNF: false, cellDates: true });
  if (!workbook.SheetNames.length) throw new AppError('El Excel de alícuotas completas no tiene hojas', 400);

  const errors = [];
  const periodsByKey = new Map();
  const observedHeaders = new Set();

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: false });
    const sampleHeaderRow = rows.slice(0, 12).find(row => (row || []).filter(value => cleanImportText(value)).length >= 2);
    for (const value of sampleHeaderRow || []) {
      const text = cleanImportText(value);
      if (text) observedHeaders.add(text);
    }
    const headerRowIndex = rows.findIndex(row => {
      const headers = row || [];
      const periodIndex = headerIndex(headers, [
        'PERIODO',
        'PERÍODO',
        'period',
        'MES_ANIO',
        'MES ANIO',
        'MES AÑO',
        'MES - AÑO',
        'MES - ANIO',
        'MES/AÑO',
        'MES/ANIO',
        'MES-ANIO',
        'MES-AÑO',
      ]);
      const monthIndex = headerIndex(headers, ['MES']);
      const yearIndex = headerIndex(headers, ['AÑO', 'ANIO', 'YEAR']);
      const amountIndex = headerIndex(headers, [
        'VALOR',
        'MONTO',
        'ALICUOTA',
        'ALÍCUOTA',
        'VALOR_ALICUOTA',
        'VALOR ALÍCUOTA',
        'CUOTA_MENSUAL',
        'CUOTA MENSUAL',
        'CUOTA',
        'IMPORTE',
      ]);
      return amountIndex >= 0 && (periodIndex >= 0 || (monthIndex >= 0 && yearIndex >= 0));
    });

    if (headerRowIndex < 0) continue;

    const headers = rows[headerRowIndex] || [];
    const indexes = {
      period: headerIndex(headers, [
        'PERIODO',
        'PERÍODO',
        'period',
        'MES_ANIO',
        'MES ANIO',
        'MES AÑO',
        'MES - AÑO',
        'MES - ANIO',
        'MES/AÑO',
        'MES/ANIO',
        'MES-ANIO',
        'MES-AÑO',
      ]),
      month: headerIndex(headers, ['MES']),
      year: headerIndex(headers, ['AÑO', 'ANIO', 'YEAR']),
      type: headerIndex(headers, ['TIPO']),
      concept: headerIndex(headers, [
        'DESCRIPCION',
        'DESCRIPCIÓN',
        'CONCEPTO',
        'CONECTO',
        'Concepto',
        'DETALLE',
      ]),
      amount: headerIndex(headers, [
        'VALOR',
        'MONTO',
        'ALICUOTA',
        'ALÍCUOTA',
        'VALOR_ALICUOTA',
        'VALOR ALÍCUOTA',
        'CUOTA_MENSUAL',
        'CUOTA MENSUAL',
        'CUOTA',
        'IMPORTE',
      ]),
    };

    for (let rowIndex = headerRowIndex + 1; rowIndex < rows.length; rowIndex++) {
      const row = rows[rowIndex] || [];
      const rowNumber = rowIndex + 1;
      const parsedPeriod = parseAprovicPeriodValue(ownerImportCell(row, indexes.period));
      const month = parsedPeriod?.month || parseImportMonth(ownerImportCell(row, indexes.month));
      const year = parsedPeriod?.year || Number(ownerImportCell(row, indexes.year));
      const rawType = ownerImportCell(row, indexes.type);
      const rawConcept = cleanImportText(ownerImportCell(row, indexes.concept));
      const concept = rawConcept || 'Gastos Comunes (Alicuota Ordinaria)';
      const amount = parseImportAmount(ownerImportCell(row, indexes.amount));

      if (!month && !year && amount == null && !rawConcept && !cleanImportText(rawType)) continue;
      if (!Number.isInteger(month) || !Number.isInteger(year) || year < 1990 || amount == null || amount <= 0) {
        errors.push({ file: 'completas', sheet: sheetName, row: rowNumber, unit: '—', reason: 'Período, año, mes o valor inválido' });
        continue;
      }

      const periodType = aprovicPeriodType(rawType, concept);
      const period = {
        month,
        year,
        periodType,
        concept,
        amount,
        sourceOrder: year * 10000 + month * 100 + (periodType === 'EXTRAORDINARY' ? 2 : 1),
      };
      const key = aprovicPeriodKey(period);
      const existing = periodsByKey.get(key);
      if (existing) {
        existing.amounts.push(amount);
        existing.amount = modeAmount(existing.amounts);
      } else {
        periodsByKey.set(key, { ...period, key, amounts: [amount] });
      }
    }
  }

  const obligationData = parseAprovicObligationSheets(workbook, { sourceLabel: 'completas', required: false });
  const periods = mergeAprovicPeriods([...periodsByKey.values()], obligationData.periods);

  return {
    periods,
    obligationsByUnit: obligationData.obligationsByUnit,
    obligationRows: obligationData.obligationRows,
    observedHeaders: [...observedHeaders].slice(0, 12),
    errors: [...errors, ...obligationData.errors],
  };
}

function parseAprovicPendingWorkbook(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellNF: false, cellDates: true });
  const indexSheet = workbook.Sheets.Indice || workbook.Sheets.indice || workbook.Sheets[workbook.SheetNames[0]];
  if (!indexSheet) throw new AppError('El Excel de alícuotas pendientes no tiene hojas', 400);

  const errors = [];
  const pendingOwners = new Map();
  const indexRows = XLSX.utils.sheet_to_json(indexSheet, { defval: null, raw: false });
  indexRows.forEach((row, index) => {
    const rowNumber = index + 2;
    const unitNumber = cleanImportText(importRowValue(row, ['PREDIO', 'Predio', 'ID_PREDIO', 'ID PREDIO']));
    const debtAmount = parseImportAmount(importRowValue(row, [
      'MONTO_DEUDA_MAESTRO',
      'Monto_Deuda_maestro',
      'MONTO DEUDA MAESTRO',
      'MONTO_DEUDA_MAESTRA',
      'Monto_Deuda_maestra',
      'MONTO DEUDA MAESTRA',
    ]));

    if (!unitNumber && debtAmount == null) return;
    if (!unitNumber || debtAmount == null || debtAmount < 0) {
      errors.push({ file: 'pendientes', row: rowNumber, unit: unitNumber || '—', reason: 'Predio o Monto_Deuda_maestra inválido' });
      return;
    }
    if (pendingOwners.has(unitNumber)) {
      errors.push({ file: 'pendientes', row: rowNumber, unit: unitNumber, reason: 'Predio duplicado en la hoja Indice' });
      return;
    }
    pendingOwners.set(unitNumber, {
      sourceRow: rowNumber,
      unitNumber,
      fullName: unitNumber,
      debtAmount,
    });
  });

  return {
    periods: [],
    pendingOwners: [...pendingOwners.values()],
    obligationsByUnit: new Map(),
    obligationRows: pendingOwners.size,
    errors,
  };
}

function buildAprovicPendingOwnerPlan(owner, periods, ownerObligations) {
  let remainingDebt = Math.round(Number(owner.debtAmount || 0) * 100) / 100;
  const rows = [];
  const descendingPeriods = [...periods].sort((a, b) => b.sourceOrder - a.sourceOrder || b.concept.localeCompare(a.concept, 'es'));

  for (const period of descendingPeriods) {
    const obligation = ownerObligations?.get(period.key);
    const chargeAmount = Number(obligation?.amount ?? period.amount ?? 0);
    const unpaid = Math.min(remainingDebt, chargeAmount);
    const paidAmount = Math.round((chargeAmount - unpaid) * 100) / 100;
    const pendingAmount = Math.round(unpaid * 100) / 100;
    rows.push({
      ...period,
      owner,
      amount: chargeAmount,
      paidAmount,
      pendingAmount,
      status: pendingAmount > 0.01 ? 'OVERDUE' : 'PAID',
      paymentDate: paidAmount > 0 ? lastDayOfMonthISO(period.year, period.month) : null,
    });
    remainingDebt = Math.round((remainingDebt - pendingAmount) * 100) / 100;
  }

  return {
    rows,
    unappliedDebt: Math.max(0, remainingDebt),
    allocatedDebt: Math.round((Number(owner.debtAmount || 0) - Math.max(0, remainingDebt)) * 100) / 100,
  };
}

async function upsertAprovicImportPeriods(client, rows, { closePeriods = true } = {}) {
  const periodIdByKey = new Map();
  for (const chunk of chunkArray(rows)) {
    const result = await client.query(
      `INSERT INTO condo_expense_periods
         (id, month, year, period_type, period_concept, billing_mode, default_fixed_fee,
          total_expenses, grand_total, status, data_origin, notes, generated_at, closed_at, created_by, updated_by)
       SELECT
         x.id,
         x.month,
         x.year,
         x.period_type,
         x.period_concept,
         'FIXED_FEE',
         x.default_fixed_fee,
         0,
         0,
         CASE WHEN $2::boolean THEN 'CLOSED'::period_status ELSE 'DRAFT'::period_status END,
         x.data_origin,
         x.notes,
         CASE WHEN $2::boolean THEN NOW() ELSE NULL END,
         CASE WHEN $2::boolean THEN NOW() ELSE NULL END,
         x.user_id,
         x.user_id
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id text,
         import_key text,
         month int,
         year int,
         period_type text,
         period_concept text,
         default_fixed_fee numeric,
         data_origin text,
         notes text,
         user_id text
       )
       ON CONFLICT (month, year, period_type, period_concept) DO UPDATE SET
         billing_mode = 'FIXED_FEE',
         default_fixed_fee = EXCLUDED.default_fixed_fee,
         total_expenses = 0,
         grand_total = 0,
         status = CASE WHEN $2::boolean THEN 'CLOSED'::period_status ELSE condo_expense_periods.status END,
         data_origin = EXCLUDED.data_origin,
         notes = EXCLUDED.notes,
         generated_at = CASE WHEN $2::boolean THEN COALESCE(condo_expense_periods.generated_at, NOW()) ELSE condo_expense_periods.generated_at END,
         closed_at = CASE WHEN $2::boolean THEN COALESCE(condo_expense_periods.closed_at, NOW()) ELSE condo_expense_periods.closed_at END,
         updated_by = EXCLUDED.updated_by
       RETURNING id, month, year, period_type, period_concept`,
      [JSON.stringify(chunk), closePeriods]
    );

    const keyByIdentity = new Map(chunk.map(row => [
      `${row.year}-${String(row.month).padStart(2, '0')}:${row.period_type}:${normalizeImportText(row.period_concept)}`,
      row.import_key,
    ]));
    for (const row of result.rows) {
      const identity = `${row.year}-${String(row.month).padStart(2, '0')}:${row.period_type}:${normalizeImportText(row.period_concept)}`;
      periodIdByKey.set(keyByIdentity.get(identity) || identity, row.id);
    }
  }
  return periodIdByKey;
}

async function seedAprovicPeriodFeesForActiveOwners(client, rows, userId) {
  let affected = 0;
  for (const chunk of chunkArray(rows, 1000)) {
    const { rowCount } = await client.query(
      `WITH input AS (
         SELECT *
         FROM jsonb_to_recordset($1::jsonb) AS x(
           period_id text,
           amount numeric,
           notes text
         )
       )
       INSERT INTO condo_period_fixed_fees
          (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
       SELECT
         md5('fixed-fee:' || i.period_id || ':' || o.id),
         i.period_id,
         o.id,
         ROUND(i.amount::numeric, 2),
         'DEFAULT',
         i.notes,
         $2,
         $2
       FROM input i
       JOIN condo_owners o ON o.is_active = TRUE
       ON CONFLICT (period_id, owner_id) DO UPDATE SET
         amount = EXCLUDED.amount,
         source = 'DEFAULT',
         notes = EXCLUDED.notes,
         updated_by = EXCLUDED.updated_by`,
      [JSON.stringify(chunk), userId]
    );
    affected += rowCount;
  }
  return affected;
}

async function upsertAprovicPendingPaymentsForPeriods(client, rows, userId) {
  let affected = 0;
  for (const chunk of chunkArray(rows, 1000)) {
    const { rowCount } = await client.query(
      `WITH input AS (
         SELECT *
         FROM jsonb_to_recordset($1::jsonb) AS x(
           period_id text,
           amount numeric,
           notes text
         )
       )
       INSERT INTO aliquot_payments
          (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
           payment_date, status, notes, data_origin, registered_by, created_by, updated_by)
       SELECT
         md5('aliquot-payment:' || i.period_id || ':' || o.id),
         i.period_id,
         o.id,
         ROUND(i.amount::numeric, 2),
         0,
         0,
         NULL,
         'PENDING',
         i.notes,
         cep.data_origin,
         $2,
         $2,
         $2
       FROM input i
       JOIN condo_expense_periods cep ON cep.id = i.period_id
       JOIN condo_owners o ON o.is_active = TRUE
       ON CONFLICT (period_id, owner_id) DO UPDATE SET
         aliquot_amount = EXCLUDED.aliquot_amount,
         mora_at_billing = CASE
           WHEN aliquot_payments.status = 'PENDING' THEN 0
           ELSE aliquot_payments.mora_at_billing
         END,
         paid_amount = CASE
           WHEN aliquot_payments.status = 'PENDING' THEN 0
           ELSE aliquot_payments.paid_amount
         END,
         payment_date = CASE
           WHEN aliquot_payments.status = 'PENDING' THEN NULL
           ELSE aliquot_payments.payment_date
         END,
         status = CASE
           WHEN aliquot_payments.status = 'PENDING' THEN 'PENDING'::payment_status
           ELSE aliquot_payments.status
         END,
         notes = EXCLUDED.notes,
         data_origin = EXCLUDED.data_origin,
         registered_by = EXCLUDED.registered_by,
         updated_by = EXCLUDED.updated_by`,
      [JSON.stringify(chunk), userId]
    );
    affected += rowCount;
  }
  return affected;
}

async function getImportedAprovicPeriods(client) {
  const { rows } = await client.query(
    `SELECT id,
            month::int AS month,
            year::int AS year,
            period_type,
            period_concept,
            default_fixed_fee::float AS default_fixed_fee,
            data_origin
     FROM condo_expense_periods
     WHERE billing_mode = 'FIXED_FEE'
       AND default_fixed_fee > 0
       AND notes LIKE 'Importación APROVIC%'
     ORDER BY year ASC, month ASC, period_type ASC, period_concept ASC`
  );

  return rows.map(row => {
    const period = {
      id: row.id,
      month: Number(row.month),
      year: Number(row.year),
      periodType: row.period_type,
      concept: row.period_concept,
      amount: Number(row.default_fixed_fee || 0),
      dataOrigin: row.data_origin,
      sourceOrder: Number(row.year) * 10000 + Number(row.month) * 100 + (row.period_type === 'EXTRAORDINARY' ? 2 : 1),
    };
    return { ...period, key: aprovicPeriodKey(period) };
  });
}

async function deleteAprovicImportPaymentRecords(client, { periodIds, ownerIds, notePrefix }) {
  if (!periodIds.length || !ownerIds.length) return;
  for (const ownerChunk of chunkArray(ownerIds, 2000)) {
    await client.query(
      `WITH deleted_records AS (
         DELETE FROM aliquot_payment_records
         WHERE period_id = ANY($1::text[])
           AND owner_id = ANY($2::text[])
           AND notes LIKE $3
         RETURNING transaction_id
       )
       DELETE FROM aliquot_payment_transactions tx
       USING deleted_records dr
       WHERE tx.id = dr.transaction_id
         AND tx.source_type = 'IMPORT'`,
      [periodIds, ownerChunk, `${notePrefix}%`]
    );
  }
}

async function recalculateOwnerMoraAmounts(client, ownerIds, updatedBy) {
  if (!ownerIds.length) return 0;
  let updated = 0;
  for (const ownerChunk of chunkArray(ownerIds, 5000)) {
    const { rowCount } = await client.query(
      `WITH target_owners AS (
         SELECT unnest($1::text[]) AS owner_id
       ),
       extras AS (
         SELECT payment_id, SUM(amount)::numeric AS extras_total
         FROM aliquot_payment_extras
         WHERE payment_id IN (
           SELECT id FROM aliquot_payments WHERE owner_id = ANY($1::text[]) AND status IN ('OVERDUE', 'PARTIAL')
         )
         GROUP BY payment_id
       ),
       debt AS (
         SELECT ap.owner_id,
                COALESCE(SUM(GREATEST(0, ap.aliquot_amount + COALESCE(ex.extras_total, 0) - ap.paid_amount)), 0)::numeric AS mora_amount
         FROM aliquot_payments ap
         LEFT JOIN extras ex ON ex.payment_id = ap.id
         WHERE ap.owner_id = ANY($1::text[])
           AND ap.status IN ('OVERDUE', 'PARTIAL')
         GROUP BY ap.owner_id
       )
       UPDATE condo_owners o
       SET mora_amount = COALESCE(debt.mora_amount, 0),
           updated_by = $2
       FROM target_owners target
       LEFT JOIN debt ON debt.owner_id = target.owner_id
       WHERE o.id = target.owner_id`,
      [ownerChunk, updatedBy]
    );
    updated += rowCount;
  }
  return updated;
}

function chunkArray(items, size = 5000) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

async function upsertAprovicFixedFeeSnapshots(client, rows) {
  for (const chunk of chunkArray(rows)) {
    await client.query(
      `INSERT INTO condo_period_fixed_fees
         (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
       SELECT
         x.id,
         x.period_id,
         x.owner_id,
         x.amount,
         'DEFAULT',
         x.notes,
         x.user_id,
         x.user_id
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id text,
         period_id text,
         owner_id text,
         amount numeric,
         notes text,
         user_id text
       )
       ON CONFLICT (period_id, owner_id) DO UPDATE SET
         amount = EXCLUDED.amount,
         source = 'DEFAULT',
         notes = EXCLUDED.notes,
         updated_by = EXCLUDED.updated_by`,
      [JSON.stringify(chunk)]
    );
  }
}

async function upsertAprovicPayments(client, rows) {
  const paymentIdByPeriodOwner = new Map();
  for (const chunk of chunkArray(rows)) {
    const result = await client.query(
      `INSERT INTO aliquot_payments
         (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
          payment_date, status, notes, data_origin, registered_by, created_by, updated_by)
       SELECT
         x.id,
         x.period_id,
         x.owner_id,
         x.aliquot_amount,
         0,
         x.paid_amount,
         x.payment_date,
         x.status::payment_status,
         x.notes,
         COALESCE(x.data_origin, 'LEGACY'),
         x.user_id,
         x.user_id,
         x.user_id
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id text,
         period_id text,
         owner_id text,
         aliquot_amount numeric,
         paid_amount numeric,
         payment_date date,
         status text,
         notes text,
         data_origin text,
         user_id text
       )
       ON CONFLICT (period_id, owner_id) DO UPDATE SET
         aliquot_amount = EXCLUDED.aliquot_amount,
         mora_at_billing = 0,
         paid_amount = EXCLUDED.paid_amount,
         payment_date = EXCLUDED.payment_date,
         status = EXCLUDED.status,
         notes = EXCLUDED.notes,
         data_origin = EXCLUDED.data_origin,
         registered_by = EXCLUDED.registered_by,
         updated_by = EXCLUDED.updated_by
       RETURNING id, period_id, owner_id`,
      [JSON.stringify(chunk)]
    );

    for (const row of result.rows) {
      paymentIdByPeriodOwner.set(`${row.period_id}:${row.owner_id}`, row.id);
    }
  }
  return paymentIdByPeriodOwner;
}

async function upsertAprovicPaymentsFast(client, rows) {
  let affected = 0;
  for (const chunk of chunkArray(rows, 5000)) {
    const { rowCount } = await client.query(
      `INSERT INTO aliquot_payments
         (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
          payment_date, status, notes, data_origin, registered_by, created_by, updated_by)
       SELECT
         x.id,
         x.period_id,
         x.owner_id,
         x.aliquot_amount,
         0,
         x.paid_amount,
         x.payment_date,
         x.status::payment_status,
         x.notes,
         COALESCE(x.data_origin, 'LEGACY'),
         x.user_id,
         x.user_id,
         x.user_id
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id text,
         period_id text,
         owner_id text,
         aliquot_amount numeric,
         paid_amount numeric,
         payment_date date,
         status text,
         notes text,
         data_origin text,
         user_id text
       )
       ON CONFLICT (period_id, owner_id) DO UPDATE SET
         aliquot_amount = EXCLUDED.aliquot_amount,
         mora_at_billing = 0,
         paid_amount = EXCLUDED.paid_amount,
         payment_date = EXCLUDED.payment_date,
         status = EXCLUDED.status,
         notes = EXCLUDED.notes,
         data_origin = EXCLUDED.data_origin,
         registered_by = EXCLUDED.registered_by,
         updated_by = EXCLUDED.updated_by
       WHERE aliquot_payments.aliquot_amount IS DISTINCT FROM EXCLUDED.aliquot_amount
          OR aliquot_payments.mora_at_billing IS DISTINCT FROM 0
          OR aliquot_payments.paid_amount IS DISTINCT FROM EXCLUDED.paid_amount
          OR aliquot_payments.payment_date IS DISTINCT FROM EXCLUDED.payment_date
          OR aliquot_payments.status IS DISTINCT FROM EXCLUDED.status
          OR aliquot_payments.notes IS DISTINCT FROM EXCLUDED.notes
          OR aliquot_payments.data_origin IS DISTINCT FROM EXCLUDED.data_origin`,
      [JSON.stringify(chunk)]
    );
    affected += rowCount;
  }
  return affected;
}

async function insertAprovicPaymentRecords(client, rows) {
  await ensurePaymentTransactionSchema();
  for (const chunk of chunkArray(rows)) {
    await client.query(
      `INSERT INTO aliquot_payment_transactions
         (id, owner_id, amount, payment_date, notes, source_type, data_origin, registered_by, created_by, updated_by)
       SELECT
         x.transaction_id,
         x.owner_id,
         x.amount,
         x.payment_date,
         x.notes,
         'IMPORT',
         CASE
           WHEN cfg.operation_start_date IS NOT NULL AND x.payment_date < cfg.operation_start_date THEN 'LEGACY'
           WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
           ELSE 'LEGACY'
         END,
         x.user_id,
         x.user_id,
         x.user_id
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id text,
         transaction_id text,
         payment_id text,
         owner_id text,
         period_id text,
         amount numeric,
         payment_date date,
         notes text,
         user_id text
       )
       CROSS JOIN (SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date) cfg
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(chunk)]
    );

    await client.query(
      `INSERT INTO aliquot_payment_records
         (id, transaction_id, payment_id, owner_id, period_id, amount, amount_for_period,
          amount_for_mora, payment_date, notes, source_type, data_origin, registered_by, created_by, updated_by)
       SELECT
         x.id,
         x.transaction_id,
         x.payment_id,
         x.owner_id,
         x.period_id,
         x.amount,
         x.amount,
         0,
         x.payment_date,
         x.notes,
         'MANUAL',
         CASE
           WHEN cfg.operation_start_date IS NOT NULL AND x.payment_date < cfg.operation_start_date THEN 'LEGACY'
           WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
           ELSE 'LEGACY'
         END,
         x.user_id,
         x.user_id,
         x.user_id
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id text,
         transaction_id text,
         payment_id text,
         owner_id text,
         period_id text,
         amount numeric,
         payment_date date,
         notes text,
         user_id text
       )
       CROSS JOIN (SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date) cfg`,
      [JSON.stringify(chunk)]
    );
  }
}

async function insertAprovicPaymentRecordsFromPayments(client, rows) {
  await ensurePaymentTransactionSchema();
  let inserted = 0;
  const paidRows = rows.filter(row => Number(row.paid_amount || 0) > 0.01);
  for (const chunk of chunkArray(paidRows, 5000)) {
    const { rowCount } = await client.query(
      `WITH input AS (
         SELECT *
         FROM jsonb_to_recordset($1::jsonb) AS x(
           period_id text,
           owner_id text,
           paid_amount numeric,
           payment_date date,
           notes text,
           data_origin text,
           user_id text
         )
       ),
       payable AS (
         SELECT
           md5('aprovic-import-tx:' || ap.id || ':' || x.payment_date::text || ':' || ROUND(x.paid_amount::numeric, 2)::text) AS transaction_id,
           md5('aprovic-import-record:' || ap.id || ':' || x.payment_date::text || ':' || ROUND(x.paid_amount::numeric, 2)::text) AS record_id,
           ap.id AS payment_id,
           x.owner_id,
           x.period_id,
           ROUND(x.paid_amount::numeric, 2) AS amount,
           x.payment_date,
           x.notes,
           COALESCE(x.data_origin, 'LEGACY') AS data_origin,
           x.user_id
         FROM input x
         JOIN aliquot_payments ap
           ON ap.period_id = x.period_id
          AND ap.owner_id = x.owner_id
         WHERE x.paid_amount > 0.01
       ),
       tx AS (
         INSERT INTO aliquot_payment_transactions
            (id, owner_id, amount, payment_date, notes, source_type, data_origin, registered_by, created_by, updated_by)
         SELECT
           p.transaction_id,
           p.owner_id,
           p.amount,
           p.payment_date,
           p.notes,
           'IMPORT',
           p.data_origin,
           p.user_id,
           p.user_id,
           p.user_id
         FROM payable p
         ON CONFLICT (id) DO UPDATE SET
           amount = EXCLUDED.amount,
           payment_date = EXCLUDED.payment_date,
           notes = EXCLUDED.notes,
           data_origin = EXCLUDED.data_origin,
           registered_by = EXCLUDED.registered_by,
           updated_by = EXCLUDED.updated_by
         RETURNING id
       )
       INSERT INTO aliquot_payment_records
          (id, transaction_id, payment_id, owner_id, period_id, amount, amount_for_period,
           amount_for_mora, payment_date, notes, source_type, data_origin, registered_by, created_by, updated_by)
       SELECT
         p.record_id,
         p.transaction_id,
         p.payment_id,
         p.owner_id,
         p.period_id,
         p.amount,
         p.amount,
         0,
         p.payment_date,
         p.notes,
         'MANUAL',
         p.data_origin,
         p.user_id,
         p.user_id,
         p.user_id
       FROM payable p
       JOIN tx ON tx.id = p.transaction_id
       ON CONFLICT (id) DO UPDATE SET
         amount = EXCLUDED.amount,
         amount_for_period = EXCLUDED.amount_for_period,
         amount_for_mora = 0,
         payment_date = EXCLUDED.payment_date,
         notes = EXCLUDED.notes,
         data_origin = EXCLUDED.data_origin,
         registered_by = EXCLUDED.registered_by,
         updated_by = EXCLUDED.updated_by`,
      [JSON.stringify(chunk)]
    );
    inserted += rowCount;
  }
  return inserted;
}

async function createAprovicPendingImportPlan(client, pendingOwners, userId) {
  await client.query(`
    CREATE TEMP TABLE tmp_aprovic_pending_debts (
      unit_number text PRIMARY KEY,
      debt_amount numeric NOT NULL
    ) ON COMMIT DROP
  `);
  await client.query(
    `INSERT INTO tmp_aprovic_pending_debts (unit_number, debt_amount)
     SELECT x.unit_number, ROUND(x.debt_amount::numeric, 2)
     FROM jsonb_to_recordset($1::jsonb) AS x(unit_number text, debt_amount numeric)
     ON CONFLICT (unit_number) DO UPDATE SET debt_amount = EXCLUDED.debt_amount`,
    [JSON.stringify(pendingOwners.map(owner => ({
      unit_number: owner.unitNumber,
      debt_amount: owner.debtAmount,
    })))]
  );

  await client.query(`
    CREATE TEMP TABLE tmp_aprovic_periods ON COMMIT DROP AS
    SELECT id,
           month::int AS month,
           year::int AS year,
           period_type,
           period_concept,
           ROUND(default_fixed_fee::numeric, 2) AS amount,
           data_origin,
           (year::int * 10000 + month::int * 100 + CASE WHEN period_type = 'EXTRAORDINARY' THEN 2 ELSE 1 END) AS source_order
    FROM condo_expense_periods
    WHERE billing_mode = 'FIXED_FEE'
      AND default_fixed_fee > 0
      AND notes LIKE 'Importación APROVIC%'
  `);
  await client.query('CREATE INDEX ON tmp_aprovic_periods(id)');
  await client.query('ANALYZE tmp_aprovic_pending_debts');
  await client.query('ANALYZE tmp_aprovic_periods');

  const periodCountRes = await client.query('SELECT COUNT(*)::int AS count FROM tmp_aprovic_periods');
  const periodCount = Number(periodCountRes.rows[0]?.count || 0);
  if (!periodCount) {
    throw new AppError('Primero carga los períodos APROVIC desde el Excel de alícuotas mensuales', 400);
  }

  const missingOwnersRes = await client.query(
    `SELECT d.unit_number, d.debt_amount::float AS debt_amount
     FROM tmp_aprovic_pending_debts d
     LEFT JOIN condo_owners o ON o.unit_number = d.unit_number AND o.is_active = TRUE
     WHERE o.id IS NULL
     ORDER BY d.unit_number
     LIMIT 25`
  );
  if (missingOwnersRes.rows.length) {
    const preview = missingOwnersRes.rows.slice(0, 10).map(owner => owner.unit_number).join(', ');
    throw new AppError(`Hay predio(s) del Excel que no existen como propietarios activos: ${preview}`, 400);
  }

  await client.query(`
    CREATE TEMP TABLE tmp_aprovic_payment_plan ON COMMIT DROP AS
    WITH active_owners AS (
      SELECT id, unit_number, COALESCE(mora_amount, 0)::numeric AS current_mora_amount
      FROM condo_owners
      WHERE is_active = TRUE
    ),
    grid AS (
      SELECT o.id AS owner_id,
             o.unit_number,
             p.id AS period_id,
             p.month,
             p.year,
             p.period_type,
             p.period_concept,
             p.amount,
             p.data_origin,
             p.source_order,
             COALESCE(d.debt_amount, 0)::numeric AS debt_amount
      FROM active_owners o
      CROSS JOIN tmp_aprovic_periods p
      LEFT JOIN tmp_aprovic_pending_debts d ON d.unit_number = o.unit_number
    ),
    running AS (
      SELECT g.*,
             COALESCE(
               SUM(g.amount) OVER (
                 PARTITION BY g.owner_id
                 ORDER BY g.source_order DESC, g.period_concept DESC
                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
               ),
               0
             ) AS newer_amount
      FROM grid g
    ),
    allocated AS (
      SELECT r.*,
             LEAST(r.amount, GREATEST(0, r.debt_amount - r.newer_amount)) AS pending_amount
      FROM running r
    )
    SELECT md5('aliquot-payment:' || period_id || ':' || owner_id) AS id,
           period_id,
           owner_id,
           amount AS aliquot_amount,
           ROUND((amount - pending_amount)::numeric, 2) AS paid_amount,
           (MAKE_DATE(year, month, 1) + INTERVAL '1 month - 1 day')::date AS payment_date,
           CASE
             WHEN pending_amount <= 0.01 THEN 'PAID'
             WHEN pending_amount >= amount - 0.01 THEN 'OVERDUE'
             ELSE 'PARTIAL'
           END AS status,
           'Importación APROVIC pendientes: ' || period_concept AS notes,
           data_origin,
           $1::text AS user_id
    FROM allocated
  `, [userId]);
  await client.query('CREATE INDEX ON tmp_aprovic_payment_plan(period_id, owner_id)');
  await client.query('CREATE INDEX ON tmp_aprovic_payment_plan(owner_id, status)');
  await client.query('ANALYZE tmp_aprovic_payment_plan');

  const statsRes = await client.query(`
    WITH total_charge AS (
      SELECT COALESCE(SUM(amount), 0)::numeric AS amount FROM tmp_aprovic_periods
    ),
    unapplied AS (
      SELECT COALESCE(SUM(GREATEST(0, d.debt_amount - tc.amount)), 0)::numeric AS amount
      FROM tmp_aprovic_pending_debts d
      CROSS JOIN total_charge tc
    )
    SELECT
      (SELECT COUNT(*)::int FROM condo_owners WHERE is_active = TRUE) AS active_owners,
      (SELECT COUNT(*)::int FROM tmp_aprovic_pending_debts) AS pending_owners,
      (SELECT COUNT(*)::int FROM tmp_aprovic_periods) AS periods,
      COUNT(*)::int AS payments_to_upsert,
      COUNT(*) FILTER (WHERE paid_amount > 0.01)::int AS payment_records_to_insert,
      COUNT(*) FILTER (WHERE status = 'PAID')::int AS paid_payments,
      COUNT(*) FILTER (WHERE status = 'OVERDUE')::int AS overdue_payments,
      COUNT(*) FILTER (WHERE status = 'PARTIAL')::int AS partial_payments,
      (SELECT amount::float FROM unapplied) AS unapplied_debt_total
    FROM tmp_aprovic_payment_plan
  `);
  return statsRes.rows[0] || {};
}

async function deleteAprovicImportPaymentRecordsFromPlan(client, notePrefix) {
  await client.query(
    `WITH deleted_records AS (
       DELETE FROM aliquot_payment_records pr
       USING tmp_aprovic_payment_plan p
       WHERE pr.period_id = p.period_id
         AND pr.owner_id = p.owner_id
         AND pr.notes LIKE $1
       RETURNING pr.transaction_id
     )
     DELETE FROM aliquot_payment_transactions tx
     USING deleted_records dr
     WHERE tx.id = dr.transaction_id
       AND tx.source_type = 'IMPORT'`,
    [`${notePrefix}%`]
  );
}

async function upsertAprovicPaymentsFromPlan(client) {
  const { rowCount } = await client.query(`
    INSERT INTO aliquot_payments
       (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
        payment_date, status, notes, data_origin, registered_by, created_by, updated_by)
    SELECT id,
           period_id,
           owner_id,
           aliquot_amount,
           0,
           paid_amount,
           payment_date,
           status::payment_status,
           notes,
           data_origin,
           user_id,
           user_id,
           user_id
    FROM tmp_aprovic_payment_plan
    ON CONFLICT (period_id, owner_id) DO UPDATE SET
      aliquot_amount = EXCLUDED.aliquot_amount,
      mora_at_billing = 0,
      paid_amount = EXCLUDED.paid_amount,
      payment_date = EXCLUDED.payment_date,
      status = EXCLUDED.status,
      notes = EXCLUDED.notes,
      data_origin = EXCLUDED.data_origin,
      registered_by = EXCLUDED.registered_by,
      updated_by = EXCLUDED.updated_by
    WHERE aliquot_payments.aliquot_amount IS DISTINCT FROM EXCLUDED.aliquot_amount
       OR aliquot_payments.mora_at_billing IS DISTINCT FROM 0
       OR aliquot_payments.paid_amount IS DISTINCT FROM EXCLUDED.paid_amount
       OR aliquot_payments.payment_date IS DISTINCT FROM EXCLUDED.payment_date
       OR aliquot_payments.status IS DISTINCT FROM EXCLUDED.status
       OR aliquot_payments.notes IS DISTINCT FROM EXCLUDED.notes
       OR aliquot_payments.data_origin IS DISTINCT FROM EXCLUDED.data_origin
  `);
  return rowCount || 0;
}

async function insertAprovicPaymentRecordsFromPlan(client) {
  await ensurePaymentTransactionSchema();
  const { rowCount } = await client.query(`
    WITH payable AS (
      SELECT
        md5('aprovic-import-tx:' || ap.id || ':' || p.payment_date::text || ':' || ROUND(p.paid_amount::numeric, 2)::text) AS transaction_id,
        md5('aprovic-import-record:' || ap.id || ':' || p.payment_date::text || ':' || ROUND(p.paid_amount::numeric, 2)::text) AS record_id,
        ap.id AS payment_id,
        p.owner_id,
        p.period_id,
        ROUND(p.paid_amount::numeric, 2) AS amount,
        p.payment_date,
        'Importación APROVIC pendientes: pago histórico asumido' AS notes,
        p.data_origin,
        p.user_id
      FROM tmp_aprovic_payment_plan p
      JOIN aliquot_payments ap
        ON ap.period_id = p.period_id
       AND ap.owner_id = p.owner_id
      WHERE p.paid_amount > 0.01
    ),
    tx AS (
      INSERT INTO aliquot_payment_transactions
         (id, owner_id, amount, payment_date, notes, source_type, data_origin, registered_by, created_by, updated_by)
      SELECT
        p.transaction_id,
        p.owner_id,
        p.amount,
        p.payment_date,
        p.notes,
        'IMPORT',
        p.data_origin,
        p.user_id,
        p.user_id,
        p.user_id
      FROM payable p
      ON CONFLICT (id) DO UPDATE SET
        amount = EXCLUDED.amount,
        payment_date = EXCLUDED.payment_date,
        notes = EXCLUDED.notes,
        data_origin = EXCLUDED.data_origin,
        registered_by = EXCLUDED.registered_by,
        updated_by = EXCLUDED.updated_by
      RETURNING id
    )
    INSERT INTO aliquot_payment_records
       (id, transaction_id, payment_id, owner_id, period_id, amount, amount_for_period,
        amount_for_mora, payment_date, notes, source_type, data_origin, registered_by, created_by, updated_by)
    SELECT
      p.record_id,
      p.transaction_id,
      p.payment_id,
      p.owner_id,
      p.period_id,
      p.amount,
      p.amount,
      0,
      p.payment_date,
      p.notes,
      'MANUAL',
      p.data_origin,
      p.user_id,
      p.user_id,
      p.user_id
    FROM payable p
    JOIN tx ON tx.id = p.transaction_id
    ON CONFLICT (id) DO UPDATE SET
      amount = EXCLUDED.amount,
      amount_for_period = EXCLUDED.amount_for_period,
      amount_for_mora = 0,
      payment_date = EXCLUDED.payment_date,
      notes = EXCLUDED.notes,
      data_origin = EXCLUDED.data_origin,
      registered_by = EXCLUDED.registered_by,
      updated_by = EXCLUDED.updated_by
    WHERE aliquot_payment_records.amount IS DISTINCT FROM EXCLUDED.amount
       OR aliquot_payment_records.amount_for_period IS DISTINCT FROM EXCLUDED.amount_for_period
       OR aliquot_payment_records.amount_for_mora IS DISTINCT FROM 0
       OR aliquot_payment_records.payment_date IS DISTINCT FROM EXCLUDED.payment_date
       OR aliquot_payment_records.notes IS DISTINCT FROM EXCLUDED.notes
       OR aliquot_payment_records.data_origin IS DISTINCT FROM EXCLUDED.data_origin
       OR aliquot_payment_records.registered_by IS DISTINCT FROM EXCLUDED.registered_by
  `);
  return rowCount || 0;
}

async function recalculateAprovicOwnerMoraFromPlan(client, updatedBy) {
  const { rowCount } = await client.query(
    `WITH target_owners AS (
       SELECT DISTINCT owner_id FROM tmp_aprovic_payment_plan
     ),
     extras AS (
       SELECT e.payment_id, SUM(e.amount)::numeric AS extras_total
       FROM aliquot_payment_extras e
       JOIN aliquot_payments ap ON ap.id = e.payment_id
       JOIN target_owners target ON target.owner_id = ap.owner_id
       WHERE ap.status IN ('OVERDUE', 'PARTIAL')
       GROUP BY e.payment_id
     ),
     debt AS (
       SELECT ap.owner_id,
              COALESCE(SUM(GREATEST(0, ap.aliquot_amount + COALESCE(extras.extras_total, 0) - ap.paid_amount)), 0)::numeric AS mora_amount
       FROM aliquot_payments ap
       JOIN target_owners target ON target.owner_id = ap.owner_id
       LEFT JOIN extras ON extras.payment_id = ap.id
       WHERE ap.status IN ('OVERDUE', 'PARTIAL')
       GROUP BY ap.owner_id
     )
     UPDATE condo_owners o
     SET mora_amount = COALESCE(debt.mora_amount, 0),
         updated_by = $1
     FROM target_owners target
     LEFT JOIN debt ON debt.owner_id = target.owner_id
     WHERE o.id = target.owner_id`,
    [updatedBy]
  );
  return rowCount || 0;
}

async function closeAprovicPeriodsFromPlan(client, updatedBy) {
  const { rowCount } = await client.query(
    `UPDATE condo_expense_periods cep
     SET status = 'CLOSED',
         generated_at = COALESCE(cep.generated_at, NOW()),
         closed_at = COALESCE(cep.closed_at, NOW()),
         updated_by = $1
     FROM tmp_aprovic_periods p
     WHERE cep.id = p.id`,
    [updatedBy]
  );
  return rowCount || 0;
}

const ADMIN_EXPENSE_COLS = `
  ae.id,
  ae.expense_date::text AS "expenseDate",
  ae.expense_type       AS "expenseType",
  ae.category,
  ae.vendor,
  ae.description,
  ae.amount::float      AS amount,
  ae.payment_method     AS "paymentMethod",
  ae.receipt_url        AS "receiptUrl",
  ae.receipt_public_id  AS "receiptPublicId",
  ae.notes,
  ae.registered_by      AS "registeredBy",
  u.email               AS "registeredByEmail",
  ae.created_at         AS "createdAt",
  ae.updated_at         AS "updatedAt"
`;

// ── Config ────────────────────────────────────────────────────

// GET /condominium/expense-items
router.get('/expense-items', authorizePermission('condo_expenses.view'), async (_req, res) => {
  const { rows } = await query(
    `SELECT id, name, description, category, expense_type AS "expenseType",
            amount::float, is_active AS "isActive", is_recurring AS "isRecurring",
            display_order AS "displayOrder", created_at AS "createdAt"
     FROM condo_expense_items
     ORDER BY display_order, created_at`
  );
  const totalFixed    = rows.filter(r => r.isActive && r.isRecurring && r.expenseType === 'FIXED')
                             .reduce((s, r) => s + r.amount, 0);
  const totalVariable = rows.filter(r => r.isActive && r.isRecurring && r.expenseType === 'VARIABLE')
                             .reduce((s, r) => s + r.amount, 0);
  success(res, { items: rows, totalFixed, totalVariable, total: totalFixed + totalVariable });
});

// POST /condominium/expense-items
router.post('/expense-items', authorizePermission('condo_expenses.create'), async (req, res) => {
  const data = z.object({
    name:         z.string().min(2),
    description:  z.string().nullish(),
    category:     z.enum(['MAINTENANCE','SECURITY','CLEANING','UTILITIES','ADMINISTRATION','OTHER']).default('OTHER'),
    expenseType:  z.enum(['FIXED','VARIABLE']),
    amount:       z.number().min(0),
    isActive:     z.boolean().default(true),
    isRecurring:  z.boolean().default(true),
    displayOrder: z.number().int().default(0),
  }).parse(req.body);

  const { rows } = await query(
    `INSERT INTO condo_expense_items
       (id, name, description, category, expense_type, amount, is_active, is_recurring, display_order, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
     RETURNING id, name, description, category, expense_type AS "expenseType",
               amount::float, is_active AS "isActive", is_recurring AS "isRecurring",
               display_order AS "displayOrder", created_at AS "createdAt"`,
    [newId(), data.name, data.description || null, data.category, data.expenseType,
     data.amount, data.isActive, data.isRecurring, data.displayOrder, req.user.id]
  );
  success(res, rows[0], 201);
});

// PUT /condominium/expense-items/:id
router.put('/expense-items/:id', authorizePermission('condo_expenses.update'), async (req, res) => {
  const data = z.object({
    name:         z.string().min(2).optional(),
    description:  z.string().optional().nullable(),
    category:     z.enum(['MAINTENANCE','SECURITY','CLEANING','UTILITIES','ADMINISTRATION','OTHER']).optional(),
    expenseType:  z.enum(['FIXED','VARIABLE']).optional(),
    amount:       z.number().min(0).optional(),
    isActive:     z.boolean().optional(),
    isRecurring:  z.boolean().optional(),
    displayOrder: z.number().int().optional(),
  }).parse(req.body);

  const { rows } = await query(
    `UPDATE condo_expense_items SET
       name          = COALESCE($1, name),
       description   = COALESCE($2, description),
       category      = COALESCE($3, category),
       expense_type  = COALESCE($4, expense_type),
       amount        = COALESCE($5, amount),
       is_active     = COALESCE($6, is_active),
       is_recurring  = COALESCE($7, is_recurring),
       display_order = COALESCE($8, display_order),
       updated_by    = $9
     WHERE id = $10
     RETURNING id, name, description, category, expense_type AS "expenseType",
               amount::float, is_active AS "isActive", is_recurring AS "isRecurring",
               display_order AS "displayOrder", created_at AS "createdAt"`,
    [data.name || null, data.description ?? null, data.category || null, data.expenseType || null,
     data.amount ?? null, data.isActive ?? null, data.isRecurring ?? null, data.displayOrder ?? null,
     req.user.id, req.params.id]
  );
  if (!rows[0]) throw new AppError('Ítem de gasto no encontrado', 404);
  success(res, rows[0]);
});

// PATCH /condominium/expense-items/:id/toggle
router.patch('/expense-items/:id/toggle', authorizePermission('condo_expenses.update'), async (req, res) => {
  const { rows } = await query(
    `UPDATE condo_expense_items SET is_active = NOT is_active, updated_by = $1 WHERE id = $2
     RETURNING id, name, is_active AS "isActive"`,
    [req.user.id, req.params.id]
  );
  if (!rows[0]) throw new AppError('Ítem de gasto no encontrado', 404);
  success(res, rows[0]);
});

// DELETE /condominium/expense-items/:id
router.delete('/expense-items/:id', authorizePermission('condo_expenses.delete'), async (req, res) => {
  const { rows } = await query(
    'DELETE FROM condo_expense_items WHERE id = $1 RETURNING id',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Ítem de gasto no encontrado', 404);
  success(res, null, 200, 'Ítem eliminado');
});

// ── Gastos administrativos reales ──────────────────────────────

const adminExpensePayloadSchema = z.object({
  expenseDate:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  expenseType:   z.enum(['ADMINISTRATIVE','BUILDING_SERVICE','MAINTENANCE','OTHER']).default('ADMINISTRATIVE'),
  category:      z.enum(['MAINTENANCE','SECURITY','CLEANING','UTILITIES','ADMINISTRATION','REPAIR','SUPPLIES','OTHER']).default('ADMINISTRATION'),
  vendor:        z.string().min(2).max(180),
  description:   z.string().min(3).max(800),
  amount:        z.preprocess(v => Number(v), z.number().positive()),
  paymentMethod: z.enum(['CASH','TRANSFER','CARD','CHECK','OTHER']).default('TRANSFER'),
  notes:         z.string().max(1000).optional().nullable(),
});

// GET /condominium/admin-expenses
router.get('/admin-expenses', authorizePermission('condo_admin_expenses.view'), async (req, res) => {
  const { year, month, date_from, date_to, type, category, limit } = req.query;
  const conditions = [];
  const params = [];
  if (year) {
    params.push(parseInt(year, 10));
    conditions.push(`EXTRACT(YEAR FROM ae.expense_date)::int = $${params.length}`);
  }
  if (month) {
    params.push(parseInt(month, 10));
    conditions.push(`EXTRACT(MONTH FROM ae.expense_date)::int = $${params.length}`);
  }
  if (date_from) {
    params.push(String(date_from));
    conditions.push(`ae.expense_date >= $${params.length}`);
  }
  if (date_to) {
    params.push(String(date_to));
    conditions.push(`ae.expense_date <= $${params.length}`);
  }
  if (type) {
    params.push(String(type));
    conditions.push(`ae.expense_type = $${params.length}`);
  }
  if (category) {
    params.push(String(category));
    conditions.push(`ae.category = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitValue = Math.min(Math.max(parseInt(limit || '100', 10) || 100, 1), 300);
  params.push(limitValue);

  const { rows } = await query(
    `SELECT ${ADMIN_EXPENSE_COLS}
     FROM condo_admin_expenses ae
     LEFT JOIN users u ON u.id = ae.registered_by
     ${where}
     ORDER BY ae.expense_date DESC, ae.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  const total = rows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  success(res, { items: rows, total });
});

// GET /condominium/admin-expenses/summary
router.get('/admin-expenses/summary', authorizePermission('condo_admin_expenses.view'), async (req, res) => {
  const now = new Date();
  const year = parseInt(req.query.year || String(now.getFullYear()), 10);
  const month = parseInt(req.query.month || String(now.getMonth() + 1), 10);

  const [{ rows: summaryRows }, { rows: latestRows }] = await Promise.all([
    query(
      `SELECT
         COALESCE(SUM(amount), 0)::float AS total,
         COUNT(*)::int AS count,
         COALESCE(SUM(CASE WHEN expense_type = 'ADMINISTRATIVE' THEN amount ELSE 0 END), 0)::float AS administrative,
         COALESCE(SUM(CASE WHEN expense_type = 'BUILDING_SERVICE' THEN amount ELSE 0 END), 0)::float AS building_services,
         COALESCE(SUM(CASE WHEN expense_type = 'MAINTENANCE' THEN amount ELSE 0 END), 0)::float AS maintenance,
         COALESCE(SUM(CASE WHEN expense_type = 'OTHER' THEN amount ELSE 0 END), 0)::float AS other
       FROM condo_admin_expenses
       WHERE EXTRACT(YEAR FROM expense_date)::int = $1
         AND EXTRACT(MONTH FROM expense_date)::int = $2`,
      [year, month]
    ),
    query(
      `SELECT ${ADMIN_EXPENSE_COLS}
       FROM condo_admin_expenses ae
       LEFT JOIN users u ON u.id = ae.registered_by
       ORDER BY ae.expense_date DESC, ae.created_at DESC
       LIMIT 5`
    ),
  ]);

  success(res, { year, month, ...summaryRows[0], latest: latestRows });
});

// POST /condominium/admin-expenses
router.post('/admin-expenses', authorizePermission('condo_admin_expenses.create'), uploadSingleWithXml, async (req, res) => {
  if (!req.file) throw new AppError('El recibo de compra es obligatorio', 400);
  const data = adminExpensePayloadSchema.parse(req.body);

  const folder = `habbita/condominio/gastos-administrativos/${data.expenseDate.slice(0, 7)}`;
  const { url, publicId } = await uploadToCloudinary(
    req.file.buffer,
    folder,
    req.file.mimetype,
    req.file.originalname
  );

  try {
    const { rows } = await query(
      `INSERT INTO condo_admin_expenses
         (id, expense_date, expense_type, category, vendor, description, amount,
          payment_method, receipt_url, receipt_public_id, notes, registered_by, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$12)
       RETURNING id`,
      [newId(), data.expenseDate, data.expenseType, data.category, data.vendor, data.description,
       data.amount, data.paymentMethod, url, publicId, data.notes || null, req.user.id]
    );
    const created = await query(
      `SELECT ${ADMIN_EXPENSE_COLS}
       FROM condo_admin_expenses ae
       LEFT JOIN users u ON u.id = ae.registered_by
       WHERE ae.id = $1`,
      [rows[0].id]
    );
    success(res, created.rows[0], 201, 'Gasto administrativo registrado');
  } catch (err) {
    await deleteFromCloudinary(publicId);
    throw err;
  }
});

// PATCH /condominium/admin-expenses/:id
router.patch('/admin-expenses/:id', authorizePermission('condo_admin_expenses.update'), uploadSingleWithXml, async (req, res) => {
  const data = adminExpensePayloadSchema.partial().parse(req.body);
  let uploadedReceipt = null;
  let previousReceiptPublicId = null;

  try {
    if (req.file) {
      const existing = await query(
        'SELECT expense_date, receipt_public_id FROM condo_admin_expenses WHERE id = $1',
        [req.params.id]
      );
      if (!existing.rows[0]) throw new AppError('Gasto administrativo no encontrado', 404);
      previousReceiptPublicId = existing.rows[0].receipt_public_id;
      const receiptDate = data.expenseDate || String(existing.rows[0].expense_date).slice(0, 10);
      const folder = `habbita/condominio/gastos-administrativos/${receiptDate.slice(0, 7)}`;
      uploadedReceipt = await uploadToCloudinary(
        req.file.buffer,
        folder,
        req.file.mimetype,
        req.file.originalname
      );
    }

    const { rows } = await query(
      `UPDATE condo_admin_expenses SET
         expense_date       = COALESCE($1, expense_date),
         expense_type       = COALESCE($2, expense_type),
         category           = COALESCE($3, category),
         vendor             = COALESCE($4, vendor),
         description        = COALESCE($5, description),
         amount             = COALESCE($6, amount),
         payment_method     = COALESCE($7, payment_method),
         notes              = COALESCE($8, notes),
         receipt_url        = COALESCE($9, receipt_url),
         receipt_public_id  = COALESCE($10, receipt_public_id),
         updated_at         = NOW(),
         updated_by         = $11
       WHERE id = $12
       RETURNING id`,
      [data.expenseDate ?? null, data.expenseType ?? null, data.category ?? null,
       data.vendor ?? null, data.description ?? null, data.amount ?? null,
       data.paymentMethod ?? null, data.notes ?? null, uploadedReceipt?.url ?? null,
       uploadedReceipt?.publicId ?? null, req.user.id, req.params.id]
    );
    if (!rows[0]) throw new AppError('Gasto administrativo no encontrado', 404);
    if (previousReceiptPublicId) await deleteFromCloudinary(previousReceiptPublicId);
    const updated = await query(
      `SELECT ${ADMIN_EXPENSE_COLS}
       FROM condo_admin_expenses ae
       LEFT JOIN users u ON u.id = ae.registered_by
       WHERE ae.id = $1`,
      [req.params.id]
    );
    success(res, updated.rows[0]);
  } catch (err) {
    if (uploadedReceipt?.publicId) await deleteFromCloudinary(uploadedReceipt.publicId);
    throw err;
  }
});

// DELETE /condominium/admin-expenses/:id
router.delete('/admin-expenses/:id', authorizePermission('condo_admin_expenses.delete'), async (req, res) => {
  const { rows } = await query(
    `DELETE FROM condo_admin_expenses
     WHERE id = $1
     RETURNING receipt_public_id AS "receiptPublicId"`,
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Gasto administrativo no encontrado', 404);
  await deleteFromCloudinary(rows[0].receiptPublicId);
  success(res, null, 200, 'Gasto administrativo eliminado');
});

// ── Catálogo de Provisiones ────────────────────────────────────

// GET /condominium/provision-catalog
router.get('/provision-catalog', authorizePermission('condo_provisions.view'), async (_req, res) => {
  const { rows } = await query(
    `SELECT * FROM provision_catalog ORDER BY sort_order, created_at`
  );
  success(res, rows);
});

// POST /condominium/provision-catalog
router.post('/provision-catalog', authorizePermission('condo_provisions.create'), async (req, res) => {
  const data = z.object({
    name:        z.string().min(2).max(200),
    description: z.string().max(500).default(''),
    calcType:    z.enum(['PERCENTAGE','FIXED','VARIABLE']).default('PERCENTAGE'),
    value:       z.number().min(0),
    isActive:    z.boolean().default(true),
    sortOrder:   z.number().int().default(0),
  }).parse(req.body);
  const { rows } = await query(
    `INSERT INTO provision_catalog (id, name, description, calc_type, value, is_active, sort_order, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING *`,
    [newId(), data.name, data.description, data.calcType, data.value, data.isActive, data.sortOrder, req.user.id]
  );
  success(res, rows[0], 201);
});

// PATCH /condominium/provision-catalog/:id
router.patch('/provision-catalog/:id', authorizePermission('condo_provisions.update'), async (req, res) => {
  const data = z.object({
    name:        z.string().min(2).max(200).optional(),
    description: z.string().max(500).optional(),
    calcType:    z.enum(['PERCENTAGE','FIXED','VARIABLE']).optional(),
    value:       z.number().min(0).optional(),
    isActive:    z.boolean().optional(),
    sortOrder:   z.number().int().optional(),
  }).parse(req.body);
  const { rows } = await query(
    `UPDATE provision_catalog SET
       name        = COALESCE($1, name),
       description = COALESCE($2, description),
       calc_type   = COALESCE($3, calc_type),
       value       = COALESCE($4, value),
       is_active   = COALESCE($5, is_active),
       sort_order  = COALESCE($6, sort_order),
       updated_at  = NOW(),
       updated_by  = $7
     WHERE id = $8 RETURNING *`,
    [data.name ?? null, data.description ?? null, data.calcType ?? null,
     data.value ?? null, data.isActive ?? null, data.sortOrder ?? null,
     req.user.id, req.params.id]
  );
  if (!rows.length) throw new AppError('Provisión no encontrada', 404);
  success(res, rows[0]);
});

// DELETE /condominium/provision-catalog/:id
router.delete('/provision-catalog/:id', authorizePermission('condo_provisions.delete'), async (req, res) => {
  const usage = await query(
    `SELECT COUNT(*)::int AS cnt FROM condo_fund_entries WHERE provision_id = $1`,
    [req.params.id]
  );
  if (usage.rows[0].cnt > 0) {
    throw new AppError('No se puede eliminar: esta provisión tiene movimientos registrados. Desactívela en su lugar.', 400);
  }
  const { rows } = await query(
    'DELETE FROM provision_catalog WHERE id = $1 RETURNING id', [req.params.id]
  );
  if (!rows.length) throw new AppError('Provisión no encontrada', 404);
  success(res, null, 200, 'Provisión eliminada');
});

// ── Config ────────────────────────────────────────────────────
router.get('/config', authorizePermission('condo_config.view'), async (_req, res) => {
  success(res, await getCondoConfigCached());
});

// PUT /condominium/config
router.put('/config', authorizePermission('condo_config.update'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  const data = z.object({
    name:               z.string().optional(),
    legalName:          z.string().trim().max(255).optional().nullable(),
    adminEmail:         z.string().email().optional(),
    operationStartDate: z.preprocess(
      value => value === '' ? null : value,
      z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable()
    ),
    moduleLabel:        z.string().trim().min(2).max(80).optional(),
    unitLabel:          z.string().trim().min(2).max(80).optional(),
    unitLabelShort:     z.string().trim().min(1).max(30).optional(),
    unitPlaceholder:    z.string().trim().min(2).max(120).optional(),
    fixedMaintenance:   z.coerce.number().min(0).optional(),
    fixedSecurity:      z.coerce.number().min(0).optional(),
    fixedCleaning:      z.coerce.number().min(0).optional(),
    fixedOther:         z.coerce.number().min(0).optional(),
    billingMode:        z.enum(['EXPENSE_PERCENTAGE','FIXED_FEE']).optional(),
    defaultFixedFee:    z.coerce.number().min(0).optional(),
    moraEnabled:        z.boolean().optional(),
    moraRate:           z.coerce.number().min(0).max(1).optional(),
    moraGraceDays:      z.coerce.number().int().min(0).optional(),
    capitalReservePct:  z.coerce.number().min(0).optional(),
    capitalReserveType: z.enum(['PERCENTAGE','FIXED']).optional(),
    badDebtPct:         z.coerce.number().min(0).optional(),
    badDebtType:        z.enum(['PERCENTAGE','FIXED']).optional(),
  }).parse(req.body);

  const existing = await query('SELECT id FROM condo_config LIMIT 1');

  if (!existing.rows[0]) {
    const { rows } = await query(
      `INSERT INTO condo_config
         (id, name, legal_name, admin_email, operation_start_date, module_label, unit_label, unit_label_short, unit_placeholder,
          fixed_maintenance, fixed_security, fixed_cleaning, fixed_other,
          billing_mode, default_fixed_fee,
          mora_enabled, mora_rate, mora_grace_days,
          capital_reserve_pct, capital_reserve_type, bad_debt_pct, bad_debt_type,
          created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23) RETURNING *`,
      [
        newId(),
        data.name || 'Condominio',
        data.legalName || null,
        data.adminEmail || null,
        data.operationStartDate || null,
        data.moduleLabel || 'Condominio',
        data.unitLabel || 'Unidad',
        data.unitLabelShort || 'Unid.',
        data.unitPlaceholder || 'Ej: 101, A-3',
        data.fixedMaintenance || 0,
        data.fixedSecurity    || 0,
        data.fixedCleaning    || 0,
        data.fixedOther       || 0,
        data.billingMode      || 'EXPENSE_PERCENTAGE',
        data.defaultFixedFee  || 0,
        data.moraEnabled      ?? true,
        data.moraRate         || 0.02,
        data.moraGraceDays    || 5,
        data.capitalReservePct  || 0,
        data.capitalReserveType || 'PERCENTAGE',
        data.badDebtPct         || 0,
        data.badDebtType        || 'PERCENTAGE',
        req.user.id,
	      ]
	    );
	    await syncCondoDataOrigins();
      invalidateCondoConfigCache();
      invalidateCondoPeriodsCache();
	    return success(res, rows[0], 201);
	  }

  const { rows } = await query(
      `UPDATE condo_config SET
       name                 = COALESCE($1,  name),
       legal_name           = $2,
       admin_email          = COALESCE($3,  admin_email),
       operation_start_date = $4,
       module_label         = COALESCE($5,  module_label),
       unit_label           = COALESCE($6,  unit_label),
       unit_label_short     = COALESCE($7,  unit_label_short),
       unit_placeholder     = COALESCE($8,  unit_placeholder),
       fixed_maintenance    = COALESCE($9,  fixed_maintenance),
       fixed_security       = COALESCE($10, fixed_security),
       fixed_cleaning       = COALESCE($11, fixed_cleaning),
       fixed_other          = COALESCE($12, fixed_other),
       billing_mode         = COALESCE($13, billing_mode),
       default_fixed_fee    = COALESCE($14, default_fixed_fee),
       mora_enabled         = COALESCE($15, mora_enabled),
       mora_rate            = COALESCE($16, mora_rate),
       mora_grace_days      = COALESCE($17, mora_grace_days),
       capital_reserve_pct  = COALESCE($18, capital_reserve_pct),
       capital_reserve_type = COALESCE($19, capital_reserve_type),
       bad_debt_pct         = COALESCE($20, bad_debt_pct),
       bad_debt_type        = COALESCE($21, bad_debt_type),
       updated_by           = $22
     WHERE id = $23 RETURNING *`,
    [
      data.name || null, data.legalName || null, data.adminEmail || null,
      data.operationStartDate || null,
      data.moduleLabel || null, data.unitLabel || null,
      data.unitLabelShort || null, data.unitPlaceholder || null,
      data.fixedMaintenance  ?? null, data.fixedSecurity    ?? null,
      data.fixedCleaning     ?? null, data.fixedOther       ?? null,
      data.billingMode       || null, data.defaultFixedFee  ?? null,
      data.moraEnabled       ?? null, data.moraRate         ?? null,
      data.moraGraceDays     ?? null,
      data.capitalReservePct  ?? null, data.capitalReserveType || null,
      data.badDebtPct         ?? null, data.badDebtType        || null,
      req.user.id,
      existing.rows[0].id,
    ]
  );
  await syncCondoDataOrigins();
  invalidateCondoConfigCache();
  invalidateCondoPeriodsCache();
  success(res, rows[0]);
});

// POST /condominium/config/logo — subir o reemplazar logo institucional
router.post('/config/logo', authorizePermission('condo_config.update'), uploadSingle, async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  if (!req.file) throw new AppError('Logo requerido', 400);
  const allowed = ['image/png', 'image/jpeg', 'image/jpg'];
  if (!allowed.includes(req.file.mimetype)) {
    throw new AppError('Solo se aceptan logos PNG o JPG', 400);
  }

  const existing = await query('SELECT id, logo_public_id FROM condo_config LIMIT 1');
  const current = existing.rows[0];
  const { url, publicId } = await uploadToCloudinary(
    req.file.buffer,
    'habbita/condominio/branding',
    req.file.mimetype,
    req.file.originalname
  );

  try {
    let rows;
    if (!current) {
      rows = (await query(
        `INSERT INTO condo_config (id, name, logo_url, logo_public_id, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$5) RETURNING *`,
        [newId(), 'Condominio', url, publicId, req.user.id]
      )).rows;
    } else {
      rows = (await query(
        `UPDATE condo_config
         SET logo_url = $1, logo_public_id = $2, updated_by = $3
         WHERE id = $4 RETURNING *`,
        [url, publicId, req.user.id, current.id]
      )).rows;
    }
    if (current?.logo_public_id && current.logo_public_id !== publicId) {
      try { await deleteFromCloudinary(current.logo_public_id); } catch (_) { /* best-effort */ }
    }
    invalidateCondoConfigCache();
    success(res, rows[0], current ? 200 : 201, 'Logo actualizado');
  } catch (err) {
    try { await deleteFromCloudinary(publicId); } catch (_) { /* best-effort */ }
    throw err;
  }
});

// ── Propietarios ──────────────────────────────────────────────

// ── Convenios de pago ─────────────────────────────────────────

const agreementInstallmentSchema = z.object({
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount: z.number().positive(),
});

function parseMultipartJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch (_) { return value; }
}

const agreementCreateSchema = z.object({
  ownerId: z.string().min(1).max(36),
  agreementNumber: z.string().trim().min(1, 'El código del convenio es obligatorio').max(40),
  paymentPlanType: z.enum(['MONTHLY', 'CUSTOM']),
  periodIds: z.preprocess(parseMultipartJson, z.array(z.string().min(1).max(36)).min(1)),
  installments: z.preprocess(parseMultipartJson, z.array(agreementInstallmentSchema).min(1)),
  initialPaymentAmount: z.coerce.number().min(0).default(0),
  notarizedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notaryReference: z.string().trim().max(160).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
});

// La edición de un convenio es deliberadamente limitada: solo permite
// corregir su nombre/código y reemplazar el PDF notarizado. Los importes,
// fechas, cuotas, períodos, pagos y estado no se pueden modificar desde aquí.
const agreementUpdateSchema = z.object({
  agreementNumber: z.string().trim().min(1, 'El nombre del convenio es obligatorio').max(40),
});

const agreementInitialPaymentSchema = z.object({
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de pago inválida'),
  sourceReference: z.string().trim().max(120).optional().nullable(),
  paymentNotes: z.string().trim().max(500).optional().nullable(),
});

const agreementImportInstallmentSchema = z.object({
  installmentNo: z.preprocess(value => value === undefined || value === '' ? undefined : Number(value), z.number().int().positive().optional()),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de cuota inválida'),
  amount: z.preprocess(value => parseImportAmount(value), z.number().positive().max(99999999.99)),
});

const agreementImportTableSchema = z.object({
  unitNumber: z.string().trim().min(1).max(80),
  installments: z.array(agreementImportInstallmentSchema).min(1).max(500),
});

const agreementImportPayloadSchema = z.object({
  tables: z.preprocess(parseMultipartJson, z.array(agreementImportTableSchema).min(1).max(100)),
  confirm: z.preprocess(value => {
    if (typeof value === 'boolean') return value;
    return String(value || '').trim().toLowerCase() === 'true';
  }, z.boolean()).default(false),
  sourceReference: z.string().trim().max(120).optional(),
});

function agreementSelectColumns() {
  return `a.id, a.owner_id AS "ownerId", a.agreement_number AS "agreementNumber",
    a.payment_plan_type AS "paymentPlanType", a.total_amount::float AS "totalAmount",
    a.original_amount::float AS "originalAmount", a.initial_payment_amount::float AS "initialPaymentAmount",
    a.status, a.notarized_at AS "notarizedAt",
    CASE WHEN a.notes LIKE 'Importación desde %' THEN NULL ELSE a.notary_reference END AS "notaryReference",
    a.notarized_document_url AS "notarizedDocumentUrl",
    CASE WHEN a.notes LIKE 'Importación desde %' THEN 'Convenio registrado como histórico' ELSE a.notes END AS notes,
    a.created_at AS "createdAt", a.updated_at AS "updatedAt",
    o.name AS "ownerName", o.unit_number AS "apartmentNumber"`;
}

const advancePaymentPayloadSchema = z.object({
  ownerId: z.string().min(1).max(36),
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periods: z.preprocess(value => Number(value), z.number().int().min(1).max(120)),
  // Para cuota variable el valor se declara expresamente; no se proyecta un
  // valor futuro que el sistema todavía no conoce.
  baseAmount: z.preprocess(value => value === undefined || value === '' ? undefined : Number(value), z.number().positive().optional()),
  discountType: z.enum(['NONE', 'PERCENTAGE', 'FIXED']).default('NONE'),
  discountValue: z.preprocess(value => value === '' || value === undefined ? 0 : Number(value), z.number().min(0)).default(0),
  amountPaid: z.preprocess(value => Number(value), z.number().nonnegative()),
  sourceReference: z.string().trim().max(80).optional(),
  notes: z.string().trim().max(2000).optional(),
});

const discountConfigurationPayloadSchema = z.object({
  ownerId: z.string().min(1).max(36),
  periods: z.coerce.number().int().min(1).max(120),
  baseAmount: z.preprocess(value => value === undefined || value === '' ? undefined : Number(value), z.number().positive().optional()),
  discountType: z.enum(['NONE', 'PERCENTAGE', 'FIXED']).default('NONE'),
  discountValue: z.preprocess(value => value === '' || value === undefined ? 0 : Number(value), z.number().min(0)).default(0),
  notes: z.string().trim().max(2000).optional(),
});

// Importación de regularización anual. La fecha vive en la cabecera para que
// todos los predios reciban exactamente la misma fecha de pago.
const annualDiscountPaymentPayloadSchema = z.object({
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de pago inválida'),
  periodYear: z.coerce.number().int().min(1990).max(2200).optional(),
  periods: z.coerce.number().int().min(1).max(120).default(12),
  discountType: z.enum(['NONE', 'PERCENTAGE', 'FIXED']).default('PERCENTAGE'),
  discountValue: z.preprocess(value => value === '' || value === undefined ? 0 : Number(value), z.number().min(0)).default(0),
  applyHistoricalPeriods: z.boolean().default(true),
  sourceReference: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(2000).optional(),
  owners: z.array(z.object({
    ownerId: z.string().trim().min(1).max(36).optional(),
    unitNumber: z.string().trim().min(1).max(80).optional(),
    baseAmount: z.preprocess(value => value === undefined || value === '' ? undefined : Number(value), z.number().positive().optional()),
    amountPaid: z.preprocess(value => value === undefined || value === '' ? undefined : Number(value), z.number().positive().optional()),
    notes: z.string().trim().max(1000).optional(),
  }).refine(item => item.ownerId || item.unitNumber, {
    message: 'Cada elemento debe incluir ownerId o unitNumber',
  })).min(1).max(1000),
});

const historicalStatementPeriodSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2200),
  month: z.coerce.number().int().min(1).max(12),
  amount: z.preprocess(value => Number(value), z.number().positive().max(99999999.99)),
  notes: z.string().trim().max(500).optional(),
});

const historicalOwnerStatementSchema = z.object({
  ownerId: z.string().trim().min(1).max(36).optional(),
  unitNumber: z.string().trim().min(1).max(80).optional(),
  periods: z.array(historicalStatementPeriodSchema).min(1).max(500),
}).refine(item => item.ownerId || item.unitNumber, {
  message: 'Cada propietario debe incluir ownerId o unitNumber',
});

const historicalOwnerStatementsPayloadSchema = z.object({
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de pago inválida'),
  cutoffDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de corte inválida').default('2026-08-31'),
  sourceReference: z.string().trim().max(80).default('HISTORICAL_OWNER_STATEMENTS:2026-08'),
  notes: z.string().trim().max(2000).optional(),
  confirm: z.boolean().default(false),
  owners: z.array(historicalOwnerStatementSchema).min(1).max(100),
});

const closedPeriodAssignmentPayloadSchema = z.object({
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de pago inválida'),
  untilDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de corte inválida').default('2025-12-31'),
  periodType: z.enum(['REGULAR', 'EXTRAORDINARY']).default('REGULAR'),
  sourceReference: z.string().trim().max(80).default('HISTORICAL_CLOSED_PERIOD_ASSIGNMENT:2025-12'),
  notes: z.string().trim().max(2000).optional(),
  confirm: z.boolean().default(false),
  owners: z.array(z.object({
    ownerId: z.string().trim().min(1).max(36).optional(),
    unitNumber: z.string().trim().min(1).max(80).optional(),
  }).refine(item => item.ownerId || item.unitNumber, {
    message: 'Cada propietario debe incluir ownerId o unitNumber',
  })).min(1).max(1000),
});

const ownerTotalDebtPeriodsPayloadSchema = z.object({
  unitNumber: z.string().trim().min(1).max(80),
  totalDebt: z.preprocess(
    value => parseImportAmount(value),
    z.number().nonnegative().max(99999999.99)
  ),
  untilDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de corte inválida'),
  periodType: z.enum(['REGULAR', 'EXTRAORDINARY']).default('REGULAR'),
  sourceReference: z.string().trim().max(120).default('OWNER_TOTAL_DEBT_HISTORICAL'),
  notes: z.string().trim().max(2000).optional(),
  confirm: z.boolean().default(false),
});

const ownerAliquotRatePayloadSchema = z.object({
  untilDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de corte inválida'),
  periodType: z.enum(['REGULAR', 'EXTRAORDINARY']).default('REGULAR'),
  onlyClosed: z.boolean().default(false),
  markAsPaid: z.boolean().default(false),
  sourceReference: z.string().trim().max(120).default('OWNER_ALIQUOT_RATE_ASSIGNMENT'),
  notes: z.string().trim().max(2000).optional(),
  confirm: z.boolean().default(false),
  owners: z.array(z.object({
    unitNumber: z.string().trim().min(1).max(80),
    propertyName: z.string().trim().min(1).max(200),
    rates: z.array(z.object({
      fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inicial de tarifa inválida').optional(),
      untilDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha final de tarifa inválida').optional(),
      hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha hasta de tarifa inválida').optional(),
      amount: z.preprocess(value => Number(value), z.number().positive().max(99999999.99)),
      notes: z.string().trim().max(1000).optional(),
    }).refine(rate => rate.fromDate || rate.untilDate || rate.hasta, {
      message: 'Cada tarifa debe incluir fromDate, untilDate o hasta',
    })).min(1).max(120),
  })).min(1).max(1000),
});

const deleteOwnerPeriodsPayloadSchema = z.object({
  unitNumber: z.string().trim().min(1).max(80),
  confirm: z.boolean().default(false),
});

const cleanupOwnerFinancialDataPayloadSchema = z.object({
  unitNumber: z.string().trim().min(1).max(80),
  confirm: z.boolean().default(false),
});

function isExactIsoDate(value) {
  return normalizeDateToIso(value) === value;
}

function historicalPeriodKey(year, month) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
}

function historicalStableId(...parts) {
  return crypto.createHash('md5').update(parts.map(part => String(part)).join(':')).digest('hex');
}

function agreementImportUnitKey(value) {
  return cleanImportText(value).toUpperCase();
}

function agreementImportMonthStart(value) {
  const iso = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(0, 7)}-01` : null;
}

function agreementImportAddMonths(monthStart, amount) {
  const [year, month] = String(monthStart).slice(0, 7).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1 + Number(amount || 0), 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function agreementImportMonthRange(fromMonth, toMonth) {
  if (!fromMonth || !toMonth || fromMonth > toMonth) return [];
  const result = [];
  for (let cursor = fromMonth; cursor <= toMonth; cursor = agreementImportAddMonths(cursor, 1)) {
    result.push(cursor);
  }
  return result;
}

function agreementImportDate(value, label, rowNumber = null, { optional = true } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') {
    if (optional) return null;
    throw new AppError(`${label}${rowNumber ? ` en la fila ${rowNumber}` : ''} es obligatorio.`, 400);
  }
  const text = normalizeImportText(value);
  if (optional && ['nada', 'no aplica', 'na', 'n/a', '-'].includes(text)) return null;
  // Excel puede entregar fechas escritas como texto compacto, por ejemplo
  // "30-sep-25". El normalizador general acepta "30 sep 25", pero no esa
  // variante con guiones; convertirla antes evita rechazar pagos válidos.
  const compactMonthDate = text.match(/^(\d{1,2})[-/.]([a-z]+)[-/.](\d{2,4})$/);
  const iso = compactMonthDate
    ? parseMovementDate(`${compactMonthDate[1]} ${compactMonthDate[2]} ${compactMonthDate[3]}`)
    : parseMovementDate(value);
  if (!iso) throw new AppError(`${label}${rowNumber ? ` en la fila ${rowNumber}` : ''} tiene una fecha inválida.`, 400);
  return iso;
}

function agreementImportAmount(value, label, rowNumber = null, { optional = true } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') {
    if (optional) return null;
    throw new AppError(`${label}${rowNumber ? ` en la fila ${rowNumber}` : ''} es obligatorio.`, 400);
  }
  const amount = parseImportAmount(value);
  if (amount === null || amount < 0) {
    throw new AppError(`${label}${rowNumber ? ` en la fila ${rowNumber}` : ''} tiene un monto inválido.`, 400);
  }
  return roundMoney(amount);
}

function parseAgreementImportWorkbook(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellNF: false });
  const worksheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!worksheet) throw new AppError('El Excel de convenios no contiene hojas.', 422);

  const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: null, raw: true });
  // Los encabezados pueden variar por mes/año, usar "de" o "del" y venir
  // con saltos de línea por el ancho de la celda.
  const normalizedCell = value => normalizeImportText(value).replace(/\s+/g, ' ');
  const headerIndex = rows.findIndex(row => {
    const values = row.map(normalizedCell);
    return values.includes('solar') && values.some(value => /\bvalor\s+(?:del\s+)?convenio\b/.test(value));
  });
  if (headerIndex < 0) throw new AppError('No se encontraron los encabezados esperados del Excel de convenios.', 422);

  const header = rows[headerIndex] || [];
  const findColumn = (predicate, label, { optional = false } = {}) => {
    const index = header.findIndex(value => predicate(normalizedCell(value)));
    if (index < 0 && optional) return -1;
    if (index < 0) throw new AppError(`No se encontró la columna "${label}" en el Excel.`, 422);
    return index;
  };
  const columns = {
    unit: findColumn(value => value === 'solar', 'Solar'),
    beforeUntil: findColumn(value => /pagado\s+antes\s+(?:de|del)\s+convenio/.test(value), 'Pagado antes de convenio', { optional: true }),
    agreementAmount: findColumn(value => /\bvalor\s+(?:del\s+)?convenio\b/.test(value), 'Valor convenio'),
    agreementFrom: findColumn(value => /alicuotas?\s+incluidas?.*\bconvenio\b.*\bdesde\b/.test(value), 'Alícuotas incluidas en convenio desde'),
    agreementUntil: findColumn(value => /alicuotas?\s+incluidas?.*\bconvenio\b.*\bhasta\b/.test(value), 'Alícuotas incluidas en convenio hasta'),
    // El mes y el año del encabezado pueden cambiar; solo se busca "Pagado hasta".
    paidUntil: findColumn(value => /\bpagado\s+hasta\b/.test(value), 'Pagado hasta', { optional: true }),
    paymentDate: findColumn(value => /\bfecha\s+.*pago\s+.*cuota\b/.test(value), 'Fecha pago de cuota'),
    paymentAmount: findColumn(value => /\bvalor\s+pagado\s+.*cuota\s+.*convenio\b/.test(value), 'Valor pagado de cuota de convenio'),
    outstanding: findColumn(value => /\bfalta\s+por\s+pagar\b/.test(value), 'Falta por pagar'),
    currentMonth: findColumn(value => /\bmeses?\s+pagados?\s+corrientes?\b/.test(value), 'Meses pagados corrientes', { optional: true }),
  };

  const groups = [];
  let current = null;
  const pushCurrent = () => {
    if (!current) return;
    // Todas las filas que tienen fecha y valor son pagos reales. Las columnas
    // "Pagado hasta ..." y "Falta por pagar" son resúmenes del Excel y pueden
    // tener fórmulas con rangos desactualizados (por ejemplo, D-38 suma hasta
    // la fila 41 aunque existen pagos reales hasta la fila 48). No deben
    // cortar ni excluir filas de la columna "Fecha pago de cuota".
    const payments = current.payments;
    const paidFromRows = roundMoney(payments.reduce((sum, payment) => sum + payment.amount, 0));
    const paidUntil = paidFromRows;
    const outstanding = roundMoney(Math.max(0, current.agreementAmount - paidFromRows));
    if (!current.agreementFrom || !current.agreementUntil) {
      throw new AppError(`El predio ${current.unitNumber} no tiene completo el rango del convenio.`, 400);
    }
    if (current.agreementFrom > current.agreementUntil) {
      throw new AppError(`El rango del convenio del predio ${current.unitNumber} es inválido.`, 400);
    }
    if (current.beforeUntil && current.beforeUntil >= current.agreementFrom) {
      throw new AppError(`El período anterior al convenio del predio ${current.unitNumber} se cruza con el convenio.`, 400);
    }
    const currentMonths = [...new Set(current.currentMonths.map(agreementImportMonthStart))].sort();
    if (currentMonths.some(value => !value)) {
      throw new AppError(`Hay un mes corriente inválido para el predio ${current.unitNumber}.`, 400);
    }
    if (!payments.length || payments[0].amount <= 0.01) {
      throw new AppError(`El predio ${current.unitNumber} debe tener un aporte inicial en la primera fila de pagos.`, 400);
    }
    current.currentMonths = currentMonths;
    // La primera fila de pagos del Excel es el aporte inicial. Las filas
    // siguientes son pagos de cuotas y se aplican FIFO a la tabla del
    // convenio; su fecha real no determina qué cuota cubren.
    current.initialPayment = payments[0];
    current.payments = payments.slice(1);
    current.allPayments = payments;
    current.ignoredScheduledPayments = [];
    current.ignoredScheduledAmount = 0;
    current.paidUntil = paidUntil;
    current.outstanding = outstanding;
    current.paidFromRows = paidFromRows;
    groups.push(current);
    current = null;
  };

  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const row = rows[index] || [];
    const rowNumber = index + 1;
    const rawUnit = row[columns.unit];
    const normalizedUnit = normalizedCell(rawUnit);
    // El archivo repite los encabezados antes de cada predio.
    if (normalizedUnit === 'solar') continue;
    if (rawUnit !== null && rawUnit !== undefined && String(rawUnit).trim() !== '') {
      pushCurrent();
      current = {
        unitNumber: cleanImportText(rawUnit),
        sourceRow: rowNumber,
        beforeUntil: columns.beforeUntil >= 0
          ? agreementImportDate(row[columns.beforeUntil], 'Pagado antes de convenio', rowNumber)
          : null,
        agreementAmount: agreementImportAmount(row[columns.agreementAmount], 'Valor convenio', rowNumber, { optional: false }),
        agreementFrom: agreementImportDate(row[columns.agreementFrom], 'Alícuotas incluidas en convenio desde', rowNumber, { optional: false }),
        agreementUntil: agreementImportDate(row[columns.agreementUntil], 'Alícuotas incluidas en convenio hasta', rowNumber, { optional: false }),
        paidUntil: columns.paidUntil >= 0
          ? agreementImportAmount(row[columns.paidUntil], 'Pagado hasta', rowNumber)
          : null,
        outstanding: agreementImportAmount(row[columns.outstanding], 'Falta por pagar', rowNumber),
        payments: [],
        currentMonths: [],
      };
    }
    if (!current) continue;

    const rawPaymentDate = row[columns.paymentDate];
    const rawPaymentAmount = row[columns.paymentAmount];
    const hasPaymentDate = rawPaymentDate !== null && rawPaymentDate !== undefined && String(rawPaymentDate).trim() !== '';
    const hasPaymentAmount = rawPaymentAmount !== null && rawPaymentAmount !== undefined && String(rawPaymentAmount).trim() !== '';
    if (hasPaymentDate || hasPaymentAmount) {
      if (!hasPaymentDate || !hasPaymentAmount) {
        throw new AppError(`La fila ${rowNumber} debe tener fecha y valor del pago de cuota.`, 400);
      }
      current.payments.push({
        paymentDate: agreementImportDate(rawPaymentDate, 'Fecha pago de cuota', rowNumber, { optional: false }),
        amount: agreementImportAmount(rawPaymentAmount, 'Valor pagado de cuota de convenio', rowNumber, { optional: false }),
        sourceRow: rowNumber,
      });
    }

    const rawCurrentMonth = columns.currentMonth >= 0 ? row[columns.currentMonth] : null;
    if (rawCurrentMonth !== null && rawCurrentMonth !== undefined && String(rawCurrentMonth).trim() !== '') {
      const month = agreementImportDate(rawCurrentMonth, 'Meses pagados corrientes', rowNumber, { optional: false });
      current.currentMonths.push(month);
    }
  }
  pushCurrent();

  const seenUnits = new Set();
  for (const group of groups) {
    const key = agreementImportUnitKey(group.unitNumber);
    if (seenUnits.has(key)) throw new AppError(`El predio ${group.unitNumber} aparece más de una vez en el Excel.`, 400);
    seenUnits.add(key);
  }
  if (!groups.length) throw new AppError('El Excel no contiene predios para importar.', 422);
  return { groups, fileName: workbook.SheetNames[0] };
}

function normalizeAgreementImportTables(tables, groups) {
  const tableByUnit = new Map();
  for (const input of tables) {
    const key = agreementImportUnitKey(input.unitNumber);
    if (tableByUnit.has(key)) throw new AppError(`La tabla de cuotas del predio ${input.unitNumber} está repetida.`, 400);
    const installments = input.installments.map((item, index) => ({
      installmentNo: item.installmentNo || index + 1,
      dueDate: item.dueDate,
      amount: roundMoney(item.amount),
    })).sort((first, second) => first.installmentNo - second.installmentNo);
    const installmentNumbers = new Set();
    for (const installment of installments) {
      if (installmentNumbers.has(installment.installmentNo)) {
        throw new AppError(`La tabla de cuotas del predio ${input.unitNumber} tiene números repetidos.`, 400);
      }
      installmentNumbers.add(installment.installmentNo);
    }
    const total = roundMoney(installments.reduce((sum, installment) => sum + installment.amount, 0));
    tableByUnit.set(key, { unitNumber: input.unitNumber, installments, total });
  }

  const groupUnits = new Set(groups.map(group => agreementImportUnitKey(group.unitNumber)));
  for (const group of groups) {
    if (!tableByUnit.has(agreementImportUnitKey(group.unitNumber))) {
      throw new AppError(`Falta la tabla JSON de cuotas para el predio ${group.unitNumber}.`, 400);
    }
  }
  for (const key of tableByUnit.keys()) {
    if (!groupUnits.has(key)) throw new AppError(`La tabla JSON contiene un predio que no existe en el Excel.`, 400);
  }
  return tableByUnit;
}

function buildAgreementImportNumber(unitNumber, fromDate, untilDate) {
  const unit = agreementImportUnitKey(unitNumber).replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const suffix = `${String(fromDate).slice(0, 7).replace('-', '')}-${String(untilDate).slice(0, 7).replace('-', '')}`;
  const candidate = `CONV-${unit}-${suffix}`;
  return candidate.length <= 40 ? candidate : `CONV-${historicalStableId(unitNumber, fromDate, untilDate).slice(0, 30)}`;
}

// Los convenios históricos del archivo parten de 2015. Este valor solo se
// usa cuando todavía no existe ningún período regular en la base de datos;
// si ya existen, se conserva el primer período registrado como inicio.
const AGREEMENT_IMPORT_DEFAULT_FIRST_MONTH = '2015-01-01';

async function buildAgreementImportPlan({ fileBuffer, fileName, tables, sourceReference, userId }) {
  const parsedWorkbook = parseAgreementImportWorkbook(fileBuffer);
  const tableByUnit = normalizeAgreementImportTables(tables, parsedWorkbook.groups);
  const configRes = await query(
    `SELECT operation_start_date, default_fixed_fee, billing_mode
       FROM condo_config LIMIT 1`
  );
  const condoConfig = configRes.rows[0] || {};
  const operationStartDate = normalizeDateToIso(condoConfig.operation_start_date);
  if (!operationStartDate) {
    throw new AppError('Configura la fecha de inicio de operaciones antes de importar convenios.', 400);
  }
  const operationStartMonth = agreementImportMonthStart(operationStartDate);

  const periodRowsRes = await query(
    `SELECT id, month::int AS month, year::int AS year, status,
            data_origin AS "dataOrigin", period_concept AS "periodConcept"
       FROM condo_expense_periods
      WHERE period_type = 'REGULAR'
      ORDER BY year ASC, month ASC, created_at ASC`
  );
  const periodsByMonth = new Map();
  for (const row of periodRowsRes.rows) {
    const key = historicalPeriodKey(row.year, row.month);
    if (!periodsByMonth.has(key)) periodsByMonth.set(key, row);
  }
  const existingRegularMonths = [...periodsByMonth.keys()].sort();
  const latestExistingMonth = existingRegularMonths.at(-1) || null;
  const latestOpenMonth = existingRegularMonths
    .filter(monthKey => periodsByMonth.get(monthKey)?.status !== 'CLOSED')
    .at(-1) || null;
  // Si existe un período abierto, la importación debe llegar hasta él. Así
  // los períodos cerrados posteriores al último mes corriente pagado quedan
  // en mora y el último período abierto queda pendiente.
  const currentPeriodsEndMonth = latestOpenMonth || latestExistingMonth || agreementImportAddMonths(operationStartMonth, -1);
  // El historial de la ciudadela comienza en 2015 aunque todavía no existan
  // filas de períodos anteriores en la base de datos.
  const importFirstMonth = AGREEMENT_IMPORT_DEFAULT_FIRST_MONTH;

  const sourcePrefix = `CONVENIO_EXCEL:${sourceReference}`;
  const sourceDuplicateRes = await query(
    `SELECT agreement_number AS value
       FROM condo_payment_agreements
      WHERE notary_reference = $1
      LIMIT 1`,
    [sourceReference]
  );
  if (sourceDuplicateRes.rows[0]) {
    throw new AppError(`La importación ${sourceReference} ya fue registrada.`, 409);
  }
  const transactionDuplicateRes = await query(
    `SELECT source_reference AS value
       FROM aliquot_payment_transactions
      WHERE source_reference = $1 OR source_reference LIKE $2 || ':%'
      LIMIT 1`,
    [sourcePrefix, sourcePrefix]
  );
  if (transactionDuplicateRes.rows[0]) {
    throw new AppError(`La importación ${sourceReference} ya tiene pagos registrados.`, 409);
  }

  const normalizedOwners = [];
  const ownerByUnit = new Map();

  for (const group of parsedWorkbook.groups) {
    const table = tableByUnit.get(agreementImportUnitKey(group.unitNumber));
    const initialPaymentAmount = roundMoney(group.initialPayment?.amount || 0);
    if (initialPaymentAmount <= 0.01 || initialPaymentAmount >= group.agreementAmount - 0.01) {
      throw new AppError(`El aporte inicial del predio ${group.unitNumber} debe ser mayor que cero y menor que el valor total del convenio.`, 400);
    }
    const totalAfterInitial = roundMoney(group.agreementAmount - initialPaymentAmount);
    const tableTotal = roundMoney(table.total);
    let agreementInstallments = table.installments;
    let tableIncludesInitial = false;
    if (Math.abs(tableTotal - group.agreementAmount) <= 0.01) {
      const tableInitial = table.installments[0];
      if (!tableInitial || Math.abs(Number(tableInitial.amount) - initialPaymentAmount) > 0.01) {
        throw new AppError(`La primera cuota de la tabla del predio ${group.unitNumber} debe coincidir con el aporte inicial de $${initialPaymentAmount.toFixed(2)}.`, 400);
      }
      agreementInstallments = table.installments.slice(1);
      tableIncludesInitial = true;
    } else if (Math.abs(tableTotal - totalAfterInitial) > 0.01) {
      throw new AppError(`Las cuotas del predio ${group.unitNumber} deben sumar $${totalAfterInitial.toFixed(2)} después de descontar el aporte inicial.`, 400);
    }
    // El número de cuota se reinicia después del aporte inicial. Así la
    // primera fila posterior al aporte siempre es la cuota 1, aunque la tabla
    // enviada todavía numere el aporte como cuota 1.
    agreementInstallments = agreementInstallments.map((installment, index) => ({
      ...installment,
      installmentNo: index + 1,
    }));
    const installmentTotal = roundMoney(agreementInstallments.reduce((sum, installment) => sum + installment.amount, 0));
    if (Math.abs(installmentTotal - totalAfterInitial) > 0.01) {
      throw new AppError(`La tabla del predio ${group.unitNumber} no cuadra después de separar el aporte inicial.`, 400);
    }
    const planTable = {
      ...table,
      installments: agreementInstallments,
      total: installmentTotal,
      initialInstallment: tableIncludesInitial ? table.installments[0] : null,
    };

    const ownerRes = await query(
      `SELECT id, unit_number, name, fixed_fee_override, fixed_fee_notes, mora_amount
         FROM condo_owners
        WHERE unit_number = $1`,
      [group.unitNumber]
    );
    const owner = ownerRes.rows[0];
    if (!owner) throw new AppError(`Propietario no encontrado para el predio ${group.unitNumber}.`, 404);
    const ownerKey = agreementImportUnitKey(owner.unit_number);
    if (ownerByUnit.has(ownerKey)) throw new AppError(`El predio ${group.unitNumber} está repetido en la importación.`, 400);
    ownerByUnit.set(ownerKey, owner);

    const activeAgreementRes = await query(
      `SELECT id, agreement_number AS "agreementNumber"
         FROM condo_payment_agreements
        WHERE owner_id = $1 AND status = 'ACTIVE'
        LIMIT 1`,
      [owner.id]
    );
    if (activeAgreementRes.rows[0]) {
      throw new AppError(`El predio ${owner.unit_number} ya tiene un convenio activo (${activeAgreementRes.rows[0].agreementNumber}).`, 409);
    }

    const agreementFromMonth = agreementImportMonthStart(group.agreementFrom);
    const agreementUntilMonth = agreementImportMonthStart(group.agreementUntil);
    const currentMonths = new Set(group.currentMonths);
    const currentStartMonth = agreementImportAddMonths(agreementUntilMonth, 1);
    const currentEndMonth = currentPeriodsEndMonth;
    for (const currentMonth of currentMonths) {
      if (currentMonth < currentStartMonth || currentMonth > currentEndMonth) {
        throw new AppError(`El mes corriente ${currentMonth} del predio ${owner.unit_number} está fuera del rango posterior al convenio y hasta el último período abierto.`, 400);
      }
    }

    const expectedPeriods = [];
    const expectedByMonth = new Map();
    const addExpectedPeriod = (monthKey, category) => {
      if (expectedByMonth.has(monthKey)) throw new AppError(`El período ${monthKey} se repite entre rangos para ${owner.unit_number}.`, 400);
      const existing = periodsByMonth.get(monthKey) || null;
      const paymentStatus = category === 'CURRENT_PAID'
        || category === 'BEFORE_AGREEMENT'
        || category === 'AGREEMENT'
        ? 'PAID'
        : existing?.status === 'CLOSED' || !existing
          ? 'OVERDUE'
          : 'PENDING';
      const item = {
        monthKey,
        category,
        periodId: existing?.id || null,
        periodStatus: existing?.status || 'CLOSED',
        dataOrigin: existing?.dataOrigin || dataOriginForPeriod(Number(monthKey.slice(5, 7)), Number(monthKey.slice(0, 4)), operationStartDate),
        periodConcept: existing?.periodConcept || 'Gastos Comunes (Alicuota Ordinaria)',
        paymentStatus,
        paymentId: null,
        existingPaymentStatus: null,
        existingPaidAmount: 0,
        existingPaymentRecords: 0,
        existingAgreementLink: false,
        paymentAction: 'CREATE',
        amount: roundMoney(owner.fixed_fee_override ?? condoConfig.default_fixed_fee ?? 0),
      };
      expectedByMonth.set(monthKey, item);
      expectedPeriods.push(item);
    };

    // El historial del predio debe comenzar en el primer mes operativo de la
    // ciudadela, incluso cuando el Excel tenga "nada" o deje vacía la
    // columna "Pagado antes de convenio". En ese caso el límite natural es
    // el mes anterior al inicio del convenio.
    const beforeUntilMonth = agreementImportMonthStart(group.beforeUntil)
      || agreementImportAddMonths(agreementFromMonth, -1);
    const beforeStartMonth = importFirstMonth > beforeUntilMonth ? null : importFirstMonth;
    for (const monthKey of agreementImportMonthRange(beforeStartMonth, beforeUntilMonth)) {
      addExpectedPeriod(monthKey, 'BEFORE_AGREEMENT');
    }
    for (const monthKey of agreementImportMonthRange(agreementFromMonth, agreementUntilMonth)) {
      addExpectedPeriod(monthKey, 'AGREEMENT');
    }
    for (const monthKey of agreementImportMonthRange(currentStartMonth, currentEndMonth)) {
      addExpectedPeriod(monthKey, currentMonths.has(monthKey) ? 'CURRENT_PAID' : 'CURRENT_UNPAID');
    }

    const existingPeriodIds = expectedPeriods.map(item => item.periodId).filter(Boolean);
    const fixedFeesRes = existingPeriodIds.length
      ? await query(
        `SELECT period_id, amount::float AS amount, source
           FROM condo_period_fixed_fees
          WHERE owner_id = $1 AND period_id = ANY($2::text[])`,
        [owner.id, existingPeriodIds]
      )
      : { rows: [] };
    const fixedFeesByPeriod = new Map(fixedFeesRes.rows.map(row => [row.period_id, Number(row.amount)]));
    for (const item of expectedPeriods) {
      if (item.periodId && fixedFeesByPeriod.has(item.periodId)) item.amount = roundMoney(fixedFeesByPeriod.get(item.periodId));
    }
    if (expectedPeriods.some(item => item.amount <= 0)) {
      throw new AppError(`El predio ${owner.unit_number} no tiene una cuota fija válida para todos sus períodos.`, 400);
    }

    const existingPaymentsRes = existingPeriodIds.length
      ? await query(
        `SELECT ap.id, ap.period_id, ap.status, ap.paid_amount::float AS paid_amount,
                COUNT(pr.id)::int AS payment_records,
                EXISTS(SELECT 1 FROM condo_payment_agreement_periods gap WHERE gap.payment_id = ap.id) AS agreement_link
           FROM aliquot_payments ap
           LEFT JOIN aliquot_payment_records pr ON pr.payment_id = ap.id
          WHERE ap.owner_id = $1 AND ap.period_id = ANY($2::text[])
          GROUP BY ap.id`,
        [owner.id, existingPeriodIds]
      )
      : { rows: [] };
    const existingPaymentsByPeriod = new Map(existingPaymentsRes.rows.map(row => [row.period_id, row]));
    for (const item of expectedPeriods) {
      const existingPayment = existingPaymentsByPeriod.get(item.periodId);
      if (!existingPayment) continue;
      item.paymentId = existingPayment.id;
      item.existingPaymentStatus = existingPayment.status;
      item.existingPaidAmount = Number(existingPayment.paid_amount || 0);
      item.existingPaymentRecords = Number(existingPayment.payment_records || 0);
      item.existingAgreementLink = Boolean(existingPayment.agreement_link);
      if (item.existingPaidAmount > 0.01 || item.existingPaymentRecords > 0 || item.existingAgreementLink || existingPayment.status === 'PAID') {
        throw new AppError(`El predio ${owner.unit_number} ya tiene información financiera en el período ${item.monthKey}; no se sobrescribirá.`, 409);
      }
      item.paymentAction = 'UPDATE';
    }

    const agreementNumber = buildAgreementImportNumber(owner.unit_number, group.agreementFrom, group.agreementUntil);
    const duplicateAgreementRes = await query(
      `SELECT id FROM condo_payment_agreements
        WHERE agreement_number = $1 OR notary_reference = $2
        LIMIT 1`,
      [agreementNumber, sourceReference]
    );
    if (duplicateAgreementRes.rows[0]) {
      throw new AppError(`Ya existe un convenio o una importación para el predio ${owner.unit_number}.`, 409);
    }

    const overdueAmount = roundMoney(expectedPeriods
      .filter(item => item.category === 'CURRENT_UNPAID' && item.paymentStatus === 'OVERDUE')
      .reduce((sum, item) => sum + item.amount, 0));
    const moraToAdd = roundMoney(expectedPeriods
      .filter(item => item.category === 'CURRENT_UNPAID' && item.paymentStatus === 'OVERDUE' && item.existingPaymentStatus !== 'OVERDUE')
      .reduce((sum, item) => sum + item.amount, 0));
    const expectedPaidAmount = roundMoney(group.paidUntil);
    const agreementPeriods = expectedPeriods.filter(item => item.category === 'AGREEMENT');
    const historicalPaidPeriods = expectedPeriods.filter(item =>
      item.category === 'BEFORE_AGREEMENT'
      || (item.category === 'CURRENT_PAID' && item.monthKey < operationStartMonth)
    );
    const currentOverduePeriods = expectedPeriods.filter(item => item.category === 'CURRENT_UNPAID' && item.paymentStatus === 'OVERDUE');
    const currentPendingPeriods = expectedPeriods.filter(item => item.category === 'CURRENT_UNPAID' && item.paymentStatus === 'PENDING');

    normalizedOwners.push({
      ownerId: owner.id,
      unitNumber: owner.unit_number,
      ownerName: owner.name,
      fixedFee: roundMoney(owner.fixed_fee_override ?? condoConfig.default_fixed_fee ?? 0),
      ownerMoraBefore: roundMoney(owner.mora_amount || 0),
      sourceRow: group.sourceRow,
      agreement: {
        agreementNumber,
        fromDate: group.agreementFrom,
        untilDate: group.agreementUntil,
        amount: totalAfterInitial,
        originalAmount: group.agreementAmount,
        paidAmount: expectedPaidAmount,
        outstandingAmount: group.outstanding,
        initialPaymentAmount,
        installmentCount: planTable.installments.length,
        installments: planTable.installments,
      },
      initialPayment: group.initialPayment,
      payments: group.payments,
      periods: expectedPeriods,
      historicalPaidPeriods,
      agreementPeriods,
      currentPaidPeriods: expectedPeriods.filter(item => item.category === 'CURRENT_PAID'),
      currentOverduePeriods: currentOverduePeriods.map(item => ({ ...item, amount: item.amount })),
      currentPendingPeriods,
      overdueAmount,
      moraToAdd,
      ignoredScheduledPayments: group.ignoredScheduledPayments || [],
      ignoredScheduledAmount: group.ignoredScheduledAmount || 0,
      totals: {
        periodsToCreate: expectedPeriods.filter(item => !item.periodId).length,
        paymentsToCreate: expectedPeriods.filter(item => item.paymentAction === 'CREATE').length,
        paymentsToUpdate: expectedPeriods.filter(item => item.paymentAction === 'UPDATE').length,
        historicalPaid: historicalPaidPeriods.length,
        agreementPeriods: agreementPeriods.length,
        currentPaid: expectedPeriods.filter(item => item.category === 'CURRENT_PAID').length,
        currentOverdue: currentOverduePeriods.length,
        currentPending: currentPendingPeriods.length,
        paymentCount: group.allPayments.length,
        installmentPaymentCount: group.payments.length,
        initialPaymentAmount,
        paymentAmount: expectedPaidAmount,
        scheduledPaymentsIgnored: (group.ignoredScheduledPayments || []).length,
        scheduledPaymentAmountIgnored: group.ignoredScheduledAmount || 0,
      },
      importReference: sourceReference,
      table: planTable,
    });
  }

  const totals = normalizedOwners.reduce((acc, owner) => {
    acc.periodsToCreate += owner.totals.periodsToCreate;
    acc.paymentsToCreate += owner.totals.paymentsToCreate;
    acc.paymentsToUpdate += owner.totals.paymentsToUpdate;
    acc.historicalPaid += owner.totals.historicalPaid;
    acc.agreementPeriods += owner.totals.agreementPeriods;
    acc.currentPaid += owner.totals.currentPaid;
    acc.currentOverdue += owner.totals.currentOverdue;
    acc.currentPending += owner.totals.currentPending;
    acc.paymentCount += owner.totals.paymentCount;
    acc.installmentPaymentCount += owner.totals.installmentPaymentCount;
    acc.initialPaymentAmount = roundMoney(acc.initialPaymentAmount + owner.totals.initialPaymentAmount);
    acc.paymentAmount = roundMoney(acc.paymentAmount + owner.totals.paymentAmount);
    acc.scheduledPaymentsIgnored += owner.totals.scheduledPaymentsIgnored;
    acc.scheduledPaymentAmountIgnored = roundMoney(acc.scheduledPaymentAmountIgnored + owner.totals.scheduledPaymentAmountIgnored);
    acc.moraToAdd = roundMoney(acc.moraToAdd + owner.moraToAdd);
    return acc;
  }, {
    periodsToCreate: 0, paymentsToCreate: 0, paymentsToUpdate: 0, historicalPaid: 0,
    agreementPeriods: 0, currentPaid: 0, currentOverdue: 0, currentPending: 0,
    paymentCount: 0, installmentPaymentCount: 0, initialPaymentAmount: 0, paymentAmount: 0, scheduledPaymentsIgnored: 0,
    scheduledPaymentAmountIgnored: 0, moraToAdd: 0,
  });

  return {
    fileName,
    sourceReference,
    sourcePrefix,
    operationStartDate,
    firstExistingMonth: importFirstMonth,
    currentPeriodsEndMonth,
    owners: normalizedOwners,
    totals,
    condoConfig,
    userId,
  };
}

async function ensureAgreementImportPeriod(client, { period, operationStartDate, defaultFixedFee, userId }) {
  if (period.periodId) {
    const existing = await client.query(
      `SELECT id, month::int AS month, year::int AS year, status, data_origin AS "dataOrigin",
              period_concept AS "periodConcept"
         FROM condo_expense_periods
        WHERE id = $1
        FOR UPDATE`,
      [period.periodId]
    );
    if (existing.rows[0]) return existing.rows[0];
  }

  const [year, month] = period.monthKey.slice(0, 7).split('-').map(Number);
  const existingByMonth = await client.query(
    `SELECT id, month::int AS month, year::int AS year, status, data_origin AS "dataOrigin",
            period_concept AS "periodConcept"
       FROM condo_expense_periods
      WHERE year = $1 AND month = $2 AND period_type = 'REGULAR'
      ORDER BY CASE WHEN period_concept = 'Gastos Comunes (Alicuota Ordinaria)' THEN 0 ELSE 1 END,
               created_at ASC
      LIMIT 1
      FOR UPDATE`,
    [year, month]
  );
  if (existingByMonth.rows[0]) return existingByMonth.rows[0];

  const id = historicalStableId('agreement-import:period', period.monthKey, 'REGULAR');
  const dataOrigin = dataOriginForPeriod(month, year, operationStartDate);
  const isHistoricalPeriod = period.monthKey < agreementImportMonthStart(operationStartDate);
  const inserted = await client.query(
    `INSERT INTO condo_expense_periods
       (id, month, year, period_type, period_concept, billing_mode, default_fixed_fee,
        total_expenses, grand_total, status, data_origin, notes, generated_at, closed_at,
        created_by, updated_by)
     VALUES ($1,$2,$3,'REGULAR','Gastos Comunes (Alicuota Ordinaria)','FIXED_FEE',$4,
             0,0,$5::period_status,$6,$7,
             CASE WHEN $5::text = 'CLOSED' THEN NOW() ELSE NULL END,
             CASE WHEN $5::text = 'CLOSED' THEN NOW() ELSE NULL END,
             $8,$8)
     ON CONFLICT (month, year, period_type, period_concept) DO NOTHING
     RETURNING id, month::int AS month, year::int AS year, status, data_origin AS "dataOrigin",
               period_concept AS "periodConcept"`,
    [
      id, month, year, roundMoney(defaultFixedFee || 0),
      isHistoricalPeriod ? 'CLOSED' : 'DRAFT', dataOrigin,
      'Importación de convenios desde Excel', userId,
    ]
  );
  if (inserted.rows[0]) return inserted.rows[0];
  const afterConflict = await client.query(
    `SELECT id, month::int AS month, year::int AS year, status, data_origin AS "dataOrigin",
            period_concept AS "periodConcept"
       FROM condo_expense_periods
      WHERE year = $1 AND month = $2 AND period_type = 'REGULAR'
      ORDER BY created_at ASC
      LIMIT 1
      FOR UPDATE`,
    [year, month]
  );
  if (!afterConflict.rows[0]) throw new AppError(`No se pudo crear el período ${period.monthKey}.`, 409);
  return afterConflict.rows[0];
}

async function upsertAgreementImportPayment(client, {
  owner, period, savedPeriod, sourceReference, operationStartDate, userId,
}) {
  const paymentId = period.paymentId || historicalStableId(
    'agreement-import:payment', sourceReference, owner.id, period.monthKey
  );
  const paid = period.paymentStatus === 'PAID' ? roundMoney(period.amount) : 0;
  const paymentDate = period.paymentStatus === 'PAID' ? period.monthKey : null;
  const categoryLabel = period.category === 'BEFORE_AGREEMENT'
    ? 'Pago histórico anterior al convenio'
    : period.category === 'AGREEMENT'
      ? 'Período liquidado mediante convenio'
      : period.category === 'CURRENT_PAID'
        ? 'Mes corriente pagado históricamente'
        : period.paymentStatus === 'OVERDUE'
          ? 'Período corriente cerrado en mora'
          : 'Período corriente pendiente';
  const notes = `Importación de convenio ${sourceReference}: ${categoryLabel}`;
  const isHistorical = period.monthKey < agreementImportMonthStart(operationStartDate);

  if (period.paymentAction === 'UPDATE') {
    await client.query(
      `UPDATE aliquot_payments
          SET aliquot_amount = $1,
              paid_amount = $2,
              payment_date = $3,
              status = $4::payment_status,
              data_origin = $5,
              is_historical = $8,
              notes = $6,
              updated_by = $7
        WHERE id = $9`,
      [period.amount, paid, paymentDate, period.paymentStatus, savedPeriod.dataOrigin, notes, userId, isHistorical, paymentId]
    );
    return paymentId;
  }

  await client.query(
    `INSERT INTO aliquot_payments
       (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
        payment_date, status, notes, data_origin, is_historical, created_by, updated_by)
     VALUES ($1,$2,$3,$4,0,$5,$6,$7::payment_status,$8,$9,$10,$11,$11)
       ON CONFLICT (period_id, owner_id) DO NOTHING`,
    [paymentId, savedPeriod.id, owner.id, period.amount, paid, paymentDate, period.paymentStatus, notes, savedPeriod.dataOrigin, isHistorical, userId]
  );
  const saved = await client.query(
    `SELECT id FROM aliquot_payments WHERE period_id = $1 AND owner_id = $2 FOR UPDATE`,
    [savedPeriod.id, owner.id]
  );
  if (!saved.rows[0]) throw new AppError(`No se pudo crear la alícuota ${period.monthKey} para ${owner.unit_number}.`, 409);
  return saved.rows[0].id;
}

async function applyImportedAgreementPayment(client, { agreementId, ownerId, amount, paymentDate, transactionId, userId }) {
  let remaining = roundMoney(amount);
  const applications = [];
  const installmentsRes = await client.query(
    `SELECT id, installment_no, amount::float AS amount, paid_amount::float AS paid_amount
       FROM condo_payment_agreement_installments
      WHERE agreement_id = $1 AND paid_amount < amount - .01
      ORDER BY installment_no ASC
      FOR UPDATE`,
    [agreementId]
  );
  for (const installment of installmentsRes.rows) {
    if (remaining <= 0.01) break;
    const pending = roundMoney(Math.max(0, Number(installment.amount) - Number(installment.paid_amount || 0)));
    if (pending <= 0.01) continue;
    const applied = roundMoney(Math.min(remaining, pending));
    const paidAmount = roundMoney(Number(installment.paid_amount || 0) + applied);
    await client.query(
      `UPDATE condo_payment_agreement_installments
          SET paid_amount = $1,
              status = $2,
              updated_by = $3
        WHERE id = $4`,
      [paidAmount, paidAmount >= Number(installment.amount) - .01 ? 'PAID' : 'PARTIAL', userId, installment.id]
    );
    const applicationId = historicalStableId('agreement-import:application', transactionId, installment.id);
    await client.query(
      `INSERT INTO condo_payment_agreement_applications
         (id, transaction_id, installment_id, amount, payment_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [applicationId, transactionId, installment.id, applied, paymentDate, userId]
    );
    applications.push({ installmentNo: installment.installment_no, installmentId: installment.id, amount: applied });
    remaining = roundMoney(remaining - applied);
  }
  if (remaining > 0.01) {
    throw new AppError(`El pago de convenio de $${Number(amount).toFixed(2)} supera las cuotas disponibles.`, 400);
  }
  return applications;
}

async function applyImportedAgreementInitialPayment(client, {
  agreementId, amount, paymentDate, initialPaymentTransactionId, agreementPeriods, userId,
}) {
  let remaining = roundMoney(amount);
  const allocations = [];
  for (const period of agreementPeriods) {
    if (remaining <= 0.01) break;
    const pending = roundMoney(period.amount);
    if (pending <= 0.01) continue;
    const applied = roundMoney(Math.min(remaining, pending));
    const allocationId = historicalStableId(
      'agreement-import:initial-allocation', initialPaymentTransactionId, period.paymentId
    );
    await client.query(
      `INSERT INTO condo_payment_agreement_initial_payment_allocations
         (id, initial_payment_transaction_id, payment_id, period_id, amount)
       VALUES ($1,$2,$3,$4,$5)`,
      [allocationId, initialPaymentTransactionId, period.paymentId, period.periodId, applied]
    );
    allocations.push({
      paymentId: period.paymentId,
      periodId: period.periodId,
      month: period.month,
      year: period.year,
      amount: applied,
      totalAmount: period.amount,
    });
    remaining = roundMoney(remaining - applied);
  }
  if (remaining > 0.01) {
    throw new AppError(`El aporte inicial de $${Number(amount).toFixed(2)} supera la cartera incluida en el convenio.`, 400);
  }
  return allocations;
}

function previewImportedAgreementInitialPaymentAllocations(ownerPlan) {
  let remaining = roundMoney(ownerPlan.initialPayment?.amount || 0);
  const allocations = [];
  for (const period of ownerPlan.agreementPeriods || []) {
    if (remaining <= 0.01) break;
    const applied = roundMoney(Math.min(remaining, Number(period.amount || 0)));
    if (applied <= 0.01) continue;
    allocations.push({
      paymentId: period.paymentId,
      periodId: period.periodId,
      month: Number(period.monthKey.slice(5, 7)),
      year: Number(period.monthKey.slice(0, 4)),
      amount: applied,
      totalAmount: period.amount,
    });
    remaining = roundMoney(remaining - applied);
  }
  return allocations;
}

async function executeAgreementImportPlan(client, plan, userId) {
  const resultOwners = [];
  for (const ownerPlan of plan.owners) {
    const ownerRes = await client.query(
      `SELECT id, unit_number, name, mora_amount
         FROM condo_owners
        WHERE id = $1
        FOR UPDATE`,
      [ownerPlan.ownerId]
    );
    const owner = ownerRes.rows[0];
    if (!owner) throw new AppError(`Propietario no encontrado durante la confirmación: ${ownerPlan.unitNumber}.`, 404);

    const savedPeriods = [];
    for (const period of ownerPlan.periods) {
      const savedPeriod = await ensureAgreementImportPeriod(client, {
        period,
        operationStartDate: plan.operationStartDate,
        defaultFixedFee: plan.condoConfig.default_fixed_fee,
        userId,
      });
      await client.query(
        `INSERT INTO condo_period_fixed_fees
           (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
         ON CONFLICT (period_id, owner_id) DO NOTHING`,
        [
          historicalStableId('agreement-import:fixed-fee', owner.id, savedPeriod.id),
          savedPeriod.id,
          owner.id,
          period.amount,
          owner.fixed_fee_override !== null && owner.fixed_fee_override !== undefined ? 'OWNER_OVERRIDE' : 'DEFAULT',
          `Importación de convenio ${plan.sourceReference}`,
          userId,
        ]
      );
      const paymentId = await upsertAgreementImportPayment(client, {
        owner,
        period,
        savedPeriod,
        sourceReference: plan.sourceReference,
        operationStartDate: plan.operationStartDate,
        userId,
      });
      savedPeriods.push({ ...period, periodId: savedPeriod.id, paymentId });
    }

    const agreementId = historicalStableId('agreement-import:agreement', plan.sourceReference, owner.id);
    const agreement = ownerPlan.agreement;
    await client.query(
      `INSERT INTO condo_payment_agreements
         (id, owner_id, agreement_number, payment_plan_type, total_amount, original_amount,
          initial_payment_amount, status, notarized_at, notary_reference, notes, created_by, updated_by)
       VALUES ($1,$2,$3,'CUSTOM',$4,$5,$6,'ACTIVE',$7,$8,$9,$10,$10)`,
      [
        agreementId,
        owner.id,
        agreement.agreementNumber,
        agreement.amount,
        agreement.originalAmount,
        agreement.initialPaymentAmount,
        agreement.fromDate,
        plan.sourceReference,
        `Importación desde ${plan.fileName}. Las imágenes de soporte no se almacenan.`,
        userId,
      ]
    );

    for (const period of savedPeriods.filter(item => item.category === 'AGREEMENT')) {
      await client.query(
        `INSERT INTO condo_payment_agreement_periods (id, agreement_id, payment_id, amount)
         VALUES ($1,$2,$3,$4)`,
        [historicalStableId('agreement-import:agreement-period', agreementId, period.paymentId), agreementId, period.paymentId, period.amount]
      );
      await client.query(
        `UPDATE aliquot_payments
            SET notes = concat_ws(E'\n', notes, $1::text),
                updated_by = $2
          WHERE id = $3`,
        [`Convenio ${agreement.agreementNumber}`, userId, period.paymentId]
      );
    }

    for (const installment of agreement.installments) {
      await client.query(
        `INSERT INTO condo_payment_agreement_installments
           (id, agreement_id, installment_no, due_date, amount, paid_amount, status, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,0,'PENDING',$6,$6)`,
        [historicalStableId('agreement-import:installment', agreementId, installment.installmentNo), agreementId,
          installment.installmentNo, installment.dueDate, installment.amount, userId]
      );
    }

    const transactionIds = [];
    const applications = [];
    let initialPaymentTransactionId = null;
    let initialPaymentAllocations = [];
    if (ownerPlan.initialPayment) {
      const initialPayment = ownerPlan.initialPayment;
      const initialSourceReference = `${plan.sourcePrefix}:${owner.unit_number}:INITIAL`.slice(0, 120);
      initialPaymentTransactionId = await createAliquotPaymentTransaction(client, {
        ownerId: owner.id,
        amount: initialPayment.amount,
        paymentDate: initialPayment.paymentDate,
        paymentMethod: 'UNKNOWN',
        notes: `Aporte inicial del convenio ${agreement.agreementNumber} importado desde Excel.`,
        sourceType: 'AGREEMENT_INITIAL',
        sourceReference: initialSourceReference,
        registeredBy: userId,
      });
      const initialPaymentLinkId = historicalStableId(
        'agreement-import:initial-payment', agreementId, initialPaymentTransactionId
      );
      await client.query(
        `INSERT INTO condo_payment_agreement_initial_payment_transactions
           (id, agreement_id, transaction_id, amount, payment_date, created_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [initialPaymentLinkId, agreementId, initialPaymentTransactionId, initialPayment.amount, initialPayment.paymentDate, userId]
      );
      initialPaymentAllocations = await applyImportedAgreementInitialPayment(client, {
        agreementId,
        amount: initialPayment.amount,
        paymentDate: initialPayment.paymentDate,
        initialPaymentTransactionId: initialPaymentLinkId,
        agreementPeriods: savedPeriods.filter(item => item.category === 'AGREEMENT'),
        userId,
      });
      transactionIds.push(initialPaymentTransactionId);
    }
    for (const [index, payment] of ownerPlan.payments.entries()) {
      const paymentSourceReference = `${plan.sourcePrefix}:${owner.unit_number}:INSTALLMENT:${index + 1}`.slice(0, 120);
      const transactionId = await createAliquotPaymentTransaction(client, {
        ownerId: owner.id,
        amount: payment.amount,
        paymentDate: payment.paymentDate,
        paymentMethod: 'UNKNOWN',
        notes: `Pago de cuota de convenio ${agreement.agreementNumber} importado desde Excel.`,
        sourceType: 'IMPORT',
        sourceReference: paymentSourceReference,
        registeredBy: userId,
      });
      const paymentApplications = await applyImportedAgreementPayment(client, {
        agreementId,
        ownerId: owner.id,
        amount: payment.amount,
        paymentDate: payment.paymentDate,
        transactionId,
        userId,
      });
      transactionIds.push(transactionId);
      applications.push({ paymentDate: payment.paymentDate, amount: payment.amount, transactionId, installments: paymentApplications });
    }

    await client.query(
      `UPDATE condo_payment_agreements a
          SET status = CASE WHEN NOT EXISTS (
            SELECT 1 FROM condo_payment_agreement_installments i
             WHERE i.agreement_id = a.id AND i.paid_amount < i.amount - .01
          ) THEN 'COMPLETED' ELSE 'ACTIVE' END,
              updated_by = $1
        WHERE a.id = $2`,
      [userId, agreementId]
    );
    // Recalcular desde las alícuotas evita dejar mora residual si un período
    // que estaba vencido queda pagado por el convenio y también evita sumar
    // dos veces una mora que ya existía antes de la importación.
    const moraAfter = await recalculateOwnerMoraAmount(client, owner.id, userId);
    resultOwners.push({
      ownerId: owner.id,
      unitNumber: owner.unit_number,
      agreementId,
      agreementNumber: agreement.agreementNumber,
      initialPaymentTransactionId,
      transactionIds,
      applications,
      periodsCreated: ownerPlan.totals.periodsToCreate,
      paymentsCreated: ownerPlan.totals.paymentsToCreate,
      paymentsUpdated: ownerPlan.totals.paymentsToUpdate,
      historicalPaidPeriods: ownerPlan.totals.historicalPaid,
      agreementPeriods: ownerPlan.totals.agreementPeriods,
      currentPaidPeriods: ownerPlan.totals.currentPaid,
      currentOverduePeriods: ownerPlan.totals.currentOverdue,
      currentPendingPeriods: ownerPlan.totals.currentPending,
      scheduledPaymentsIgnored: ownerPlan.totals.scheduledPaymentsIgnored,
      scheduledPaymentAmountIgnored: ownerPlan.totals.scheduledPaymentAmountIgnored,
      initialPayment: ownerPlan.initialPayment ? {
        ...ownerPlan.initialPayment,
        transactionId: initialPaymentTransactionId,
        allocations: initialPaymentAllocations,
      } : null,
      moraAdded: roundMoney(moraAfter - Number(owner.mora_amount || 0)),
      moraAfter: roundMoney(moraAfter),
    });
  }
  return resultOwners;
}

async function getOwnerTotalDebtPeriods(db, { ownerId, untilDate, periodType = 'REGULAR' }) {
  const executeQuery = typeof db === 'function' ? db : db.query.bind(db);
  const { rows } = await executeQuery(
    `SELECT
       cep.id,
       cep.month::int AS month,
       cep.year::int AS year,
       cep.period_type AS "periodType",
       cep.period_concept AS "periodConcept",
       cep.billing_mode AS "billingMode",
       cep.default_fixed_fee::float AS "defaultFixedFee",
       cep.status,
       cep.data_origin AS "dataOrigin",
       pff.id AS "fixedFeeId",
       pff.amount::float AS "fixedFeeAmount",
       ap.id AS "paymentId",
       ap.paid_amount::float AS "paidAmount",
       ap.status AS "paymentStatus"
     FROM condo_expense_periods cep
     LEFT JOIN condo_period_fixed_fees pff
       ON pff.period_id = cep.id AND pff.owner_id = $1
     LEFT JOIN aliquot_payments ap
       ON ap.period_id = cep.id AND ap.owner_id = $1
     WHERE cep.period_type = $2
       AND cep.status = 'CLOSED'
       AND MAKE_DATE(cep.year, cep.month, 1)
           <= DATE_TRUNC('month', $3::date)::date
     ORDER BY cep.year ASC, cep.month ASC, cep.created_at ASC, cep.id ASC`,
    [ownerId, periodType, untilDate]
  );

  return rows.map(row => ({
    ...row,
    periodKey: `${String(row.year).padStart(4, '0')}-${String(row.month).padStart(2, '0')}-01:${row.id}`,
    monthKey: `${String(row.year).padStart(4, '0')}-${String(row.month).padStart(2, '0')}-01`,
    periodType,
    willCreate: false,
  }));
}

async function getLatestOpenOwnerPeriod(db, { ownerId, periodType = 'REGULAR' }) {
  const executeQuery = typeof db === 'function' ? db : db.query.bind(db);
  const { rows } = await executeQuery(
    `SELECT
       cep.id,
       cep.month::int AS month,
       cep.year::int AS year,
       cep.period_type AS "periodType",
       cep.period_concept AS "periodConcept",
       cep.status,
       cep.data_origin AS "dataOrigin",
       ap.id AS "paymentId",
       ap.paid_amount::float AS "paidAmount",
       ap.payment_date AS "paymentDate",
       pff.amount::float AS "fixedFeeAmount"
     FROM condo_expense_periods cep
     LEFT JOIN condo_period_fixed_fees pff
       ON pff.period_id = cep.id AND pff.owner_id = $1
     LEFT JOIN aliquot_payments ap
       ON ap.period_id = cep.id AND ap.owner_id = $1
     WHERE cep.period_type = $2
       AND cep.status <> 'CLOSED'
       AND MAKE_DATE(cep.year, cep.month, 1)
           <= DATE_TRUNC('month', CURRENT_DATE)::date
     ORDER BY cep.year DESC, cep.month DESC, cep.created_at DESC, cep.id DESC
     LIMIT 1`,
    [ownerId, periodType]
  );

  return rows[0] || null;
}

function buildOwnerTotalDebtPlan(periods, totalDebt, fixedFee) {
  let remainingDebt = roundMoney(totalDebt);
  const rows = periods.map(period => ({
    ...period,
    amount: roundMoney(fixedFee),
  }));

  for (const period of [...rows].sort((a, b) => b.periodKey.localeCompare(a.periodKey))) {
    const pendingAmount = roundMoney(Math.min(remainingDebt, period.amount));
    const paidAmount = roundMoney(period.amount - pendingAmount);
    period.pendingAmount = pendingAmount;
    period.paidAmount = paidAmount;
    period.paymentStatus = pendingAmount <= 0.01
      ? 'PAID'
      : pendingAmount >= period.amount - 0.01
        ? 'OVERDUE'
        : 'PARTIAL';
    period.paymentDate = paidAmount > 0.01 ? lastDayOfMonthISO(period.year, period.month) : null;
    remainingDebt = roundMoney(remainingDebt - pendingAmount);
  }

  return {
    rows: rows.sort((a, b) => a.periodKey.localeCompare(b.periodKey)),
    remainingDebt: Math.max(0, remainingDebt),
    allocatedDebt: roundMoney(totalDebt - Math.max(0, remainingDebt)),
    historicalPaidAmount: roundMoney(rows.reduce((sum, row) => sum + row.paidAmount, 0)),
  };
}

function buildOwnerTotalDebtOpenPeriodPlan(period, fixedFee) {
  if (!period) return null;

  const amount = roundMoney(fixedFee);
  const paidAmount = roundMoney(Math.min(amount, Math.max(0, Number(period.paidAmount || 0))));
  const pendingAmount = roundMoney(Math.max(0, amount - paidAmount));
  const paymentStatus = paidAmount >= amount - 0.01
    ? 'PAID'
    : paidAmount > 0.01 ? 'PARTIAL' : 'PENDING';

  return {
    ...period,
    amount,
    paidAmount,
    pendingAmount,
    paymentStatus,
    paymentDate: paidAmount > 0.01 ? period.paymentDate : null,
    willCreate: !period.paymentId,
    isOpenPeriod: true,
    includedInDebtAllocation: false,
  };
}

async function getClosedPeriodsForOwner(db, { ownerId, untilDate, periodType = 'REGULAR', lock = false }) {
  const lockClause = lock ? 'FOR UPDATE OF cep' : '';
  const executeQuery = typeof db === 'function' ? db : db.query.bind(db);
  const { rows } = await executeQuery(
    `SELECT
       cep.id,
       cep.month,
       cep.year,
       cep.period_type,
       cep.billing_mode,
       cep.default_fixed_fee,
       cep.total_expenses,
       cep.grand_total,
       cep.data_origin,
       o.fixed_fee_override,
       o.fixed_fee_notes,
       o.participation_pct,
       pff.id AS fixed_fee_id,
       pff.amount AS fixed_fee_amount,
       pff.source AS fixed_fee_source,
       ap.id AS payment_id,
       ap.paid_amount,
       ROUND((
         COALESCE(
           pff.amount,
           CASE WHEN cep.billing_mode = 'FIXED_FEE'
             THEN COALESCE(o.fixed_fee_override, cep.default_fixed_fee, cfg.default_fixed_fee, 0)
             ELSE (
               CASE WHEN COALESCE(cep.grand_total, 0) > 0
                 THEN cep.grand_total
                 ELSE cep.total_expenses
               END
             ) * COALESCE(o.participation_pct, 0) / 100
           END
         )
       )::numeric, 2)::float AS amount
     FROM condo_expense_periods cep
     JOIN condo_owners o ON o.id = $1
     CROSS JOIN (
       SELECT COALESCE((SELECT default_fixed_fee FROM condo_config LIMIT 1), 0) AS default_fixed_fee
     ) cfg
     LEFT JOIN condo_period_fixed_fees pff
       ON pff.period_id = cep.id AND pff.owner_id = o.id
     LEFT JOIN aliquot_payments ap
       ON ap.period_id = cep.id AND ap.owner_id = o.id
    WHERE cep.status = 'CLOSED'
      AND cep.period_type = $2
      AND MAKE_DATE(cep.year::int, cep.month::int, 1) <= DATE_TRUNC('month', $3::date)::date
    ORDER BY cep.year ASC, cep.month ASC, cep.id ASC
    ${lockClause}`,
    [ownerId, periodType, untilDate]
  );
  return rows;
}

async function getExistingPeriodsForOwnerRateAssignment(db, {
  ownerId,
  untilDate,
  periodType = 'REGULAR',
  onlyClosed = false,
  lock = false,
}) {
  const executeQuery = typeof db === 'function' ? db : db.query.bind(db);
  const lockClause = lock ? 'FOR UPDATE OF cep' : '';
  const statusClause = onlyClosed ? "AND cep.status = 'CLOSED'" : '';
  const { rows } = await executeQuery(
    `SELECT
       cep.id,
       cep.month,
       cep.year,
       cep.period_type,
       cep.status,
       cep.data_origin,
       pff.id AS fixed_fee_id,
       pff.amount AS fixed_fee_amount,
       ap.id AS payment_id,
       ap.aliquot_amount,
       ap.paid_amount,
       ap.status AS payment_status,
       ap.payment_date
     FROM condo_expense_periods cep
     LEFT JOIN condo_period_fixed_fees pff
       ON pff.period_id = cep.id AND pff.owner_id = $1
     LEFT JOIN aliquot_payments ap
       ON ap.period_id = cep.id AND ap.owner_id = $1
    WHERE cep.period_type = $2
      ${statusClause}
      AND MAKE_DATE(cep.year::int, cep.month::int, 1) <= DATE_TRUNC('month', $3::date)::date
    ORDER BY cep.year ASC, cep.month ASC, cep.id ASC
    ${lockClause}`,
    [ownerId, periodType, untilDate]
  );
  return rows;
}

async function getOwnerPeriodDeletionTargets(db, ownerId) {
  const executeQuery = typeof db === 'function' ? db : db.query.bind(db);
  const { rows } = await executeQuery(
    `WITH target_periods AS (
       SELECT period_id FROM condo_period_fixed_fees WHERE owner_id = $1
       UNION
       SELECT period_id FROM aliquot_payments WHERE owner_id = $1
     )
     SELECT
       tp.period_id AS "periodId",
       cep.year,
       cep.month,
       cep.status AS "periodStatus",
       cep.period_type AS "periodType",
       pff.id AS "fixedFeeId",
       pff.amount::float AS "fixedFeeAmount",
       ap.id AS "paymentId",
       ap.status AS "paymentStatus",
       ap.aliquot_amount::float AS "aliquotAmount",
       ap.paid_amount::float AS "paidAmount",
       COALESCE(records.records_count, 0)::int AS "paymentRecordsCount"
     FROM target_periods tp
     JOIN condo_expense_periods cep ON cep.id = tp.period_id
     LEFT JOIN condo_period_fixed_fees pff
       ON pff.period_id = tp.period_id AND pff.owner_id = $1
     LEFT JOIN aliquot_payments ap
       ON ap.period_id = tp.period_id AND ap.owner_id = $1
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS records_count
       FROM aliquot_payment_records pr
       WHERE pr.payment_id = ap.id OR (pr.period_id = tp.period_id AND pr.owner_id = $1)
     ) records ON TRUE
    ORDER BY cep.year ASC, cep.month ASC, tp.period_id ASC`,
    [ownerId]
  );
  return rows;
}

async function getOwnerFinancialCleanupSummary(db, ownerId) {
  const executeQuery = typeof db === 'function' ? db : db.query.bind(db);
  const { rows } = await executeQuery(
    `WITH target_periods AS (
       SELECT period_id
       FROM condo_period_fixed_fees
       WHERE owner_id = $1
       UNION
       SELECT period_id
       FROM aliquot_payments
       WHERE owner_id = $1
       UNION
       SELECT period_id
       FROM aliquot_payment_records
       WHERE owner_id = $1
     ),
     target_payments AS (
       SELECT id
       FROM aliquot_payments
       WHERE owner_id = $1
       UNION
       SELECT gap.payment_id
       FROM condo_payment_agreement_periods gap
       JOIN condo_payment_agreements ga ON ga.id = gap.agreement_id
       WHERE ga.owner_id = $1
     ),
     target_agreements AS (
       SELECT id
       FROM condo_payment_agreements
       WHERE owner_id = $1
     ),
     target_records AS (
       SELECT DISTINCT pr.id
       FROM aliquot_payment_records pr
       WHERE pr.owner_id = $1
          OR pr.payment_id IN (SELECT id FROM target_payments)
          OR pr.period_id IN (SELECT period_id FROM target_periods)
     ),
     target_mora_records AS (
       SELECT DISTINCT mr.id
       FROM mora_payment_records mr
       WHERE mr.owner_id = $1
          OR mr.aliquot_payment_id IN (SELECT id FROM target_payments)
          OR mr.aliquot_payment_record_id IN (SELECT id FROM target_records)
     ),
     target_transactions AS (
       SELECT tx.id
       FROM aliquot_payment_transactions tx
       WHERE tx.owner_id = $1
       UNION
       SELECT pr.transaction_id
       FROM aliquot_payment_records pr
       WHERE pr.id IN (SELECT id FROM target_records)
         AND pr.transaction_id IS NOT NULL
       UNION
       SELECT mr.transaction_id
       FROM mora_payment_records mr
       WHERE mr.id IN (SELECT id FROM target_mora_records)
         AND mr.transaction_id IS NOT NULL
       UNION
       SELECT aa.transaction_id
       FROM condo_payment_agreement_applications aa
       WHERE aa.installment_id IN (
         SELECT id FROM condo_payment_agreement_installments
         WHERE agreement_id IN (SELECT id FROM target_agreements)
       )
       UNION
       SELECT ipt.transaction_id
       FROM condo_payment_agreement_initial_payment_transactions ipt
       WHERE ipt.agreement_id IN (SELECT id FROM target_agreements)
     )
     SELECT
       (SELECT COUNT(*) FROM target_periods)::int AS periods_count,
       (SELECT COUNT(*) FROM target_payments)::int AS payments_count,
       (SELECT COUNT(*) FROM target_records)::int AS payment_records_count,
       (SELECT COUNT(*) FROM target_mora_records)::int AS mora_records_count,
       (SELECT COUNT(*) FROM target_transactions)::int AS transactions_count,
       (SELECT COUNT(*) FROM target_agreements)::int AS agreements_count,
       (SELECT COUNT(*) FROM condo_payment_agreement_installments
         WHERE agreement_id IN (SELECT id FROM target_agreements))::int AS agreement_installments_count,
       (SELECT COUNT(*) FROM condo_payment_agreement_applications
         WHERE installment_id IN (
           SELECT id FROM condo_payment_agreement_installments
           WHERE agreement_id IN (SELECT id FROM target_agreements)
         ))::int AS agreement_applications_count,
       (SELECT COUNT(*) FROM condo_period_fixed_fees WHERE owner_id = $1)::int AS fixed_fees_count,
       (SELECT COUNT(*) FROM condo_advance_payments WHERE owner_id = $1)::int AS advance_payments_count,
       (SELECT COUNT(*) FROM condo_discount_configurations WHERE owner_id = $1)::int AS discount_configurations_count,
       (SELECT COUNT(*) FROM condo_owner_balances b
         WHERE b.owner_id = $1
            OR b.source_transaction_id IN (SELECT id FROM target_transactions))::int AS owner_balances_count,
       (SELECT COUNT(*) FROM owner_payment_requests WHERE owner_id = $1)::int AS payment_requests_count,
       (SELECT COUNT(*) FROM condo_bank_movement_patterns WHERE owner_id = $1)::int AS bank_patterns_count
     `,
    [ownerId]
  );
  const row = rows[0] || {};
  return {
    periodsCount: Number(row.periods_count || 0),
    paymentsCount: Number(row.payments_count || 0),
    paymentRecordsCount: Number(row.payment_records_count || 0),
    moraRecordsCount: Number(row.mora_records_count || 0),
    transactionsCount: Number(row.transactions_count || 0),
    agreementsCount: Number(row.agreements_count || 0),
    agreementInstallmentsCount: Number(row.agreement_installments_count || 0),
    agreementApplicationsCount: Number(row.agreement_applications_count || 0),
    fixedFeesCount: Number(row.fixed_fees_count || 0),
    advancePaymentsCount: Number(row.advance_payments_count || 0),
    discountConfigurationsCount: Number(row.discount_configurations_count || 0),
    ownerBalancesCount: Number(row.owner_balances_count || 0),
    paymentRequestsCount: Number(row.payment_requests_count || 0),
    bankPatternsCount: Number(row.bank_patterns_count || 0),
  };
}

function monthKeyFromIsoDate(value) {
  return `${value.slice(0, 7)}-01`;
}

function rateForPeriod(period, rates) {
  const periodKey = historicalPeriodKey(Number(period.year), Number(period.month));
  return rates.find(rate => {
    const fromKey = rate.fromKey || (rate.fromDate ? monthKeyFromIsoDate(rate.fromDate) : null);
    const untilKey = rate.untilKey || (
      rate.hasta
        ? monthKeyFromIsoDate(rate.hasta)
        : rate.untilDate
          ? monthKeyFromIsoDate(rate.untilDate)
          : null
    );
    return (!fromKey || periodKey >= fromKey) && (!untilKey || periodKey <= untilKey);
  }) || null;
}

async function getAdvancePaymentDetail(advanceId) {
  await ensureAdvancePaymentSchema();
  const header = await query(
    `SELECT ap.id, ap.owner_id AS "ownerId", ap.payment_date AS "paymentDate", ap.periods_total AS "periodsTotal",
            ap.periods_used AS "periodsUsed", (ap.periods_total-ap.periods_used)::int AS "periodsPending",
            ap.base_amount::float AS "baseAmount", ap.gross_amount::float AS "grossAmount", ap.discount_type AS "discountType",
            ap.discount_value::float AS "discountValue", ap.discount_total::float AS "discountTotal", ap.final_amount::float AS "finalAmount",
            ap.available_amount::float AS "availableAmount", ap.proof_url AS "proofUrl", ap.proof_public_id AS "proofPublicId",
            ap.source_reference AS "sourceReference", ap.notes, ap.status, ap.created_at AS "createdAt", ap.updated_at AS "updatedAt",
            o.name AS "ownerName", o.unit_number AS "apartmentNumber", u.email AS "registeredByEmail"
       FROM condo_advance_payments ap JOIN condo_owners o ON o.id=ap.owner_id
       LEFT JOIN users u ON u.id=ap.registered_by WHERE ap.id=$1`, [advanceId]
  );
  if (!header.rows[0]) return null;
  const details = await query(
    `SELECT d.id, d.payment_id AS "paymentId", d.period_id AS "periodId", d.original_amount::float AS "originalAmount",
            d.discount_amount::float AS "discountAmount", d.covered_amount::float AS "coveredAmount",
            d.applied_at AS "appliedAt", d.status, cep.month, cep.year, cep.period_concept AS "periodConcept"
       FROM condo_advance_payment_details d JOIN condo_expense_periods cep ON cep.id=d.period_id
      WHERE d.advance_payment_id=$1 ORDER BY cep.year, cep.month, d.created_at`, [advanceId]
  );
  return { ...header.rows[0], details: details.rows };
}

async function getDiscountConfigurationDetail(configurationId) {
  await ensureDiscountConfigurationSchema();
  const header = await query(
    `SELECT dc.id,dc.owner_id AS "ownerId",dc.periods_total AS "periodsTotal",dc.periods_used AS "periodsUsed",
            (dc.periods_total-dc.periods_used)::int AS "periodsPending",dc.base_amount::float AS "baseAmount",
            dc.gross_amount::float AS "grossAmount",dc.discount_type AS "discountType",dc.discount_value::float AS "discountValue",
            dc.discount_total::float AS "discountTotal",dc.reserved_amount::float AS "reservedAmount",
            dc.available_reserved_amount::float AS "availableReservedAmount",dc.notes,dc.status,
            dc.created_at AS "createdAt",dc.updated_at AS "updatedAt",o.name AS "ownerName",o.unit_number AS "apartmentNumber"
       FROM condo_discount_configurations dc JOIN condo_owners o ON o.id=dc.owner_id WHERE dc.id=$1`,
    [configurationId]
  );
  if (!header.rows[0]) return null;
  const [details, reservations] = await Promise.all([
    query(
      `SELECT d.id,d.payment_id AS "paymentId",d.period_id AS "periodId",d.original_amount::float AS "originalAmount",
              d.discount_amount::float AS "discountAmount",d.covered_amount::float AS "coveredAmount",d.applied_at AS "appliedAt",d.status,
              cep.month,cep.year,cep.period_concept AS "periodConcept"
         FROM condo_discount_configuration_details d JOIN condo_expense_periods cep ON cep.id=d.period_id
        WHERE d.configuration_id=$1 ORDER BY cep.year,cep.month,d.created_at`, [configurationId]
    ),
    query(
      `SELECT r.id,r.balance_id AS "balanceId",r.reserved_amount::float AS "reservedAmount",r.consumed_amount::float AS "consumedAmount",
              (r.reserved_amount-r.consumed_amount)::float AS "availableAmount",r.status,b.source_transaction_id AS "sourceTransactionId",r.created_at AS "createdAt"
         FROM condo_discount_configuration_reservations r JOIN condo_owner_balances b ON b.id=r.balance_id
        WHERE r.configuration_id=$1 ORDER BY r.created_at,r.id`, [configurationId]
    ),
  ]);
  return { ...header.rows[0], details: details.rows, reservations: reservations.rows };
}

router.get('/discount-configurations/owner/:ownerId', authorizePermission('condo_discount_configurations.view'), async (req, res) => {
  await ensureDiscountConfigurationSchema();
  const ownerRes = await query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id=$1`, [req.params.ownerId]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  const [agreements, configRow, configurations, availableBalance] = await Promise.all([
    query(`SELECT id,agreement_number AS "agreementNumber" FROM condo_payment_agreements WHERE owner_id=$1 AND status='ACTIVE' ORDER BY created_at DESC`, [owner.id]),
    query('SELECT billing_mode,default_fixed_fee FROM condo_config LIMIT 1'),
    query(
      `SELECT id,periods_total AS "periodsTotal",periods_used AS "periodsUsed",(periods_total-periods_used)::int AS "periodsPending",
              base_amount::float AS "baseAmount",discount_type AS "discountType",discount_value::float AS "discountValue",
              discount_total::float AS "discountTotal",reserved_amount::float AS "reservedAmount",
              available_reserved_amount::float AS "availableReservedAmount",status,created_at AS "createdAt"
         FROM condo_discount_configurations WHERE owner_id=$1 ORDER BY created_at DESC`, [owner.id]
    ),
    getOwnerBalanceAvailable({ query }, owner.id),
  ]);
  const cfg = configRow.rows[0] || {};
  success(res, {
    owner, hasMora: Number(owner.moraAmount || 0) > .01, hasActiveAgreement: agreements.rows.length > 0,
    activeAgreements: agreements.rows, billingMode: effectiveBillingMode(cfg),
    fixedFeeValue: Number(owner.fixedFeeOverride ?? cfg.default_fixed_fee ?? 0),
    availableBalance, configurations: configurations.rows,
  });
});

router.get('/discount-configurations', authorizePermission('condo_discount_configurations.view'), async (req, res) => {
  await ensureDiscountConfigurationSchema();
  const filters = z.object({ ownerId: z.string().max(36).optional() }).parse(req.query);
  const values = filters.ownerId ? [filters.ownerId] : [];
  const rows = await query(
    `SELECT dc.id,dc.owner_id AS "ownerId",dc.periods_total AS "periodsTotal",dc.periods_used AS "periodsUsed",
            (dc.periods_total-dc.periods_used)::int AS "periodsPending",dc.base_amount::float AS "baseAmount",
            dc.discount_type AS "discountType",dc.discount_total::float AS "discountTotal",dc.reserved_amount::float AS "reservedAmount",
            dc.available_reserved_amount::float AS "availableReservedAmount",dc.status,dc.created_at AS "createdAt",
            o.name AS "ownerName",o.unit_number AS "apartmentNumber"
       FROM condo_discount_configurations dc JOIN condo_owners o ON o.id=dc.owner_id
       ${filters.ownerId ? 'WHERE dc.owner_id=$1' : ''} ORDER BY dc.created_at DESC`, values
  );
  success(res, rows.rows);
});

router.get('/discount-configurations/:id', authorizePermission('condo_discount_configurations.detail'), async (req, res) => {
  const detail = await getDiscountConfigurationDetail(req.params.id);
  if (!detail) throw new AppError('Configuración de descuento no encontrada', 404);
  success(res, detail);
});

router.post('/discount-configurations', authorizePermission('condo_discount_configurations.create'), async (req, res) => {
  await ensureDiscountConfigurationSchema();
  const data = discountConfigurationPayloadSchema.parse(req.body);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const ownerRes = await client.query(`SELECT * FROM condo_owners WHERE id=$1 FOR UPDATE`, [data.ownerId]);
    const owner = ownerRes.rows[0];
    if (!owner) throw new AppError('Propietario no encontrado', 404);
    if (Number(owner.mora_amount || 0) > .01) throw new AppError('El propietario tiene valores en mora y no puede configurar descuentos.', 400);
    const agreement = await client.query(`SELECT id FROM condo_payment_agreements WHERE owner_id=$1 AND status='ACTIVE' LIMIT 1 FOR UPDATE`, [owner.id]);
    if (agreement.rows[0]) throw new AppError('El propietario posee un convenio de pago vigente y no puede configurar descuentos.', 400);
    const configRes = await client.query('SELECT billing_mode,default_fixed_fee FROM condo_config LIMIT 1');
    const billing = configRes.rows[0] || {};
    const fixedMode = effectiveBillingMode(billing) === 'FIXED_FEE';
    const unitFee = Number(owner.fixed_fee_override ?? billing.default_fixed_fee ?? 0);
    const baseAmount = fixedMode ? roundMoney(unitFee * data.periods) : roundMoney(Number(data.baseAmount || 0));
    if (baseAmount <= 0) throw new AppError(fixedMode ? 'La cuota fija del propietario debe ser mayor a cero.' : 'Para alícuota variable ingresa el monto base de la configuración.', 400);
    if (fixedMode && data.baseAmount !== undefined && Math.abs(Number(data.baseAmount) - baseAmount) > .01) throw new AppError(`El monto base debe coincidir con la cuota fija ($${baseAmount.toFixed(2)}).`, 400);
    if (data.discountType === 'NONE' && data.discountValue > 0) throw new AppError('No puede indicar descuento cuando selecciona Sin descuento.', 400);
    if (data.discountType === 'PERCENTAGE' && data.discountValue > 100) throw new AppError('El porcentaje de descuento debe estar entre 0 y 100.', 400);
    const discountTotal = data.discountType === 'PERCENTAGE' ? roundMoney(baseAmount * data.discountValue / 100) : data.discountType === 'FIXED' ? roundMoney(data.discountValue) : 0;
    if (discountTotal > baseAmount) throw new AppError('El descuento no puede superar el monto base.', 400);
    const reservedAmount = roundMoney(baseAmount - discountTotal);
    const balances = await client.query(
      `SELECT * FROM condo_owner_balances WHERE owner_id=$1 AND status='ACTIVE' AND available_amount > .01
       ORDER BY created_at,id FOR UPDATE`, [owner.id]
    );
    const available = roundMoney(balances.rows.reduce((total, balance) => total + Number(balance.available_amount || 0), 0));
    if (available + .01 < reservedAmount) throw new AppError(`El saldo a favor disponible ($${available.toFixed(2)}) no cubre el total a reservar ($${reservedAmount.toFixed(2)}).`, 400);
    const id = newId();
    await client.query(
      `INSERT INTO condo_discount_configurations
         (id,owner_id,periods_total,base_amount,gross_amount,discount_type,discount_value,discount_total,reserved_amount,available_reserved_amount,notes,created_by,updated_by)
       VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$8,$9,$10,$10)`,
      [id,owner.id,data.periods,baseAmount,data.discountType,data.discountValue,discountTotal,reservedAmount,data.notes || null,req.user.id]
    );
    let pending = reservedAmount;
    for (const balance of balances.rows) {
      if (pending <= .01) break;
      const amount = roundMoney(Math.min(pending, Number(balance.available_amount)));
      if (amount <= .01) continue;
      const nextAvailable = roundMoney(Number(balance.available_amount) - amount);
      await client.query(`UPDATE condo_owner_balances SET available_amount=$1,status=$2,updated_by=$3 WHERE id=$4`, [Math.max(0,nextAvailable),nextAvailable <= .01 ? 'CONSUMED' : 'ACTIVE',req.user.id,balance.id]);
      await client.query(
        `INSERT INTO condo_discount_configuration_reservations (id,configuration_id,balance_id,reserved_amount,created_by,updated_by)
         VALUES ($1,$2,$3,$4,$5,$5)`, [newId(),id,balance.id,amount,req.user.id]
      );
      pending = roundMoney(pending - amount);
    }
    await client.query('COMMIT');
    success(res, await getDiscountConfigurationDetail(id), 201, 'Configuración de descuento guardada y saldo reservado');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
});

// POST /condominium/annual-discount-payments
// Registra una transacción única por predio, reserva el valor neto del año y
// regulariza los períodos ya emitidos. Los períodos que todavía no existen
// quedan cubiertos por la misma configuración cuando sean generados.
router.post('/annual-discount-payments', authorizeAnyPermission('condo_discount_configurations.create', 'condo_owners.import'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  await ensureOwnerBalanceSchema();
  await ensureDiscountConfigurationSchema();
  const data = annualDiscountPaymentPayloadSchema.parse(req.body);
  if (data.discountType === 'NONE' && data.discountValue > 0) {
    throw new AppError('No puede indicar descuento cuando selecciona Sin descuento.', 400);
  }
  if (data.discountType === 'PERCENTAGE' && data.discountValue > 100) {
    throw new AppError('El porcentaje de descuento debe estar entre 0 y 100.', 400);
  }

  const periodYear = data.periodYear || Number(data.paymentDate.slice(0, 4));
  const client = await getClient();
  const resultOwners = [];
  try {
    await client.query('BEGIN');

    const configRes = await client.query('SELECT billing_mode, default_fixed_fee FROM condo_config LIMIT 1');
    const condoConfig = configRes.rows[0] || {};
    const fixedMode = effectiveBillingMode(condoConfig) === 'FIXED_FEE';
    const periodsRes = await client.query(
      `SELECT * FROM condo_expense_periods
        WHERE year = $1 AND period_type = 'REGULAR'
        ORDER BY month ASC
        LIMIT $2`,
      [periodYear, data.periods]
    );
    const annualPeriods = periodsRes.rows;

    for (const ownerInput of data.owners) {
      const ownerRes = ownerInput.ownerId
        ? await client.query('SELECT * FROM condo_owners WHERE id=$1 FOR UPDATE', [ownerInput.ownerId])
        : await client.query('SELECT * FROM condo_owners WHERE unit_number=$1 FOR UPDATE', [ownerInput.unitNumber]);
      const owner = ownerRes.rows[0];
      if (!owner) {
        throw new AppError(`Propietario no encontrado: ${ownerInput.ownerId || ownerInput.unitNumber}`, 404);
      }
      if (ownerInput.ownerId && ownerInput.unitNumber && String(owner.unit_number) !== String(ownerInput.unitNumber)) {
        throw new AppError(`El ownerId ${ownerInput.ownerId} no corresponde al predio ${ownerInput.unitNumber}.`, 400);
      }
      if (Number(owner.mora_amount || 0) > 0.01) {
        throw new AppError(`El propietario ${owner.unit_number} mantiene valores en mora.`, 400);
      }
      const agreement = await client.query(
        `SELECT id FROM condo_payment_agreements WHERE owner_id=$1 AND status='ACTIVE' LIMIT 1 FOR UPDATE`,
        [owner.id]
      );
      if (agreement.rows[0]) {
        throw new AppError(`El propietario ${owner.unit_number} tiene un convenio de pago vigente.`, 400);
      }

      const unitFee = Number(owner.fixed_fee_override ?? condoConfig.default_fixed_fee ?? 0);
      let baseAmount;
      if (fixedMode) {
        baseAmount = roundMoney(unitFee * data.periods);
        if (baseAmount <= 0) throw new AppError(`La cuota fija del propietario ${owner.unit_number} debe ser mayor a cero.`, 400);
        if (ownerInput.baseAmount !== undefined && Math.abs(ownerInput.baseAmount - baseAmount) > 0.01) {
          throw new AppError(`El monto base del predio ${owner.unit_number} debe ser $${baseAmount.toFixed(2)}.`, 400);
        }
      } else {
        if (ownerInput.baseAmount === undefined) {
          throw new AppError(`Para el predio ${owner.unit_number} debes enviar baseAmount en cobro por porcentaje.`, 400);
        }
        baseAmount = roundMoney(ownerInput.baseAmount);
      }

      const discountTotal = data.discountType === 'PERCENTAGE'
        ? roundMoney(baseAmount * data.discountValue / 100)
        : data.discountType === 'FIXED' ? roundMoney(data.discountValue) : 0;
      if (discountTotal > baseAmount) {
        throw new AppError(`El descuento del predio ${owner.unit_number} no puede superar el monto base.`, 400);
      }
      const finalAmount = roundMoney(baseAmount - discountTotal);
      const amountPaid = ownerInput.amountPaid === undefined ? finalAmount : roundMoney(ownerInput.amountPaid);
      if (amountPaid <= 0.01) throw new AppError(`El pago del predio ${owner.unit_number} debe ser mayor a cero.`, 400);
      if (Math.abs(amountPaid - finalAmount) > 0.01) {
        throw new AppError(`El monto pagado del predio ${owner.unit_number} debe ser $${finalAmount.toFixed(2)}.`, 400);
      }

      // No se expone el ID interno del propietario ni de la configuración.
      // La referencia pública solo identifica el tipo y el año del proceso.
      const sourceReference = `ANNUAL_DISCOUNT:${periodYear}`;
      const duplicate = await client.query(
        `SELECT id FROM aliquot_payment_transactions
          WHERE owner_id=$1
            AND (source_reference=$2 OR source_reference LIKE $2 || ':%')
          LIMIT 1 FOR UPDATE`,
        [owner.id, sourceReference]
      );
      if (duplicate.rows[0]) {
        throw new AppError(`Ya existe un pago anual para el predio ${owner.unit_number} con la referencia indicada.`, 409);
      }

      const transactionId = await createAliquotPaymentTransaction(client, {
        ownerId: owner.id,
        amount: amountPaid,
        paymentDate: data.paymentDate,
        paymentMethod: 'BANK_TRANSFER',
        notes: [data.notes, ownerInput.notes, 'Pago anual con descuento'].filter(Boolean).join(' — '),
        sourceType: 'IMPORT',
        sourceReference,
        registeredBy: req.user.id,
      });
      await client.query('UPDATE aliquot_payment_transactions SET is_historical=TRUE WHERE id=$1', [transactionId]);

      const balance = await createOwnerBalance(client, {
        ownerId: owner.id,
        sourceTransactionId: transactionId,
        amount: amountPaid,
        userId: req.user.id,
      });
      if (!balance) throw new AppError(`No se pudo crear el saldo reservado del predio ${owner.unit_number}.`, 400);

      const configurationId = newId();
      await client.query(
        `INSERT INTO condo_discount_configurations
           (id,owner_id,periods_total,base_amount,gross_amount,discount_type,discount_value,discount_total,reserved_amount,available_reserved_amount,notes,created_by,updated_by)
         VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$8,$9,$10,$10)`,
        [configurationId, owner.id, data.periods, baseAmount, data.discountType, data.discountValue,
          discountTotal, amountPaid, [data.notes, 'Creada por importación de pago anual'].filter(Boolean).join(' — '), req.user.id]
      );
      await client.query(
        `UPDATE condo_owner_balances
            SET available_amount=0,status='CONSUMED',updated_by=$1
          WHERE id=$2`,
        [req.user.id, balance.id]
      );
      await client.query(
        `INSERT INTO condo_discount_configuration_reservations
           (id,configuration_id,balance_id,reserved_amount,created_by,updated_by)
         VALUES ($1,$2,$3,$4,$5,$5)`,
        [newId(), configurationId, balance.id, amountPaid, req.user.id]
      );

      let historicalApplications = 0;
      if (data.applyHistoricalPeriods) {
        for (const period of annualPeriods) {
          if (fixedMode) {
            const periodAmount = roundMoney(owner.fixed_fee_override ?? period.default_fixed_fee ?? condoConfig.default_fixed_fee ?? 0);
            if (periodAmount <= 0) throw new AppError(`El período ${period.month}/${period.year} no tiene cuota fija para ${owner.unit_number}.`, 400);
            await client.query(
              `INSERT INTO condo_period_fixed_fees
                 (id,period_id,owner_id,amount,source,notes,created_by,updated_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
               ON CONFLICT (period_id,owner_id) DO NOTHING`,
              [newId(), period.id, owner.id, periodAmount, owner.fixed_fee_override !== null ? 'OWNER_OVERRIDE' : 'DEFAULT', owner.fixed_fee_notes || null, req.user.id]
            );
          }
          const periodBase = Number(period.grand_total || 0) > 0 ? Number(period.grand_total) : Number(period.total_expenses || 0);
          const periodAmount = fixedMode
            ? roundMoney(owner.fixed_fee_override ?? period.default_fixed_fee ?? condoConfig.default_fixed_fee ?? 0)
            : roundMoney(periodBase * Number(owner.participation_pct || 0) / 100);
          await client.query(
            `INSERT INTO aliquot_payments
               (id,period_id,owner_id,aliquot_amount,mora_at_billing,data_origin,created_by,updated_by)
             VALUES ($1,$2,$3,$4,0,$5,$6,$6)
             ON CONFLICT (period_id,owner_id) DO NOTHING`,
            [newId(), period.id, owner.id, periodAmount, period.data_origin || DATA_ORIGIN_NUBBIK, req.user.id]
          );
          historicalApplications += await applyDiscountConfigurationsToPeriod(client, {
            periodId: period.id,
            userId: req.user.id,
            ownerIds: [owner.id],
            paymentDate: data.paymentDate,
            isHistorical: true,
          });
        }
      }

      resultOwners.push({
        ownerId: owner.id,
        unitNumber: owner.unit_number,
        transactionId,
        baseAmount,
        discountTotal,
        amountPaid,
        historicalApplications,
        periodsPending: Math.max(0, data.periods - historicalApplications),
      });
    }

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, {
      paymentDate: data.paymentDate,
      periodYear,
      owners: resultOwners,
      totalOwners: resultOwners.length,
    }, 201, 'Pagos anuales registrados; los períodos futuros quedarán cubiertos al generarse');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/historical-owner-statements
// Importa una lista de períodos históricos con monto variable por propietario.
// La petición en modo preview (confirm=false) no modifica la base. Para
// guardar se debe reenviar exactamente el mismo JSON con confirm=true.
router.post('/historical-owner-statements', authorizeAnyPermission('condo_owners.import', 'condo_payments.register_payment'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  await ensurePaymentTransactionSchema();
  await ensureBankMovementSchema();

  const data = historicalOwnerStatementsPayloadSchema.parse(req.body);
  if (!isExactIsoDate(data.paymentDate)) throw new AppError('Fecha de pago inválida.', 400);
  if (!isExactIsoDate(data.cutoffDate)) throw new AppError('Fecha de corte inválida.', 400);

  const cutoffMonth = `${data.cutoffDate.slice(0, 7)}-01`;
  const seenOwnerKeys = new Set();
  const normalizedOwners = [];

  for (const ownerInput of data.owners) {
    const ownerRes = ownerInput.ownerId
      ? await query('SELECT id, unit_number, name FROM condo_owners WHERE id=$1', [ownerInput.ownerId])
      : await query('SELECT id, unit_number, name FROM condo_owners WHERE unit_number=$1', [ownerInput.unitNumber]);
    const owner = ownerRes.rows[0];
    if (!owner) throw new AppError(`Propietario no encontrado: ${ownerInput.ownerId || ownerInput.unitNumber}`, 404);
    if (ownerInput.ownerId && ownerInput.unitNumber && String(owner.unit_number) !== String(ownerInput.unitNumber)) {
      throw new AppError(`El ownerId ${ownerInput.ownerId} no corresponde al predio ${ownerInput.unitNumber}.`, 400);
    }
    if (seenOwnerKeys.has(owner.id)) {
      throw new AppError(`El propietario ${owner.unit_number} está repetido en la solicitud.`, 400);
    }
    seenOwnerKeys.add(owner.id);

    const seenPeriodKeys = new Set();
    const periods = ownerInput.periods.map(period => {
      const periodKey = historicalPeriodKey(period.year, period.month);
      if (periodKey > cutoffMonth) {
        throw new AppError(`El período ${period.year}-${String(period.month).padStart(2, '0')} supera la fecha de corte ${data.cutoffDate}.`, 400);
      }
      if (seenPeriodKeys.has(periodKey)) {
        throw new AppError(`El período ${period.year}-${String(period.month).padStart(2, '0')} está repetido para ${owner.unit_number}.`, 400);
      }
      seenPeriodKeys.add(periodKey);
      return {
        year: period.year,
        month: period.month,
        amount: roundMoney(period.amount),
        notes: period.notes || null,
        periodKey,
      };
    }).sort((a, b) => a.periodKey.localeCompare(b.periodKey));

    normalizedOwners.push({
      ownerId: owner.id,
      unitNumber: owner.unit_number,
      ownerName: owner.name,
      periods,
      totalAmount: roundMoney(periods.reduce((sum, period) => sum + period.amount, 0)),
    });
  }

  const preview = {
    paymentDate: data.paymentDate,
    cutoffDate: data.cutoffDate,
    sourceReference: data.sourceReference,
    owners: normalizedOwners.map(owner => ({
      ownerId: owner.ownerId,
      unitNumber: owner.unitNumber,
      ownerName: owner.ownerName,
      periods: owner.periods,
      periodsCount: owner.periods.length,
      totalAmount: owner.totalAmount,
    })),
    totalPeriods: normalizedOwners.reduce((sum, owner) => sum + owner.periods.length, 0),
    totalAmount: roundMoney(normalizedOwners.reduce((sum, owner) => sum + owner.totalAmount, 0)),
  };

  if (!data.confirm) {
    return success(res, {
      preview: true,
      inserted: false,
      requiresConfirmation: true,
      ...preview,
    }, 200, 'Vista previa generada; no se insertaron pagos. Reenvía el JSON con confirm=true para registrar los pagos');
  }

  const configRes = await query('SELECT operation_start_date FROM condo_config LIMIT 1');
  const operationStartDate = normalizeDateToIso(configRes.rows[0]?.operation_start_date) || configRes.rows[0]?.operation_start_date || null;
  const transactionDataOrigin = operationStartDate && data.paymentDate < operationStartDate
    ? DATA_ORIGIN_LEGACY
    : DATA_ORIGIN_NUBBIK;
  const client = await getClient();
  const resultOwners = [];

  try {
    await client.query('BEGIN');

    for (const owner of normalizedOwners) {
      const appliedPeriods = [];

      for (const period of owner.periods) {
        const periodId = historicalStableId('historical-statement:period', period.periodKey, 'REGULAR');
        const periodDataOrigin = operationStartDate && period.periodKey < operationStartDate.slice(0, 7) + '-01'
          ? DATA_ORIGIN_LEGACY
          : DATA_ORIGIN_NUBBIK;
        const periodNotes = [
          data.notes,
          period.notes,
          `Importación histórica ${data.sourceReference}`,
        ].filter(Boolean).join(' — ');

        const periodRes = await client.query(
          `INSERT INTO condo_expense_periods
             (id, month, year, period_type, period_concept, billing_mode,
              default_fixed_fee, total_expenses, grand_total, status, data_origin,
              notes, generated_at, closed_at, created_by, updated_by)
           VALUES ($1,$2,$3,'REGULAR','Gastos Comunes (Alicuota Ordinaria)','FIXED_FEE',
                   0,0,0,'CLOSED'::period_status,$4,$5,NOW(),NOW(),$6,$6)
           ON CONFLICT (month, year, period_type, period_concept) DO UPDATE SET
             status='CLOSED'::period_status,
             data_origin=EXCLUDED.data_origin,
             notes=CASE
               WHEN condo_expense_periods.notes IS NULL OR condo_expense_periods.notes = '' THEN EXCLUDED.notes
               WHEN condo_expense_periods.notes LIKE '%' || $7 || '%' THEN condo_expense_periods.notes
               ELSE condo_expense_periods.notes || E'\\n' || EXCLUDED.notes
             END,
             generated_at=COALESCE(condo_expense_periods.generated_at,EXCLUDED.generated_at),
             closed_at=COALESCE(condo_expense_periods.closed_at,EXCLUDED.closed_at),
             updated_by=EXCLUDED.updated_by
           RETURNING id, data_origin`,
          [periodId, period.month, period.year, periodDataOrigin, periodNotes, req.user.id, data.sourceReference]
        );
        const savedPeriod = periodRes.rows[0];

        const fixedFeeId = historicalStableId('historical-statement:fixed-fee', owner.ownerId, savedPeriod.id);
        await client.query(
          `INSERT INTO condo_period_fixed_fees
             (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
           VALUES ($1,$2,$3,$4,'OWNER_OVERRIDE',$5,$6,$6)
           ON CONFLICT (period_id, owner_id) DO UPDATE SET
             amount=EXCLUDED.amount,
             source='OWNER_OVERRIDE',
             notes=EXCLUDED.notes,
             updated_by=EXCLUDED.updated_by`,
          [fixedFeeId, savedPeriod.id, owner.ownerId, period.amount, periodNotes, req.user.id]
        );

        const paymentId = historicalStableId('historical-statement:payment', owner.ownerId, savedPeriod.id);
        const paymentNotes = [periodNotes, 'Pago histórico importado'].filter(Boolean).join(' — ');
        await client.query(
          `INSERT INTO aliquot_payments
             (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
              payment_date, status, notes, data_origin, is_historical, created_by, updated_by)
           VALUES ($1,$2,$3,$4,0,$4,$5,'PAID'::payment_status,$6,$7,TRUE,$8,$8)
           ON CONFLICT (period_id, owner_id) DO UPDATE SET
             aliquot_amount=EXCLUDED.aliquot_amount,
             paid_amount=EXCLUDED.paid_amount,
             payment_date=EXCLUDED.payment_date,
             status='PAID'::payment_status,
             notes=CASE
               WHEN aliquot_payments.notes IS NULL OR aliquot_payments.notes = '' THEN EXCLUDED.notes
               WHEN aliquot_payments.notes LIKE '%Pago histórico importado%' THEN aliquot_payments.notes
               ELSE aliquot_payments.notes || E'\\n' || EXCLUDED.notes
             END,
             data_origin=EXCLUDED.data_origin,
             is_historical=TRUE,
             updated_by=EXCLUDED.updated_by`,
          [paymentId, savedPeriod.id, owner.ownerId, period.amount, data.paymentDate, paymentNotes, savedPeriod.data_origin, req.user.id]
        );

        appliedPeriods.push({
          periodId: savedPeriod.id,
          paymentId,
          year: period.year,
          month: period.month,
          amount: period.amount,
          dataOrigin: savedPeriod.data_origin,
        });
      }

      const transactionId = historicalStableId('historical-statement:transaction', data.sourceReference, owner.ownerId);
      const transactionReference = `${data.sourceReference}:${owner.unitNumber}`.slice(0, 120);
      const transactionNotes = [data.notes, 'Importación histórica consolidada', `Corte ${data.cutoffDate}`].filter(Boolean).join(' — ');
      await client.query(
        `INSERT INTO aliquot_payment_transactions
           (id, owner_id, amount, payment_date, payment_method, notes, source_type,
            source_reference, data_origin, is_historical, registered_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,'UNKNOWN',$5,'IMPORT',$6,$7,TRUE,$8,$8,$8)
         ON CONFLICT (id) DO UPDATE SET
           amount=EXCLUDED.amount,
           payment_date=EXCLUDED.payment_date,
           notes=EXCLUDED.notes,
           source_type='IMPORT',
           source_reference=EXCLUDED.source_reference,
           data_origin=EXCLUDED.data_origin,
           is_historical=TRUE,
           updated_by=EXCLUDED.updated_by`,
        [transactionId, owner.ownerId, owner.totalAmount, data.paymentDate, transactionNotes, transactionReference, transactionDataOrigin, req.user.id]
      );

      for (const applied of appliedPeriods) {
        const recordId = historicalStableId('historical-statement:record', applied.paymentId);
        await client.query(
          `INSERT INTO aliquot_payment_records
             (id, transaction_id, payment_id, owner_id, period_id, amount,
              amount_for_period, amount_for_mora, payment_date, notes, source_type,
              source_reference, data_origin, is_historical, registered_by, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7,$8,'IMPORT',$9,$10,TRUE,$11,$11,$11)
           ON CONFLICT (id) DO UPDATE SET
             transaction_id=EXCLUDED.transaction_id,
             payment_id=EXCLUDED.payment_id,
             amount=EXCLUDED.amount,
             amount_for_period=EXCLUDED.amount_for_period,
             amount_for_mora=0,
             payment_date=EXCLUDED.payment_date,
             notes=EXCLUDED.notes,
             source_type='IMPORT',
             source_reference=EXCLUDED.source_reference,
             data_origin=EXCLUDED.data_origin,
             is_historical=TRUE,
             updated_by=EXCLUDED.updated_by`,
          [recordId, transactionId, applied.paymentId, owner.ownerId, applied.periodId,
            applied.amount, data.paymentDate, 'Aplicación histórica importada',
            `${transactionReference}:${applied.year}-${String(applied.month).padStart(2, '0')}`.slice(0, 120),
            applied.dataOrigin, req.user.id]
        );
      }

      resultOwners.push({
        ownerId: owner.ownerId,
        unitNumber: owner.unitNumber,
        transactionId,
        periodsRegistered: appliedPeriods.length,
        totalAmount: owner.totalAmount,
      });
    }

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, {
      preview: false,
      paymentDate: data.paymentDate,
      cutoffDate: data.cutoffDate,
      sourceReference: data.sourceReference,
      owners: resultOwners,
      totalPeriods: resultOwners.reduce((sum, owner) => sum + owner.periodsRegistered, 0),
      totalAmount: roundMoney(resultOwners.reduce((sum, owner) => sum + owner.totalAmount, 0)),
    }, 201, 'Períodos y pagos históricos registrados correctamente');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/assign-owner-aliquot-rates
// Asigna tarifas diferentes a un predio sobre los períodos que ya existen.
// El primer rango puede omitirse fromDate para cubrir desde el período más antiguo.
router.post('/assign-owner-aliquot-rates', authorizeAnyPermission('condo_owners.import', 'condo_payments.register_payment'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  await ensurePaymentTransactionSchema();
  await ensureBankMovementSchema();

  const data = ownerAliquotRatePayloadSchema.parse(req.body);
  if (!isExactIsoDate(data.untilDate)) throw new AppError('Fecha de corte inválida.', 400);

  const ownerKeys = new Set();
  const normalizedOwners = [];

  for (const ownerInput of data.owners) {
    const ownerRes = await query(
      'SELECT id, unit_number, name FROM condo_owners WHERE unit_number=$1',
      [ownerInput.unitNumber]
    );
    const owner = ownerRes.rows[0];
    if (!owner) throw new AppError(`Propietario no encontrado: ${ownerInput.unitNumber}`, 404);
    if (ownerKeys.has(owner.id)) throw new AppError(`El predio ${owner.unit_number} está repetido en la solicitud.`, 400);
    ownerKeys.add(owner.id);

    const rates = ownerInput.rates.map(rate => {
      if (rate.fromDate && !isExactIsoDate(rate.fromDate)) {
        throw new AppError(`fromDate inválido para ${owner.unit_number}.`, 400);
      }
      if (rate.untilDate && !isExactIsoDate(rate.untilDate)) {
        throw new AppError(`untilDate inválido para ${owner.unit_number}.`, 400);
      }
      if (rate.hasta && !isExactIsoDate(rate.hasta)) {
        throw new AppError(`hasta inválido para ${owner.unit_number}.`, 400);
      }
      const fromKey = rate.fromDate ? monthKeyFromIsoDate(rate.fromDate) : null;
      const untilKey = rate.hasta
        ? monthKeyFromIsoDate(rate.hasta)
        : rate.untilDate
          ? monthKeyFromIsoDate(rate.untilDate)
          : null;
      if (fromKey && untilKey && fromKey > untilKey) {
        throw new AppError(`El rango de tarifa de ${owner.unit_number} tiene fechas invertidas.`, 400);
      }
      return {
        fromDate: rate.fromDate || null,
        untilDate: rate.untilDate || null,
        hasta: rate.hasta || null,
        fromKey,
        untilKey,
        amount: roundMoney(rate.amount),
        notes: rate.notes || null,
      };
    }).sort((a, b) => (a.fromKey || '0000-01-01').localeCompare(b.fromKey || '0000-01-01'));

    for (let index = 1; index < rates.length; index += 1) {
      const previous = rates[index - 1];
      const current = rates[index];
      if (!previous.untilKey || !current.fromKey || current.fromKey <= previous.untilKey) {
        throw new AppError(`Los rangos de tarifa de ${owner.unit_number} se superponen.`, 400);
      }
    }

    const openEndedRate = rates.find(rate => !rate.untilKey);
    const effectiveUntilDate = openEndedRate
      ? data.untilDate
      : rates.reduce((latest, rate) => {
        const candidate = rate.hasta || rate.untilDate;
        return candidate > latest ? candidate : latest;
      }, rates[0].hasta || rates[0].untilDate);
    const periods = await getExistingPeriodsForOwnerRateAssignment(query, {
      ownerId: owner.id,
      untilDate: effectiveUntilDate,
      periodType: data.periodType,
      onlyClosed: data.onlyClosed,
    });
    const pricedPeriods = periods.map(period => ({
      ...period,
      rate: rateForPeriod(period, rates),
      amount: rateForPeriod(period, rates)?.amount || null,
    }));
    const uncoveredPeriod = pricedPeriods.find(period => !period.rate);
    if (uncoveredPeriod) {
      throw new AppError(
        `No existe una tarifa para ${owner.unit_number} en ${uncoveredPeriod.year}-${String(uncoveredPeriod.month).padStart(2, '0')}.`,
        400
      );
    }

    normalizedOwners.push({
      ownerId: owner.id,
      unitNumber: owner.unit_number,
      ownerName: owner.name,
      propertyName: ownerInput.propertyName,
      rates,
      effectiveUntilDate,
      periods: pricedPeriods,
      totalAmount: roundMoney(pricedPeriods.reduce((sum, period) => sum + Number(period.amount || 0), 0)),
    });
  }

  const preview = {
    untilDate: data.untilDate,
    periodType: data.periodType,
    onlyClosed: data.onlyClosed,
    markAsPaid: data.markAsPaid,
    sourceReference: data.sourceReference,
    owners: normalizedOwners.map(owner => ({
      ownerId: owner.ownerId,
      unitNumber: owner.unitNumber,
      propertyName: owner.propertyName,
      ownerName: owner.ownerName,
      effectiveUntilDate: owner.effectiveUntilDate,
      rates: owner.rates.map(rate => ({
        fromDate: rate.fromDate,
        untilDate: rate.untilDate,
        hasta: rate.hasta,
        amount: rate.amount,
      })),
      periods: owner.periods.map(period => ({
        periodId: period.id,
        year: Number(period.year),
        month: Number(period.month),
        status: period.status,
        amount: period.amount,
        existingPayment: period.payment_id ? {
          paymentId: period.payment_id,
          status: period.payment_status,
          paidAmount: Number(period.paid_amount || 0),
          paymentDate: period.payment_date,
        } : null,
      })),
      periodsCount: owner.periods.length,
      totalAmount: owner.totalAmount,
    })),
    totalOwners: normalizedOwners.length,
    totalPeriods: normalizedOwners.reduce((sum, owner) => sum + owner.periods.length, 0),
    totalAmount: roundMoney(normalizedOwners.reduce((sum, owner) => sum + owner.totalAmount, 0)),
  };

  if (!data.confirm) {
    return success(res, {
      preview: true,
      inserted: false,
      requiresConfirmation: true,
      ...preview,
    }, 200, 'Vista previa generada; no se modificaron alícuotas. Reenvía el JSON con confirm=true para registrar los montos');
  }

  const configRes = await query('SELECT operation_start_date FROM condo_config LIMIT 1');
  const operationStartDate = normalizeDateToIso(configRes.rows[0]?.operation_start_date) || configRes.rows[0]?.operation_start_date || null;
  const client = await getClient();
  const resultOwners = [];

  try {
    await client.query('BEGIN');

    for (const ownerInput of normalizedOwners) {
      const ownerRes = await client.query(
        'SELECT id, unit_number, name FROM condo_owners WHERE id=$1 FOR UPDATE',
        [ownerInput.ownerId]
      );
      const owner = ownerRes.rows[0];
      if (!owner) throw new AppError(`Propietario no encontrado: ${ownerInput.unitNumber}`, 404);

      const periods = await getExistingPeriodsForOwnerRateAssignment(client, {
        ownerId: owner.id,
        untilDate: ownerInput.effectiveUntilDate,
        periodType: data.periodType,
        onlyClosed: data.onlyClosed,
        lock: true,
      });
      if (!periods.length) {
        throw new AppError(`No existen períodos para ${owner.unit_number} hasta ${ownerInput.effectiveUntilDate}.`, 400);
      }

      const pricedPeriods = periods.map(period => ({
        ...period,
        rate: rateForPeriod(period, ownerInput.rates),
        amount: rateForPeriod(period, ownerInput.rates)?.amount || null,
      }));
      const uncoveredPeriod = pricedPeriods.find(period => !period.rate);
      if (uncoveredPeriod) {
        throw new AppError(
          `No existe una tarifa para ${owner.unit_number} en ${uncoveredPeriod.year}-${String(uncoveredPeriod.month).padStart(2, '0')}.`,
          400
        );
      }

      const totalAmount = roundMoney(pricedPeriods.reduce((sum, period) => sum + Number(period.amount || 0), 0));
      const appliedPeriods = [];
      const transactionPaymentDate = historicalPeriodKey(Number(pricedPeriods[0].year), Number(pricedPeriods[0].month));
      const transactionDataOrigin = operationStartDate && transactionPaymentDate < operationStartDate
        ? DATA_ORIGIN_LEGACY
        : DATA_ORIGIN_NUBBIK;

      for (const period of pricedPeriods) {
        const periodPaymentDate = historicalPeriodKey(Number(period.year), Number(period.month));
        const periodNotes = [
          data.notes,
          `Predio ${ownerInput.propertyName}`,
          period.rate.notes,
          `Tarifa asignada ${period.rate.amount.toFixed(2)}`,
        ].filter(Boolean).join(' — ');
        const fixedFeeId = historicalStableId('owner-rate:fixed-fee', owner.id, period.id);

        await client.query(
          `INSERT INTO condo_period_fixed_fees
             (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
           VALUES ($1,$2,$3,$4,'OWNER_OVERRIDE',$5,$6,$6)
           ON CONFLICT (period_id, owner_id) DO UPDATE SET
             amount=EXCLUDED.amount,
             source='OWNER_OVERRIDE',
             notes=EXCLUDED.notes,
             updated_by=EXCLUDED.updated_by`,
          [fixedFeeId, period.id, owner.id, period.amount, periodNotes, req.user.id]
        );

        const paymentId = historicalStableId('owner-rate:payment', owner.id, period.id);
        let savedPaymentId = paymentId;
        if (data.markAsPaid) {
          const paymentNotes = [periodNotes, 'Pago histórico por tarifa de predio'].filter(Boolean).join(' — ');
          const paymentResult = await client.query(
            `INSERT INTO aliquot_payments
               (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
                payment_date, status, notes, data_origin, is_historical, registered_by, created_by, updated_by)
             VALUES ($1,$2,$3,$4,0,$4,$5,'PAID'::payment_status,$6,$7,TRUE,$8,$8,$8)
             ON CONFLICT (period_id, owner_id) DO UPDATE SET
               aliquot_amount=EXCLUDED.aliquot_amount,
               paid_amount=EXCLUDED.paid_amount,
               payment_date=EXCLUDED.payment_date,
               status='PAID'::payment_status,
               notes=EXCLUDED.notes,
               data_origin=EXCLUDED.data_origin,
               is_historical=TRUE,
               registered_by=EXCLUDED.registered_by,
               updated_by=EXCLUDED.updated_by
             RETURNING id`,
            [paymentId, period.id, owner.id, period.amount, periodPaymentDate, paymentNotes, period.data_origin, req.user.id]
          );
          savedPaymentId = paymentResult.rows[0].id;
        } else {
          const paymentResult = await client.query(
            `INSERT INTO aliquot_payments
               (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
                payment_date, status, notes, data_origin, registered_by, created_by, updated_by)
             VALUES ($1,$2,$3,$4,0,0,NULL,'PENDING'::payment_status,$5,$6,$7,$7,$7)
             ON CONFLICT (period_id, owner_id) DO UPDATE SET
               aliquot_amount=EXCLUDED.aliquot_amount,
               mora_at_billing=CASE WHEN aliquot_payments.status='PENDING' THEN 0 ELSE aliquot_payments.mora_at_billing END,
               paid_amount=CASE WHEN aliquot_payments.status='PENDING' THEN 0 ELSE aliquot_payments.paid_amount END,
               payment_date=CASE WHEN aliquot_payments.status='PENDING' THEN NULL ELSE aliquot_payments.payment_date END,
               status=CASE WHEN aliquot_payments.status='PENDING' THEN 'PENDING'::payment_status ELSE aliquot_payments.status END,
               notes=EXCLUDED.notes,
               data_origin=EXCLUDED.data_origin,
               registered_by=EXCLUDED.registered_by,
               updated_by=EXCLUDED.updated_by
             RETURNING id`,
            [paymentId, period.id, owner.id, period.amount, periodNotes, period.data_origin, req.user.id]
          );
          savedPaymentId = paymentResult.rows[0].id;
        }

        appliedPeriods.push({
          periodId: period.id,
          paymentId: savedPaymentId,
          year: Number(period.year),
          month: Number(period.month),
          paymentDate: periodPaymentDate,
          amount: period.amount,
          dataOrigin: period.data_origin,
        });
      }

      let transactionId = null;
      if (data.markAsPaid) {
        transactionId = historicalStableId('owner-rate:transaction', data.sourceReference, owner.id);
        const transactionReference = `${data.sourceReference}:${ownerInput.propertyName}`.slice(0, 120);
        const transactionNotes = [
          data.notes,
          `Pago histórico del predio ${ownerInput.propertyName}`,
          `Hasta ${data.untilDate}`,
        ].filter(Boolean).join(' — ');

        await client.query(
          `INSERT INTO aliquot_payment_transactions
             (id, owner_id, amount, payment_date, payment_method, notes, source_type,
              source_reference, data_origin, is_historical, registered_by, created_by, updated_by)
           VALUES ($1,$2,$3,$4,'UNKNOWN',$5,'IMPORT',$6,$7,TRUE,$8,$8,$8)
           ON CONFLICT (id) DO UPDATE SET
             amount=EXCLUDED.amount,
             payment_date=EXCLUDED.payment_date,
             notes=EXCLUDED.notes,
             source_type='IMPORT',
             source_reference=EXCLUDED.source_reference,
             data_origin=EXCLUDED.data_origin,
             is_historical=TRUE,
             registered_by=EXCLUDED.registered_by,
             updated_by=EXCLUDED.updated_by`,
          [transactionId, owner.id, totalAmount, transactionPaymentDate, transactionNotes, transactionReference, transactionDataOrigin, req.user.id]
        );

        for (const applied of appliedPeriods) {
          const recordId = historicalStableId('owner-rate:record', applied.paymentId);
          await client.query(
            `INSERT INTO aliquot_payment_records
               (id, transaction_id, payment_id, owner_id, period_id, amount,
                amount_for_period, amount_for_mora, payment_date, notes, source_type,
                source_reference, data_origin, is_historical, registered_by, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7,$8,'IMPORT',$9,$10,TRUE,$11,$11,$11)
             ON CONFLICT (id) DO UPDATE SET
               transaction_id=EXCLUDED.transaction_id,
               payment_id=EXCLUDED.payment_id,
               amount=EXCLUDED.amount,
               amount_for_period=EXCLUDED.amount_for_period,
               amount_for_mora=0,
               payment_date=EXCLUDED.payment_date,
               notes=EXCLUDED.notes,
               source_type='IMPORT',
               source_reference=EXCLUDED.source_reference,
               data_origin=EXCLUDED.data_origin,
               is_historical=TRUE,
               registered_by=EXCLUDED.registered_by,
               updated_by=EXCLUDED.updated_by`,
            [recordId, transactionId, applied.paymentId, owner.id, applied.periodId,
              applied.amount, applied.paymentDate, 'Aplicación histórica por tarifa de predio',
              `${transactionReference}:${applied.year}-${String(applied.month).padStart(2, '0')}`.slice(0, 120),
              applied.dataOrigin, req.user.id]
          );
        }
      }

      const moraAmount = await recalculateOwnerMoraAmount(client, owner.id, req.user.id);
      resultOwners.push({
        ownerId: owner.id,
        unitNumber: owner.unit_number,
        propertyName: ownerInput.propertyName,
        transactionId,
        periodsRegistered: appliedPeriods.length,
        totalAmount,
        moraAmount,
      });
    }

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, {
      preview: false,
      inserted: true,
      untilDate: data.untilDate,
      periodType: data.periodType,
      onlyClosed: data.onlyClosed,
      markAsPaid: data.markAsPaid,
      sourceReference: data.sourceReference,
      owners: resultOwners,
      totalOwners: resultOwners.length,
      totalPeriods: resultOwners.reduce((sum, owner) => sum + owner.periodsRegistered, 0),
      totalAmount: roundMoney(resultOwners.reduce((sum, owner) => sum + owner.totalAmount, 0)),
    }, 201, 'Tarifas de alícuota registradas correctamente');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/assign-closed-periods-payments
// Asigna únicamente períodos que ya existen, están CLOSED y son anteriores o
// iguales a untilDate. No crea períodos nuevos.
router.post('/assign-closed-periods-payments', authorizeAnyPermission('condo_owners.import', 'condo_payments.register_payment'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  await ensurePaymentTransactionSchema();
  await ensureBankMovementSchema();

  const data = closedPeriodAssignmentPayloadSchema.parse(req.body);
  if (!isExactIsoDate(data.paymentDate)) throw new AppError('Fecha de pago inválida.', 400);
  if (!isExactIsoDate(data.untilDate)) throw new AppError('Fecha de corte inválida.', 400);

  const ownerKeys = new Set();
  const owners = [];
  for (const ownerInput of data.owners) {
    const ownerRes = ownerInput.ownerId
      ? await query('SELECT id, unit_number, name FROM condo_owners WHERE id=$1', [ownerInput.ownerId])
      : await query('SELECT id, unit_number, name FROM condo_owners WHERE unit_number=$1', [ownerInput.unitNumber]);
    const owner = ownerRes.rows[0];
    if (!owner) throw new AppError(`Propietario no encontrado: ${ownerInput.ownerId || ownerInput.unitNumber}`, 404);
    if (ownerInput.ownerId && ownerInput.unitNumber && String(owner.unit_number) !== String(ownerInput.unitNumber)) {
      throw new AppError(`El ownerId ${ownerInput.ownerId} no corresponde al predio ${ownerInput.unitNumber}.`, 400);
    }
    if (ownerKeys.has(owner.id)) throw new AppError(`El propietario ${owner.unit_number} está repetido en la solicitud.`, 400);
    ownerKeys.add(owner.id);

    const periods = await getClosedPeriodsForOwner(query, {
      ownerId: owner.id,
      untilDate: data.untilDate,
      periodType: data.periodType,
    });
    const invalidPeriods = periods.filter(period => Number(period.amount || 0) <= 0);
    if (invalidPeriods.length > 0) {
      throw new AppError(`El propietario ${owner.unit_number} tiene períodos cerrados sin monto calculable.`, 400);
    }

    owners.push({
      ownerId: owner.id,
      unitNumber: owner.unit_number,
      ownerName: owner.name,
      periods,
      totalAmount: roundMoney(periods.reduce((sum, period) => sum + Number(period.amount || 0), 0)),
    });
  }

  const preview = {
    paymentDate: data.paymentDate,
    untilDate: data.untilDate,
    periodType: data.periodType,
    sourceReference: data.sourceReference,
    owners: owners.map(owner => ({
      ownerId: owner.ownerId,
      unitNumber: owner.unitNumber,
      ownerName: owner.ownerName,
      periodsCount: owner.periods.length,
      firstPeriod: owner.periods[0]
        ? { year: owner.periods[0].year, month: owner.periods[0].month }
        : null,
      lastPeriod: owner.periods[owner.periods.length - 1]
        ? { year: owner.periods[owner.periods.length - 1].year, month: owner.periods[owner.periods.length - 1].month }
        : null,
      totalAmount: owner.totalAmount,
      alreadyExistingPayments: owner.periods.filter(period => period.payment_id).length,
    })),
    totalOwners: owners.length,
    totalPeriods: owners.reduce((sum, owner) => sum + owner.periods.length, 0),
    totalAmount: roundMoney(owners.reduce((sum, owner) => sum + owner.totalAmount, 0)),
  };

  if (!data.confirm) {
    return success(res, { preview: true, ...preview }, 200, 'Vista previa generada; reenvía el JSON con confirm=true para registrar los pagos');
  }

  const configRes = await query('SELECT operation_start_date FROM condo_config LIMIT 1');
  const operationStartDate = normalizeDateToIso(configRes.rows[0]?.operation_start_date) || configRes.rows[0]?.operation_start_date || null;
  const transactionDataOrigin = operationStartDate && data.paymentDate < operationStartDate
    ? DATA_ORIGIN_LEGACY
    : DATA_ORIGIN_NUBBIK;
  const client = await getClient();
  const resultOwners = [];

  try {
    await client.query('BEGIN');

    for (const ownerInput of owners) {
      const ownerRes = await client.query(
        'SELECT id, unit_number, name, fixed_fee_override, fixed_fee_notes FROM condo_owners WHERE id=$1 FOR UPDATE',
        [ownerInput.ownerId]
      );
      const owner = ownerRes.rows[0];
      if (!owner) throw new AppError(`Propietario no encontrado: ${ownerInput.unitNumber}`, 404);

      const periods = await getClosedPeriodsForOwner(client, {
        ownerId: owner.id,
        untilDate: data.untilDate,
        periodType: data.periodType,
        lock: true,
      });
      if (!periods.length) {
        throw new AppError(`No existen períodos cerrados hasta ${data.untilDate} para ${owner.unit_number}.`, 400);
      }
      if (periods.some(period => Number(period.amount || 0) <= 0)) {
        throw new AppError(`El propietario ${owner.unit_number} tiene períodos cerrados sin monto calculable.`, 400);
      }

      const totalAmount = roundMoney(periods.reduce((sum, period) => sum + Number(period.amount || 0), 0));
      const transactionId = historicalStableId('closed-period-assignment:transaction', data.sourceReference, owner.id);
      const transactionReference = `${data.sourceReference}:${owner.unit_number}`.slice(0, 120);
      const transactionNotes = [
        data.notes,
        'Asignación histórica de períodos cerrados',
        `Hasta ${data.untilDate}`,
      ].filter(Boolean).join(' — ');

      await client.query(
        `INSERT INTO aliquot_payment_transactions
           (id, owner_id, amount, payment_date, payment_method, notes, source_type,
            source_reference, data_origin, is_historical, registered_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,'UNKNOWN',$5,'IMPORT',$6,$7,TRUE,$8,$8,$8)
         ON CONFLICT (id) DO UPDATE SET
           amount=EXCLUDED.amount,
           payment_date=EXCLUDED.payment_date,
           notes=EXCLUDED.notes,
           source_type='IMPORT',
           source_reference=EXCLUDED.source_reference,
           data_origin=EXCLUDED.data_origin,
           is_historical=TRUE,
           updated_by=EXCLUDED.updated_by`,
        [transactionId, owner.id, totalAmount, data.paymentDate, transactionNotes, transactionReference, transactionDataOrigin, req.user.id]
      );

      let recordsRegistered = 0;
      for (const period of periods) {
        if (!period.fixed_fee_id && period.billing_mode === 'FIXED_FEE') {
          await client.query(
            `INSERT INTO condo_period_fixed_fees
               (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
             ON CONFLICT (period_id, owner_id) DO NOTHING`,
            [
              historicalStableId('closed-period-assignment:fixed-fee', owner.id, period.id),
              period.id,
              owner.id,
              period.amount,
              owner.fixed_fee_override !== null ? 'OWNER_OVERRIDE' : 'DEFAULT',
              owner.fixed_fee_notes || 'Monto calculado al asignar período histórico cerrado',
              req.user.id,
            ]
          );
        }

        const paymentId = historicalStableId('closed-period-assignment:payment', owner.id, period.id);
        const paymentNotes = [
          data.notes,
          'Período cerrado asignado como pagado',
          `Regularización hasta ${data.untilDate}`,
        ].filter(Boolean).join(' — ');
        await client.query(
          `INSERT INTO aliquot_payments
             (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
              payment_date, status, notes, data_origin, is_historical, created_by, updated_by)
           VALUES ($1,$2,$3,$4,0,$4,$5,'PAID'::payment_status,$6,$7,TRUE,$8,$8)
           ON CONFLICT (period_id, owner_id) DO UPDATE SET
             aliquot_amount=EXCLUDED.aliquot_amount,
             paid_amount=EXCLUDED.paid_amount,
             payment_date=EXCLUDED.payment_date,
             status='PAID'::payment_status,
             notes=CASE
               WHEN aliquot_payments.notes IS NULL OR aliquot_payments.notes = '' THEN EXCLUDED.notes
               WHEN aliquot_payments.notes LIKE '%Período cerrado asignado como pagado%' THEN aliquot_payments.notes
               ELSE aliquot_payments.notes || E'\\n' || EXCLUDED.notes
             END,
             data_origin=EXCLUDED.data_origin,
             is_historical=TRUE,
             updated_by=EXCLUDED.updated_by`,
          [paymentId, period.id, owner.id, period.amount, data.paymentDate, paymentNotes, period.data_origin, req.user.id]
        );

        const recordId = historicalStableId('closed-period-assignment:record', paymentId);
        await client.query(
          `INSERT INTO aliquot_payment_records
             (id, transaction_id, payment_id, owner_id, period_id, amount,
              amount_for_period, amount_for_mora, payment_date, notes, source_type,
              source_reference, data_origin, is_historical, registered_by, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7,$8,'IMPORT',$9,$10,TRUE,$11,$11,$11)
           ON CONFLICT (id) DO UPDATE SET
             transaction_id=EXCLUDED.transaction_id,
             payment_id=EXCLUDED.payment_id,
             amount=EXCLUDED.amount,
             amount_for_period=EXCLUDED.amount_for_period,
             amount_for_mora=0,
             payment_date=EXCLUDED.payment_date,
             notes=EXCLUDED.notes,
             source_type='IMPORT',
             source_reference=EXCLUDED.source_reference,
             data_origin=EXCLUDED.data_origin,
             is_historical=TRUE,
             updated_by=EXCLUDED.updated_by`,
          [
            recordId,
            transactionId,
            paymentId,
            owner.id,
            period.id,
            period.amount,
            data.paymentDate,
            'Aplicación histórica de período cerrado',
            `${transactionReference}:${period.year}-${String(period.month).padStart(2, '0')}`.slice(0, 120),
            period.data_origin,
            req.user.id,
          ]
        );
        recordsRegistered += 1;
      }

      const moraAmount = await recalculateOwnerMoraAmount(client, owner.id, req.user.id);
      resultOwners.push({
        ownerId: owner.id,
        unitNumber: owner.unit_number,
        transactionId,
        periodsRegistered: recordsRegistered,
        totalAmount,
        moraAmount,
      });
    }

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, {
      preview: false,
      paymentDate: data.paymentDate,
      untilDate: data.untilDate,
      periodType: data.periodType,
      sourceReference: data.sourceReference,
      owners: resultOwners,
      totalOwners: resultOwners.length,
      totalPeriods: resultOwners.reduce((sum, owner) => sum + owner.periodsRegistered, 0),
      totalAmount: roundMoney(resultOwners.reduce((sum, owner) => sum + owner.totalAmount, 0)),
    }, 201, 'Períodos cerrados asignados como pagados correctamente');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/assign-owner-total-debt-periods
// Procesa únicamente períodos ya registrados y CLOSED hasta untilDate. La
// deuda se distribuye desde el período cerrado más reciente hacia atrás: esos
// períodos quedan OVERDUE/PARTIAL y los anteriores quedan PAID históricos.
router.post('/assign-owner-total-debt-periods', authorizeAnyPermission('condo_owners.import', 'condo_payments.register_payment'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();

  const data = ownerTotalDebtPeriodsPayloadSchema.parse(req.body);
  if (!isExactIsoDate(data.untilDate)) throw new AppError('Fecha de corte inválida.', 400);

  const [ownerRes, configRes] = await Promise.all([
    query(
      `SELECT id, unit_number, name, fixed_fee_override, fixed_fee_notes, mora_amount::float AS mora_amount
       FROM condo_owners
       WHERE unit_number = $1`,
      [data.unitNumber]
    ),
    query('SELECT operation_start_date FROM condo_config LIMIT 1'),
  ]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError(`Propietario no encontrado: ${data.unitNumber}`, 404);

  const operationStartDate = normalizeDateToIso(configRes.rows[0]?.operation_start_date)
    || configRes.rows[0]?.operation_start_date
    || null;

  const fixedFee = roundMoney(owner.fixed_fee_override);
  if (fixedFee <= 0) {
    throw new AppError(`El predio ${owner.unit_number} no tiene un fixed_fee_override mayor a cero.`, 400);
  }

  const periods = await getOwnerTotalDebtPeriods(query, {
    ownerId: owner.id,
    untilDate: data.untilDate,
    periodType: data.periodType,
  });
  const openPeriod = await getLatestOpenOwnerPeriod(query, {
    ownerId: owner.id,
    periodType: data.periodType,
  });
  const plan = buildOwnerTotalDebtPlan(periods, data.totalDebt, fixedFee);
  const openPeriodPlan = buildOwnerTotalDebtOpenPeriodPlan(openPeriod, fixedFee);
  const previewPeriods = [
    ...plan.rows.map(period => ({ ...period, includedInDebtAllocation: true })),
    ...(openPeriodPlan ? [openPeriodPlan] : []),
  ];
  const preview = {
    unitNumber: owner.unit_number,
    ownerId: owner.id,
    ownerName: owner.name,
    operationStartDate,
    untilDate: data.untilDate,
    periodType: data.periodType,
    closedPeriodsOnly: true,
    fixedFeeOverride: fixedFee,
    totalDebt: roundMoney(data.totalDebt),
    allocatedDebt: plan.allocatedDebt,
    unappliedDebt: plan.remainingDebt,
    currentMoraAmount: Number(owner.mora_amount || 0),
    periodsToCreate: plan.rows.filter(period => period.willCreate).length,
    periodsAlreadyExisting: plan.rows.filter(period => !period.willCreate).length,
    openPeriodPaymentToCreate: Boolean(openPeriodPlan?.willCreate),
    periodsInMora: plan.rows.filter(period => period.pendingAmount > 0.01).length,
    overduePeriods: plan.rows.filter(period => period.paymentStatus === 'OVERDUE').length,
    partialPeriods: plan.rows.filter(period => period.paymentStatus === 'PARTIAL').length,
    historicalPaidPeriods: plan.rows.filter(period => period.paymentStatus === 'PAID').length,
    historicalPaidAmount: plan.historicalPaidAmount,
    openPeriod: openPeriodPlan ? {
      periodId: openPeriodPlan.id,
      year: openPeriodPlan.year,
      month: openPeriodPlan.month,
      amount: openPeriodPlan.amount,
      paymentStatus: openPeriodPlan.paymentStatus,
      pendingAmount: openPeriodPlan.pendingAmount,
      paidAmount: openPeriodPlan.paidAmount,
      willCreate: openPeriodPlan.willCreate,
      periodStatus: openPeriodPlan.status,
      includedInDebtAllocation: false,
    } : null,
    periods: previewPeriods.map(period => ({
      periodId: period.id || null,
      year: period.year,
      month: period.month,
      amount: period.amount,
      paymentStatus: period.paymentStatus,
      pendingAmount: period.pendingAmount,
      paidAmount: period.paidAmount,
      willCreate: period.willCreate,
      periodStatus: period.status || null,
      isOpenPeriod: period.isOpenPeriod === true,
      includedInDebtAllocation: period.includedInDebtAllocation === true,
    })),
  };

  if (!data.confirm) {
    return success(res, {
      preview: true,
      inserted: false,
      requiresConfirmation: true,
      ...preview,
    }, 200, 'Vista previa generada; no se modificó nada. Reenvía el mismo JSON con confirm=true');
  }

  if (plan.remainingDebt > 0.01) {
    throw new AppError(
      `La deuda ${data.totalDebt.toFixed(2)} supera el total de alícuotas hasta ${data.untilDate}. Queda sin asignar: ${plan.remainingDebt.toFixed(2)}.`,
      400
    );
  }

  const client = await getClient();
  const resultPeriods = [];

  try {
    await client.query('BEGIN');

    const lockedOwnerRes = await client.query(
      'SELECT id, unit_number, fixed_fee_override, fixed_fee_notes FROM condo_owners WHERE id = $1 FOR UPDATE',
      [owner.id]
    );
    const lockedOwner = lockedOwnerRes.rows[0];
    if (!lockedOwner) throw new AppError(`Propietario no encontrado: ${data.unitNumber}`, 404);

    const lockedPeriods = await getOwnerTotalDebtPeriods(client, {
      ownerId: lockedOwner.id,
      untilDate: data.untilDate,
      periodType: data.periodType,
    });
    const lockedOpenPeriod = await getLatestOpenOwnerPeriod(client, {
      ownerId: lockedOwner.id,
      periodType: data.periodType,
    });
    const lockedFixedFee = roundMoney(lockedOwner.fixed_fee_override);
    if (lockedFixedFee <= 0) {
      throw new AppError(`El predio ${lockedOwner.unit_number} no tiene un fixed_fee_override mayor a cero.`, 400);
    }
    const lockedPlan = buildOwnerTotalDebtPlan(lockedPeriods, data.totalDebt, lockedFixedFee);
    const lockedOpenPeriodPlan = buildOwnerTotalDebtOpenPeriodPlan(lockedOpenPeriod, lockedFixedFee);
    if (lockedPlan.remainingDebt > 0.01) {
      throw new AppError(
        `La deuda ${data.totalDebt.toFixed(2)} supera el total de alícuotas hasta ${data.untilDate}.`,
        400
      );
    }

    const currentMonth = monthKeyFromIsoDate(new Date().toISOString().slice(0, 10));
    for (const period of lockedPlan.rows) {
      let periodId = period.id;
      let periodDataOrigin = period.dataOrigin || dataOriginForPeriod(period.month, period.year, operationStartDate);
      if (!periodId) {
        const periodStatus = period.periodKey < currentMonth ? 'CLOSED' : 'APPROVED';
        const periodNotes = [
          data.notes,
          'Período creado por regularización histórica de deuda total',
          `Origen ${data.sourceReference}`,
        ].filter(Boolean).join(' — ');
        const periodInsertRes = await client.query(
          `INSERT INTO condo_expense_periods
             (id, month, year, period_type, period_concept, billing_mode, default_fixed_fee,
              total_expenses, grand_total, status, data_origin, notes, generated_at, closed_at,
              created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,'FIXED_FEE',$6,0,0,$7::period_status,$8,$9,NOW(),
                   CASE WHEN $7::period_status = 'CLOSED'::period_status THEN NOW() ELSE NULL END,
                   $10,$10)
           ON CONFLICT (month, year, period_type, period_concept) DO NOTHING
           RETURNING id, data_origin`,
          [
            historicalStableId('owner-total-debt:period', lockedOwner.id, period.periodKey, data.periodType),
            period.month,
            period.year,
            data.periodType,
            period.periodConcept,
            lockedFixedFee,
            periodStatus,
            periodDataOrigin,
            periodNotes,
            req.user.id,
          ]
        );
        if (periodInsertRes.rows[0]) {
          periodId = periodInsertRes.rows[0].id;
          periodDataOrigin = periodInsertRes.rows[0].data_origin;
        } else {
          const existingPeriodRes = await client.query(
            `SELECT id, data_origin
             FROM condo_expense_periods
             WHERE month=$1 AND year=$2 AND period_type=$3 AND period_concept=$4`,
            [period.month, period.year, data.periodType, period.periodConcept]
          );
          periodId = existingPeriodRes.rows[0]?.id;
          periodDataOrigin = existingPeriodRes.rows[0]?.data_origin || periodDataOrigin;
        }
      }
      if (!periodId) throw new AppError(`No se pudo crear el período ${period.year}-${String(period.month).padStart(2, '0')}.`, 500);

      const feeNotes = lockedOwner.fixed_fee_notes || `fixed_fee_override de ${lockedOwner.unit_number}`;
      await client.query(
        `INSERT INTO condo_period_fixed_fees
           (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,'OWNER_OVERRIDE',$5,$6,$6)
         ON CONFLICT (period_id, owner_id) DO UPDATE SET
           amount=EXCLUDED.amount,
           source='OWNER_OVERRIDE',
           notes=EXCLUDED.notes,
           updated_by=EXCLUDED.updated_by`,
        [historicalStableId('owner-total-debt:fixed-fee', lockedOwner.id, periodId), periodId, lockedOwner.id, lockedFixedFee, feeNotes, req.user.id]
      );

      const paymentId = historicalStableId('owner-total-debt:payment', lockedOwner.id, periodId, data.sourceReference);
      const paymentNotes = [
        data.notes,
        period.paymentStatus === 'PAID' ? 'Pago histórico asumido' : 'Período registrado en mora histórica',
        `Regularización ${data.sourceReference}`,
      ].filter(Boolean).join(' — ');
      await client.query(
        `INSERT INTO aliquot_payments
           (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
            payment_date, status, notes, data_origin, is_historical, created_by, updated_by)
         VALUES ($1,$2,$3,$4,0,$5,$6,$7::payment_status,$8,$9,TRUE,$10,$10)
         ON CONFLICT (period_id, owner_id) DO UPDATE SET
           aliquot_amount=EXCLUDED.aliquot_amount,
           paid_amount=EXCLUDED.paid_amount,
           payment_date=EXCLUDED.payment_date,
           status=EXCLUDED.status,
           notes=EXCLUDED.notes,
           data_origin=EXCLUDED.data_origin,
           is_historical=TRUE,
           updated_by=EXCLUDED.updated_by
         `,
        [
          paymentId,
          periodId,
          lockedOwner.id,
          lockedFixedFee,
          period.paidAmount,
          period.paymentDate,
          period.paymentStatus,
          paymentNotes,
          periodDataOrigin,
          req.user.id,
        ]
      );

      resultPeriods.push({
        periodId,
        year: period.year,
        month: period.month,
        amount: lockedFixedFee,
        paymentStatus: period.paymentStatus,
        pendingAmount: period.pendingAmount,
        paidAmount: period.paidAmount,
        dataOrigin: periodDataOrigin,
      });
    }

    let openPeriodResult = null;
    if (lockedOpenPeriodPlan) {
      const openPeriodLockRes = await client.query(
        `SELECT id
         FROM condo_expense_periods
         WHERE id = $1 AND status <> 'CLOSED'
         FOR UPDATE`,
        [lockedOpenPeriodPlan.id]
      );
      if (openPeriodLockRes.rows[0]) {
        const openPeriodDataOrigin = lockedOpenPeriodPlan.dataOrigin
          || dataOriginForPeriod(lockedOpenPeriodPlan.month, lockedOpenPeriodPlan.year, operationStartDate);
        const feeNotes = lockedOwner.fixed_fee_notes || `fixed_fee_override de ${lockedOwner.unit_number}`;

        await client.query(
          `INSERT INTO condo_period_fixed_fees
             (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
           VALUES ($1,$2,$3,$4,'OWNER_OVERRIDE',$5,$6,$6)
           ON CONFLICT (period_id, owner_id) DO UPDATE SET
             amount=EXCLUDED.amount,
             source='OWNER_OVERRIDE',
             notes=EXCLUDED.notes,
             updated_by=EXCLUDED.updated_by`,
          [
            historicalStableId('owner-total-debt:fixed-fee', lockedOwner.id, lockedOpenPeriodPlan.id),
            lockedOpenPeriodPlan.id,
            lockedOwner.id,
            lockedFixedFee,
            feeNotes,
            req.user.id,
          ]
        );

        const openPaymentId = historicalStableId(
          'owner-total-debt:payment',
          lockedOwner.id,
          lockedOpenPeriodPlan.id,
          data.sourceReference
        );
        const openPaymentNotes = [
          data.notes,
          'Período abierto creado como pendiente; no incluido en la deuda histórica',
          `Regularización ${data.sourceReference}`,
        ].filter(Boolean).join(' — ');
        await client.query(
          `INSERT INTO aliquot_payments
             (id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
              payment_date, status, notes, data_origin, is_historical, created_by, updated_by)
           VALUES ($1,$2,$3,$4,0,$5,$6,$7::payment_status,$8,$9,FALSE,$10,$10)
           ON CONFLICT (period_id, owner_id) DO UPDATE SET
             aliquot_amount=EXCLUDED.aliquot_amount,
             mora_at_billing=0,
             paid_amount=EXCLUDED.paid_amount,
             payment_date=EXCLUDED.payment_date,
             status=EXCLUDED.status,
             notes=EXCLUDED.notes,
             data_origin=EXCLUDED.data_origin,
             is_historical=FALSE,
             updated_by=EXCLUDED.updated_by`,
          [
            openPaymentId,
            lockedOpenPeriodPlan.id,
            lockedOwner.id,
            lockedFixedFee,
            lockedOpenPeriodPlan.paidAmount,
            lockedOpenPeriodPlan.paymentDate,
            lockedOpenPeriodPlan.paymentStatus,
            openPaymentNotes,
            openPeriodDataOrigin,
            req.user.id,
          ]
        );

        openPeriodResult = {
          periodId: lockedOpenPeriodPlan.id,
          year: lockedOpenPeriodPlan.year,
          month: lockedOpenPeriodPlan.month,
          amount: lockedFixedFee,
          paymentStatus: lockedOpenPeriodPlan.paymentStatus,
          pendingAmount: lockedOpenPeriodPlan.pendingAmount,
          paidAmount: lockedOpenPeriodPlan.paidAmount,
          dataOrigin: openPeriodDataOrigin,
          isOpenPeriod: true,
          includedInDebtAllocation: false,
          paymentCreated: !lockedOpenPeriodPlan.paymentId,
        };
        resultPeriods.push(openPeriodResult);
      }
    }

    const moraAmount = await recalculateOwnerMoraAmount(client, lockedOwner.id, req.user.id);
    await client.query('COMMIT');
    invalidateCondoPeriodsCache();

    success(res, {
      preview: false,
      inserted: true,
      unitNumber: lockedOwner.unit_number,
      ownerId: lockedOwner.id,
      operationStartDate,
      untilDate: data.untilDate,
      periodType: data.periodType,
      closedPeriodsOnly: true,
      fixedFeeOverride: lockedFixedFee,
      totalDebt: roundMoney(data.totalDebt),
      allocatedDebt: lockedPlan.allocatedDebt,
      unappliedDebt: lockedPlan.remainingDebt,
      historicalPaidAmount: lockedPlan.historicalPaidAmount,
      periodsCreated: 0,
      paymentsCreated: resultPeriods.filter(period => period.paymentCreated === true).length,
      periodsRegistered: resultPeriods.length,
      openPeriod: openPeriodResult,
      periodsInMora: resultPeriods.filter(period => !period.isOpenPeriod && period.pendingAmount > 0.01).length,
      historicalPaidPeriods: resultPeriods.filter(period => !period.isOpenPeriod && period.paymentStatus === 'PAID').length,
      moraAmount,
      periods: resultPeriods,
    }, 201, 'Períodos cerrados regularizados y último período abierto creado como pendiente');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// Compatibilidad controlada: los adelantos históricos no participan en la UI
// ni en nuevos períodos. La creación queda clausurada para evitar que entren
// nuevos movimientos financieros por la ruta reemplazada.
router.get('/advance-payments', authorizePermission('condo_advance_payments.view'), async (_req, res) => {
  success(res, []);
});
router.post('/advance-payments', authorizePermission('condo_advance_payments.create'), async () => {
  throw new AppError('Los pagos adelantados fueron reemplazados por Configuración de descuentos.', 410);
});
router.get('/advance-payments/owner/:ownerId', authorizePermission('condo_advance_payments.view'), async () => {
  throw new AppError('Los adelantos históricos no están disponibles en la interfaz.', 410);
});
router.get('/advance-payments/:id', authorizePermission('condo_advance_payments.detail'), async () => {
  throw new AppError('Los adelantos históricos no están disponibles en la interfaz.', 410);
});

// GET /condominium/advance-payments/owner/:ownerId — ruta histórica.
router.get('/advance-payments/owner/:ownerId', authorizePermission('condo_advance_payments.view'), async (req, res) => {
  await ensureAdvancePaymentSchema();
  const ownerRes = await query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id=$1`, [req.params.ownerId]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  const [agreements, configRow, advances] = await Promise.all([
    query(`SELECT id, agreement_number AS "agreementNumber" FROM condo_payment_agreements WHERE owner_id=$1 AND status='ACTIVE' ORDER BY created_at DESC`, [owner.id]),
    query('SELECT billing_mode, default_fixed_fee FROM condo_config LIMIT 1'),
    query(`SELECT id, payment_date AS "paymentDate", periods_total AS "periodsTotal", periods_used AS "periodsUsed",
                  (periods_total-periods_used)::int AS "periodsPending", base_amount::float AS "baseAmount",
                  discount_total::float AS "discountTotal", final_amount::float AS "finalAmount", available_amount::float AS "availableAmount", status
             FROM condo_advance_payments WHERE owner_id=$1 ORDER BY payment_date DESC, created_at DESC`, [owner.id]),
  ]);
  const cfg = configRow.rows[0] || {};
  const fixedValue = Number(owner.fixedFeeOverride ?? cfg.default_fixed_fee ?? 0);
  success(res, {
    owner, hasMora: Number(owner.moraAmount || 0) > 0.01, hasActiveAgreement: agreements.rows.length > 0,
    activeAgreements: agreements.rows, billingMode: effectiveBillingMode(cfg), fixedFeeValue: fixedValue, advances: advances.rows,
  });
});

router.get('/advance-payments', authorizePermission('condo_advance_payments.view'), async (req, res) => {
  await ensureAdvancePaymentSchema();
  const filters = z.object({ ownerId: z.string().max(36).optional() }).parse(req.query);
  const rows = await query(
    `SELECT ap.id, ap.owner_id AS "ownerId", ap.payment_date AS "paymentDate", ap.periods_total AS "periodsTotal", ap.periods_used AS "periodsUsed",
            (ap.periods_total-ap.periods_used)::int AS "periodsPending", ap.base_amount::float AS "baseAmount", ap.discount_type AS "discountType",
            ap.discount_total::float AS "discountTotal", ap.final_amount::float AS "finalAmount", ap.available_amount::float AS "availableAmount", ap.status,
            o.name AS "ownerName", o.unit_number AS "apartmentNumber" FROM condo_advance_payments ap JOIN condo_owners o ON o.id=ap.owner_id
       ${filters.ownerId ? 'WHERE ap.owner_id=$1' : ''} ORDER BY ap.payment_date DESC, ap.created_at DESC`, filters.ownerId ? [filters.ownerId] : []
  );
  success(res, rows.rows);
});

router.get('/advance-payments/:id', authorizePermission('condo_advance_payments.detail'), async (req, res) => {
  const detail = await getAdvancePaymentDetail(req.params.id);
  if (!detail) throw new AppError('Pago adelantado no encontrado', 404);
  success(res, detail);
});

router.post('/advance-payments', authorizePermission('condo_advance_payments.create'), uploadSingle, async (req, res) => {
  await ensureAdvancePaymentSchema();
  if (req.file && !await hasPermission(req.user, 'condo_advance_payments.upload')) {
    throw new AppError('No tienes permisos para subir comprobantes de pagos adelantados', 403);
  }
  const data = advancePaymentPayloadSchema.parse(req.body);
  const client = await getClient();
  let uploadedProof = null;
  try {
    await client.query('BEGIN');
    const ownerRes = await client.query(
      `SELECT o.*, COALESCE(c.billing_mode,'EXPENSE_PERCENTAGE') AS billing_mode, COALESCE(c.default_fixed_fee,0) AS default_fixed_fee
         FROM condo_owners o LEFT JOIN condo_config c ON TRUE WHERE o.id=$1 FOR UPDATE OF o`, [data.ownerId]
    );
    const owner = ownerRes.rows[0];
    if (!owner) throw new AppError('Propietario no encontrado', 404);
    if (Number(owner.mora_amount || 0) > 0.01) throw new AppError('El propietario mantiene valores en mora y no puede registrar pagos adelantados.', 400);
    const agreement = await client.query(`SELECT id FROM condo_payment_agreements WHERE owner_id=$1 AND status='ACTIVE' LIMIT 1 FOR UPDATE`, [owner.id]);
    if (agreement.rows[0]) throw new AppError('El propietario posee un convenio de pago vigente y no puede registrar pagos adelantados.', 400);

    const fixedMode = effectiveBillingMode(owner) === 'FIXED_FEE';
    const unitFee = Number(owner.fixed_fee_override ?? owner.default_fixed_fee ?? 0);
    const baseAmount = fixedMode ? roundMoney(unitFee * data.periods) : roundMoney(Number(data.baseAmount || 0));
    if (baseAmount <= 0) throw new AppError(fixedMode ? 'La cuota fija del propietario debe ser mayor a cero.' : 'Para alícuota variable ingresa el monto base del adelanto.', 400);
    if (fixedMode && data.baseAmount !== undefined && Math.abs(Number(data.baseAmount) - baseAmount) > 0.01) {
      throw new AppError(`El monto base debe coincidir con la cuota fija ($${baseAmount.toFixed(2)}).`, 400);
    }
    if (data.discountType === 'NONE' && data.discountValue > 0) throw new AppError('No puede indicar descuento cuando selecciona Sin descuento.', 400);
    if (data.discountType === 'PERCENTAGE' && data.discountValue > 100) throw new AppError('El porcentaje de descuento debe estar entre 0 y 100.', 400);
    const discountTotal = data.discountType === 'PERCENTAGE'
      ? roundMoney(baseAmount * data.discountValue / 100)
      : data.discountType === 'FIXED' ? roundMoney(data.discountValue) : 0;
    if (discountTotal > baseAmount) throw new AppError('El descuento no puede superar el monto base.', 400);
    const finalAmount = roundMoney(baseAmount - discountTotal);
    if (Math.abs(Number(data.amountPaid) - finalAmount) > 0.01) {
      throw new AppError(`El monto a pagar debe coincidir con el total calculado ($${finalAmount.toFixed(2)}).`, 400);
    }
    if (req.file) uploadedProof = await uploadToCloudinary(req.file.buffer, paymentProofFolder('adelantados', data.paymentDate.slice(0, 7)), req.file.mimetype, paymentProofFilename(owner.unit_number, req.file.originalname));
    const id = newId();
    await client.query(
      `INSERT INTO condo_advance_payments (id,owner_id,payment_date,periods_total,base_amount,gross_amount,discount_type,discount_value,discount_total,final_amount,available_amount,proof_url,proof_public_id,source_reference,notes,registered_by,created_by,updated_by)
       VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$14,$14)`,
      [id, owner.id, data.paymentDate, data.periods, baseAmount, data.discountType, data.discountValue, discountTotal, finalAmount,
       uploadedProof?.url || null, uploadedProof?.publicId || null, data.sourceReference || null, data.notes || null, req.user.id]
    );
    await client.query('COMMIT');
    success(res, await getAdvancePaymentDetail(id), 201, 'Pago adelantado registrado');
  } catch (err) {
    await client.query('ROLLBACK');
    if (uploadedProof?.publicId) await deleteFromCloudinary(uploadedProof.publicId);
    throw err;
  } finally { client.release(); }
});

// GET /condominium/agreements. `computedStatus` is intentionally calculated
// here so a fee becomes expired immediately after its due date.
router.get('/agreements', authorizePermission('condo_agreements.view'), async (req, res) => {
  await ensureAgreementInitialPaymentSchema();
  const filters = z.object({ ownerId: z.string().max(36).optional(), status: z.enum(['ACTIVE', 'COMPLETED', 'CANCELLED']).optional() }).parse(req.query);
  const params = [];
  const clauses = [];
  if (filters.ownerId) { params.push(filters.ownerId); clauses.push(`a.owner_id = $${params.length}`); }
  if (filters.status) { params.push(filters.status); clauses.push(`a.status = $${params.length}`); }
  const { rows } = await query(
    `SELECT ${agreementSelectColumns()},
       COALESCE((SELECT SUM(i.amount) FROM condo_payment_agreement_installments i WHERE i.agreement_id = a.id), 0)::float AS "installmentsTotal",
       COALESCE((SELECT SUM(i.paid_amount) FROM condo_payment_agreement_installments i WHERE i.agreement_id = a.id), 0)::float AS "paidAmount",
       COALESCE((SELECT SUM(GREATEST(0, i.amount - i.paid_amount)) FROM condo_payment_agreement_installments i WHERE i.agreement_id = a.id), 0)::float AS "pendingAmount",
       (SELECT COUNT(*)::int FROM condo_payment_agreement_installments i WHERE i.agreement_id = a.id AND i.paid_amount < i.amount - .01 AND i.due_date < CURRENT_DATE) AS "overdueInstallments"
     FROM condo_payment_agreements a JOIN condo_owners o ON o.id = a.owner_id
     ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
     ORDER BY CASE WHEN a.status = 'ACTIVE' THEN 0 ELSE 1 END, a.created_at DESC`, params
  );
  success(res, rows);
});

// Saldo libre que puede utilizarse como abono inicial del convenio.
router.get('/agreements/owner-context/:ownerId', authorizePermission('condo_agreements.create'), async (req, res) => {
  await ensureAgreementInitialPaymentSchema();
  const owner = await query('SELECT id FROM condo_owners WHERE id=$1', [req.params.ownerId]);
  if (!owner.rows[0]) throw new AppError('Propietario no encontrado', 404);
  success(res, { availableBalance: await getOwnerBalanceAvailable({ query }, req.params.ownerId) });
});

// GET /condominium/agreements/eligible-periods/:ownerId
router.get('/agreements/eligible-periods/:ownerId', authorizePermission('condo_agreements.create'), async (req, res) => {
  const { rows } = await query(
    `SELECT ap.id AS "paymentId", cep.month, cep.year, cep.period_type AS "periodType", cep.period_concept AS "periodConcept",
       (ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0))::float AS "totalDue",
       ap.paid_amount::float AS "paidAmount",
       GREATEST(0, ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0) - ap.paid_amount)::float AS "pendingAmount"
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     LEFT JOIN condo_payment_agreement_periods gap ON gap.payment_id = ap.id
     WHERE ap.owner_id = $1 AND (ap.status = 'OVERDUE' OR (ap.status = 'PARTIAL' AND cep.status = 'CLOSED')) AND gap.id IS NULL
       AND GREATEST(0, ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0) - ap.paid_amount) > .01
     ORDER BY cep.year ASC, cep.month ASC`,
    [req.params.ownerId]
  );
  success(res, rows);
});

// Solo actualiza el nombre/código y, si se envía, el PDF notarizado.
async function updateAgreement(req, res) {
    await ensureAgreementInitialPaymentSchema();
    const data = agreementUpdateSchema.parse(req.body);
    const notarizedDocument = req.files?.notarizedDocument?.[0] || req.files?.file?.[0] || null;
    if (notarizedDocument) {
      const isPdf = notarizedDocument.mimetype === 'application/pdf' ||
        (notarizedDocument.mimetype === 'application/octet-stream' && /\.pdf$/i.test(notarizedDocument.originalname || ''));
      if (!isPdf) throw new AppError('El documento notarizado debe ser un archivo PDF', 400);
    }

    const client = await getClient();
    let uploadedDocument = null;
    let previousDocumentPublicId = null;
    let committed = false;
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT a.id, a.owner_id, a.agreement_number, a.notarized_document_public_id,
                o.unit_number
           FROM condo_payment_agreements a
           JOIN condo_owners o ON o.id = a.owner_id
          WHERE a.id = $1
          FOR UPDATE`,
        [req.params.id],
      );
      const agreement = current.rows[0];
      if (!agreement) throw new AppError('Convenio no encontrado', 404);

      const duplicate = await client.query(
        `SELECT id FROM condo_payment_agreements
          WHERE agreement_number = $1 AND id <> $2
          LIMIT 1`,
        [data.agreementNumber, agreement.id],
      );
      if (duplicate.rows[0]) throw new AppError('El nombre/código del convenio ya está registrado.', 409);

      previousDocumentPublicId = agreement.notarized_document_public_id || null;
      if (notarizedDocument) {
        const documentRegisteredAt = new Date();
        uploadedDocument = await uploadToCloudinary(
          notarizedDocument.buffer,
          agreementDocumentFolder(agreement.unit_number),
          notarizedDocument.mimetype,
          agreementDocumentFilename(agreement.unit_number, documentRegisteredAt),
          { publicId: agreementDocumentPublicId(agreement.unit_number, documentRegisteredAt) },
        );
      }

      const updated = await client.query(
        `UPDATE condo_payment_agreements
            SET agreement_number = $1,
                notarized_document_url = COALESCE($2::text, notarized_document_url),
                notarized_document_public_id = COALESCE($3::varchar(255), notarized_document_public_id),
                updated_by = $4,
                updated_at = NOW()
          WHERE id = $5
        RETURNING id, agreement_number AS "agreementNumber",
                  notarized_document_url AS "notarizedDocumentUrl",
                  notarized_document_public_id AS "notarizedDocumentPublicId"`,
        [data.agreementNumber, uploadedDocument?.url || null, uploadedDocument?.publicId || null, req.user.id, agreement.id],
      );

      await client.query('COMMIT');
      committed = true;

      if (uploadedDocument?.publicId && previousDocumentPublicId && uploadedDocument.publicId !== previousDocumentPublicId) {
        try { await deleteFromCloudinary(previousDocumentPublicId); } catch (_) { /* no bloquear la edición ya confirmada */ }
      }
      success(res, updated.rows[0], 200, 'Convenio actualizado');
    } catch (error) {
      try { await client.query('ROLLBACK'); } finally {
        if (!committed && uploadedDocument?.publicId) {
          try { await deleteFromCloudinary(uploadedDocument.publicId); } catch (_) { /* limpieza compensatoria */ }
        }
      }
      if (error?.code === '23505') throw new AppError('El nombre/código del convenio ya está registrado.', 409);
      throw error;
    } finally {
      client.release();
    }
}

// Se conserva PATCH para compatibilidad con clientes anteriores.
router.patch('/agreements/:id', authorizePermission('condo_agreements.create'), uploadAgreementDocuments, updateAgreement);

// GET /condominium/agreements/:id
router.get('/agreements/:id', authorizePermission('condo_agreements.view'), async (req, res) => {
  await ensureAgreementInitialPaymentSchema();
  const header = await query(
    `SELECT ${agreementSelectColumns()},
       COALESCE((SELECT SUM(i.amount) FROM condo_payment_agreement_installments i WHERE i.agreement_id = a.id), 0)::float AS "installmentsTotal",
       COALESCE((SELECT SUM(i.paid_amount) FROM condo_payment_agreement_installments i WHERE i.agreement_id = a.id), 0)::float AS "paidAmount",
       COALESCE((SELECT SUM(GREATEST(0, i.amount - i.paid_amount)) FROM condo_payment_agreement_installments i WHERE i.agreement_id = a.id), 0)::float AS "pendingAmount",
       (SELECT COUNT(*)::int FROM condo_payment_agreement_installments i
         WHERE i.agreement_id = a.id AND i.paid_amount < i.amount - .01 AND i.due_date < CURRENT_DATE) AS "overdueInstallments"
     FROM condo_payment_agreements a
     JOIN condo_owners o ON o.id = a.owner_id
     WHERE a.id = $1`,
    [req.params.id],
  );
  if (!header.rows[0]) throw new AppError('Convenio no encontrado', 404);
  const [periods, installments, initialBalanceApplications, balanceApplications, initialPaymentTransaction] = await Promise.all([
    query(`SELECT gap.id, gap.payment_id AS "paymentId", gap.amount::float AS amount, cep.month, cep.year,
                  cep.period_concept AS "periodConcept", MAKE_DATE(cep.year::int, cep.month::int, 1) AS "aliquotDate"
           FROM condo_payment_agreement_periods gap JOIN aliquot_payments ap ON ap.id = gap.payment_id
           JOIN condo_expense_periods cep ON cep.id = ap.period_id WHERE gap.agreement_id = $1 ORDER BY cep.year, cep.month`, [req.params.id]),
    query(`SELECT i.id, i.installment_no AS "installmentNo", i.due_date AS "dueDate", i.amount::float AS amount, i.paid_amount::float AS "paidAmount",
             CASE WHEN i.paid_amount >= i.amount - .01 THEN 'PAID' WHEN i.due_date < CURRENT_DATE THEN 'OVERDUE' WHEN i.paid_amount > 0 THEN 'PARTIAL' ELSE 'PENDING' END AS "computedStatus"
           FROM condo_payment_agreement_installments i WHERE i.agreement_id = $1 ORDER BY i.installment_no`, [req.params.id]),
    query(`SELECT ia.id, ia.balance_id AS "balanceId", ia.amount::float AS amount, ia.applied_at AS "appliedAt"
             FROM condo_payment_agreement_initial_balance_applications ia WHERE ia.agreement_id=$1 ORDER BY ia.applied_at,ia.id`, [req.params.id]),
    query(`SELECT ba.id,ba.installment_id AS "installmentId",ba.balance_id AS "balanceId",ba.amount::float AS amount,
                  ba.applied_at AS "appliedAt",i.installment_no AS "installmentNo",i.due_date AS "dueDate",
                  tx.id AS "sourceTransactionId",tx.payment_date AS "sourcePaymentDate"
             FROM condo_payment_agreement_balance_applications ba
             JOIN condo_payment_agreement_installments i ON i.id=ba.installment_id
             JOIN condo_owner_balances b ON b.id=ba.balance_id
             JOIN aliquot_payment_transactions tx ON tx.id=b.source_transaction_id
            WHERE ba.agreement_id=$1 ORDER BY ba.applied_at,ba.created_at`, [req.params.id]),
    query(`SELECT ipt.id,ipt.transaction_id AS "transactionId",ipt.amount::float AS amount,ipt.payment_date AS "paymentDate",
                  CASE WHEN tx.source_reference LIKE 'CONVENIO_EXCEL:%' THEN NULL ELSE tx.source_reference END AS "sourceReference",
                  tx.notes,tx.proof_url AS "proofUrl",tx.proof_public_id AS "proofPublicId",tx.created_at AS "createdAt",
                  COALESCE(allocations.items, '[]'::json) AS allocations
             FROM condo_payment_agreement_initial_payment_transactions ipt
             JOIN aliquot_payment_transactions tx ON tx.id=ipt.transaction_id
             LEFT JOIN LATERAL (
               SELECT JSON_AGG(JSON_BUILD_OBJECT(
                 'id', ipa.id, 'paymentId', ipa.payment_id, 'periodId', ipa.period_id,
                 'amount', ipa.amount::float, 'month', cep.month, 'year', cep.year,
                 'periodConcept', cep.period_concept, 'totalAmount', gap.amount::float
               ) ORDER BY cep.year, cep.month, ipa.created_at) AS items
                 FROM condo_payment_agreement_initial_payment_allocations ipa
                 JOIN condo_expense_periods cep ON cep.id=ipa.period_id
                 LEFT JOIN condo_payment_agreement_periods gap
                   ON gap.agreement_id=ipt.agreement_id AND gap.payment_id=ipa.payment_id
                WHERE ipa.initial_payment_transaction_id=ipt.id
             ) allocations ON TRUE
            WHERE ipt.agreement_id=$1`, [req.params.id]),
  ]);
  const initialPayment = initialPaymentTransaction.rows[0] || null;
  const initialAmountsByPaymentId = new Map();
  for (const allocation of initialPayment?.allocations || []) {
    initialAmountsByPaymentId.set(
      allocation.paymentId,
      roundMoney((initialAmountsByPaymentId.get(allocation.paymentId) || 0) + Number(allocation.amount || 0)),
    );
  }
  // Los períodos se liquidan legalmente al crear el convenio. Se reconstruye
  // aquí la distribución planificada: cada cuota tiene sus propios períodos
  // (o fracciones) asignados FIFO, descontando el abono inicial. Así el
  // detalle de una cuota nunca muestra pagos de otra cuota.
  const periodPlan = periods.rows.map(period => ({
    ...period,
    totalAmount: Number(period.amount || 0),
    remainingAmount: Math.max(0, Number(period.amount || 0) - (initialAmountsByPaymentId.get(period.paymentId) || 0)),
  }));
  const installmentsWithPeriodApplications = installments.rows.map(installment => {
    let pendingPlannedAmount = Number(installment.amount || 0);
    let pendingPaidAmount = Number(installment.paidAmount || 0);
    const periodApplications = [];
    for (const period of periodPlan) {
      if (pendingPlannedAmount <= 0.01) break;
      const pendingPeriod = roundMoney(period.remainingAmount);
      if (pendingPeriod <= 0.01) continue;
      const plannedAmount = roundMoney(Math.min(pendingPlannedAmount, pendingPeriod));
      const paidAmount = roundMoney(Math.min(pendingPaidAmount, plannedAmount));
      period.remainingAmount = roundMoney(period.remainingAmount - plannedAmount);
      pendingPlannedAmount = roundMoney(pendingPlannedAmount - plannedAmount);
      pendingPaidAmount = roundMoney(pendingPaidAmount - paidAmount);
      periodApplications.push({
        paymentId: period.paymentId,
        periodId: period.id,
        month: period.month,
        year: period.year,
        periodConcept: period.periodConcept,
        aliquotDate: period.aliquotDate,
        amount: plannedAmount,
        coveredAmount: paidAmount,
        totalAmount: period.totalAmount,
        status: paidAmount >= plannedAmount - 0.01 ? 'PAID' : paidAmount > 0.01 ? 'PARTIAL' : 'PENDING',
      });
    }
    return { ...installment, periodApplications };
  });
  success(res, { ...header.rows[0], periods: periods.rows, installments: installmentsWithPeriodApplications,
    initialBalanceApplications: initialBalanceApplications.rows, balanceApplications: balanceApplications.rows,
    initialPaymentTransaction: initialPayment });
});

// Reconstruye la distribución FIFO de una aplicación concreta de cuota de
// convenio sobre las alícuotas que originaron el convenio. La tabla de
// aplicaciones guarda el monto aplicado a la cuota, pero no guarda una fila
// por cada alícuota; por eso el detalle del pago debe derivarse aquí.
async function getAgreementPeriodApplicationsForTransaction(transactionId, agreementApplications) {
  const agreementIds = [...new Set((agreementApplications || [])
    .map(application => application.agreementId)
    .filter(Boolean))];
  if (!agreementIds.length) return new Map();

  const [periodsResult, initialAllocationsResult, applicationsResult] = await Promise.all([
    query(
      `SELECT gap.agreement_id AS "agreementId",
              gap.id,
              gap.payment_id AS "paymentId",
              gap.amount::float AS "totalAmount",
              cep.month,
              cep.year,
              cep.period_concept AS "periodConcept"
         FROM condo_payment_agreement_periods gap
         JOIN aliquot_payments ap ON ap.id = gap.payment_id
         JOIN condo_expense_periods cep ON cep.id = ap.period_id
        WHERE gap.agreement_id = ANY($1::varchar[])
        ORDER BY gap.agreement_id, cep.year, cep.month, gap.id`,
      [agreementIds],
    ),
    query(
      `SELECT ipt.agreement_id AS "agreementId",
              ipa.payment_id AS "paymentId",
              COALESCE(SUM(ipa.amount), 0)::float AS amount
         FROM condo_payment_agreement_initial_payment_allocations ipa
         JOIN condo_payment_agreement_initial_payment_transactions ipt
           ON ipt.id = ipa.initial_payment_transaction_id
        WHERE ipt.agreement_id = ANY($1::varchar[])
        GROUP BY ipt.agreement_id, ipa.payment_id`,
      [agreementIds],
    ),
    query(
      `SELECT aa.id,
              aa.transaction_id AS "transactionId",
              aa.installment_id AS "installmentId",
              aa.amount::float AS amount,
              aa.payment_date AS "paymentDate",
              i.agreement_id AS "agreementId",
              i.installment_no AS "installmentNo"
         FROM condo_payment_agreement_applications aa
         JOIN condo_payment_agreement_installments i ON i.id = aa.installment_id
        WHERE i.agreement_id = ANY($1::varchar[])
        ORDER BY i.agreement_id, i.installment_no, aa.created_at, aa.id`,
      [agreementIds],
    ),
  ]);

  const initialAmountsByAgreementAndPayment = new Map();
  for (const allocation of initialAllocationsResult.rows) {
    initialAmountsByAgreementAndPayment.set(
      `${allocation.agreementId}:${allocation.paymentId}`,
      Number(allocation.amount || 0),
    );
  }

  const periodsByAgreement = new Map();
  for (const period of periodsResult.rows) {
    const periods = periodsByAgreement.get(period.agreementId) || [];
    periods.push({
      ...period,
      totalAmount: roundMoney(Number(period.totalAmount || 0)),
      remainingAmount: roundMoney(Math.max(
        0,
        Number(period.totalAmount || 0) - Number(
          initialAmountsByAgreementAndPayment.get(`${period.agreementId}:${period.paymentId}`) || 0,
        ),
      )),
    });
    periodsByAgreement.set(period.agreementId, periods);
  }

  // Las aplicaciones se crean FIFO por cuota. Consumirlas en ese mismo orden
  // permite conocer exactamente qué parte de cada alícuota cubrió cada pago.
  const applicationsById = new Map();
  for (const application of applicationsResult.rows) {
    let remainingApplication = roundMoney(Number(application.amount || 0));
    const periodApplications = [];
    const periods = periodsByAgreement.get(application.agreementId) || [];

    for (const period of periods) {
      if (remainingApplication <= 0.01) break;
      if (period.remainingAmount <= 0.01) continue;

      const coveredAmount = roundMoney(Math.min(remainingApplication, period.remainingAmount));
      period.remainingAmount = roundMoney(period.remainingAmount - coveredAmount);
      remainingApplication = roundMoney(remainingApplication - coveredAmount);
      periodApplications.push({
        id: `${application.id}:${period.id}`,
        applicationId: application.id,
        periodId: period.id,
        paymentId: period.paymentId,
        month: period.month,
        year: period.year,
        periodConcept: period.periodConcept,
        amount: coveredAmount,
        totalAmount: period.totalAmount,
        status: period.remainingAmount <= 0.01 ? 'PAID' : 'PARTIAL',
      });
    }

    applicationsById.set(application.id, {
      transactionId: application.transactionId,
      periodApplications,
    });
  }

  const result = new Map();
  for (const application of agreementApplications || []) {
    const allocation = applicationsById.get(application.id);
    result.set(application.id, allocation?.periodApplications || []);
  }
  return result;
}

// POST /condominium/agreements/:id/apply-balance — aplica saldo a favor ya
// recibido a las cuotas del convenio. Es una aplicación financiera, no un
// nuevo registro de pago ni un comprobante adicional.
router.post('/agreements/:id/apply-balance', authorizePermission('condo_agreements.create'), async (req, res) => {
  await ensureAgreementInitialPaymentSchema();
  const data = z.object({ amount: z.coerce.number().positive() }).parse(req.body);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const agreementRes = await client.query(
      `SELECT id,owner_id,status FROM condo_payment_agreements WHERE id=$1 FOR UPDATE`,
      [req.params.id]
    );
    const agreement = agreementRes.rows[0];
    if (!agreement) throw new AppError('Convenio no encontrado', 404);
    if (agreement.status !== 'ACTIVE') throw new AppError('Solo se puede aplicar saldo a un convenio activo.', 400);
    const result = await applyOwnerBalanceToAgreement(client, {
      agreementId: agreement.id, ownerId: agreement.owner_id, amount: data.amount, userId: req.user.id,
    });
    await client.query('COMMIT');
    success(res, result, 201, 'Saldo a favor aplicado al convenio');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

// POST /condominium/agreements/import-excel
// Importa convenios desde el Excel de detalle y las cuotas estructuradas que
// fueron transcritas de sus tablas. Las imágenes no forman parte del request.
router.post('/agreements/import-excel', authorizeAnyPermission('condo_owners.import', 'condo_agreements.create'), (req, res, next) => {
  uploadExcel(req, res, (err) => {
    if (err) return next(err);
    validateParsedInput(req, res, next);
  });
}, async (req, res) => {
  if (!req.file) throw new AppError('El archivo Excel es obligatorio.', 400);
  await ensureCondoBrandingConfigSchema();
  await ensureAgreementInitialPaymentSchema();

  const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex').slice(0, 24);
  const rawPayload = agreementImportPayloadSchema.parse({
    ...req.body,
    sourceReference: req.body.sourceReference || `CONVENIO_EXCEL:${fileHash}`,
  });
  const sourceReference = rawPayload.sourceReference.startsWith('CONVENIO_EXCEL:')
    ? rawPayload.sourceReference.slice(15)
    : rawPayload.sourceReference;
  if (!sourceReference) throw new AppError('La referencia de importación no puede estar vacía.', 400);

  const plan = await buildAgreementImportPlan({
    fileBuffer: req.file.buffer,
    fileName: req.file.originalname,
    tables: rawPayload.tables,
    sourceReference,
    userId: req.user.id,
  });

  const previewOwners = plan.owners.map(owner => ({
    ownerId: owner.ownerId,
    unitNumber: owner.unitNumber,
    ownerName: owner.ownerName,
    fixedFee: owner.fixedFee,
    agreement: {
      ...owner.agreement,
      installments: owner.agreement.installments,
    },
    ownerMoraBefore: owner.ownerMoraBefore,
    ownerMoraAfter: roundMoney(owner.ownerMoraBefore + owner.moraToAdd),
    moraToAdd: owner.moraToAdd,
    periods: owner.periods.map(period => ({
      month: Number(period.monthKey.slice(5, 7)),
      year: Number(period.monthKey.slice(0, 4)),
      monthKey: period.monthKey,
      category: period.category,
      amount: period.amount,
      periodId: period.periodId,
      periodStatus: period.periodStatus,
      paymentStatus: period.paymentStatus,
      willCreate: !period.periodId,
      paymentAction: period.paymentAction,
      historical: period.monthKey < agreementImportMonthStart(plan.operationStartDate),
    })),
    initialPayment: owner.initialPayment ? {
      ...owner.initialPayment,
      paymentType: 'AGREEMENT_INITIAL',
      appliesTo: 'AGREEMENT_PERIODS_FIFO',
      allocations: previewImportedAgreementInitialPaymentAllocations(owner),
    } : null,
    realPayments: [
      ...(owner.initialPayment ? [{
        ...owner.initialPayment,
        paymentType: 'AGREEMENT_INITIAL',
        appliesTo: 'AGREEMENT_PERIODS_FIFO',
        allocations: previewImportedAgreementInitialPaymentAllocations(owner),
      }] : []),
      ...owner.payments.map((payment, index) => ({
        ...payment,
        paymentType: 'AGREEMENT_INSTALLMENT',
        installmentPaymentOrder: index + 1,
        appliesTo: 'INSTALLMENTS_FIFO',
      })),
    ],
    totals: owner.totals,
  }));
  const preview = {
    preview: true,
    inserted: false,
    requiresConfirmation: true,
    fileName: plan.fileName,
    sourceReference: plan.sourceReference,
    operationStartDate: plan.operationStartDate,
    currentPeriodsEndMonth: plan.currentPeriodsEndMonth,
    owners: previewOwners,
    totals: plan.totals,
  };

  if (!rawPayload.confirm) {
    return success(res, preview, 200, 'Vista previa generada; no se modificó nada. Reenvía el mismo multipart con confirm=true.');
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const resultOwners = await executeAgreementImportPlan(client, plan, req.user.id);
    await client.query('COMMIT');
    invalidateCondoConfigCache();
    invalidateCondoPeriodsCache();
    return success(res, {
      preview: false,
      inserted: true,
      requiresConfirmation: false,
      fileName: plan.fileName,
      sourceReference: plan.sourceReference,
      operationStartDate: plan.operationStartDate,
      currentPeriodsEndMonth: plan.currentPeriodsEndMonth,
      owners: resultOwners,
      totals: plan.totals,
    }, 201, 'Convenios, períodos y pagos importados correctamente.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

// El alta con abono se conserva en una sola transacción financiera. Los
// archivos se compensan en Cloudinary si la operación no llega a confirmarse.
async function createAgreement(req, res, { withInitialPayment = false } = {}) {
  await ensureAgreementInitialPaymentSchema();
  const notarizedDocument = req.files?.notarizedDocument?.[0] || req.files?.file?.[0] || null;
  const initialPaymentProof = req.files?.initialPaymentProof?.[0] || null;
  if (!notarizedDocument) throw new AppError('El documento notarizado en PDF es obligatorio', 400);
  const isPdf = notarizedDocument.mimetype === 'application/pdf' ||
    (notarizedDocument.mimetype === 'application/octet-stream' && /\.pdf$/i.test(notarizedDocument.originalname || ''));
  if (!isPdf) throw new AppError('El documento notarizado debe ser un archivo PDF', 400);
  const data = agreementCreateSchema.parse(req.body);
  const initialPayment = withInitialPayment
    ? agreementInitialPaymentSchema.parse({
      paymentDate: req.body.initialPaymentDate,
      sourceReference: req.body.initialPaymentReference,
      paymentNotes: req.body.initialPaymentNotes,
    })
    : null;
  if (withInitialPayment && Number(data.initialPaymentAmount || 0) <= 0) {
    throw new AppError('El abono inicial debe ser mayor a cero para usar este registro.', 400);
  }
  if (!withInitialPayment && Number(data.initialPaymentAmount || 0) > 0) {
    throw new AppError('Para registrar un abono inicial usa el endpoint de convenio con abono.', 400);
  }
  if (new Set(data.periodIds).size !== data.periodIds.length) throw new AppError('No repitas períodos en el convenio', 400);
  const client = await getClient();
  let uploadedDocument = null;
  let uploadedInitialProof = null;
  let committed = false;
  try {
    await client.query('BEGIN');
    const owner = await client.query('SELECT id, unit_number FROM condo_owners WHERE id = $1 FOR UPDATE', [data.ownerId]);
    if (!owner.rows[0]) throw new AppError('Propietario no encontrado', 404);
    const debts = await client.query(
      `SELECT ap.id, ap.owner_id, ap.period_id, ap.paid_amount, ap.aliquot_amount, cep.month, cep.year,
       (ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0))::float AS total_due
       FROM aliquot_payments ap LEFT JOIN condo_payment_agreement_periods gap ON gap.payment_id = ap.id
       JOIN condo_expense_periods cep ON cep.id = ap.period_id
       WHERE ap.id = ANY($1) AND ap.owner_id = $2 AND (ap.status = 'OVERDUE' OR (ap.status = 'PARTIAL' AND cep.status = 'CLOSED')) AND gap.id IS NULL
       ORDER BY cep.year ASC, cep.month ASC FOR UPDATE OF ap`,
      [data.periodIds, data.ownerId]
    );
    if (debts.rows.length !== data.periodIds.length) throw new AppError('Alguno de los períodos ya no está disponible para convenio', 409);
    const debtTotal = roundMoney(debts.rows.reduce((sum, debt) => sum + Math.max(0, Number(debt.total_due) - Number(debt.paid_amount)), 0));
    const initialPaymentAmount = roundMoney(data.initialPaymentAmount);
    if (initialPaymentAmount >= debtTotal - .01) throw new AppError('El abono inicial debe ser menor que la mora total; si cubre todo, registra el pago desde Historial de residentes.', 400);
    const agreementTotal = roundMoney(debtTotal - initialPaymentAmount);
    const installmentTotal = roundMoney(data.installments.reduce((sum, item) => sum + Number(item.amount), 0));
    if (Math.abs(agreementTotal - installmentTotal) > 0.01) {
      throw new AppError(`Las cuotas deben sumar exactamente el saldo financiado ($${agreementTotal.toFixed(2)})`, 400);
    }
    if (data.paymentPlanType === 'MONTHLY') {
      const values = data.installments.map(item => Number(item.amount));
      if (Math.max(...values) - Math.min(...values) > .011) throw new AppError('Las cuotas mensuales sólo pueden diferir en un centavo para cuadrar el total.', 400);
    }
    const agreementId = newId();
    const agreementNumber = data.agreementNumber;
    const documentRegisteredAt = new Date();
    uploadedDocument = await uploadToCloudinary(
      notarizedDocument.buffer,
      agreementDocumentFolder(owner.rows[0].unit_number),
      notarizedDocument.mimetype,
      agreementDocumentFilename(owner.rows[0].unit_number, documentRegisteredAt),
      { publicId: agreementDocumentPublicId(owner.rows[0].unit_number, documentRegisteredAt) }
    );
    if (withInitialPayment && initialPaymentProof) {
      uploadedInitialProof = await uploadToCloudinary(
        initialPaymentProof.buffer,
        paymentProofFolder('convenios', agreementNumber),
        initialPaymentProof.mimetype,
        paymentProofFilename(owner.rows[0].unit_number, initialPaymentProof.originalname)
      );
    }
    await client.query(`INSERT INTO condo_payment_agreements
      (id, owner_id, agreement_number, payment_plan_type, total_amount, original_amount, initial_payment_amount, notarized_at, notary_reference, notarized_document_url, notarized_document_public_id, notes, created_by, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`,
      [agreementId, data.ownerId, agreementNumber, data.paymentPlanType, agreementTotal, debtTotal, initialPaymentAmount, data.notarizedAt, data.notaryReference || null, uploadedDocument.url, uploadedDocument.publicId, data.notes || null, req.user.id]);
    let initialPaymentTransactionId = null;
    if (withInitialPayment) {
      const initialPaymentNotes = [
        initialPayment.paymentNotes || null,
        `Abono inicial del convenio ${agreementNumber}: $${initialPaymentAmount.toFixed(2)}`,
      ].filter(Boolean).join('\n');
      initialPaymentTransactionId = await createAliquotPaymentTransaction(client, {
        ownerId: data.ownerId,
        amount: initialPaymentAmount,
        paymentDate: initialPayment.paymentDate,
        proofUrl: uploadedInitialProof?.url || null,
        proofPublicId: uploadedInitialProof?.publicId || null,
        notes: initialPaymentNotes,
        sourceType: 'AGREEMENT_INITIAL',
        sourceReference: initialPayment.sourceReference || agreementNumber,
        registeredBy: req.user.id,
        billingData: req.body.billingData,
      });
      const initialPaymentLinkId = newId();
      await client.query(
        `INSERT INTO condo_payment_agreement_initial_payment_transactions
           (id,agreement_id,transaction_id,amount,payment_date,created_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [initialPaymentLinkId, agreementId, initialPaymentTransactionId, initialPaymentAmount, initialPayment.paymentDate, req.user.id]
      );
      // El abono no vuelve a modificar las alícuotas: el convenio las liquida
      // en el bloque siguiente. Esta distribución FIFO sólo conserva la
      // trazabilidad de qué mora financió el pago inicial.
      let pendingInitialPaymentAllocation = initialPaymentAmount;
      for (const debt of debts.rows) {
        if (pendingInitialPaymentAllocation <= 0.01) break;
        const debtPendingAmount = roundMoney(Math.max(0, Number(debt.total_due) - Number(debt.paid_amount)));
        const allocatedAmount = roundMoney(Math.min(pendingInitialPaymentAllocation, debtPendingAmount));
        if (allocatedAmount <= 0.01) continue;
        await client.query(
          `INSERT INTO condo_payment_agreement_initial_payment_allocations
             (id,initial_payment_transaction_id,payment_id,period_id,amount)
           VALUES ($1,$2,$3,$4,$5)`,
          [newId(), initialPaymentLinkId, debt.id, debt.period_id, allocatedAmount]
        );
        pendingInitialPaymentAllocation = roundMoney(pendingInitialPaymentAllocation - allocatedAmount);
      }
    }
    for (const debt of debts.rows) {
      const pending = Math.max(0, Number(debt.total_due) - Number(debt.paid_amount));
      await client.query(`INSERT INTO condo_payment_agreement_periods (id, agreement_id, payment_id, amount) VALUES ($1,$2,$3,$4)`, [newId(), agreementId, debt.id, pending]);
      await client.query(`UPDATE aliquot_payments SET paid_amount = $1, status = 'PAID', notes = concat_ws(E'\\n', notes, $2::text), updated_by = $3 WHERE id = $4`,
        [debt.total_due, `Liquidado legalmente mediante convenio ${agreementNumber}.`, req.user.id, debt.id]);
    }
    for (const [index, installment] of data.installments.entries()) {
      await client.query(`INSERT INTO condo_payment_agreement_installments
        (id, agreement_id, installment_no, due_date, amount, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$6)`,
        [newId(), agreementId, index + 1, installment.dueDate, installment.amount, req.user.id]);
    }
    // Conserva mora manual sin período fuente y retira únicamente la cartera que
    // ahora está representada por el convenio.
    await client.query('UPDATE condo_owners SET mora_amount = GREATEST(0, mora_amount - $1), updated_by = $2 WHERE id = $3', [debtTotal, req.user.id, data.ownerId]);
    await client.query('COMMIT');
    committed = true;
    success(res, { id: agreementId, agreementNumber, totalAmount: agreementTotal, originalAmount: debtTotal, initialPaymentAmount, initialPaymentTransactionId }, 201, 'Convenio notariado creado y cartera original liquidada');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } finally {
      if (!committed) {
        for (const publicId of [uploadedDocument?.publicId, uploadedInitialProof?.publicId].filter(Boolean)) {
          try { await deleteFromCloudinary(publicId); } catch (_) { /* limpieza de compensación */ }
        }
      }
    }
    if (error?.code === '23505') throw new AppError('El código del convenio ya está registrado.', 409);
    throw error;
  } finally { client.release(); }
}

router.post('/agreements', authorizePermission('condo_agreements.create'), uploadAgreementDocuments,
  async (req, res) => createAgreement(req, res));
router.post('/agreements/with-initial-payment', authorizePermission('condo_agreements.create'), uploadAgreementDocuments,
  async (req, res) => createAgreement(req, res, { withInitialPayment: true }));

// GET /condominium/owners
router.get('/owners', authorizePermission('condo_owners.view'), async (req, res) => {
  const filters = z.object({
    activeOnly: z.preprocess(
      value => String(value || '').toLowerCase() === 'true',
      z.boolean()
    ).optional().default(false),
    search: z.string().trim().max(120).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }).parse(req.query);
  const searchMode = !!filters.search;
  const conditions = [];
  const params = [];
  if (filters.activeOnly) conditions.push('is_active = TRUE');
  if (filters.search) {
    params.push(`%${filters.search}%`);
    conditions.push(`(
      name ILIKE $${params.length}
      OR document_number ILIKE $${params.length}
      OR email ILIKE $${params.length}
      OR phone ILIKE $${params.length}
      OR unit_number ILIKE $${params.length}
    )`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countParams = [...params];
  const pagination = searchMode
    ? `LIMIT $${params.push(filters.limit)} OFFSET $${params.push((filters.page - 1) * filters.limit)}`
    : '';
  const { rows } = await query(
    `SELECT ${OWNER_COLS} FROM condo_owners
     ${where}
     ORDER BY unit_number
     ${pagination}`,
    params
  );
  const totalParticipationPct = Math.round(
    rows.reduce((s, o) => s + (o.participationPct || 0), 0) * 100
  ) / 100;
  if (!searchMode) return success(res, { owners: rows, totalParticipationPct });

  const { rows: countRows } = await query(
    `SELECT COUNT(*)::int AS total FROM condo_owners ${where}`,
    countParams
  );
  const total = countRows[0]?.total || 0;
  success(res, {
    owners: rows,
    totalParticipationPct,
    total,
    page: filters.page,
    limit: filters.limit,
    totalPages: Math.max(1, Math.ceil(total / filters.limit)),
  });
});

// GET /condominium/owners/:id/billing-profile
// Devuelve el perfil fiscal guardado; si aún no existe, entrega una vista
// derivada de los datos actuales del propietario para precargar los formularios.
router.get('/owners/:id/billing-profile', authorizeAnyPermission(
  'condo_owners.view', 'condo_reports.view', 'condo_period_detail.view', 'condo_morosidad.view'
), async (req, res) => {
  await ensureBillingDataSchema();
  const result = await query(
    `SELECT o.id AS "ownerId", o.name AS "ownerName", o.document_number AS "ownerDocumentNumber",
            o.email AS "ownerEmail", o.phone AS "ownerPhone",
            p.id, p.profile_type AS "mode", p.identification_type AS "identificationType",
            p.identification_number AS "identificationNumber", p.legal_name AS "legalName",
            p.email, p.phone, p.address, p.created_at AS "createdAt", p.updated_at AS "updatedAt"
       FROM condo_owners o
       LEFT JOIN condo_billing_profiles p ON p.owner_id = o.id
      WHERE o.id = $1`,
    [req.params.id]
  );
  const row = result.rows[0];
  if (!row) throw new AppError('Propietario no encontrado', 404);
  const profile = row.id ? {
    id: row.id,
    ownerId: row.ownerId,
    mode: row.mode,
    identificationType: row.identificationType,
    identificationNumber: row.identificationNumber,
    legalName: row.legalName,
    email: row.email,
    phone: row.phone,
    address: row.address,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    persisted: true,
  } : {
    id: null,
    ownerId: row.ownerId,
    mode: 'OWNER',
    identificationType: inferBillingIdentificationType(row.ownerDocumentNumber),
    identificationNumber: row.ownerDocumentNumber || null,
    legalName: row.ownerName || null,
    email: row.ownerEmail || null,
    phone: row.ownerPhone || null,
    address: null,
    persisted: false,
  };
  success(res, profile);
});

// GET /condominium/owners/payment-history — reporte de pagos y moras
router.get('/owners/payment-history', authorizePermission('condo_reports.view'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  const filters = z.object({
    ownerId:  z.string().optional(),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.query);

  const params = [];
  const conditions = ["((cfg.operation_start_date IS NOT NULL AND tx.payment_date >= cfg.operation_start_date) OR (cfg.operation_start_date IS NULL AND tx.data_origin <> 'LEGACY'))"];
  if (filters.ownerId) {
    params.push(filters.ownerId);
    conditions.push(`movement.owner_id = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const legacyNoticeParam = params.length + 1;

  const { rows } = await query(
    `WITH movement AS (
       SELECT
         'ALIQUOT_CHARGE'::text AS movement_type,
         o.id                   AS owner_id,
         o.unit_number          AS apartment_number,
         o.name                 AS owner_name,
         MAKE_DATE(cep.year::int, cep.month::int, 1) AS movement_date,
         cep.month,
         cep.year,
         ap.id                  AS payment_id,
         NULL::text             AS record_id,
         ap.status::text        AS status,
         (ap.aliquot_amount + COALESCE((
           SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
         ), 0))::float          AS charged_amount,
         0::float               AS paid_amount,
         GREATEST(0, ap.aliquot_amount + COALESCE((
           SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
         ), 0) - ap.paid_amount)::float AS pending_amount,
         0::float               AS amount_for_period,
         0::float               AS amount_for_mora,
	         0::float               AS mora_payment_amount,
	         ap.notes               AS notes,
	         ap.proof_url           AS proof_url,
	         ap.data_origin         AS data_origin,
	         ap.is_historical       AS is_historical,
	         ap.created_at          AS created_at
       FROM aliquot_payments ap
       JOIN condo_expense_periods cep ON cep.id = ap.period_id
       JOIN condo_owners o ON o.id = ap.owner_id

       UNION ALL

       SELECT
         'PAYMENT'::text        AS movement_type,
         o.id                   AS owner_id,
         o.unit_number          AS apartment_number,
         o.name                 AS owner_name,
         pr.payment_date        AS movement_date,
         cep.month,
         cep.year,
         ap.id                  AS payment_id,
         pr.id                  AS record_id,
         ap.status::text        AS status,
         0::float               AS charged_amount,
         pr.amount::float       AS paid_amount,
         (
           o.mora_amount + CASE
             WHEN ap.status IN ('OVERDUE', 'PARTIAL') THEN 0
             ELSE GREATEST(0, ap.aliquot_amount + COALESCE((
               SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
             ), 0) - ap.paid_amount)
           END
         )::float               AS pending_amount,
	         pr.amount_for_period::float AS amount_for_period,
	         pr.amount_for_mora::float   AS amount_for_mora,
	         0::float               AS mora_payment_amount,
	         pr.notes               AS notes,
	         pr.proof_url           AS proof_url,
	         pr.data_origin         AS data_origin,
	         COALESCE(pr.is_historical, ap.is_historical, FALSE) AS is_historical,
	         pr.created_at          AS created_at
       FROM aliquot_payment_records pr
       JOIN aliquot_payments ap ON ap.id = pr.payment_id
       JOIN condo_expense_periods cep ON cep.id = pr.period_id
       JOIN condo_owners o ON o.id = pr.owner_id

       UNION ALL

       SELECT
         'DIRECT_MORA_PAYMENT'::text AS movement_type,
         o.id                   AS owner_id,
         o.unit_number          AS apartment_number,
         o.name                 AS owner_name,
         mr.payment_date        AS movement_date,
         debt_period.month,
         debt_period.year,
         mr.aliquot_payment_id  AS payment_id,
         mr.id                  AS record_id,
         NULL::text             AS status,
         0::float               AS charged_amount,
         mr.amount::float       AS paid_amount,
         o.mora_amount::float   AS pending_amount,
	         0::float               AS amount_for_period,
	         mr.amount::float       AS amount_for_mora,
	         mr.amount::float       AS mora_payment_amount,
	         mr.notes               AS notes,
	         mr.proof_url           AS proof_url,
	         mr.data_origin         AS data_origin,
	         FALSE                  AS is_historical,
	         mr.created_at          AS created_at
       FROM mora_payment_records mr
       JOIN condo_owners o ON o.id = mr.owner_id
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       WHERE mr.payment_type = 'DIRECT'

     )
     SELECT
       movement_type      AS "movementType",
       owner_id           AS "ownerId",
       apartment_number   AS "apartmentNumber",
       owner_name         AS "ownerName",
       movement_date      AS "movementDate",
       month,
       year,
       payment_id         AS "paymentId",
       record_id          AS "recordId",
       status,
       charged_amount     AS "chargedAmount",
       paid_amount        AS "paidAmount",
       pending_amount     AS "pendingAmount",
       amount_for_period  AS "amountForPeriod",
	       amount_for_mora    AS "amountForMora",
	       mora_payment_amount AS "moraPaymentAmount",
	       notes,
	       proof_url          AS "proofUrl",
	       data_origin        AS "dataOrigin",
	       data_origin = 'LEGACY' AS "isLegacy",
	       is_historical      AS "isHistorical",
	       CASE WHEN data_origin = 'LEGACY' THEN $${legacyNoticeParam} ELSE NULL END AS "legacyNotice",
	       created_at         AS "createdAt"
     FROM movement
     ${where}
     ORDER BY apartment_number, movement_date ASC,
       CASE
         WHEN movement_type = 'ALIQUOT_CHARGE' THEN 1
         WHEN movement_type IN ('PAYMENT','DIRECT_MORA_PAYMENT') AND amount_for_mora > 0 THEN 2
         WHEN movement_type IN ('PAYMENT','DIRECT_MORA_PAYMENT') THEN 3
         ELSE 4
       END,
       year ASC NULLS LAST,
       month ASC NULLS LAST,
       created_at ASC NULLS LAST,
       record_id NULLS FIRST`,
	    [...params, LEGACY_DATA_NOTICE]
	  );

  const dateOnly = (value) => {
    if (!value) return '';
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return String(value).slice(0, 10);
  };
  const ownerBalances = new Map();
  const rowsWithRunningBalance = rows.map((row, index) => {
    const previousBalance = ownerBalances.get(row.ownerId) || 0;
    const debit = row.movementType === 'ALIQUOT_CHARGE' ? Number(row.chargedAmount || 0) : 0;
    const credit = row.movementType === 'PAYMENT' || row.movementType === 'DIRECT_MORA_PAYMENT'
      ? Number(row.paidAmount || 0)
      : 0;
    const nextBalance = Math.max(0, Math.round((previousBalance + debit - credit) * 100) / 100);
    ownerBalances.set(row.ownerId, nextBalance);
    return { ...row, pendingAmount: nextBalance, statementOrder: index };
  });

  const filteredRows = rowsWithRunningBalance.filter((row) => {
    const rowDate = dateOnly(row.movementDate);
    return (!filters.dateFrom || rowDate >= filters.dateFrom) &&
      (!filters.dateTo || rowDate <= filters.dateTo);
  });

  const reportRows = [...filteredRows].sort((first, second) =>
    String(first.apartmentNumber).localeCompare(String(second.apartmentNumber), 'es', { numeric: true, sensitivity: 'base' }) ||
    dateOnly(second.movementDate).localeCompare(dateOnly(first.movementDate)) ||
    (Number(second.statementOrder || 0) - Number(first.statementOrder || 0)) ||
    (Number(second.year || 0) - Number(first.year || 0)) ||
    (Number(second.month || 0) - Number(first.month || 0))
  );

  const moraParams = filters.ownerId ? [filters.ownerId] : [];
  const moraRes = await query(
    `SELECT COALESCE(SUM(mora_amount), 0)::float AS total
     FROM condo_owners ${filters.ownerId ? 'WHERE id = $1' : ''}`,
    moraParams
  );
  const currentMora = parseFloat(moraRes.rows[0]?.total) || 0;

  const latestBalanceByOwner = new Map();
  for (const row of filteredRows) latestBalanceByOwner.set(row.ownerId, Number(row.pendingAmount || 0));

  const summary = reportRows.reduce((acc, row) => {
    acc.totalCharged += Number(row.chargedAmount || 0);
    acc.totalPaid += row.movementType === 'PAYMENT' || row.movementType === 'DIRECT_MORA_PAYMENT'
      ? Number(row.paidAmount || 0)
      : 0;
    acc.totalAppliedToMora += Number(row.amountForMora || 0);
    return acc;
  }, { totalCharged: 0, totalPaid: 0, totalPending: 0, totalAppliedToMora: 0, currentMora });
  summary.totalPending = [...latestBalanceByOwner.values()].reduce((sum, balance) => sum + balance, 0);

  success(res, { rows: reportRows, summary });
});

// GET /condominium/payment-transactions — listado ligero de pagos recibidos.
// El desglose de destinos se solicita únicamente al abrir el detalle.
router.get('/payment-transactions', authorizePermission('condo_reports.view'), async (req, res) => {
  await ensureResidentFinancialSchemas();
  const filters = z.object({
    ownerId: z.string().optional(),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.query);
  const params = [];
  const conditions = [];
  if (filters.ownerId) { params.push(filters.ownerId); conditions.push(`tx.owner_id = $${params.length}`); }
  if (filters.dateFrom) { params.push(filters.dateFrom); conditions.push(`tx.payment_date >= $${params.length}`); }
  if (filters.dateTo) { params.push(filters.dateTo); conditions.push(`tx.payment_date <= $${params.length}`); }
  // Los pagos históricos anteriores al inicio operativo son únicamente
  // históricos y no deben alimentar el listado de pagos registrados. Los
  // pagos reales importados desde convenios sí deben ser visibles.
  conditions.push(`(
    (cfg.operation_start_date IS NOT NULL AND tx.payment_date >= cfg.operation_start_date)
    OR tx.source_reference LIKE 'CONVENIO_EXCEL:%'
    OR (cfg.operation_start_date IS NULL AND tx.data_origin <> 'LEGACY')
  )`);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await query(
    `WITH cfg AS (SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date)
     SELECT tx.id, tx.owner_id AS "ownerId", o.name AS "ownerName", o.unit_number AS "apartmentNumber",
            tx.amount::float AS amount,
            COALESCE(period_alloc.amount_for_period, 0)::float AS "amountForPeriod",
            COALESCE(period_alloc.amount_for_mora, direct_mora.amount_for_mora, 0)::float AS "amountForMora",
            COALESCE(agreement_alloc.amount_for_agreement, 0)::float AS "amountForAgreement",
            COALESCE(initial_agreement.amount, 0)::float AS "amountForAgreementInitial",
            initial_agreement.agreement_number AS "initialAgreementNumber",
            COALESCE(balance_alloc.amount_for_balance, 0)::float AS "amountForBalance",
            GREATEST(0, tx.amount - COALESCE(period_alloc.amount_for_period, 0) - COALESCE(period_alloc.amount_for_mora, direct_mora.amount_for_mora, 0) - COALESCE(agreement_alloc.amount_for_agreement, 0) - COALESCE(initial_agreement.amount, 0) - COALESCE(balance_alloc.amount_for_balance, 0))::float AS "unappliedAmount",
            tx.payment_date AS "paymentDate", tx.payment_method AS "paymentMethod", tx.proof_url AS "proofUrl", tx.proof_public_id AS "proofPublicId", tx.notes,
            tx.source_type AS "sourceType", tx.source_reference AS "sourceReference", tx.owner_payment_request_id AS "ownerPaymentRequestId", tx.registered_by AS "registeredBy", u.email AS "registeredByEmail",
            tx.source_reference LIKE 'CONVENIO_EXCEL:%' AS "isHistoricalAgreement",
            tx.billing_profile_id AS "billingProfileId", tx.billing_profile_type AS "billingProfileType",
            tx.billing_identification_type AS "billingIdentificationType", tx.billing_identification_number AS "billingIdentificationNumber",
            tx.billing_name AS "billingName", tx.billing_email AS "billingEmail", tx.billing_phone AS "billingPhone", tx.billing_address AS "billingAddress",
            tx.is_historical AS "isHistorical",
            CASE WHEN cfg.operation_start_date IS NOT NULL AND tx.payment_date < cfg.operation_start_date THEN 'LEGACY' WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK' ELSE tx.data_origin END AS "dataOrigin",
            (cfg.operation_start_date IS NOT NULL AND tx.payment_date < cfg.operation_start_date) OR (cfg.operation_start_date IS NULL AND tx.data_origin = 'LEGACY') AS "isLegacy",
            (COALESCE(period_alloc.amount_for_mora, direct_mora.amount_for_mora, 0) > .01 OR COALESCE(agreement_alloc.amount_for_agreement, 0) > .01 OR COALESCE(initial_agreement.amount, 0) > .01 OR COALESCE(balance_alloc.amount_for_balance, 0) > .01) AS "hasDetails",
            COALESCE(balance_alloc.has_applications, FALSE) AS "hasBalanceApplications",
            tx.created_at AS "createdAt", tx.updated_at AS "updatedAt"
       FROM aliquot_payment_transactions tx
       JOIN condo_owners o ON o.id = tx.owner_id
       CROSS JOIN cfg
       LEFT JOIN users u ON u.id = tx.registered_by
       LEFT JOIN LATERAL (SELECT SUM(pr.amount_for_period) AS amount_for_period, SUM(pr.amount_for_mora) AS amount_for_mora FROM aliquot_payment_records pr WHERE pr.transaction_id = tx.id AND pr.source_type <> 'BALANCE') period_alloc ON TRUE
       LEFT JOIN LATERAL (SELECT SUM(mr.amount) AS amount_for_mora FROM mora_payment_records mr WHERE mr.transaction_id = tx.id AND NOT EXISTS (SELECT 1 FROM aliquot_payment_records pr WHERE pr.transaction_id = tx.id)) direct_mora ON TRUE
       LEFT JOIN LATERAL (SELECT SUM(aa.amount) AS amount_for_agreement FROM condo_payment_agreement_applications aa WHERE aa.transaction_id = tx.id) agreement_alloc ON TRUE
       LEFT JOIN LATERAL (
         SELECT ipt.amount::float AS amount,a.agreement_number
           FROM condo_payment_agreement_initial_payment_transactions ipt
           JOIN condo_payment_agreements a ON a.id=ipt.agreement_id
          WHERE ipt.transaction_id=tx.id
       ) initial_agreement ON TRUE
       LEFT JOIN LATERAL (SELECT SUM(b.original_amount) AS amount_for_balance, EXISTS(SELECT 1 FROM condo_owner_balance_applications ba WHERE ba.balance_id = b.id) AS has_applications FROM condo_owner_balances b WHERE b.source_transaction_id = tx.id GROUP BY b.id) balance_alloc ON TRUE
       ${where}
       ORDER BY tx.payment_date DESC, tx.created_at DESC`,
    params
  );
  const resultRows = rows.map(row => ({
    ...row,
    sourceReference: safePaymentSourceReference(row.sourceReference),
    legacyNotice: row.isLegacy ? LEGACY_DATA_NOTICE : null,
  }));
  const summary = resultRows.reduce((acc, row) => {
    acc.totalAmount += Number(row.amount || 0); acc.totalForPeriod += Number(row.amountForPeriod || 0);
    acc.totalForMora += Number(row.amountForMora || 0); acc.totalForAgreement += Number(row.amountForAgreement || 0) + Number(row.amountForAgreementInitial || 0);
    acc.totalForBalance += Number(row.amountForBalance || 0); acc.totalUnapplied += Number(row.unappliedAmount || 0);
    return acc;
  }, { totalAmount: 0, totalForPeriod: 0, totalForMora: 0, totalForAgreement: 0, totalForBalance: 0, totalUnapplied: 0 });
  success(res, { rows: resultRows, summary });
});

// GET /condominium/payment-transactions/:transactionId — desglose bajo demanda
// de una transacción, incluidas las alícuotas que consumieron su saldo a favor.
router.get('/payment-transactions/:transactionId', authorizePermission('condo_reports.view'), async (req, res) => {
  await ensureResidentFinancialSchemas();
  const filters = z.object({
    ownerId:  z.string().optional(),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.query);

  const params = [req.params.transactionId];
  const conditions = ['tx.id = $1'];
  conditions.push(`(
    (cfg.operation_start_date IS NOT NULL AND tx.payment_date >= cfg.operation_start_date)
    OR tx.source_reference LIKE 'CONVENIO_EXCEL:%'
    OR (cfg.operation_start_date IS NULL AND tx.data_origin <> 'LEGACY')
  )`);
  if (filters.ownerId) {
    params.push(filters.ownerId);
    conditions.push(`tx.owner_id = $${params.length}`);
  }
  if (filters.dateFrom) {
    params.push(filters.dateFrom);
    conditions.push(`tx.payment_date >= $${params.length}`);
  }
  if (filters.dateTo) {
    params.push(filters.dateTo);
    conditions.push(`tx.payment_date <= $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows } = await query(
    `WITH cfg AS (
       SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date
     )
     SELECT
       tx.id,
       tx.owner_id AS "ownerId",
       o.name AS "ownerName",
       o.unit_number AS "apartmentNumber",
       tx.amount::float AS amount,
       COALESCE(period_alloc.amount_for_period, 0)::float AS "amountForPeriod",
       COALESCE(period_alloc.amount_for_mora, direct_mora.amount_for_mora, 0)::float AS "amountForMora",
       COALESCE(agreement_alloc.amount_for_agreement, 0)::float AS "amountForAgreement",
       COALESCE(initial_agreement.amount, 0)::float AS "amountForAgreementInitial",
       initial_agreement.agreement_number AS "initialAgreementNumber",
       COALESCE(balance_alloc.amount_for_balance, 0)::float AS "amountForBalance",
       GREATEST(
         0,
         tx.amount
           - COALESCE(period_alloc.amount_for_period, 0)
           - COALESCE(period_alloc.amount_for_mora, direct_mora.amount_for_mora, 0)
           - COALESCE(agreement_alloc.amount_for_agreement, 0)
           - COALESCE(initial_agreement.amount, 0)
           - COALESCE(balance_alloc.amount_for_balance, 0)
       )::float AS "unappliedAmount",
       tx.payment_date AS "paymentDate",
       tx.payment_method AS "paymentMethod",
       tx.proof_url AS "proofUrl",
       tx.proof_public_id AS "proofPublicId",
       tx.notes,
       tx.source_type AS "sourceType",
       tx.source_reference AS "sourceReference",
       tx.source_reference LIKE 'CONVENIO_EXCEL:%' AS "isHistoricalAgreement",
       tx.billing_profile_id AS "billingProfileId",
       tx.billing_profile_type AS "billingProfileType",
       tx.billing_identification_type AS "billingIdentificationType",
       tx.billing_identification_number AS "billingIdentificationNumber",
       tx.billing_name AS "billingName",
       tx.billing_email AS "billingEmail",
       tx.billing_phone AS "billingPhone",
       tx.billing_address AS "billingAddress",
       tx_origin.data_origin AS "dataOrigin",
       tx_origin.data_origin = 'LEGACY' AS "isLegacy",
       tx.is_historical AS "isHistorical",
       tx.owner_payment_request_id AS "ownerPaymentRequestId",
       tx.registered_by AS "registeredBy",
       u.email AS "registeredByEmail",
       COALESCE(period_alloc.items, '[]'::json) AS "periodApplications",
       COALESCE(mora_alloc.items, '[]'::json) AS "moraApplications",
       COALESCE(agreement_alloc.items, '[]'::json) AS "agreementApplications",
       COALESCE(initial_agreement.items, '[]'::json) AS "initialAgreementApplications",
       COALESCE(balance_alloc.credits, '[]'::json) AS "balanceCredits",
       COALESCE(balance_alloc.applications, '[]'::json) AS "balanceApplications",
       COALESCE(balance_alloc.discount_configuration_reservations, '[]'::json) AS "balanceDiscountConfigurationReservations",
       tx.created_at AS "createdAt",
       tx.updated_at AS "updatedAt"
     FROM aliquot_payment_transactions tx
     JOIN condo_owners o ON o.id = tx.owner_id
     CROSS JOIN cfg
     CROSS JOIN LATERAL (
       SELECT CASE
         WHEN cfg.operation_start_date IS NOT NULL AND tx.payment_date < cfg.operation_start_date THEN 'LEGACY'
         WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
         ELSE tx.data_origin
       END AS data_origin
     ) tx_origin
     LEFT JOIN users u ON u.id = tx.registered_by
     LEFT JOIN LATERAL (
       SELECT
         SUM(pr.amount_for_period) AS amount_for_period,
         SUM(pr.amount_for_mora) AS amount_for_mora,
         JSON_AGG(JSON_BUILD_OBJECT(
           'id', pr.id,
           'paymentRecordId', pr.id,
           'paymentId', pr.payment_id,
           'amount', pr.amount::float,
           'amountForPeriod', pr.amount_for_period::float,
           'amountForMora', pr.amount_for_mora::float,
           'pendingAmount', GREATEST(0, applied_payment.aliquot_amount + COALESCE((
             SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = applied_payment.id
           ), 0) - applied_payment.paid_amount)::float,
           'paymentDate', pr.payment_date,
           'dataOrigin', CASE
             WHEN cfg.operation_start_date IS NOT NULL AND pr.payment_date < cfg.operation_start_date THEN 'LEGACY'
             WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
             ELSE pr.data_origin
           END,
           'isLegacy', CASE
             WHEN cfg.operation_start_date IS NOT NULL AND pr.payment_date < cfg.operation_start_date THEN TRUE
             WHEN cfg.operation_start_date IS NOT NULL THEN FALSE
             ELSE pr.data_origin = 'LEGACY'
           END,
           'isHistorical', COALESCE(pr.is_historical, applied_payment.is_historical, FALSE),
           'month', cep.month,
           'year', cep.year
       ) ORDER BY cep.year ASC, cep.month ASC, pr.created_at ASC) AS items
       FROM aliquot_payment_records pr
       JOIN aliquot_payments applied_payment ON applied_payment.id = pr.payment_id
       JOIN condo_expense_periods cep ON cep.id = pr.period_id
       WHERE pr.transaction_id = tx.id AND pr.source_type <> 'BALANCE'
     ) period_alloc ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         SUM(mr.amount) AS amount_for_mora,
         JSON_AGG(JSON_BUILD_OBJECT(
           'id', mr.id,
           'amount', mr.amount::float,
           'paymentDate', mr.payment_date,
           'paymentType', mr.payment_type,
           'dataOrigin', CASE
             WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date THEN 'LEGACY'
             WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
             ELSE mr.data_origin
           END,
           'isLegacy', CASE
             WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date THEN TRUE
             WHEN cfg.operation_start_date IS NOT NULL THEN FALSE
             ELSE mr.data_origin = 'LEGACY'
           END,
           'debtPaymentId', mr.debt_payment_id,
           'debtMonth', debt_period.month,
           'debtYear', debt_period.year,
           'debtTotalAmount', (debt_payment.aliquot_amount + COALESCE((
             SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
           ), 0))::float,
           'debtCurrentPending', GREATEST(0, debt_payment.aliquot_amount + COALESCE((
             SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
           ), 0) - debt_payment.paid_amount)::float
         ) ORDER BY debt_period.year ASC NULLS LAST, debt_period.month ASC NULLS LAST, mr.created_at ASC) AS items
       FROM mora_payment_records mr
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       WHERE mr.transaction_id = tx.id
     ) mora_alloc ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(mr.amount) AS amount_for_mora
       FROM mora_payment_records mr
       WHERE mr.transaction_id = tx.id
         AND NOT EXISTS (
           SELECT 1 FROM aliquot_payment_records pr WHERE pr.transaction_id = tx.id
         )
     ) direct_mora ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(aa.amount) AS amount_for_agreement,
              JSON_AGG(JSON_BUILD_OBJECT(
                'id', aa.id, 'installmentId', i.id, 'agreementId', a.id,
                'agreementNumber', a.agreement_number, 'installmentNo', i.installment_no,
                'dueDate', i.due_date, 'amount', aa.amount::float,
                'pendingAmount', GREATEST(0, i.amount - i.paid_amount)::float
              ) ORDER BY i.due_date, i.installment_no) AS items
       FROM condo_payment_agreement_applications aa
       JOIN condo_payment_agreement_installments i ON i.id = aa.installment_id
       JOIN condo_payment_agreements a ON a.id = i.agreement_id
       WHERE aa.transaction_id = tx.id
     ) agreement_alloc ON TRUE
     LEFT JOIN LATERAL (
       SELECT SUM(ipt.amount) AS amount,
              MAX(a.agreement_number) AS agreement_number,
              JSON_AGG(JSON_BUILD_OBJECT(
                'id',ipt.id,'agreementId',a.id,'agreementNumber',a.agreement_number,
                'amount',ipt.amount::float,'paymentDate',ipt.payment_date,
                'allocations',COALESCE(allocations.items, '[]'::json)
              )) AS items
         FROM condo_payment_agreement_initial_payment_transactions ipt
         JOIN condo_payment_agreements a ON a.id=ipt.agreement_id
         LEFT JOIN LATERAL (
           SELECT JSON_AGG(JSON_BUILD_OBJECT(
             'id',ipa.id,'paymentId',ipa.payment_id,'periodId',ipa.period_id,
             'amount',ipa.amount::float,'month',cep.month,'year',cep.year,
             'periodConcept',cep.period_concept,'totalAmount',gap.amount::float
           ) ORDER BY cep.year,cep.month,ipa.created_at) AS items
             FROM condo_payment_agreement_initial_payment_allocations ipa
             JOIN condo_expense_periods cep ON cep.id=ipa.period_id
             LEFT JOIN condo_payment_agreement_periods gap
               ON gap.agreement_id=ipt.agreement_id AND gap.payment_id=ipa.payment_id
            WHERE ipa.initial_payment_transaction_id=ipt.id
         ) allocations ON TRUE
        WHERE ipt.transaction_id=tx.id
     ) initial_agreement ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         SUM(b.original_amount) AS amount_for_balance,
         JSON_AGG(JSON_BUILD_OBJECT(
           'id', b.id,
           'originalAmount', b.original_amount::float,
           'availableAmount', b.available_amount::float,
           'status', b.status
         ) ORDER BY b.created_at, b.id) AS credits,
         COALESCE((
           SELECT JSON_AGG(JSON_BUILD_OBJECT(
             'id', ba.id,
             'balanceId', ba.balance_id,
             'paymentId', ba.payment_id,
             'periodId', ba.period_id,
             'paymentRecordId', ba.payment_record_id,
             'amount', ba.amount::float,
             'month', cep.month,
             'year', cep.year
           ) ORDER BY cep.year, cep.month, ba.created_at)
           FROM condo_owner_balance_applications ba
           JOIN condo_expense_periods cep ON cep.id = ba.period_id
           WHERE ba.balance_id = b.id
         ), '[]'::json) AS applications
         ,COALESCE((
           SELECT JSON_AGG(JSON_BUILD_OBJECT(
             'id', ra.id,
             'balanceId', r.balance_id,
             'configurationId', dc.id,
             'month', cep.month,
             'year', cep.year,
             'discountType', dc.discount_type,
             'originalAmount', d.original_amount::float,
             'discountAmount', d.discount_amount::float,
             'coveredAmount', ra.amount::float,
             'status', dc.status,
             'appliedAt', d.applied_at
           ) ORDER BY d.applied_at, cep.year, cep.month, ra.created_at)
           FROM condo_discount_configuration_reservation_applications ra
           JOIN condo_discount_configuration_details d ON d.id=ra.detail_id
           JOIN condo_expense_periods cep ON cep.id=d.period_id
           JOIN condo_discount_configuration_reservations r ON r.id=ra.reservation_id
           JOIN condo_discount_configurations dc ON dc.id=r.configuration_id
           WHERE r.balance_id=b.id
         ), '[]'::json) AS discount_configuration_reservations
       FROM condo_owner_balances b
       WHERE b.source_transaction_id = tx.id
       GROUP BY b.id, b.created_at
     ) balance_alloc ON TRUE
     ${where}
     ORDER BY tx.payment_date DESC, tx.created_at DESC`,
    params
  );

  const rowsWithOriginNotice = rows.map(row => ({
    ...row,
    sourceReference: safePaymentSourceReference(row.sourceReference),
    legacyNotice: row.isLegacy ? LEGACY_DATA_NOTICE : null,
  }));

  if (!rowsWithOriginNotice[0]) throw new AppError('Pago no encontrado', 404);
  const agreementPeriodApplications = await getAgreementPeriodApplicationsForTransaction(
    req.params.transactionId,
    rowsWithOriginNotice[0].agreementApplications,
  );
  rowsWithOriginNotice[0].agreementApplications = (rowsWithOriginNotice[0].agreementApplications || [])
    .map(application => ({
      ...application,
      periodApplications: agreementPeriodApplications.get(application.id) || [],
    }));

  const summary = rowsWithOriginNotice.reduce((acc, row) => {
    acc.totalAmount += Number(row.amount || 0);
    acc.totalForPeriod += Number(row.amountForPeriod || 0);
    acc.totalForMora += Number(row.amountForMora || 0);
    acc.totalForAgreement += Number(row.amountForAgreement || 0) + Number(row.amountForAgreementInitial || 0);
    acc.totalForBalance += Number(row.amountForBalance || 0);
    acc.totalUnapplied += Number(row.unappliedAmount || 0);
    return acc;
  }, { totalAmount: 0, totalForPeriod: 0, totalForMora: 0, totalForAgreement: 0, totalForBalance: 0, totalUnapplied: 0 });

  success(res, rowsWithOriginNotice[0]);
});

// GET /condominium/owners/:id/statement — ficha integral de residente
router.get('/owners/:id/statement', authorizePermission('condo_reports.view'), async (req, res) => {
  await ensureResidentFinancialSchemas();
  const filters = z.object({
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    movementType: z.enum(['ALL', 'CHARGE', 'PAYMENT', 'MORA']).default('ALL'),
    sortBy: z.enum(['date', 'amount', 'period', 'type']).default('date'),
    sortDir: z.enum(['asc', 'desc']).default('desc'),
  }).parse(req.query);

  const ownerRes = await query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [req.params.id]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);

  const debtStatus = await getOwnerDebtStatus(owner.id);
  const creditBalance = await getOwnerBalanceAvailable({ query }, owner.id);
  const historyRes = await query(
    `WITH cfg AS (
       SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date
     ),
     movement AS (
       SELECT 'CHARGE'::text AS movement_type,
              ap.id AS payment_id,
              NULL::text AS record_id,
              MAKE_DATE(cep.year::int, cep.month::int, 1) AS movement_date,
              cep.month, cep.year,
              CASE
                WHEN ap.paid_amount >= ap.aliquot_amount + COALESCE((
                  SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
                ), 0) - 0.01 THEN 'PAID'
                WHEN ap.paid_amount > 0.01 THEN 'PARTIAL'
                WHEN cep.status = 'CLOSED' THEN 'OVERDUE'
                ELSE 'PENDING'
              END AS status,
              (ap.aliquot_amount + COALESCE((
                SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
              ), 0))::float AS charged_amount,
              0::float AS paid_amount,
              ap.paid_amount::float AS period_paid_amount,
              0::float AS amount_for_period,
              0::float AS amount_for_mora,
              ap.paid_by_advance AS paid_by_advance,
              ap.paid_by_discount_configuration AS paid_by_discount_configuration,
              ap.discount_configuration_id AS discount_configuration_id,
              COALESCE(balance_usage.application_count, 0) > 0 AS paid_by_balance,
              COALESCE(balance_usage.items, '[]'::json) AS balance_applications,
              agreement.agreement_id IS NOT NULL AS paid_by_agreement,
              agreement.agreement_number,
              COALESCE(agreement.initial_payment_amount, 0)::float AS agreement_initial_payment_amount,
              COALESCE(apd.discount_amount, 0)::float AS advance_discount_amount,
              COALESCE(apd.covered_amount, 0)::float AS advance_covered_amount,
	              COALESCE(dcd.discount_amount, 0)::float AS discount_configuration_discount_amount,
	              COALESCE(dcd.covered_amount, 0)::float AS discount_configuration_covered_amount,
	              ap.notes AS notes,
	              ap.proof_url AS proof_url,
              CASE
                WHEN cfg.operation_start_date IS NOT NULL
                 AND MAKE_DATE(cep.year::int, cep.month::int, 1) < cfg.operation_start_date THEN 'LEGACY'
                WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
                ELSE ap.data_origin
              END AS data_origin,
	              ap.is_historical AS is_historical,
	              ap.created_at AS created_at
       FROM aliquot_payments ap
       JOIN condo_expense_periods cep ON cep.id = ap.period_id
       LEFT JOIN condo_advance_payment_details apd ON apd.payment_id = ap.id AND apd.status = 'COVERED'
       LEFT JOIN condo_discount_configuration_details dcd ON dcd.payment_id = ap.id AND dcd.status = 'COVERED'
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS application_count,
                JSON_AGG(JSON_BUILD_OBJECT(
           'balanceId', oba.balance_id,
           'sourceTransactionId', balance.source_transaction_id,
           'sourcePaymentDate', source_tx.payment_date,
           'amount', oba.amount::float
         ) ORDER BY source_tx.payment_date, oba.applied_at, oba.id) AS items
           FROM condo_owner_balance_applications oba
           JOIN condo_owner_balances balance ON balance.id = oba.balance_id
           JOIN aliquot_payment_transactions source_tx ON source_tx.id = balance.source_transaction_id
          WHERE oba.payment_id = ap.id
       ) balance_usage ON TRUE
       LEFT JOIN LATERAL (
         SELECT gap.agreement_id, a.agreement_number,
                COALESCE((
                  SELECT SUM(ipa.amount)
                    FROM condo_payment_agreement_initial_payment_allocations ipa
                    JOIN condo_payment_agreement_initial_payment_transactions ipt
                      ON ipt.id = ipa.initial_payment_transaction_id
                   WHERE ipa.payment_id = ap.id AND ipt.agreement_id = gap.agreement_id
                ), 0) AS initial_payment_amount
           FROM condo_payment_agreement_periods gap
           JOIN condo_payment_agreements a ON a.id = gap.agreement_id
          WHERE gap.payment_id = ap.id
          ORDER BY a.created_at DESC
          LIMIT 1
       ) agreement ON TRUE
       CROSS JOIN cfg
       WHERE ap.owner_id = $1

       UNION ALL

       SELECT 'PAYMENT'::text AS movement_type,
              pr.payment_id,
              pr.id AS record_id,
              pr.created_at AS movement_date,
              cep.month, cep.year,
              ap.status::text AS status,
              0::float AS charged_amount,
              pr.amount::float AS paid_amount,
              0::float AS period_paid_amount,
              pr.amount_for_period::float AS amount_for_period,
              pr.amount_for_mora::float AS amount_for_mora,
              FALSE AS paid_by_advance,
              FALSE AS paid_by_discount_configuration,
              NULL::text AS discount_configuration_id,
              FALSE AS paid_by_balance,
              '[]'::json AS balance_applications,
              FALSE AS paid_by_agreement,
              NULL::text AS agreement_number,
              0::float AS agreement_initial_payment_amount,
              0::float AS advance_discount_amount,
              0::float AS advance_covered_amount,
	              0::float AS discount_configuration_discount_amount,
	              0::float AS discount_configuration_covered_amount,
	              pr.notes AS notes,
	              pr.proof_url AS proof_url,
              CASE
                WHEN cfg.operation_start_date IS NOT NULL AND pr.payment_date < cfg.operation_start_date THEN 'LEGACY'
                WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
                ELSE pr.data_origin
              END AS data_origin,
	              COALESCE(pr.is_historical, ap.is_historical, FALSE) AS is_historical,
	              pr.created_at AS created_at
       FROM aliquot_payment_records pr
       JOIN aliquot_payments ap ON ap.id = pr.payment_id
       JOIN condo_expense_periods cep ON cep.id = pr.period_id
       CROSS JOIN cfg
       WHERE pr.owner_id = $1

       UNION ALL

       SELECT 'MORA'::text AS movement_type,
              mr.aliquot_payment_id AS payment_id,
              mr.id AS record_id,
              mr.created_at AS movement_date,
              debt_period.month, debt_period.year,
              NULL::text AS status,
              0::float AS charged_amount,
              mr.amount::float AS paid_amount,
              0::float AS period_paid_amount,
              0::float AS amount_for_period,
              mr.amount::float AS amount_for_mora,
              FALSE AS paid_by_advance,
              FALSE AS paid_by_discount_configuration,
              NULL::text AS discount_configuration_id,
              FALSE AS paid_by_balance,
              '[]'::json AS balance_applications,
              FALSE AS paid_by_agreement,
              NULL::text AS agreement_number,
              0::float AS agreement_initial_payment_amount,
              0::float AS advance_discount_amount,
              0::float AS advance_covered_amount,
	              0::float AS discount_configuration_discount_amount,
	              0::float AS discount_configuration_covered_amount,
	              mr.notes AS notes,
	              mr.proof_url AS proof_url,
              CASE
                WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date THEN 'LEGACY'
                WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
                ELSE mr.data_origin
              END AS data_origin,
	              FALSE AS is_historical,
	              mr.created_at AS created_at
       FROM mora_payment_records mr
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       CROSS JOIN cfg
       WHERE mr.owner_id = $1 AND mr.payment_type = 'DIRECT'
     )
     SELECT movement_type AS "movementType", payment_id AS "paymentId", record_id AS "recordId",
            movement_date AS "movementDate", month, year, status,
            charged_amount AS "chargedAmount", paid_amount AS "paidAmount",
	            period_paid_amount AS "periodPaidAmount",
	            amount_for_period AS "amountForPeriod", amount_for_mora AS "amountForMora",
	            paid_by_advance AS "paidByAdvance", paid_by_discount_configuration AS "paidByDiscountConfiguration", discount_configuration_id AS "discountConfigurationId", paid_by_balance AS "paidByBalance", balance_applications AS "balanceApplications",
	            paid_by_agreement AS "paidByAgreement", agreement_number AS "agreementNumber", agreement_initial_payment_amount AS "agreementInitialPaymentAmount", advance_discount_amount AS "advanceDiscountAmount",
	            advance_covered_amount AS "advanceCoveredAmount",discount_configuration_discount_amount AS "discountConfigurationDiscountAmount",
	            discount_configuration_covered_amount AS "discountConfigurationCoveredAmount",
	            notes, proof_url AS "proofUrl",
	            data_origin AS "dataOrigin",
	            data_origin = 'LEGACY' AS "isLegacy",
	            is_historical AS "isHistorical",
	            CASE WHEN data_origin = 'LEGACY' THEN $2 ELSE NULL END AS "legacyNotice",
	            created_at AS "createdAt"
	     FROM movement`,
	    [owner.id, LEGACY_DATA_NOTICE]
	  );

  const [agreementPeriodsRes, agreementInstallmentsRes, agreementInitialAllocationsRes] = await Promise.all([
    query(
      `SELECT gap.agreement_id AS "agreementId", gap.payment_id AS "paymentId", gap.amount::float AS amount,
              a.agreement_number AS "agreementNumber", cep.year, cep.month
         FROM condo_payment_agreement_periods gap
         JOIN condo_payment_agreements a ON a.id=gap.agreement_id
         JOIN aliquot_payments ap ON ap.id=gap.payment_id
         JOIN condo_expense_periods cep ON cep.id=ap.period_id
        WHERE a.owner_id=$1
        ORDER BY a.created_at, cep.year, cep.month, gap.id`,
      [owner.id],
    ),
    query(
      `SELECT i.agreement_id AS "agreementId", i.installment_no AS "installmentNo",
              i.amount::float AS amount, i.paid_amount::float AS "paidAmount"
         FROM condo_payment_agreement_installments i
         JOIN condo_payment_agreements a ON a.id=i.agreement_id
        WHERE a.owner_id=$1
        ORDER BY i.agreement_id, i.installment_no`,
      [owner.id],
    ),
    query(
      `SELECT ipt.agreement_id AS "agreementId", ipa.payment_id AS "paymentId",
              SUM(ipa.amount)::float AS amount
         FROM condo_payment_agreement_initial_payment_allocations ipa
         JOIN condo_payment_agreement_initial_payment_transactions ipt
           ON ipt.id=ipa.initial_payment_transaction_id
         JOIN condo_payment_agreements a ON a.id=ipt.agreement_id
        WHERE a.owner_id=$1
        GROUP BY ipt.agreement_id, ipa.payment_id`,
      [owner.id],
    ),
  ]);
  // Reconstruye la cobertura de los períodos por cuotas del convenio. El
  // vínculo es informativo: los períodos se liquidan legalmente al crear el
  // convenio, pero el reporte debe reflejar pagos completos o parciales.
  const agreementPlans = new Map();
  for (const period of agreementPeriodsRes.rows) {
    if (!agreementPlans.has(period.agreementId)) {
      agreementPlans.set(period.agreementId, {
        agreementNumber: period.agreementNumber,
        periods: [],
        installments: [],
        initialAmounts: new Map(),
      });
    }
    agreementPlans.get(period.agreementId).periods.push(period);
  }
  for (const allocation of agreementInitialAllocationsRes.rows) {
    const plan = agreementPlans.get(allocation.agreementId);
    if (!plan) continue;
    plan.initialAmounts.set(allocation.paymentId, Number(allocation.amount || 0));
  }
  for (const installment of agreementInstallmentsRes.rows) {
    const plan = agreementPlans.get(installment.agreementId);
    if (plan) plan.installments.push(installment);
  }
  const agreementCoverageByPaymentId = new Map();
  for (const plan of agreementPlans.values()) {
    const periodPlan = plan.periods.map(period => {
      const totalAmount = Number(period.amount || 0);
      const initialAmount = Math.min(totalAmount, Number(plan.initialAmounts.get(period.paymentId) || 0));
      agreementCoverageByPaymentId.set(period.paymentId, {
        agreementNumber: plan.agreementNumber,
        amount: initialAmount,
        totalAmount,
      });
      return { ...period, remainingAmount: Math.max(0, totalAmount - initialAmount) };
    });
    for (const installment of plan.installments) {
      let plannedAmount = Number(installment.amount || 0);
      let paidAmount = Number(installment.paidAmount || 0);
      for (const period of periodPlan) {
        if (plannedAmount <= 0.01) break;
        const plannedForPeriod = roundMoney(Math.min(plannedAmount, period.remainingAmount));
        if (plannedForPeriod <= 0.01) continue;
        const paidForPeriod = roundMoney(Math.min(paidAmount, plannedForPeriod));
        period.remainingAmount = roundMoney(period.remainingAmount - plannedForPeriod);
        plannedAmount = roundMoney(plannedAmount - plannedForPeriod);
        paidAmount = roundMoney(paidAmount - paidForPeriod);
        const coverage = agreementCoverageByPaymentId.get(period.paymentId);
        coverage.amount = roundMoney(coverage.amount + paidForPeriod);
      }
    }
  }

  const historyRows = historyRes.rows.map(row => {
    const coverage = row.movementType === 'CHARGE' ? agreementCoverageByPaymentId.get(row.paymentId) : null;
    return coverage ? {
      ...row,
      agreementNumber: coverage.agreementNumber,
      agreementPaymentAmount: coverage.amount,
    } : row;
  });
  const dateOnly = (value) => value ? String(value).slice(0, 10) : '';
  const typeMatches = (row) => filters.movementType === 'ALL' || row.movementType === filters.movementType;
  const dateMatches = (row) => {
    const rowDate = dateOnly(row.movementDate);
    return (!filters.dateFrom || rowDate >= filters.dateFrom) &&
      (!filters.dateTo || rowDate <= filters.dateTo);
  };
  const history = historyRows.filter(row => typeMatches(row) && dateMatches(row));
  const sortFactor = filters.sortDir === 'asc' ? 1 : -1;
  const sortValue = (row) => {
    if (filters.sortBy === 'amount') return Number(row.paidAmount || row.chargedAmount || 0);
    if (filters.sortBy === 'period') return Number(row.year || 0) * 100 + Number(row.month || 0);
    if (filters.sortBy === 'type') return String(row.movementType || '');
    return dateOnly(row.movementDate);
  };
  history.sort((first, second) => {
    const a = sortValue(first);
    const b = sortValue(second);
    if (typeof a === 'number' && typeof b === 'number') return (a - b) * sortFactor;
    return String(a).localeCompare(String(b), 'es', { numeric: true, sensitivity: 'base' }) * sortFactor;
  });

  const paymentRecordsRes = await query(
    `WITH cfg AS (
       SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date
     )
     SELECT pr.id, pr.transaction_id AS "paymentTransactionId",
            pr.payment_id AS "paymentId", pr.owner_id AS "ownerId", pr.period_id AS "periodId",
            pr.amount::float AS amount, pr.amount_for_period::float AS "amountForPeriod",
            pr.amount_for_mora::float AS "amountForMora", pr.payment_date AS "paymentDate",
            COALESCE((SELECT SUM(b.original_amount) FROM condo_owner_balances b WHERE b.source_transaction_id = pr.transaction_id), 0)::float AS "amountForBalance",
	            pr.proof_url AS "proofUrl", pr.proof_public_id AS "proofPublicId",
	            pr.notes, pr.source_type AS "sourceType", pr.source_reference AS "sourceReference",
            pr_origin.data_origin AS "dataOrigin",
            pr_origin.data_origin = 'LEGACY' AS "isLegacy",
            CASE WHEN pr_origin.data_origin = 'LEGACY' THEN $2 ELSE NULL END AS "legacyNotice",
	            pr.created_at AS "createdAt", cep.month, cep.year,
            COALESCE((
              SELECT JSON_AGG(JSON_BUILD_OBJECT(
                'id', mr.id,
                'amount', mr.amount::float,
                'paymentDate', mr.payment_date,
                'debtPaymentId', mr.debt_payment_id,
                'dataOrigin', CASE
                  WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date THEN 'LEGACY'
                  WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
                  ELSE mr.data_origin
                END,
                'isLegacy', CASE
                  WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date THEN TRUE
                  WHEN cfg.operation_start_date IS NOT NULL THEN FALSE
                  ELSE mr.data_origin = 'LEGACY'
                END,
                'legacyNotice', CASE
                  WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date THEN $2
                  WHEN cfg.operation_start_date IS NOT NULL THEN NULL
                  WHEN mr.data_origin = 'LEGACY' THEN $2
                  ELSE NULL
                END,
                'debtMonth', debt_period.month,
                'debtYear', debt_period.year,
                'debtTotalAmount', (debt_payment.aliquot_amount + COALESCE((
                  SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
                ), 0))::float,
                'debtCurrentPending', GREATEST(0, debt_payment.aliquot_amount + COALESCE((
                  SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
                ), 0) - debt_payment.paid_amount)::float
              ) ORDER BY debt_period.year ASC NULLS LAST, debt_period.month ASC NULLS LAST, mr.created_at ASC)
              FROM mora_payment_records mr
              LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
              LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
              WHERE mr.aliquot_payment_record_id = pr.id
            ), '[]'::json) AS "appliedMoraPeriods"
     FROM aliquot_payment_records pr
     JOIN condo_expense_periods cep ON cep.id = pr.period_id
     CROSS JOIN cfg
     CROSS JOIN LATERAL (
       SELECT CASE
         WHEN cfg.operation_start_date IS NOT NULL AND pr.payment_date < cfg.operation_start_date THEN 'LEGACY'
         WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
         ELSE pr.data_origin
       END AS data_origin
     ) pr_origin
     WHERE pr.owner_id = $1
     ORDER BY pr.payment_date DESC, pr.created_at DESC`,
	    [owner.id, LEGACY_DATA_NOTICE]
	  );

  const paymentRecords = paymentRecordsRes.rows
    .filter(row => dateMatches({ movementDate: row.paymentDate }))
    .filter(row =>
      filters.movementType === 'ALL' ||
      filters.movementType === 'PAYMENT' ||
      (filters.movementType === 'MORA' && Number(row.amountForMora || 0) > 0)
    )
    .map(row => ({
      ...row,
      sourceLabel: paymentSourceLabel(row.sourceType),
      moraDetailAvailable: Number(row.amountForMora || 0) <= 0 || (row.appliedMoraPeriods || []).length > 0,
    }));

  const summary = history.reduce((acc, row) => {
    acc.totalCharged += Number(row.chargedAmount || 0);
    acc.totalPaid += row.movementType === 'PAYMENT' || row.movementType === 'MORA' ? Number(row.paidAmount || 0) : 0;
    acc.totalAppliedToPeriod += Number(row.amountForPeriod || 0);
    acc.totalAppliedToMora += Number(row.amountForMora || 0);
    return acc;
  }, {
    totalCharged: 0,
    totalPaid: 0,
    totalAppliedToPeriod: 0,
    totalAppliedToMora: 0,
    pendingAmount: debtStatus.totalPending,
    currentMora: debtStatus.moraAmount,
    periodPending: debtStatus.periodPending,
    overduePeriodPending: debtStatus.overduePeriodPending,
    unassignedMoraAmount: debtStatus.unassignedMoraAmount,
    creditBalance,
  });

  success(res, {
    owner,
    summary,
    debtPeriods: debtStatus.debtPeriods,
    isDebtFree: debtStatus.isDebtFree,
    canIssueNoDebtCertificate: debtStatus.isDebtFree,
    history,
    paymentRecords,
  });
});

// GET /condominium/owners/:id/no-debt-certificate.pdf
router.get('/owners/:id/no-debt-certificate.pdf', authorizePermission('condo_reports.download_pdf'), async (req, res) => {
  const ownerRes = await query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [req.params.id]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  const debtStatus = await getOwnerDebtStatus(owner.id);
  if (!debtStatus.isDebtFree) {
    throw new AppError(`No se puede emitir certificado: saldo pendiente $${debtStatus.totalPending.toFixed(2)}`, 400);
  }
  await ensureCondoBrandingConfigSchema();
  const cfg = (await query('SELECT name, module_label, unit_label, legal_name, logo_url FROM condo_config LIMIT 1')).rows[0] || {};
  const pdfBuffer = await generateNoDebtCertificatePdf({
    condoName: cfg.name,
    moduleLabel: cfg.module_label || 'Condominio',
    legalName: cfg.legal_name || '',
    logoUrl: cfg.logo_url || '',
    unitLabel: owner.unitLabelOverride || cfg.unit_label || 'Unidad',
    owner,
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="certificado-no-adeudar-${slugText(owner.apartmentNumber || owner.fullName, 'propietario')}.pdf"`,
  });
  res.send(pdfBuffer);
});

// POST /condominium/owners/:id/register-payment
// Registra un pago general del propietario con la misma prioridad operativa:
// convenio exigible, mora nueva y finalmente la alícuota pendiente más reciente.
router.post('/owners/:id/register-payment', authorizeAnyPermission('condo_period_detail.register_payment', 'condo_payments.register_payment', 'condo_morosidad.register_payment'), uploadSingle, async (req, res) => {
  if (req.file) {
    const canUpload = await hasPermission(req.user, 'condo_period_detail.upload') ||
      await hasPermission(req.user, 'condo_payments.upload');
    if (!canUpload) throw new AppError('No tienes permisos para subir comprobantes', 403);
  }

  const data = z.object({
    amount: z.preprocess(value => Number(value), z.number().positive()),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de pago inválida'),
    sourceReference: z.string().trim().max(120).optional(),
    notes: z.string().max(500).optional(),
  }).parse(req.body);

  const ownerRes = await query('SELECT id, COALESCE(mora_amount, 0)::float AS mora_amount FROM condo_owners WHERE id = $1', [req.params.id]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);

  const currentPaymentRes = await query(
    `SELECT ap.*, cep.status AS period_status, cep.month, cep.year,
            (ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0))::float AS total_due
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1
       AND ap.status IN ('PENDING', 'PARTIAL')
       AND cep.status <> 'CLOSED'
     ORDER BY cep.year DESC, cep.month DESC
     LIMIT 1`,
    [owner.id]
  );
  const currentPayment = currentPaymentRes.rows[0] || null;
  const agreementAvailable = await getPayableAgreementBalance({ query }, owner.id);
  const moraAvailable = Number(owner.mora_amount || 0);
  const currentPeriodPending = currentPayment
    ? Math.max(0, Number(currentPayment.total_due || 0) - Number(currentPayment.paid_amount || 0))
    : 0;
  const amountForAgreement = Math.min(data.amount, agreementAvailable);
  const afterAgreement = Math.max(0, data.amount - amountForAgreement);
  const amountForMora = Math.min(afterAgreement, moraAvailable);
  const amountForPeriod = Math.min(Math.max(0, afterAgreement - amountForMora), currentPeriodPending);
  const amountForBalance = roundMoney(Math.max(0, data.amount - amountForAgreement - amountForMora - amountForPeriod));

  let uploadedProof = null;
  if (req.file) {
    uploadedProof = await uploadToCloudinary(
      req.file.buffer,
      `habbita/condominio/comprobantes/${data.paymentDate.slice(0, 7)}`,
      req.file.mimetype,
      req.file.originalname
    );
  }

  const paymentNotes = [
    data.notes || null,
    amountForAgreement > 0 ? `Pago aplicado a cuotas de convenio: $${amountForAgreement.toFixed(2)}` : null,
    amountForMora > 0 ? `Pago aplicado a mora de períodos nuevos: $${amountForMora.toFixed(2)}` : null,
    amountForPeriod > 0 ? `Pago aplicado a alícuota actual: $${amountForPeriod.toFixed(2)}` : null,
    amountForBalance > 0 ? `Saldo a favor acreditado: $${amountForBalance.toFixed(2)}` : null,
  ].filter(Boolean).join('\n') || null;

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const paymentTransactionId = await createAliquotPaymentTransaction(client, {
      ownerId: owner.id,
      amount: data.amount,
      paymentDate: data.paymentDate,
      proofUrl: uploadedProof?.url || null,
      proofPublicId: uploadedProof?.publicId || null,
      notes: paymentNotes,
      sourceType: 'MANUAL',
      sourceReference: data.sourceReference || null,
      registeredBy: req.user.id,
      billingData: req.body.billingData,
    });
    const agreementApplications = await applyAgreementPayment(client, {
      ownerId: owner.id, amount: amountForAgreement, paymentDate: data.paymentDate,
      transactionId: paymentTransactionId, registeredBy: req.user.id,
    });

    let paymentRecordId = null;
    if (amountForPeriod > 0.01 && currentPayment) {
      const newPaid = Number(currentPayment.paid_amount || 0) + amountForPeriod;
      const status = newPaid >= Number(currentPayment.total_due || 0) - 0.01 ? 'PAID' : 'PARTIAL';
      await client.query(
        `UPDATE aliquot_payments SET
           paid_amount = $1,
           payment_date = $2,
           status = $3,
           notes = $4,
           proof_url = COALESCE($5, proof_url),
           proof_public_id = COALESCE($6, proof_public_id),
           proof_uploaded_at = CASE WHEN $5::text IS NOT NULL THEN NOW() ELSE proof_uploaded_at END,
           registered_by = $7,
           updated_by = $7
         WHERE id = $8`,
        [newPaid, data.paymentDate, status, paymentNotes,
         uploadedProof?.url || null, uploadedProof?.publicId || null, req.user.id, currentPayment.id]
      );
      paymentRecordId = await createAliquotPaymentRecord(client, {
        paymentId: currentPayment.id,
        ownerId: owner.id,
        periodId: currentPayment.period_id,
        amount: data.amount,
        amountForPeriod,
        amountForMora,
        paymentDate: data.paymentDate,
        proofUrl: uploadedProof?.url || null,
        proofPublicId: uploadedProof?.publicId || null,
        notes: paymentNotes,
        sourceType: 'MANUAL',
        sourceReference: data.sourceReference || null,
        transactionId: paymentTransactionId,
        registeredBy: req.user.id,
      });
    }

    let moraPaymentRecordIds = [];
    if (amountForMora > 0.01) {
      moraPaymentRecordIds = await applyMoraPayment(client, {
        ownerId: owner.id, amount: amountForMora, paymentDate: data.paymentDate,
        paymentType: paymentRecordId ? 'ALIQUOT_EXCESS' : 'DIRECT',
        sourceAliquotPaymentId: paymentRecordId ? currentPayment?.id || null : null,
        aliquotPaymentRecordId: paymentRecordId,
        transactionId: paymentTransactionId,
        proofUrl: uploadedProof?.url || null, proofPublicId: uploadedProof?.publicId || null,
        notes: 'Pago general aplicado prioritariamente a mora.', registeredBy: req.user.id,
      });
    }
    const balance = await createOwnerBalance(client, {
      ownerId: owner.id, sourceTransactionId: paymentTransactionId,
      amount: amountForBalance, userId: req.user.id,
    });

    await client.query('COMMIT');
    success(res, {
      paymentTransactionId, paymentRecordId, moraPaymentRecordIds, agreementApplications,
      balance,
      applied: { amountForAgreement, amountForMora, amountForPeriod, amountForBalance },
    }, 201, 'Pago registrado con prioridad automática');
  } catch (err) {
    await client.query('ROLLBACK');
    if (uploadedProof?.publicId) {
      try { await deleteFromCloudinary(uploadedProof.publicId); } catch (_) { /* best-effort */ }
    }
    throw err;
  } finally {
    client.release();
  }
});

// GET /condominium/owners/:id/debt-certificate.pdf
router.get('/owners/:id/debt-certificate.pdf', authorizePermission('condo_reports.download_pdf'), async (req, res) => {
  const ownerRes = await query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [req.params.id]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  const debtStatus = await getOwnerDebtStatus(owner.id);
  const debtPeriods = debtStatus.debtPeriods.filter(period => ['OVERDUE', 'PARTIAL'].includes(period.status));
  const certificatePending = Math.round((debtStatus.periodPending + debtStatus.unassignedMoraAmount) * 100) / 100;
  await ensureCondoBrandingConfigSchema();
  const cfg = (await query('SELECT name, module_label, unit_label, unit_label_short, legal_name, logo_url FROM condo_config LIMIT 1')).rows[0] || {};
  const pdfBuffer = await generateDebtCertificatePdf({
    condoName: cfg.name,
    moduleLabel: cfg.module_label || 'Condominio',
    legalName: cfg.legal_name || '',
    logoUrl: cfg.logo_url || '',
    unitLabel: owner.unitLabelOverride || cfg.unit_label || 'Unidad',
    unitLabelShort: owner.unitLabelOverride || cfg.unit_label_short || cfg.unit_label || 'Unidad',
    owner,
    debtPeriods,
    totalPending: certificatePending,
    moraAmount: debtStatus.moraAmount,
    unassignedMoraAmount: debtStatus.unassignedMoraAmount,
    periodPending: debtStatus.periodPending,
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="certificado-de-deuda-${slugText(owner.apartmentNumber || owner.fullName, 'propietario')}.pdf"`,
  });
  res.send(pdfBuffer);
});

// GET /condominium/owners/:id
// Consulta directa de un propietario por su UUID.
// Se declara después de las rutas específicas para no capturar
// /statement, /billing-profile ni los certificados PDF.
router.get('/owners/:id', authorizePermission('condo_owners.view'), async (req, res) => {
  const ownerRes = await query(
    `SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`,
    [req.params.id]
  );
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  success(res, owner);
});

// POST /condominium/owners
router.post('/owners', authorizePermission('condo_owners.create'), async (req, res) => {
  const data = z.object({
    fullName:         z.string().min(2),
    documentNumber:   z.string().max(20).optional().nullable(),
    email:            z.string().email().optional(),
    phone:            z.string().optional(),
    apartmentNumber:  z.string().min(1),
    unitLabelOverride: z.string().trim().min(2).max(80).nullable().optional(),
    participationPct: z.number().min(0).max(100).default(0),
    fixedFeeOverride: z.number().min(0).nullable().optional(),
    fixedFeeNotes:    z.string().nullable().optional(),
    portalEnabled:    z.boolean().optional(),
    portalEmail:      z.string().email().optional(),
    portalPassword:   z.string().min(8).optional(),
  }).parse(req.body);

  const portalEmail = data.portalEmail || data.email;
  if (data.portalEnabled && !portalEmail) throw new AppError('El correo es requerido para crear acceso al portal', 400);

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO condo_owners
         (id, name, document_number, email, phone, unit_number, unit_label_override, participation_pct, fixed_fee_override, fixed_fee_notes, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)
       RETURNING ${OWNER_COLS}`,
      [
        newId(), data.fullName, data.documentNumber || null, data.email || null, data.phone || null,
        data.apartmentNumber, data.unitLabelOverride || null, data.participationPct,
        data.fixedFeeOverride ?? null, data.fixedFeeNotes || null,
        req.user.id,
      ]
    );
    let owner = rows[0];
    if (data.portalEnabled) {
      await updateOwnerPortalAccess(client, {
        owner: { id: owner.id, email: owner.email },
        email: portalEmail,
        enabled: true,
        password: data.portalPassword,
        actorId: req.user.id,
      });
      const refreshed = await client.query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [owner.id]);
      owner = refreshed.rows[0];
    }
    await client.query('COMMIT');
    success(res, owner, 201);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/owners/import — carga masiva desde Excel
router.post('/owners/import', authorizePermission('condo_owners.import'), (req, res, next) => {
  uploadExcel(req, res, (err) => {
    if (err) return next(err);
    validateParsedInput(req, res, next);
  });
}, async (req, res) => {
  if (!req.file) throw new AppError('Archivo requerido', 400);

  const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellFormula: false, cellNF: false });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw new AppError('El Excel no contiene hojas para importar', 422);

  const allRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });
  const mapping = buildOwnerImportMapping(allRows);
  const { preparedRows, errors } = prepareOwnerImportRows(allRows, mapping, req.user.id);

  const client = await getClient();
  let inserted = 0;
  let updated = 0;
  try {
    await client.query('BEGIN');
    const stats = await bulkUpsertCondoOwners(client, preparedRows);
    inserted = stats.inserted;
    updated = stats.updated;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  success(
    res,
    { inserted, updated, errors },
    200,
    `Importación completada: ${inserted} nuevos, ${updated} actualizados${errors.length ? `, ${errors.length} errores` : ''}`
  );
});

// POST /condominium/imports/aprovic-bootstrap
// Carga inicial APROVIC desde:
// - Excel de alícuotas mensuales/extraordinarias
// - Excel de cartera con residentes y saldo pendiente
router.post('/imports/aprovic-bootstrap', authorizeAnyPermission('condo_periods.create', 'condo_owners.import'), (req, res, next) => {
  uploadAprovicBootstrapExcels(req, res, (err) => {
    if (err) return next(err);
    validateParsedInput(req, res, next);
  });
}, async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  // Esta preparación usa otra conexión del pool para DDL. Debe terminar
  // antes de BEGIN, o puede esperar un lock tomado por la propia importación.
  await ensurePaymentTransactionSchema();
  const files = Array.isArray(req.files) ? req.files : [];
  const aliquotsFile = pickImportFile(
    files,
    ['aliquotsFile', 'alicuotasFile', 'alicuotas', 'aliquots'],
    /al[ií]cuot|aprovic/i
  );
  const portfolioFile = pickImportFile(
    files.filter(file => file !== aliquotsFile),
    ['portfolioFile', 'carteraFile', 'cartera', 'deudores'],
    /cartera|deudor/i
  );

  if (!aliquotsFile || !portfolioFile) {
    throw new AppError('Sube dos archivos: alícuotasFile/alicuotas y portfolioFile/cartera', 400);
  }

  const { charges, errors: chargeErrors } = parseAprovicAliquotWorkbook(aliquotsFile.buffer);
  const { owners, errors: ownerErrors } = parseAprovicPortfolioWorkbook(portfolioFile.buffer);
  const errors = [...chargeErrors.map(error => ({ file: 'alicuotas', ...error })), ...ownerErrors.map(error => ({ file: 'cartera', ...error }))];

  const chargeIdentity = new Set();
  for (const charge of charges) {
    const key = `${charge.year}-${charge.month}-${charge.periodType}-${normalizeImportText(charge.concept)}`;
    if (chargeIdentity.has(key)) {
      errors.push({ file: 'alicuotas', row: charge.sourceRow, reason: 'Período/concepto duplicado' });
    }
    chargeIdentity.add(key);
  }

  if (errors.length) {
    const preview = errors.slice(0, 5).map(error => `${error.file} fila ${error.row || '—'}: ${error.reason}`).join('; ');
    throw new AppError(`No se pudo importar. ${preview}`, 400);
  }

  const orderedCharges = [...charges].sort((a, b) => a.sourceOrder - b.sourceOrder);
  const latestRegularCharge = [...orderedCharges].reverse().find(charge => charge.periodType === 'REGULAR');
  const totalPortfolioDebt = owners.reduce((sum, owner) => sum + owner.debtAmount, 0);
  const chargeTotalPerOwner = orderedCharges.reduce((sum, charge) => sum + charge.amount, 0);
  const dryRun = String(req.query.dryRun || req.body?.dryRun || '').toLowerCase() === 'true';

  const dryRunPlans = owners.slice(0, 5).map(owner => {
    const plan = buildAprovicOwnerPaymentPlan(owner, orderedCharges);
    return {
      unitNumber: owner.unitNumber,
      fullName: owner.fullName,
      debtAmount: owner.debtAmount,
      overdueRows: plan.rows.filter(row => row.pendingAmount > 0.01).length,
      paidRows: plan.rows.filter(row => row.pendingAmount <= 0.01).length,
      unappliedDebt: plan.unappliedDebt,
    };
  });

  const baseSummary = {
    aliquotsFile: aliquotsFile.originalname,
    portfolioFile: portfolioFile.originalname,
    periods: orderedCharges.length,
    regularPeriods: orderedCharges.filter(charge => charge.periodType === 'REGULAR').length,
    extraordinaryPeriods: orderedCharges.filter(charge => charge.periodType === 'EXTRAORDINARY').length,
    owners: owners.length,
    latestRegularAmount: latestRegularCharge?.amount || 0,
    chargeTotalPerOwner,
    totalPortfolioDebt: Math.round(totalPortfolioDebt * 100) / 100,
    dryRun,
  };

  if (dryRun) {
    return success(res, { ...baseSummary, samplePlans: dryRunPlans }, 200, 'Simulación APROVIC completada sin escribir en base');
  }

  const client = await getClient();
  const periodIds = [];
  const ownerIds = [];
  const periodIdBySourceOrder = new Map();
  const ownerIdByUnit = new Map();
  let fixedFeeSnapshots = 0;
  let paymentsUpserted = 0;
  let paymentRecordsInserted = 0;
  let overduePayments = 0;
  let paidPayments = 0;
  let partialPayments = 0;
  let unappliedDebtTotal = 0;

  try {
    await client.query('BEGIN');

    const configRes = await client.query('SELECT id FROM condo_config LIMIT 1 FOR UPDATE');
    if (configRes.rows[0]) {
      await client.query(
        `UPDATE condo_config
         SET billing_mode = 'FIXED_FEE',
             default_fixed_fee = $1,
             updated_by = $2
         WHERE id = $3`,
        [latestRegularCharge?.amount || 0, req.user.id, configRes.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO condo_config
           (id, name, billing_mode, default_fixed_fee, created_by, updated_by)
         VALUES ($1,'APROVIC','FIXED_FEE',$2,$3,$3)`,
        [newId(), latestRegularCharge?.amount || 0, req.user.id]
      );
    }

    for (const owner of owners) {
      const { rows } = await client.query(
        `INSERT INTO condo_owners
           (id, name, email, phone, unit_number, participation_pct, fixed_fee_override,
            fixed_fee_notes, mora_amount, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,0,NULL,NULL,$6,TRUE,$7,$7)
         ON CONFLICT (unit_number) DO UPDATE SET
           name = EXCLUDED.name,
           email = EXCLUDED.email,
           phone = EXCLUDED.phone,
           participation_pct = 0,
           fixed_fee_override = NULL,
           fixed_fee_notes = NULL,
           mora_amount = EXCLUDED.mora_amount,
           is_active = TRUE,
           updated_by = EXCLUDED.updated_by
         RETURNING id`,
        [newId(), owner.fullName, owner.email, owner.phone, owner.unitNumber, owner.debtAmount, req.user.id]
      );
      ownerIdByUnit.set(owner.unitNumber, rows[0].id);
      ownerIds.push(rows[0].id);
    }

    for (const charge of orderedCharges) {
      const { rows } = await client.query(
        `INSERT INTO condo_expense_periods
           (id, month, year, period_type, period_concept, billing_mode, default_fixed_fee,
            total_expenses, grand_total, status, data_origin, notes, generated_at, closed_at, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,'FIXED_FEE',$6,0,0,'CLOSED','LEGACY',$7,NOW(),NOW(),$8,$8)
         ON CONFLICT (month, year, period_type, period_concept) DO UPDATE SET
           billing_mode = 'FIXED_FEE',
           default_fixed_fee = EXCLUDED.default_fixed_fee,
           total_expenses = 0,
           grand_total = 0,
           status = 'CLOSED',
           data_origin = EXCLUDED.data_origin,
           notes = EXCLUDED.notes,
           generated_at = COALESCE(condo_expense_periods.generated_at, NOW()),
           closed_at = COALESCE(condo_expense_periods.closed_at, NOW()),
           updated_by = EXCLUDED.updated_by
         RETURNING id`,
        [
          newId(), charge.month, charge.year, charge.periodType, charge.concept,
          charge.amount, `Importación APROVIC: ${charge.concept}`, req.user.id,
        ]
      );
      periodIdBySourceOrder.set(charge.sourceOrder, rows[0].id);
      periodIds.push(rows[0].id);
    }

    await client.query(
      `DELETE FROM aliquot_payment_transactions tx
       USING aliquot_payment_records pr
       WHERE tx.id = pr.transaction_id
         AND pr.period_id = ANY($1)
         AND pr.owner_id = ANY($2)
         AND pr.notes LIKE 'Importación APROVIC%'
         AND tx.source_type = 'IMPORT'`,
      [periodIds, ownerIds]
    );

    await client.query(
      `DELETE FROM aliquot_payment_records
       WHERE period_id = ANY($1) AND owner_id = ANY($2) AND notes LIKE 'Importación APROVIC%'`,
      [periodIds, ownerIds]
    );

    const fixedFeeRows = [];
    for (const charge of orderedCharges) {
      const periodId = periodIdBySourceOrder.get(charge.sourceOrder);
      for (const owner of owners) {
        fixedFeeRows.push({
          id: newId(),
          period_id: periodId,
          owner_id: ownerIdByUnit.get(owner.unitNumber),
          amount: charge.amount,
          notes: `Importación APROVIC: ${charge.concept}`,
          user_id: req.user.id,
        });
      }
    }
    await upsertAprovicFixedFeeSnapshots(client, fixedFeeRows);
    fixedFeeSnapshots = fixedFeeRows.length;

    const paymentRows = [];
    const paidPaymentRows = [];
    for (const owner of owners) {
      const ownerId = ownerIdByUnit.get(owner.unitNumber);
      const plan = buildAprovicOwnerPaymentPlan(owner, orderedCharges);
      unappliedDebtTotal += plan.unappliedDebt;

      for (const row of plan.rows) {
        const periodId = periodIdBySourceOrder.get(row.sourceOrder);
        const isPartial = row.paidAmount > 0.01 && row.pendingAmount > 0.01;
        paymentRows.push({
          id: newId(),
          period_id: periodId,
          owner_id: ownerId,
          aliquot_amount: row.amount,
          paid_amount: row.paidAmount,
          payment_date: row.paymentDate,
          status: row.status,
          notes: `Importación APROVIC: ${row.concept}`,
          user_id: req.user.id,
        });
        paymentsUpserted++;
        if (row.status === 'PAID') paidPayments++;
        if (row.status === 'OVERDUE') overduePayments++;
        if (isPartial) partialPayments++;

        if (row.paidAmount > 0.01) {
          paidPaymentRows.push({
            period_id: periodId,
            owner_id: ownerId,
            amount: row.paidAmount,
            payment_date: row.paymentDate,
            notes: `Importación APROVIC: pago histórico asumido para ${row.concept}`,
            user_id: req.user.id,
          });
        }
      }
    }

    const paymentIdByPeriodOwner = await upsertAprovicPayments(client, paymentRows);
    const paymentRecordRows = paidPaymentRows.map(row => ({
      id: newId(),
      transaction_id: newId(),
      payment_id: paymentIdByPeriodOwner.get(`${row.period_id}:${row.owner_id}`),
      owner_id: row.owner_id,
      period_id: row.period_id,
      amount: row.amount,
      payment_date: row.payment_date,
      notes: row.notes,
      user_id: row.user_id,
    })).filter(row => row.payment_id);
    await insertAprovicPaymentRecords(client, paymentRecordRows);
    paymentRecordsInserted = paymentRecordRows.length;

    await client.query('COMMIT');
    invalidateCondoConfigCache();
    invalidateCondoPeriodsCache();
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  success(res, {
    ...baseSummary,
    dryRun: false,
    fixedFeeSnapshots,
    paymentsUpserted,
    paidPayments,
    overduePayments,
    partialPayments,
    paymentRecordsInserted,
    unappliedDebtTotal: Math.round(unappliedDebtTotal * 100) / 100,
  }, 201, 'Carga inicial APROVIC completada');
});

// POST /condominium/periods/import-aprovic-periods
// Fase 1 APROVIC: carga solo las alícuotas/períodos desde el Excel mensual.
router.post('/periods/import-aprovic-periods', authorizePermission('condo_periods.create'), (req, res, next) => {
  uploadAprovicBootstrapExcels(req, res, (err) => {
    if (err) return next(err);
    validateParsedInput(req, res, next);
  });
}, async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  const file = pickImportFile(
    files,
    ['file', 'completeFile', 'alicuotasCompletasFile', 'alicuotasCompletas', 'completas', 'alicuotas'],
    /complet|mensual|al[ií]cuot/i
  ) || files[0];
  if (!file) throw new AppError('Sube el Excel de alícuotas mensuales', 400);
  await ensureCondoBrandingConfigSchema();

  const parsed = parseAprovicCompleteWorkbook(file.buffer);
  const errors = [...parsed.errors];
  if (!parsed.periods.length) {
    const observed = parsed.observedHeaders?.length
      ? ` Columnas detectadas: ${parsed.observedHeaders.join(', ')}.`
      : '';
    errors.push({ file: 'alicuotas', row: null, unit: '—', reason: `No se encontraron períodos para importar usando mes - año, monto y concepto/conecto.${observed}` });
  }
  if (errors.length) {
    const preview = errors.slice(0, 5).map(error => `${error.file} fila ${error.row || '—'} (${error.unit || '—'}): ${error.reason}`).join('; ');
    throw new AppError(`No se pudo importar. ${preview}`, 400);
  }

  const cfg = await getCondoConfigCached();
  const periods = parsed.periods;
  const latestRegularPeriod = [...periods].reverse().find(period => period.periodType === 'REGULAR');
  const dryRun = String(req.query.dryRun || req.body?.dryRun || '').toLowerCase() === 'true';
  const periodRows = periods.map(period => ({
    id: newId(),
    import_key: period.key,
    month: period.month,
    year: period.year,
    period_type: period.periodType,
    period_concept: period.concept,
    default_fixed_fee: period.amount,
    data_origin: cfg?.operation_start_date
      ? dataOriginForPeriod(period.month, period.year, cfg.operation_start_date)
      : DATA_ORIGIN_LEGACY,
    notes: `Importación APROVIC períodos: ${period.concept}`,
    user_id: req.user.id,
  }));
  const baseSummary = {
    file: file.originalname,
    dryRun,
    periods: periods.length,
    regularPeriods: periods.filter(period => period.periodType === 'REGULAR').length,
    extraordinaryPeriods: periods.filter(period => period.periodType === 'EXTRAORDINARY').length,
    latestRegularAmount: latestRegularPeriod?.amount || 0,
    firstPeriod: periods[0] ? `${String(periods[0].month).padStart(2, '0')}-${periods[0].year}` : null,
    lastPeriod: periods.at(-1) ? `${String(periods.at(-1).month).padStart(2, '0')}-${periods.at(-1).year}` : null,
  };

  if (dryRun) {
    return success(res, {
      ...baseSummary,
      samplePeriods: periods.slice(0, 8).map(period => ({
        month: period.month,
        year: period.year,
        periodType: period.periodType,
        concept: period.concept,
        amount: period.amount,
      })),
    }, 200, 'Simulación de carga de períodos APROVIC completada sin escribir en base');
  }

  const client = await getClient();
  let periodsUpserted = 0;
  let activeOwners = 0;
  let fixedFeeSnapshots = 0;
  let paymentsGenerated = 0;
  let periodsApproved = 0;
  try {
    await client.query('BEGIN');

    const configRes = await client.query('SELECT id FROM condo_config LIMIT 1 FOR UPDATE');
    if (configRes.rows[0]) {
      await client.query(
        `UPDATE condo_config
         SET billing_mode = 'FIXED_FEE',
             default_fixed_fee = $1,
             updated_by = $2
         WHERE id = $3`,
        [latestRegularPeriod?.amount || 0, req.user.id, configRes.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO condo_config
           (id, name, billing_mode, default_fixed_fee, created_by, updated_by)
         VALUES ($1,'APROVIC','FIXED_FEE',$2,$3,$3)`,
        [newId(), latestRegularPeriod?.amount || 0, req.user.id]
      );
    }

    const periodIdByKey = await upsertAprovicImportPeriods(client, periodRows, { closePeriods: false });
    periodsUpserted = periodIdByKey.size;
    const ownerCountRes = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM condo_owners
       WHERE is_active = TRUE`
    );
    activeOwners = Number(ownerCountRes.rows[0]?.count || 0);
    if (!activeOwners) throw new AppError('No hay propietarios activos para crear alícuotas a pagar', 400);

    const generatedPeriodRows = periods
      .map(period => ({
        period_id: periodIdByKey.get(period.key),
        amount: period.amount,
        notes: `Importación APROVIC períodos: ${period.concept}`,
      }))
      .filter(row => row.period_id);

    fixedFeeSnapshots = await seedAprovicPeriodFeesForActiveOwners(client, generatedPeriodRows, req.user.id);
    paymentsGenerated = await upsertAprovicPendingPaymentsForPeriods(client, generatedPeriodRows, req.user.id);
    const approveRes = await client.query(
      `UPDATE condo_expense_periods
       SET status = CASE WHEN status = 'CLOSED' THEN status ELSE 'APPROVED'::period_status END,
           generated_at = COALESCE(generated_at, NOW()),
           updated_by = $2
       WHERE id = ANY($1::text[])`,
      [[...periodIdByKey.values()], req.user.id]
    );
    periodsApproved = approveRes.rowCount || 0;

    await client.query('COMMIT');
    invalidateCondoConfigCache();
    invalidateCondoPeriodsCache();
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  success(res, {
    ...baseSummary,
    dryRun: false,
    periodsUpserted,
    activeOwners,
    fixedFeeSnapshots,
    paymentsGenerated,
    periodsApproved,
  }, 201, 'Períodos y alícuotas APROVIC cargados. Continúa con la fase de mora y pagos.');
});

// POST /condominium/periods/import-aprovic-pending
// Fase 2 APROVIC: carga mora/pagos usando los períodos APROVIC ya cargados.
router.post('/periods/import-aprovic-pending', authorizePermission('condo_periods.create'), (req, res, next) => {
  uploadAprovicBootstrapExcels(req, res, (err) => {
    if (err) return next(err);
    validateParsedInput(req, res, next);
  });
}, async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  if (!files.length) throw new AppError('Archivo requerido', 400);
  await ensureCondoBrandingConfigSchema();
  // Evita el deadlock de la primera carga: ensurePaymentTransactionSchema()
  // ejecuta ALTER TABLE/CREATE INDEX en otra conexión del pool.
  await ensurePaymentTransactionSchema();

  const pendingFile = pickImportFile(
    files,
    ['pendingFile', 'alicuotasPendientesFile', 'alicuotasPendientes', 'pendientes'],
    /pendient|mora|deuda/i
  ) || (files.length === 1 ? files[0] : null);
  if (!pendingFile) throw new AppError('Sube el Excel de alícuotas pendientes', 400);

  const parsed = parseAprovicPendingWorkbook(pendingFile.buffer);
  const dryRun = String(req.query.dryRun || req.body?.dryRun || '').toLowerCase() === 'true';
  if (parsed.errors.length) {
    const preview = parsed.errors.slice(0, 5).map(error => `${error.file} fila ${error.row || '—'} (${error.unit || '—'}): ${error.reason}`).join('; ');
    throw new AppError(`No se pudo importar. ${preview}`, 400);
  }

  const notePrefix = 'Importación APROVIC pendientes';
  const totalPortfolioDebt = parsed.pendingOwners.reduce((sum, owner) => sum + owner.debtAmount, 0);
  const client = await getClient();
  let paidPayments = 0;
  let overduePayments = 0;
  let partialPayments = 0;
  let unappliedDebtTotal = 0;
  let periodsClosed = 0;
  let paymentsUpserted = 0;
  let paymentRecordsInserted = 0;
  let ownersMoraRecalculated = 0;
  let paymentRecordsToInsert = 0;
  let activeOwnersCount = 0;
  let periodsCount = 0;
  let baseSummary = null;

  try {
    await client.query('BEGIN');

    const stats = await createAprovicPendingImportPlan(client, parsed.pendingOwners, req.user.id);
    activeOwnersCount = Number(stats.active_owners || 0);
    periodsCount = Number(stats.periods || 0);
    paidPayments = Number(stats.paid_payments || 0);
    overduePayments = Number(stats.overdue_payments || 0);
    partialPayments = Number(stats.partial_payments || 0);
    unappliedDebtTotal = Number(stats.unapplied_debt_total || 0);
    paymentRecordsToInsert = Number(stats.payment_records_to_insert || 0);

    baseSummary = {
      file: pendingFile.originalname,
      completeFile: null,
      pendingFile: pendingFile.originalname,
      dryRun,
      completePeriods: periodsCount,
      pendingPeriods: 0,
      pendingDebtRows: parsed.pendingOwners.length,
      periods: periodsCount,
      activeOwners: activeOwnersCount,
      pendingOwners: parsed.pendingOwners.length,
      ownersWithoutPending: activeOwnersCount - parsed.pendingOwners.length,
      obligationRows: 0,
      fixedFeeSnapshots: 0,
      paymentsToUpsert: Number(stats.payments_to_upsert || 0),
      paymentRecordsToInsert,
      paidPayments,
      overduePayments,
      partialPayments,
      totalPortfolioDebt: Math.round(totalPortfolioDebt * 100) / 100,
      unappliedDebtTotal: Math.round(unappliedDebtTotal * 100) / 100,
    };

    if (dryRun) {
      await client.query('ROLLBACK');
      return success(res, {
        ...baseSummary,
        samplePendingOwners: parsed.pendingOwners.slice(0, 8),
      }, 200, 'Simulación de importación APROVIC completada sin escribir en base');
    }

    await deleteAprovicImportPaymentRecordsFromPlan(client, notePrefix);
    paymentsUpserted = await upsertAprovicPaymentsFromPlan(client);
    paymentRecordsInserted = await insertAprovicPaymentRecordsFromPlan(client);
    ownersMoraRecalculated = await recalculateAprovicOwnerMoraFromPlan(client, req.user.id);
    periodsClosed = await closeAprovicPeriodsFromPlan(client, req.user.id);

    await client.query('COMMIT');
    invalidateCondoConfigCache();
    invalidateCondoPeriodsCache();
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  success(res, {
    ...baseSummary,
    dryRun: false,
    periodsClosed,
    paymentsUpserted,
    paymentRecordsInserted,
    ownersMoraRecalculated,
  }, 201, 'Importación APROVIC de mora y pagos completada');
});

// PUT /condominium/owners/:id  (y PATCH alias — el service llama PATCH)
const updateOwnerHandler = async (req, res) => {
  const data = z.object({
    fullName:         z.string().min(2).optional(),
    documentNumber:   z.string().max(20).optional().nullable(),
    email:            z.string().email().optional().nullable(),
    phone:            z.string().optional().nullable(),
    apartmentNumber:  z.string().min(1).optional(),
    unitLabelOverride: z.string().trim().min(2).max(80).nullable().optional(),
    participationPct: z.number().min(0).max(100).optional(),
    fixedFeeOverride: z.number().min(0).nullable().optional(),
    fixedFeeNotes:    z.string().nullable().optional(),
    isActive:         z.boolean().optional(),
    portalEnabled:    z.boolean().optional(),
    portalEmail:      z.string().email().optional(),
    portalPassword:   z.string().min(8).optional(),
  }).parse(req.body);

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM condo_owners WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!current.rows[0]) throw new AppError('Propietario no encontrado', 404);

    const { rows } = await client.query(
      `UPDATE condo_owners SET
         name              = COALESCE($1, name),
         document_number   = CASE WHEN $2 THEN $3 ELSE document_number END,
         email             = COALESCE($4, email),
         phone             = COALESCE($5, phone),
         unit_number       = COALESCE($6, unit_number),
         participation_pct = COALESCE($7, participation_pct),
         fixed_fee_override = CASE WHEN $8 THEN $9 ELSE fixed_fee_override END,
         fixed_fee_notes    = CASE WHEN $10 THEN $11 ELSE fixed_fee_notes END,
         unit_label_override = CASE WHEN $12 THEN $13 ELSE unit_label_override END,
         is_active         = COALESCE($14, is_active),
         updated_by        = $15
       WHERE id = $16
       RETURNING ${OWNER_COLS}`,
      [
        data.fullName || null,
        Object.prototype.hasOwnProperty.call(data, 'documentNumber'),
        data.documentNumber || null,
        data.email ?? null, data.phone ?? null,
        data.apartmentNumber || null, data.participationPct ?? null,
        Object.prototype.hasOwnProperty.call(data, 'fixedFeeOverride'),
        data.fixedFeeOverride ?? null,
        Object.prototype.hasOwnProperty.call(data, 'fixedFeeNotes'),
        data.fixedFeeNotes ?? null,
        Object.prototype.hasOwnProperty.call(data, 'unitLabelOverride'),
        data.unitLabelOverride ?? null,
        data.isActive ?? null, req.user.id, req.params.id,
      ]
    );

    await updateOwnerPortalAccess(client, {
      owner: current.rows[0],
      email: data.portalEmail || data.email || current.rows[0].email,
      enabled: data.portalEnabled,
      password: data.portalPassword,
      actorId: req.user.id,
    });

    const refreshed = await client.query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [req.params.id]);
    await client.query('COMMIT');
    success(res, refreshed.rows[0] || rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};
router.put('/owners/:id',   authorizePermission('condo_owners.update'), updateOwnerHandler);
router.patch('/owners/:id', authorizePermission('condo_owners.update'), updateOwnerHandler);

// PATCH /condominium/owners/:id/toggle — invertir is_active
router.patch('/owners/:id/toggle', authorizePermission('condo_owners.update'), async (req, res) => {
  const { rows } = await query(
    `UPDATE condo_owners SET is_active = NOT is_active, updated_by = $1
     WHERE id = $2
     RETURNING ${OWNER_COLS}`,
    [req.user.id, req.params.id]
  );
  if (!rows[0]) throw new AppError('Propietario no encontrado', 404);
  success(res, rows[0]);
});

// DELETE /condominium/owners/:id
router.delete('/owners/:id', authorizePermission('condo_owners.delete'), async (req, res) => {
  const { rows } = await query(
    'DELETE FROM condo_owners WHERE id = $1 RETURNING id',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Propietario no encontrado', 404);
  success(res, null, 200, 'Propietario eliminado');
});

// PATCH /condominium/owners/:id/mora — ajuste manual de mora
router.patch('/owners/:id/mora', authorizePermission('condo_morosidad.manage_mora'), async (req, res) => {
  const { amount, operation, notes } = z.object({
    amount:    z.number(),
    operation: z.enum(['ADD', 'SUBTRACT', 'SET']).default('ADD'),
    notes:     z.string().optional(),
  }).parse(req.body);

  const moraSql =
    operation === 'SET'      ? '$1' :
    operation === 'ADD'      ? 'mora_amount + $1' :
                               'GREATEST(0, mora_amount - $1)';

  const { rows } = await query(
    `UPDATE condo_owners SET mora_amount = ${moraSql}, updated_by = $2
     WHERE id = $3
     RETURNING ${OWNER_COLS}`,
    [amount, req.user.id, req.params.id]
  );
  if (!rows[0]) throw new AppError('Propietario no encontrado', 404);
  success(res, rows[0], 200, `Mora ajustada (${operation} ${amount})`);
});

// POST /condominium/owners/:id/mora/payments — abono directo a mora con comprobante
router.post('/owners/:id/mora/payments', authorizePermission('condo_morosidad.register_payment'), uploadSingle, async (req, res) => {
  if (!req.file) throw new AppError('Comprobante requerido', 400);
  const data = z.object({
    amount:      z.coerce.number().positive(),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de pago inválida'),
    sourceReference: z.string().trim().max(120).optional(),
    notes:       z.string().max(500).optional(),
  }).parse(req.body);

  const ownerRes = await query('SELECT * FROM condo_owners WHERE id = $1', [req.params.id]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  const currentMora = parseFloat(owner.mora_amount);
  const currentPaymentRes = await query(
    `SELECT ap.id, ap.period_id, ap.paid_amount::float AS paid_amount,
            (ap.aliquot_amount + COALESCE((SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id), 0))::float AS total_due
       FROM aliquot_payments ap
       JOIN condo_expense_periods cep ON cep.id = ap.period_id
      WHERE ap.owner_id = $1 AND ap.status IN ('PENDING', 'PARTIAL') AND cep.status <> 'CLOSED'
      ORDER BY cep.year DESC, cep.month DESC LIMIT 1`,
    [owner.id]
  );
  const currentPayment = currentPaymentRes.rows[0] || null;
  const agreementAvailable = await getPayableAgreementBalance({ query }, owner.id);
  const periodPending = currentPayment
    ? Math.max(0, Number(currentPayment.total_due || 0) - Number(currentPayment.paid_amount || 0)) : 0;
  const amountForAgreement = Math.min(data.amount, agreementAvailable);
  const afterAgreement = Math.max(0, data.amount - amountForAgreement);
  const amountForMora = Math.min(afterAgreement, Math.max(0, currentMora));
  const amountForPeriod = Math.min(Math.max(0, afterAgreement - amountForMora), periodPending);
  const amountForBalance = roundMoney(Math.max(0, data.amount - amountForAgreement - amountForMora - amountForPeriod));

  const folder = paymentProofFolder('mora', data.paymentDate.slice(0, 7));
  const { url, publicId } = await uploadToCloudinary(
    req.file.buffer, folder, req.file.mimetype, paymentProofFilename(owner.unit_number, req.file.originalname)
  );
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const paymentTransactionId = await createAliquotPaymentTransaction(client, {
      ownerId: owner.id,
      amount: data.amount,
      paymentDate: data.paymentDate,
      proofUrl: url,
      proofPublicId: publicId,
      notes: [
        data.notes || null,
        amountForAgreement > 0 ? `Pago aplicado a cuotas de convenio: $${amountForAgreement.toFixed(2)}` : null,
        amountForMora > 0 ? `Pago aplicado a mora: $${amountForMora.toFixed(2)}` : null,
        amountForPeriod > 0 ? `Pago aplicado a alícuota actual: $${amountForPeriod.toFixed(2)}` : null,
        amountForBalance > 0 ? `Saldo a favor acreditado: $${amountForBalance.toFixed(2)}` : null,
      ].filter(Boolean).join('\n') || null,
      sourceType: 'DIRECT_MORA',
      sourceReference: data.sourceReference || null,
      registeredBy: req.user.id,
      billingData: req.body.billingData,
    });
    const agreementApplications = await applyAgreementPayment(client, {
      ownerId: owner.id, amount: amountForAgreement, paymentDate: data.paymentDate,
      transactionId: paymentTransactionId, registeredBy: req.user.id,
    });
    let paymentRecordId = null;
    if (currentPayment && amountForPeriod > 0.01) {
      const newPaid = Number(currentPayment.paid_amount || 0) + amountForPeriod;
      const status = newPaid >= Number(currentPayment.total_due || 0) - 0.01 ? 'PAID' : 'PARTIAL';
      await client.query(
        `UPDATE aliquot_payments SET paid_amount = $1, payment_date = $2, status = $3, updated_by = $4 WHERE id = $5`,
        [newPaid, data.paymentDate, status, req.user.id, currentPayment.id]
      );
      paymentRecordId = await createAliquotPaymentRecord(client, {
        paymentId: currentPayment.id, ownerId: owner.id, periodId: currentPayment.period_id,
        amount: data.amount, amountForPeriod, amountForMora, paymentDate: data.paymentDate,
        proofUrl: url, proofPublicId: publicId, notes: data.notes || null,
        sourceType: 'DIRECT_MORA', sourceReference: data.sourceReference || null,
        transactionId: paymentTransactionId, registeredBy: req.user.id,
      });
    }
    const recordIds = await applyMoraPayment(client, {
      ownerId: owner.id, amount: amountForMora, paymentDate: data.paymentDate,
      transactionId: paymentTransactionId,
      paymentType: paymentRecordId ? 'ALIQUOT_EXCESS' : 'DIRECT', sourceAliquotPaymentId: currentPayment?.id || null,
      aliquotPaymentRecordId: paymentRecordId, proofUrl: url, proofPublicId: publicId,
      notes: data.notes || null, registeredBy: req.user.id,
    });
    const balance = await createOwnerBalance(client, {
      ownerId: owner.id, sourceTransactionId: paymentTransactionId,
      amount: amountForBalance, userId: req.user.id,
    });
    const ownerUpdate = await client.query(
      `SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [owner.id]
    );
    await client.query('COMMIT');
    success(res, { owner: ownerUpdate.rows[0], recordIds, paymentRecordId, paymentTransactionId, agreementApplications, balance, amountForBalance }, 201, 'Pago registrado con prioridad automática');
  } catch (err) {
    await client.query('ROLLBACK');
    try { await deleteFromCloudinary(publicId); } catch (_) { /* best-effort */ }
    throw err;
  } finally {
    client.release();
  }
});

// ── OCR de comprobantes ────────────────────────────────────────

// POST /condominium/ocr/scan
// Recibe un comprobante y lo reenvía al servicio OCR. La carga masiva crea
// una petición independiente por archivo para mantener acotado cada trabajo.
router.post('/ocr/scan', authorizeAnyPermission('condo_period_detail.scan_ocr', 'condo_payments.scan_ocr'), uploadSingle, async (req, res) => {
  if (!req.file) throw new AppError('Archivo requerido', 400);

  const form = new FormData();
  form.append(
    'file',
    new Blob([req.file.buffer], { type: req.file.mimetype }),
    req.file.originalname
  );

  let ocrResponse;
  try {
    const ocrUrl = new URL(config.ocr.scanUrl);
    if (req.body.templateId) ocrUrl.searchParams.set('templateId', req.body.templateId);
    if (req.body.refresh === 'true') ocrUrl.searchParams.set('refresh', 'true');
    ocrResponse = await fetch(ocrUrl, { method: 'POST', body: form });
  } catch (_) {
    throw new AppError('No fue posible conectar con el servicio OCR', 502);
  }

  let ocrResult;
  try {
    ocrResult = await ocrResponse.json();
  } catch (_) {
    throw new AppError('El servicio OCR devolvió una respuesta inválida', 502);
  }
  const ocrPayload = ocrResult?.data && typeof ocrResult.data === 'object'
    ? ocrResult.data
    : ocrResult;
  if (!ocrResponse.ok || ocrResult?.success === false || ocrPayload?.success === false) {
    const message = getExternalServiceErrorMessage(
      ocrPayload,
      getExternalServiceErrorMessage(ocrResult, 'No se pudo leer el comprobante'),
    );
    throw new AppError(message, 422);
  }

  const rawExtractedData = ocrPayload?.extracted_data || ocrPayload?.extractedData || {};
  const extractedData = {
    ...rawExtractedData,
    // El contrato del backend expone siempre fechas ISO, sin importar el
    // formato textual producido por el banco o por el OCR.
    date: normalizeDateToIso(rawExtractedData.date),
  };
  let matches = [];
  let suggestedMatches = [];

  if (req.body.periodId && extractedData.sender_name) {
    const periodPayments = await loadPeriodPaymentMatches(req.body.periodId);
    const directMatches = uniquePaymentsByOwner(findOwnerMatches(extractedData.sender_name, periodPayments));
    const learnedMatches = await findLearnedSenderMatches(extractedData.sender_name, periodPayments);
    const directOwnerIds = new Set(directMatches.map(payment => payment.ownerId));
    matches = directMatches.map(payment => toOcrOwnerMatch(payment, 'Coincidencia por nombre del remitente'));
    suggestedMatches = learnedMatches
      .filter(payment => !directOwnerIds.has(payment.ownerId))
      .map(payment => toOcrOwnerMatch(payment, 'Propiedad asociada a pagos anteriores de este remitente'));
  }

  return success(res, {
    success: true,
    filename: ocrPayload?.filename || req.file.originalname,
    extractedData,
    cacheHit: Boolean(ocrPayload?.cache_hit ?? ocrPayload?.cacheHit),
    fastPath: Boolean(ocrPayload?.fast_path ?? ocrPayload?.fastPath),
    error: null,
    matches,
    suggestedMatches,
  });
});

// POST /condominium/movements/scan
// Lee un estado de movimientos bancarios en PDF. Solo devuelve ingresos (+);
// la confirmación posterior reutiliza el flujo seguro de comprobantes OCR.
router.post('/movements/scan', authorizeAnyPermission('condo_period_detail.scan_ocr', 'condo_payments.scan_ocr'), uploadSingle, async (req, res) => {
  if (!req.file) throw new AppError('Archivo requerido', 400);
  if (req.file.mimetype !== 'application/pdf' && !/\.pdf$/i.test(req.file.originalname)) {
    throw new AppError('Selecciona el PDF de movimientos bancarios', 400);
  }
  const periodId = z.string().parse(req.body.periodId);

  const form = new FormData();
  form.append(
    'file',
    new Blob([req.file.buffer], { type: req.file.mimetype }),
    req.file.originalname,
  );

  let movementsResponse;
  try {
    movementsResponse = await fetch(config.ocr.movementsScanUrl, { method: 'POST', body: form });
  } catch (_) {
    throw new AppError('No fue posible conectar con el servicio OCR', 502);
  }

  let movementsResult;
  try {
    movementsResult = await movementsResponse.json();
  } catch (_) {
    throw new AppError('El servicio OCR devolvió una respuesta inválida', 502);
  }
  if (!movementsResponse.ok || !movementsResult.success) {
    throw new AppError(movementsResult.error || 'No se pudo leer el PDF de movimientos', 422);
  }

  const transactions = (Array.isArray(movementsResult.records) ? movementsResult.records : [])
    .map((record, index) => ({
      id: String(record.id || `movement-${index + 1}`),
      paymentDate: String(record.payment_date || ''),
      amount: Number(record.amount),
      description: String(record.description || '').trim(),
    }))
    .filter(transaction =>
      /^\d{4}-\d{2}-\d{2}$/.test(transaction.paymentDate) &&
      Number.isFinite(transaction.amount) && transaction.amount > 0
    );
  if (!transactions.length) {
    throw new AppError('No se encontraron ingresos (+) en el formato de movimientos bancarios', 422);
  }

  const { rows } = await query(
    `SELECT ap.id AS "paymentId", ap.status AS "paymentStatus",
            ap.aliquot_amount::float AS "aliquotAmount",
            ap.mora_at_billing::float AS "moraAtBilling",
            ap.paid_amount::float AS "amountPaid",
            (ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0))::float AS "totalDue",
            o.id AS "ownerId", o.name AS "ownerName", o.unit_number AS "apartmentNumber"
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     WHERE ap.period_id = $1
     ORDER BY o.unit_number`,
    [periodId]
  );

  const result = transactions.map(transaction => ({
    ...transaction,
    matches: findOwnerMatches(transaction.description, rows).map(toOcrOwnerMatch),
    suggestedMatches: [],
  }));

  for (const transaction of result) {
    if (!transaction.matches.length) {
      transaction.suggestedMatches = findPaymentAmountMatches(transaction.amount, rows).map(toOcrOwnerMatch);
    }
  }

  // El estado de cuenta es un único comprobante fuente: se almacena una sola
  // vez y todos los pagos confirmados desde esta importación lo referencian.
  const movementProof = await uploadToCloudinary(
    req.file.buffer,
    movementProofFolder(periodId),
    req.file.mimetype,
    req.file.originalname
  );

  success(res, {
    filename: movementsResult.filename || req.file.originalname,
    proofUrl: movementProof.url,
    proofPublicId: movementProof.publicId,
    transactions: result,
  });
});

// POST /condominium/movements/import-excel
// Lee movimientos bancarios desde Excel y sugiere propietarios con patrones
// aprendidos de confirmaciones anteriores. La confirmación se mantiene manual.
router.post('/movements/import-excel', authorizeAnyPermission('condo_period_detail.scan_ocr', 'condo_payments.scan_ocr'), (req, res, next) => {
  uploadExcel(req, res, (err) => {
    if (err) return next(err);
    validateParsedInput(req, res, next);
  });
}, async (req, res) => {
  if (!req.file) throw new AppError('Archivo requerido', 400);
  const periodId = z.string().parse(req.body.periodId);

  const transactions = parseMovementExcelTransactions(req.file.buffer);
  if (!transactions.length) {
    throw new AppError('No se encontraron ingresos con Tipo C en el Excel de movimientos', 422);
  }

  const payments = await loadPeriodPaymentMatches(periodId);
  const patterns = await loadMovementPatternsForTransactions(transactions);
  const existingReferences = await loadExistingBankMovementReferences(periodId);
  const result = transactions.map(transaction => {
    const matchResult = buildMovementMatches(transaction, payments, patterns);
    const duplicate = transaction.movementReference
      ? existingReferences.get(transaction.movementReference)
      : null;
    const duplicateMovementReference = !!duplicate;
    return {
      id: transaction.id,
      rowNumber: transaction.rowNumber,
      paymentDate: transaction.paymentDate,
      amount: transaction.amount,
      description: transaction.description,
      movementReference: transaction.movementReference,
      duplicateMovementReference,
      duplicateMessage: duplicateMovementReference
        ? duplicateBankMovementMessage(transaction.movementReference, duplicate)
        : undefined,
      payerName: transaction.payerName,
      rawColumns: transaction.rawColumns,
      ...matchResult,
    };
  });

  const movementProof = await uploadToCloudinary(
    req.file.buffer,
    `${MOVEMENT_EXCEL_CLOUDINARY_FOLDER}/${periodId}`,
    req.file.mimetype,
    req.file.originalname
  );

  success(res, {
    filename: req.file.originalname,
    proofUrl: movementProof.url,
    proofPublicId: movementProof.publicId,
    transactions: result,
  });
});

async function buildBalancePdfBuffer({ year, month }) {
  const conditions = [];
  const params = [];
  if (year) {
    params.push(parseInt(year, 10));
    conditions.push(`cep.year = $${params.length}`);
  }
  if (month) {
    params.push(parseInt(month, 10));
    conditions.push(`cep.month >= $${params.length}`);
    params.push(parseInt(month, 10));
    conditions.push(`cep.month <= $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const periodsRes = await query(
    `SELECT cep.*,
            COALESCE(SUM(CASE WHEN ap.status = 'PAID' THEN ap.paid_amount ELSE 0 END), 0) AS total_collected,
            COALESCE(SUM(ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0)), 0) AS total_billed
     FROM condo_expense_periods cep
     LEFT JOIN aliquot_payments ap ON ap.period_id = cep.id
     ${where}
     GROUP BY cep.id
     ORDER BY cep.year ASC, cep.month ASC`,
    params
  );

  const periodIds = periodsRes.rows.map(p => p.id);
  let expenseItems = [], periodProvisions = [];
  if (periodIds.length > 0) {
    const [itemsRes, provisionsRes] = await Promise.all([
      query(
        `SELECT period_id, name, category, expense_type, amount::float AS amount
         FROM condo_period_expense_items
         WHERE period_id = ANY($1)
         ORDER BY created_at`,
        [periodIds]
      ),
      query(
        `SELECT fe.period_id, fe.provision_id, COALESCE(pc.name, fe.fund_type) AS name,
                fe.amount::float AS amount
         FROM condo_fund_entries fe
         LEFT JOIN provision_catalog pc ON pc.id = fe.provision_id
         WHERE fe.period_id = ANY($1) AND fe.entry_type = 'PROVISION'
         ORDER BY fe.entry_date ASC`,
        [periodIds]
      ),
    ]);
    expenseItems = itemsRes.rows;
    periodProvisions = provisionsRes.rows;
  }

  const adminExpensesRes = await query(
    `SELECT id, expense_date::text AS "expenseDate",
            EXTRACT(YEAR FROM expense_date)::int AS year,
            EXTRACT(MONTH FROM expense_date)::int AS month,
            expense_type AS "expenseType", category, vendor, description,
            amount::float AS amount
     FROM condo_admin_expenses ae
     WHERE EXTRACT(YEAR FROM ae.expense_date)::int = $1
       AND EXTRACT(MONTH FROM ae.expense_date)::int = $2
     ORDER BY expense_date ASC, created_at ASC`,
    [parseInt(year, 10), parseInt(month, 10)]
  );

  const periods = periodsRes.rows.map(period => ({
    ...period,
    expense_items: expenseItems.filter(item => item.period_id === period.id),
    provisions: periodProvisions.filter(provision => provision.period_id === period.id),
    admin_expenses: adminExpensesRes.rows.filter(expense => expense.year === period.year && expense.month === period.month),
  }));

  const moraRes = await query(
    `SELECT COALESCE(SUM(mora_amount), 0)::float AS total_mora FROM condo_owners WHERE mora_amount > 0`
  );
  const totalMora = parseFloat(moraRes.rows[0]?.total_mora) || 0;

  const cfgRes = await query('SELECT name FROM condo_config LIMIT 1');
  const condoName = cfgRes.rows[0]?.name || 'Condominio';

  return generateBalancePdf({
    condoName,
    periods,
    totalMora,
    year: parseInt(year, 10),
    month_from: parseInt(month, 10),
    month_to: parseInt(month, 10),
  });
}

async function getPeriodSummaryPdfData(periodId) {
  const periodRes = await query('SELECT * FROM condo_expense_periods WHERE id = $1', [periodId]);
  const period = periodRes.rows[0];
  if (!period) throw new AppError('Período no encontrado', 404);

  const [itemsRes, provisionsRes, cfgRes] = await Promise.all([
    query(
      `SELECT period_id, name, category, expense_type, amount::float AS amount
       FROM condo_period_expense_items
       WHERE period_id = $1
       ORDER BY expense_type DESC, created_at ASC`,
      [periodId]
    ),
    query(
      `SELECT fe.period_id, fe.provision_id, COALESCE(pc.name, fe.fund_type) AS name,
              fe.amount::float AS amount, fe.description
       FROM condo_fund_entries fe
       LEFT JOIN provision_catalog pc ON pc.id = fe.provision_id
       WHERE fe.period_id = $1 AND fe.entry_type = 'PROVISION'
       ORDER BY fe.entry_date ASC, fe.created_at ASC`,
      [periodId]
    ),
    query('SELECT name, module_label, unit_label, unit_label_short, unit_placeholder FROM condo_config LIMIT 1'),
  ]);
  const terminology = terminologyFromConfig(cfgRes.rows[0]);

  return {
    condoName: cfgRes.rows[0]?.name || 'Condominio',
    moduleLabel: terminology.module_label,
    unitLabel: terminology.unit_label,
    unitLabelShort: terminology.unit_label_short,
    unitPlaceholder: terminology.unit_placeholder,
    terminology,
    period,
    expenseItems: itemsRes.rows,
    provisions: provisionsRes.rows,
  };
}

async function buildPeriodSummaryPdfBuffer(periodId) {
  return generatePeriodSummaryPdf(await getPeriodSummaryPdfData(periodId));
}

function previousMonthOf(year, month) {
  const numericYear = parseInt(year, 10);
  const numericMonth = parseInt(month, 10);
  return numericMonth === 1
    ? { year: numericYear - 1, month: 12 }
    : { year: numericYear, month: numericMonth - 1 };
}

async function getPaymentExtras(paymentId) {
  const { rows } = await query(
    `SELECT id, amount::float AS amount, notes, created_at
     FROM aliquot_payment_extras
     WHERE payment_id = $1
     ORDER BY created_at ASC`,
    [paymentId]
  );
  return rows;
}

async function getOwnerMoraDebts(ownerId, ownerMoraAmount = 0) {
  const { rows } = await query(
    `SELECT
       ap.id AS payment_id,
       cep.month,
       cep.year,
       ap.aliquot_amount::float AS aliquot_amount,
       COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0)::float AS extras_total,
       ap.paid_amount::float AS paid_amount,
       GREATEST(0, ap.aliquot_amount + COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0) - ap.paid_amount)::float AS pending_amount
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1
       AND ap.status IN ('OVERDUE', 'PARTIAL')
       AND GREATEST(0, ap.aliquot_amount + COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0) - ap.paid_amount) > 0.01
     ORDER BY cep.year ASC, cep.month ASC`,
    [ownerId]
  );

  const debtTotal = rows.reduce((sum, debt) => sum + (parseFloat(debt.pending_amount) || 0), 0);
  const residualMora = Math.max(0, (parseFloat(ownerMoraAmount) || 0) - debtTotal);
  if (residualMora > 0.01) {
    rows.push({
      payment_id: null,
      label: 'Mora sin período asociado',
      month: null,
      year: null,
      aliquot_amount: 0,
      extras_total: 0,
      paid_amount: 0,
      pending_amount: Math.round(residualMora * 100) / 100,
    });
  }

  return rows;
}

const paymentSourceLabel = (sourceType) => (
  sourceType === 'BANK_MOVEMENT' ? 'Movimiento bancario' :
  sourceType === 'OCR' ? 'OCR' :
  sourceType === 'PROOF' ? 'Comprobante' :
  sourceType === 'OWNER_REQUEST' ? 'Solicitud aprobada' :
  sourceType === 'DIRECT_MORA' ? 'Abono directo a mora' :
  sourceType === 'AGREEMENT_INITIAL' ? 'Abono inicial de convenio' :
  sourceType === 'IMPORT' ? 'Importación' : 'Manual'
);

// Las referencias de pagos anuales no deben exponer identificadores internos
// de propietarios o configuraciones en las respuestas de la API.
function safePaymentSourceReference(sourceReference) {
  if (!sourceReference) return sourceReference;
  const value = String(sourceReference);
  if (/^CONVENIO_EXCEL:/i.test(value)) return null;
  const annualDiscount = value.match(/^ANNUAL_DISCOUNT:([^:]+)(?::[^:]+)?$/i);
  return annualDiscount ? `ANNUAL_DISCOUNT:${annualDiscount[1]}` : sourceReference;
}

const slugText = (value, fallback = 'archivo') => (
  String(value || fallback)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || fallback
);

async function getOwnerDebtStatus(ownerId) {
  await ensureCondoBrandingConfigSchema();
  const debtRes = await query(
    `WITH cfg AS (
       SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date
     )
     SELECT ap.id AS "paymentId", cep.month, cep.year,
            CASE
              WHEN ap.paid_amount >= ap.aliquot_amount + COALESCE((
                SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
              ), 0) - 0.01 THEN 'PAID'
              WHEN ap.paid_amount > 0.01 THEN 'PARTIAL'
              WHEN cep.status = 'CLOSED' THEN 'OVERDUE'
              ELSE 'PENDING'
            END AS status,
            payment_origin.data_origin AS "dataOrigin",
            payment_origin.data_origin = 'LEGACY' AS "isLegacy",
            CASE WHEN payment_origin.data_origin = 'LEGACY'
              THEN $2 ELSE NULL END AS "legacyNotice",
            (ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0))::float AS "totalDue",
            ap.paid_amount::float AS "amountPaid",
            GREATEST(0, ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0) - ap.paid_amount)::float AS "pendingAmount"
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     CROSS JOIN cfg
     CROSS JOIN LATERAL (
       SELECT CASE
         WHEN cfg.operation_start_date IS NOT NULL
          AND MAKE_DATE(cep.year::int, cep.month::int, 1) < cfg.operation_start_date THEN 'LEGACY'
         WHEN cfg.operation_start_date IS NOT NULL THEN 'NUBBIK'
         ELSE COALESCE(ap.data_origin, cep.data_origin, 'NUBBIK')
       END AS data_origin
     ) payment_origin
     WHERE ap.owner_id = $1
       AND GREATEST(0, ap.aliquot_amount + COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0) - ap.paid_amount) > 0.01
     ORDER BY cep.year ASC, cep.month ASC`,
    [ownerId, LEGACY_DATA_NOTICE]
  );
  const moraRes = await query(
    `SELECT COALESCE(mora_amount, 0)::float AS "moraAmount" FROM condo_owners WHERE id = $1`,
    [ownerId]
  );
  const periodPending = debtRes.rows.reduce((sum, row) => sum + Number(row.pendingAmount || 0), 0);
  const overduePeriodPending = debtRes.rows
    .filter(row => row.status === 'OVERDUE')
    .reduce((sum, row) => sum + Number(row.pendingAmount || 0), 0);
  const moraAmount = Number(moraRes.rows[0]?.moraAmount || 0);
  const unassignedMoraAmount = Math.max(0, moraAmount - periodPending);
  return {
    debtPeriods: debtRes.rows,
    periodPending: Math.round(periodPending * 100) / 100,
    overduePeriodPending: Math.round(overduePeriodPending * 100) / 100,
    moraAmount: Math.round(moraAmount * 100) / 100,
    unassignedMoraAmount: Math.round(unassignedMoraAmount * 100) / 100,
    totalPending: Math.round((periodPending + unassignedMoraAmount) * 100) / 100,
    isDebtFree: periodPending <= 0.01 && moraAmount <= 0.01,
  };
}

async function getAliquotPaymentDetail(paymentId) {
  await ensureOwnerBalanceSchema();
  await ensureDiscountConfigurationSchema();
  await ensureCondoBrandingConfigSchema();
  const { rows } = await query(
    `WITH extras AS (
     SELECT payment_id,
              COALESCE(SUM(amount), 0)::numeric AS extras_total,
              JSON_AGG(
                JSON_BUILD_OBJECT(
                  'id', id,
                  'amount', amount::float,
                  'notes', notes,
                  'createdAt', created_at
                ) ORDER BY created_at
              ) AS extras
       FROM aliquot_payment_extras
       WHERE payment_id = $1
       GROUP BY payment_id
     ),
     mora_payment_proofs AS (
       SELECT mr.debt_payment_id AS payment_id,
              JSON_AGG(
                JSON_BUILD_OBJECT(
                  'id', mr.id,
                  'amount', mr.amount::float,
                  'paymentDate', mr.payment_date,
                  'debtPaymentId', mr.debt_payment_id,
                  'debtMonth', debt_period.month,
                  'debtYear', debt_period.year,
                  'aliquotPaymentRecordId', mr.aliquot_payment_record_id,
	                  'paymentTransactionId', mr.transaction_id,
	                  'proofUrl', mr.proof_url,
	                  'dataOrigin', mr.data_origin,
	                  'isLegacy', mr.data_origin = 'LEGACY',
	                  'legacyNotice', CASE WHEN mr.data_origin = 'LEGACY' THEN $2 ELSE NULL END,
	                  'notes', mr.notes
                ) ORDER BY mr.payment_date ASC, mr.created_at ASC
              ) AS rows,
              COUNT(*)::int AS count
       FROM mora_payment_records mr
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       WHERE mr.debt_payment_id = $1
       GROUP BY mr.debt_payment_id
     ),
     payment_records AS (
       SELECT pr.payment_id,
              JSON_AGG(
                JSON_BUILD_OBJECT(
                  'id', pr.id,
                  'paymentTransactionId', pr.transaction_id,
                  'paymentId', pr.payment_id,
                  'ownerId', pr.owner_id,
                  'periodId', pr.period_id,
                  'amount', pr.amount::float,
                  'amountForPeriod', pr.amount_for_period::float,
                  'amountForMora', pr.amount_for_mora::float,
                  'paymentDate', pr.payment_date,
                  'proofUrl', pr.proof_url,
                  'proofPublicId', pr.proof_public_id,
                  'notes', pr.notes,
	                  'sourceType', pr.source_type,
	                  'sourceReference', pr.source_reference,
	                  'dataOrigin', pr.data_origin,
	                  'isLegacy', pr.data_origin = 'LEGACY',
	                  'isHistorical', pr.is_historical,
	                  'legacyNotice', CASE WHEN pr.data_origin = 'LEGACY' THEN $2 ELSE NULL END,
	                  'createdAt', pr.created_at,
                  'appliedMoraPeriods', COALESCE((
                    SELECT JSON_AGG(JSON_BUILD_OBJECT(
                      'id', mr.id,
                      'amount', mr.amount::float,
                      'paymentDate', mr.payment_date,
                      'debtPaymentId', mr.debt_payment_id,
                      'debtMonth', debt_period.month,
                      'debtYear', debt_period.year,
                      'debtTotalAmount', (debt_payment.aliquot_amount + COALESCE((
                        SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
                      ), 0))::float,
                      'debtCurrentPending', GREATEST(0, debt_payment.aliquot_amount + COALESCE((
                        SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
                      ), 0) - debt_payment.paid_amount)::float
                    ) ORDER BY debt_period.year ASC NULLS LAST, debt_period.month ASC NULLS LAST, mr.created_at ASC)
                    FROM mora_payment_records mr
                    LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
                    LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
                    WHERE mr.aliquot_payment_record_id = pr.id
                  ), '[]'::json)
                ) ORDER BY pr.payment_date ASC, pr.created_at ASC
              ) AS rows,
              COUNT(*)::int AS count
       FROM aliquot_payment_records pr
       WHERE pr.payment_id = $1
       GROUP BY pr.payment_id
     )
     SELECT
       ap.id,
       ap.period_id              AS "periodId",
       ap.owner_id               AS "ownerId",
       ap.aliquot_amount::float  AS "aliquotAmount",
       ap.mora_at_billing::float AS "moraAtBilling",
       COALESCE(ex.extras_total, 0)::float AS "extrasTotal",
       (ap.aliquot_amount + COALESCE(ex.extras_total, 0))::float AS "totalDue",
       ap.paid_amount::float     AS "amountPaid",
	       ap.payment_date           AS "paymentDate",
       ap.proof_url              AS "proofUrl",
       ap.proof_public_id        AS "proofPublicId",
	       ap.paid_by_advance       AS "paidByAdvance",
	       ap.advance_payment_id    AS "advancePaymentId",
	       ap.paid_by_discount_configuration AS "paidByDiscountConfiguration",
	       ap.discount_configuration_id AS "discountConfigurationId",
       EXISTS(SELECT 1 FROM condo_owner_balance_applications oba WHERE oba.payment_id = ap.id) AS "paidByBalance",
       ap.data_origin            AS "dataOrigin",
	       ap.data_origin = 'LEGACY' AS "isLegacy",
	       ap.is_historical         AS "isHistorical",
	       CASE WHEN ap.data_origin = 'LEGACY' THEN $2 ELSE NULL END AS "legacyNotice",
	       COALESCE(mpp.count, 0)::int AS "moraPaymentProofsCount",
       COALESCE(pr.count, 0)::int AS "paymentRecordsCount",
       COALESCE(mpp.count, 0) > 0 AS "wasOverdue",
       COALESCE(mpp.rows, '[]'::json) AS "moraPaymentProofs",
       COALESCE(pr.rows, '[]'::json) AS "paymentRecords",
       ap.status,
       ap.notes,
       ap.email_send_status      AS "emailSendStatus",
       ap.email_dispatch_id      AS "emailDispatchId",
       ap.email_batch_id         AS "emailBatchId",
       ap.email_sent_at          AS "emailSentAt",
       ap.email_last_attempt_at  AS "emailLastAttemptAt",
       ap.email_attempt_count    AS "emailAttemptCount",
       ap.email_last_error       AS "emailLastError",
       ap.email_sent_by          AS "emailSentBy",
       ap.email_last_recipient   AS "emailLastRecipient",
       ap.created_at             AS "createdAt",
       ap.updated_at             AS "updatedAt",
       JSON_BUILD_OBJECT(
         'id',             o.id,
         'fullName',       o.name,
         'apartmentNumber',o.unit_number,
         'participationPct', o.participation_pct::float,
         'fixedFeeOverride', o.fixed_fee_override::float,
         'fixedFeeNotes', o.fixed_fee_notes,
         'moraAmount',     o.mora_amount::float,
         'email',          o.email
       ) AS owner,
       JSON_BUILD_OBJECT(
         'id', cep.id,
         'month', cep.month,
         'year', cep.year,
         'status', cep.status
       ) AS period,
       COALESCE(ex.extras, '[]'::json) AS extras
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     LEFT JOIN extras ex ON ex.payment_id = ap.id
     LEFT JOIN mora_payment_proofs mpp ON mpp.payment_id = ap.id
     LEFT JOIN payment_records pr ON pr.payment_id = ap.id
     WHERE ap.id = $1`,
	    [paymentId, LEGACY_DATA_NOTICE]
	  );
  return rows[0] || null;
}

async function getPaymentRecordReceiptData(recordId) {
  await ensureCondoBrandingConfigSchema();
  await ensureOwnerBalanceSchema();
  const { rows } = await query(
    `SELECT pr.id, pr.transaction_id AS "paymentTransactionId",
            pr.payment_id AS "paymentId", pr.owner_id AS "ownerId", pr.period_id AS "periodId",
            pr.amount::float AS amount, pr.amount_for_period::float AS "amountForPeriod",
            pr.amount_for_mora::float AS "amountForMora", pr.payment_date AS "paymentDate",
            COALESCE((SELECT SUM(b.original_amount) FROM condo_owner_balances b WHERE b.source_transaction_id = pr.transaction_id), 0)::float AS "amountForBalance",
            pr.proof_url AS "proofUrl", pr.proof_public_id AS "proofPublicId",
            pr.notes, pr.source_type AS "sourceType", pr.source_reference AS "sourceReference",
            pr.created_at AS "createdAt", tx.receipt_number AS "receiptNumber",
            registered_user.email AS "registeredByName",
            o.name AS "ownerName", o.email AS "ownerEmail", o.unit_number AS "unitNumber",
            cep.month, cep.year,
            cfg.name AS "condoName", cfg.admin_email AS "condoAdminEmail",
            cfg.module_label AS "moduleLabel",
            cfg.legal_name AS "legalName", cfg.logo_url AS "logoUrl",
            COALESCE(o.unit_label_override, cfg.unit_label) AS "unitLabel",
            COALESCE(o.unit_label_override, cfg.unit_label_short) AS "unitLabelShort"
     FROM aliquot_payment_records pr
     JOIN condo_owners o ON o.id = pr.owner_id
     JOIN condo_expense_periods cep ON cep.id = pr.period_id
     LEFT JOIN aliquot_payment_transactions tx ON tx.id = pr.transaction_id
     LEFT JOIN users registered_user ON registered_user.id = COALESCE(tx.registered_by, pr.registered_by)
     LEFT JOIN condo_config cfg ON TRUE
     WHERE pr.id = $1`,
    [recordId]
  );
  const record = rows[0];
  if (!record) return null;
  const moraRes = await query(
    `SELECT mr.id, mr.amount::float AS amount, mr.payment_date AS "paymentDate",
            mr.debt_payment_id AS "debtPaymentId",
            debt_period.month AS "debtMonth", debt_period.year AS "debtYear",
            (debt_payment.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
            ), 0))::float AS "debtTotalAmount",
            GREATEST(0, debt_payment.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
            ), 0) - debt_payment.paid_amount)::float AS "debtCurrentPending"
     FROM mora_payment_records mr
     LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
     LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
     WHERE mr.aliquot_payment_record_id = $1
     ORDER BY debt_period.year ASC NULLS LAST, debt_period.month ASC NULLS LAST, mr.created_at ASC`,
    [recordId]
  );
  return {
    record: {
      ...record,
      sourceLabel: paymentSourceLabel(record.sourceType),
      paidPeriods: Number(record.amountForPeriod || 0) > 0
        ? [{
            month: record.month,
            year: record.year,
            amount: record.amountForPeriod,
          }]
        : [],
    },
    appliedMoraPeriods: moraRes.rows,
  };
}

async function getPaymentTransactionReceiptData(transactionId) {
  await ensureCondoBrandingConfigSchema();
  await ensureOwnerBalanceSchema();
  await ensureAgreementInitialPaymentSchema();
  const { rows } = await query(
    `SELECT tx.id, tx.receipt_number AS "receiptNumber",
            tx.owner_id AS "ownerId",
            tx.amount::float AS amount,
            COALESCE((
              SELECT SUM(pr.amount_for_period)::float
              FROM aliquot_payment_records pr
              WHERE pr.transaction_id = tx.id AND pr.source_type <> 'BALANCE'
            ), 0)::float AS "amountForPeriod",
            COALESCE((
              SELECT SUM(mr.amount)::float
              FROM mora_payment_records mr
              WHERE mr.transaction_id = tx.id
            ), (
              SELECT SUM(pr.amount_for_mora)::float
              FROM aliquot_payment_records pr
              WHERE pr.transaction_id = tx.id
            ), 0)::float AS "amountForMora",
            COALESCE((SELECT SUM(b.original_amount) FROM condo_owner_balances b WHERE b.source_transaction_id = tx.id), 0)::float AS "amountForBalance",
            COALESCE((SELECT ipt.amount FROM condo_payment_agreement_initial_payment_transactions ipt WHERE ipt.transaction_id=tx.id), 0)::float AS "amountForAgreementInitial",
            (SELECT a.agreement_number FROM condo_payment_agreement_initial_payment_transactions ipt JOIN condo_payment_agreements a ON a.id=ipt.agreement_id WHERE ipt.transaction_id=tx.id) AS "initialAgreementNumber",
            tx.payment_date AS "paymentDate",
            tx.proof_url AS "proofUrl",
            tx.proof_public_id AS "proofPublicId",
            tx.notes,
            tx.source_type AS "sourceType",
            tx.source_reference AS "sourceReference",
            tx.created_at AS "createdAt", registered_user.email AS "registeredByName",
            o.name AS "ownerName", o.email AS "ownerEmail", o.unit_number AS "unitNumber",
            primary_period.month, primary_period.year,
            cfg.name AS "condoName", cfg.admin_email AS "condoAdminEmail",
            cfg.module_label AS "moduleLabel",
            cfg.legal_name AS "legalName", cfg.logo_url AS "logoUrl",
            COALESCE(o.unit_label_override, cfg.unit_label) AS "unitLabel",
            COALESCE(o.unit_label_override, cfg.unit_label_short) AS "unitLabelShort"
     FROM aliquot_payment_transactions tx
     JOIN condo_owners o ON o.id = tx.owner_id
     LEFT JOIN users registered_user ON registered_user.id = tx.registered_by
     LEFT JOIN condo_config cfg ON TRUE
     LEFT JOIN LATERAL (
       SELECT cep.month, cep.year
       FROM aliquot_payment_records pr
       JOIN condo_expense_periods cep ON cep.id = pr.period_id
       WHERE pr.transaction_id = tx.id
       ORDER BY cep.year ASC, cep.month ASC
       LIMIT 1
     ) primary_period ON TRUE
     WHERE tx.id = $1`,
    [transactionId]
  );
  const record = rows[0];
  if (!record) return null;
  const periodRes = await query(
    `SELECT pr.id, pr.amount_for_period::float AS amount,
            cep.month, cep.year
     FROM aliquot_payment_records pr
     JOIN condo_expense_periods cep ON cep.id = pr.period_id
     WHERE pr.transaction_id = $1 AND pr.amount_for_period > 0 AND pr.source_type <> 'BALANCE'
     ORDER BY cep.year ASC, cep.month ASC, pr.created_at ASC`,
    [transactionId]
  );
  const moraRes = await query(
    `SELECT mr.id, mr.amount::float AS amount, mr.payment_date AS "paymentDate",
            mr.debt_payment_id AS "debtPaymentId",
            debt_period.month AS "debtMonth", debt_period.year AS "debtYear",
            (debt_payment.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
            ), 0))::float AS "debtTotalAmount",
            GREATEST(0, debt_payment.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
            ), 0) - debt_payment.paid_amount)::float AS "debtCurrentPending"
     FROM mora_payment_records mr
     LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
     LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
     WHERE mr.transaction_id = $1
     ORDER BY debt_period.year ASC NULLS LAST, debt_period.month ASC NULLS LAST, mr.created_at ASC`,
    [transactionId]
  );
  return {
    record: { ...record, sourceLabel: paymentSourceLabel(record.sourceType), paidPeriods: periodRes.rows },
    appliedMoraPeriods: moraRes.rows,
  };
}

async function buildAliquotEmailAttachments(payment, sharedPeriodPdfs = null, { includeBalance = true } = {}) {
  const extras = await getPaymentExtras(payment.id);
  const moraDebts = await getOwnerMoraDebts(payment.owner_id, payment.owner_mora_amount);
  payment.extras = extras;
  const periodSummaryData = sharedPeriodPdfs?.periodSummaryData ||
    await getPeriodSummaryPdfData(payment.period_id);
  const unitSlug = String(periodSummaryData.unitLabelShort || 'unidad')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unidad';

  const attachments = [
    {
      filename: `resumen-alicuota-${unitSlug}-${payment.unit_number}-${payment.year}-${String(payment.month).padStart(2, '0')}.pdf`,
      content: await generateAliquotEmailSummaryPdf({ ...periodSummaryData, payment, extras, moraDebts }),
      contentType: 'application/pdf',
    }
  ];

  if (includeBalance) {
    const previous = previousMonthOf(payment.year, payment.month);
    const previousBalancePdf = sharedPeriodPdfs?.previousBalancePdf ||
      await buildBalancePdfBuffer(previous);
    attachments.push({
      filename: `balance-periodo-anterior-${previous.year}-${String(previous.month).padStart(2, '0')}.pdf`,
      content: previousBalancePdf,
      contentType: 'application/pdf',
    });
  }

  return attachments;
}

// ── Períodos ──────────────────────────────────────────────────

// GET /condominium/periods
router.get('/periods', authorizePermission('condo_periods.view'), async (_req, res) => {
  success(res, await getCondoPeriodsCached());
});

// GET /condominium/periods/:id
router.get('/periods/:id', authorizeAnyPermission('condo_period_detail.view', 'condo_periods.view'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  await ensureOwnerBalanceSchema();
  await ensureDiscountConfigurationSchema();
  const periodRes = await query(
    `WITH config_origin AS (
       SELECT operation_start_date FROM condo_config LIMIT 1
     )
     SELECT cep.*,
            CASE
              WHEN config_origin.operation_start_date IS NOT NULL
               AND MAKE_DATE(cep.year::int, cep.month::int, 1) < config_origin.operation_start_date
                THEN 'LEGACY'
              WHEN config_origin.operation_start_date IS NOT NULL THEN 'NUBBIK'
              ELSE cep.data_origin
            END AS "dataOrigin",
            CASE
              WHEN config_origin.operation_start_date IS NOT NULL
                THEN MAKE_DATE(cep.year::int, cep.month::int, 1) < config_origin.operation_start_date
              ELSE cep.data_origin = 'LEGACY'
            END AS "isLegacy",
            CASE
              WHEN config_origin.operation_start_date IS NOT NULL
               AND MAKE_DATE(cep.year::int, cep.month::int, 1) < config_origin.operation_start_date
                THEN $2
              ELSE NULL
            END AS "legacyNotice"
     FROM condo_expense_periods cep
     CROSS JOIN config_origin
     WHERE cep.id = $1`,
    [req.params.id, LEGACY_DATA_NOTICE]
  );
  if (!periodRes.rows[0]) throw new AppError('Período no encontrado', 404);

  const paymentsRes = await query(
    `WITH extras AS (
     SELECT payment_id,
              COALESCE(SUM(amount), 0)::numeric AS extras_total,
              JSON_AGG(
                JSON_BUILD_OBJECT(
                  'id',        id,
                  'amount',    amount::float,
                  'notes',     notes,
                  'createdAt', created_at
                ) ORDER BY created_at
              ) AS extras
       FROM aliquot_payment_extras
       WHERE payment_id IN (SELECT id FROM aliquot_payments WHERE period_id = $1)
       GROUP BY payment_id
     ),
     payment_record_counts AS (
       SELECT payment_id, COUNT(*)::int AS payment_records_count
       FROM aliquot_payment_records
       WHERE period_id = $1
       GROUP BY payment_id
     ),
     mora_payment_counts AS (
       SELECT debt_payment_id AS payment_id, COUNT(*)::int AS mora_payment_proofs_count
       FROM mora_payment_records
       WHERE debt_payment_id IN (SELECT id FROM aliquot_payments WHERE period_id = $1)
       GROUP BY debt_payment_id
     )
     SELECT
       ap.id,
       ap.period_id              AS "periodId",
       ap.owner_id               AS "ownerId",
       ap.aliquot_amount::float  AS "aliquotAmount",
       ap.mora_at_billing::float AS "moraAtBilling",
       COALESCE(ex.extras_total, 0)::float AS "extrasTotal",
       (ap.aliquot_amount + COALESCE(ex.extras_total, 0))::float AS "totalDue",
       ap.paid_amount::float     AS "amountPaid",
       ap.payment_date           AS "paymentDate",
       ap.proof_url              AS "proofUrl",
       ap.proof_public_id        AS "proofPublicId",
	       ap.paid_by_advance       AS "paidByAdvance",
	       ap.advance_payment_id    AS "advancePaymentId",
	       ap.paid_by_discount_configuration AS "paidByDiscountConfiguration",
	       ap.discount_configuration_id AS "discountConfigurationId",
       EXISTS(SELECT 1 FROM condo_owner_balance_applications oba WHERE oba.payment_id = ap.id) AS "paidByBalance",
       ap.data_origin            AS "dataOrigin",
	       ap.data_origin = 'LEGACY' AS "isLegacy",
	       CASE WHEN ap.data_origin = 'LEGACY' THEN $2 ELSE NULL END AS "legacyNotice",
	       COALESCE(mpc.mora_payment_proofs_count, 0)::int AS "moraPaymentProofsCount",
       COALESCE(prc.payment_records_count, 0)::int AS "paymentRecordsCount",
       COALESCE(mpc.mora_payment_proofs_count, 0) > 0 AS "wasOverdue",
       '[]'::json                AS "moraPaymentProofs",
       '[]'::json                AS "paymentRecords",
       ap.status,
       ap.notes,
       ap.email_send_status      AS "emailSendStatus",
       ap.email_dispatch_id      AS "emailDispatchId",
       ap.email_batch_id         AS "emailBatchId",
       ap.email_sent_at          AS "emailSentAt",
       ap.email_last_attempt_at  AS "emailLastAttemptAt",
       ap.email_attempt_count    AS "emailAttemptCount",
       ap.email_last_error       AS "emailLastError",
       ap.email_sent_by          AS "emailSentBy",
       ap.email_last_recipient   AS "emailLastRecipient",
       ap.created_at             AS "createdAt",
       ap.updated_at             AS "updatedAt",
       JSON_BUILD_OBJECT(
         'id',             o.id,
         'fullName',       o.name,
         'apartmentNumber',o.unit_number,
         'participationPct', o.participation_pct::float,
         'fixedFeeOverride', o.fixed_fee_override::float,
         'fixedFeeNotes', o.fixed_fee_notes,
         'moraAmount',     o.mora_amount::float,
         'email',          o.email
       ) AS owner,
       COALESCE(ex.extras, '[]'::json) AS extras
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     LEFT JOIN extras ex ON ex.payment_id = ap.id
     LEFT JOIN payment_record_counts prc ON prc.payment_id = ap.id
     LEFT JOIN mora_payment_counts mpc ON mpc.payment_id = ap.id
     WHERE ap.period_id = $1
     ORDER BY o.unit_number`,
	    [req.params.id, LEGACY_DATA_NOTICE]
	  );

  const provisionsRes = await query(
    `SELECT
       fe.id,
       fe.provision_id AS "provisionId",
       COALESCE(pc.name, fe.fund_type) AS name,
       fe.amount::float AS amount,
       fe.description,
       fe.created_at AS "createdAt"
     FROM condo_fund_entries fe
     LEFT JOIN provision_catalog pc ON pc.id = fe.provision_id
     WHERE fe.period_id = $1 AND fe.entry_type = 'PROVISION'
     ORDER BY fe.created_at ASC`,
    [req.params.id]
  );

  const fixedFees = effectiveBillingMode(periodRes.rows[0]) === 'FIXED_FEE'
    ? await getFixedFeesForPeriod(req.params.id)
    : [];
  const fixedFeeTotal = fixedFees.reduce((sum, row) => sum + Number(row.amount || 0), 0);

  success(res, {
    ...periodRes.rows[0],
    fixed_fee_total: fixedFeeTotal,
    payments: paymentsRes.rows,
    provisions: provisionsRes.rows,
    fixedFees,
  });
});

// POST /condominium/periods
router.post('/periods', authorizePermission('condo_periods.create'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  const data = z.object({
    month:            z.number().int().min(1).max(12),
    year:             z.number().int().min(1990),
    periodType:       z.enum(['REGULAR','EXTRAORDINARY']).default('REGULAR'),
    // Lista de ítems con montos explícitos (nueva UI)
    items:            z.array(z.object({
      expenseItemId: z.string().nullable().optional(),
      name:          z.string().min(1).default('Gasto'),
      category:      z.enum(['MAINTENANCE','SECURITY','CLEANING','UTILITIES','ADMINISTRATION','OTHER']).default('OTHER'),
      expenseType:   z.enum(['FIXED','VARIABLE']).default('FIXED'),
      amount:        z.number().min(0),
    })).optional(),
    // Campos legacy para compatibilidad
    variableExpenses: z.number().min(0).default(0),
    variableNotes:    z.string().optional(),
    notes:            z.string().optional(),
    periodConcept:    z.string().min(1).max(200).optional(),
    defaultFixedFee:  z.number().min(0).optional(),
    // Provisiones seleccionadas (IDs del catálogo). Si se omite → todas las activas.
    provisionIds:     z.array(z.string()).optional(),
    // Montos para provisiones VARIABLE (provision_id → amount)
    provisionAmounts: z.record(z.string(), z.number().min(0)).optional(),
  }).parse(req.body);

  const configRes = await query('SELECT * FROM condo_config LIMIT 1');
  const cfg = configRes.rows[0];
  if (!cfg) throw new AppError('Configure la administración primero', 400);

  const periodId = newId();
  const billingMode = data.periodType === 'EXTRAORDINARY' ? 'FIXED_FEE' : effectiveBillingMode(cfg);
  const defaultFixedFee = data.defaultFixedFee ?? (parseFloat(cfg.default_fixed_fee) || 0);
  const dataOrigin = dataOriginForPeriod(data.month, data.year, cfg.operation_start_date);
  const periodConcept = data.periodConcept ||
    (data.periodType === 'EXTRAORDINARY' ? 'Alícuota extraordinaria' : 'Gastos Comunes (Alicuota Ordinaria)');
  let snapshotItems = [];

  if (billingMode === 'FIXED_FEE') {
    if (defaultFixedFee <= 0) throw new AppError('Configura una cuota fija mensual mayor a cero', 400);
  } else if (data.items && data.items.length > 0) {
    // Usar los ítems enviados por la UI (con montos ya decididos por el usuario)
    snapshotItems = data.items.map(i => ({
      expenseItemId: i.expenseItemId ?? null,
      name:          i.name,
      category:      i.category,
      expenseType:   i.expenseType,
      amount:        parseFloat(String(i.amount)) || 0,
    }));
  } else {
    // Fallback: ítems activos y recurrentes del catálogo
    const itemsRes = await query(
      `SELECT * FROM condo_expense_items WHERE is_active = TRUE AND is_recurring = TRUE ORDER BY display_order, created_at`
    );
    if (itemsRes.rows.length > 0) {
      snapshotItems = itemsRes.rows.map(r => ({
        expenseItemId: r.id,
        name:          r.name,
        category:      r.category,
        expenseType:   r.expense_type,
        amount:        parseFloat(r.amount),
      }));
    } else {
      // Fallback final: condo_config
      const cfgItems = [
        { expenseItemId: null, name: 'Mantenimiento', category: 'MAINTENANCE', expenseType: 'FIXED', amount: parseFloat(cfg.fixed_maintenance) || 0 },
        { expenseItemId: null, name: 'Seguridad',     category: 'SECURITY',    expenseType: 'FIXED', amount: parseFloat(cfg.fixed_security)    || 0 },
        { expenseItemId: null, name: 'Limpieza',      category: 'CLEANING',    expenseType: 'FIXED', amount: parseFloat(cfg.fixed_cleaning)    || 0 },
        { expenseItemId: null, name: 'Otros',         category: 'OTHER',       expenseType: 'FIXED', amount: parseFloat(cfg.fixed_other)       || 0 },
      ];
      snapshotItems = cfgItems.filter(i => i.amount > 0);
    }
    if (data.variableExpenses > 0) {
      snapshotItems.push({
        expenseItemId: null, name: 'Gastos variables',
        category: 'OTHER', expenseType: 'VARIABLE', amount: data.variableExpenses,
      });
    }
  }

  // Calcular totales por categoría (para las columnas legacy del período)
  // Solo items de tipo FIXED para evitar doble conteo con variable_expenses
  const sumCat = (cat) => snapshotItems.filter(i => i.category === cat && i.expenseType === 'FIXED').reduce((s, i) => s + i.amount, 0);
  const fixedMaintenance = sumCat('MAINTENANCE');
  const fixedSecurity    = sumCat('SECURITY');
  const fixedCleaning    = sumCat('CLEANING');
  const fixedOther       = snapshotItems
    .filter(i => i.expenseType === 'FIXED' && !['MAINTENANCE','SECURITY','CLEANING'].includes(i.category))
    .reduce((s, i) => s + i.amount, 0);
  const variableTotal  = snapshotItems.filter(i => i.expenseType === 'VARIABLE').reduce((s, i) => s + i.amount, 0);
  const totalExpenses  = snapshotItems.reduce((s, i) => s + i.amount, 0);

  const client = await getClient();
  try {
    await client.query('BEGIN');

    // Calcular provisiones desde el catálogo (activas y en la selección del usuario)
    const hasProvisionSelection = billingMode !== 'FIXED_FEE' && Array.isArray(data.provisionIds);
    const provFilter = hasProvisionSelection
      ? `AND id = ANY($1)`
      : '';
    const provParams = hasProvisionSelection
      ? [data.provisionIds]
      : [];
    const provCatalog = billingMode === 'FIXED_FEE'
      ? { rows: [] }
      : await query(
          `SELECT * FROM provision_catalog WHERE is_active = TRUE ${provFilter} ORDER BY sort_order, created_at`,
          provParams
        );
    const nonPercentageProvisionTotal = provCatalog.rows.reduce((sum, p) => {
      const pVal = parseFloat(p.value) || 0;
      if (p.calc_type === 'FIXED') return sum + pVal;
      if (p.calc_type === 'VARIABLE') {
        const overrideAmt = data.provisionAmounts?.[p.id];
        return sum + (overrideAmt != null ? parseFloat(String(overrideAmt)) || 0 : 0);
      }
      return sum;
    }, 0);
    const percentageBase = totalExpenses + nonPercentageProvisionTotal;
    const provisionResults = provCatalog.rows.map(p => {
      const pVal = parseFloat(p.value) || 0;
      let amount;
      if (p.calc_type === 'FIXED') {
        amount = Math.round(pVal * 100) / 100;
      } else if (p.calc_type === 'VARIABLE') {
        const overrideAmt = data.provisionAmounts?.[p.id];
        amount = overrideAmt != null ? Math.round(overrideAmt * 100) / 100 : 0;
      } else {
        amount = Math.round(percentageBase * pVal / 100 * 100) / 100;
      }
      return { ...p, calculatedAmount: amount };
    });
    const totalProvisions = Math.round(provisionResults.reduce((s, p) => s + p.calculatedAmount, 0) * 100) / 100;
    const grandTotal      = totalExpenses + totalProvisions;

    // Valores legacy para compatibilidad con balance report
    const capitalReserve   = totalProvisions;
    const badDebtProvision = 0;

    const { rows } = await client.query(
      `INSERT INTO condo_expense_periods
         (id, month, year, fixed_maintenance, fixed_security, fixed_cleaning, fixed_other,
          variable_expenses, variable_notes, total_expenses,
          capital_reserve, bad_debt_provision, total_provisions, grand_total,
          billing_mode, default_fixed_fee, period_type, period_concept, data_origin, notes, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21) RETURNING *`,
      [
        periodId, data.month, data.year,
        fixedMaintenance, fixedSecurity, fixedCleaning, fixedOther,
        variableTotal, data.variableNotes || null, totalExpenses,
        capitalReserve, badDebtProvision, totalProvisions, grandTotal,
        billingMode, defaultFixedFee, data.periodType, periodConcept, dataOrigin, data.notes || null, req.user.id,
      ]
    );

    for (const item of snapshotItems) {
      if (item.amount <= 0) continue;
      await client.query(
        `INSERT INTO condo_period_expense_items
           (id, period_id, expense_item_id, name, category, expense_type, amount, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
        [newId(), periodId, item.expenseItemId, item.name, item.category, item.expenseType, item.amount, req.user.id]
      );
    }

    // Crear entradas del libro auxiliar de fondos (misma transacción)
    for (const p of provisionResults) {
      if (p.calculatedAmount <= 0) continue;
      await client.query(
        `INSERT INTO condo_fund_entries
           (id, fund_type, provision_id, amount, entry_type, period_id, description, registered_by, created_by, updated_by)
         VALUES ($1,'PROVISION',$2,$3,'PROVISION',$4,$5,$6,$6,$6)`,
        [newId(), p.id, p.calculatedAmount, periodId,
         `Provisión ${p.name} — Período ${data.month}/${data.year}`, req.user.id]
      );
    }

    if (billingMode === 'FIXED_FEE') {
      await seedFixedFeesForPeriod(client, {
        periodId,
        defaultFixedFee,
        userId: req.user.id,
        replaceNonOverrides: true,
        useOwnerOverrides: data.periodType !== 'EXTRAORDINARY',
      });
    }

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, rows[0], 201);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// PATCH /condominium/periods/:id — editar período en borrador
router.patch('/periods/:id', authorizePermission('condo_periods.update'), async (req, res) => {
  const data = z.object({
    month:            z.number().int().min(1).max(12),
    year:             z.number().int().min(1990),
    items:            z.array(z.object({
      expenseItemId: z.string().nullable().optional(),
      name:          z.string().min(1).default('Gasto'),
      category:      z.enum(['MAINTENANCE','SECURITY','CLEANING','UTILITIES','ADMINISTRATION','OTHER']).default('OTHER'),
      expenseType:   z.enum(['FIXED','VARIABLE']).default('FIXED'),
      amount:        z.number().min(0),
    })).optional().default([]),
    variableNotes:    z.string().optional(),
    notes:            z.string().optional(),
    defaultFixedFee:  z.number().min(0).optional(),
    provisionIds:     z.array(z.string()).optional(),
    provisionAmounts: z.record(z.string(), z.number().min(0)).optional(),
  }).parse(req.body);

  const snapshotItems = data.items.map(i => ({
    expenseItemId: i.expenseItemId ?? null,
    name:          i.name,
    category:      i.category,
    expenseType:   i.expenseType,
    amount:        parseFloat(String(i.amount)) || 0,
  })).filter(i => i.amount > 0);

  const sumCat = (cat) => snapshotItems.filter(i => i.category === cat && i.expenseType === 'FIXED').reduce((s, i) => s + i.amount, 0);
  const fixedMaintenance = sumCat('MAINTENANCE');
  const fixedSecurity    = sumCat('SECURITY');
  const fixedCleaning    = sumCat('CLEANING');
  const fixedOther       = snapshotItems
    .filter(i => i.expenseType === 'FIXED' && !['MAINTENANCE','SECURITY','CLEANING'].includes(i.category))
    .reduce((s, i) => s + i.amount, 0);
  const variableTotal  = snapshotItems.filter(i => i.expenseType === 'VARIABLE').reduce((s, i) => s + i.amount, 0);
  const totalExpenses  = snapshotItems.reduce((s, i) => s + i.amount, 0);

  const client = await getClient();
  try {
    await client.query('BEGIN');

    const periodRes = await client.query('SELECT * FROM condo_expense_periods WHERE id = $1 FOR UPDATE', [req.params.id]);
    const period = periodRes.rows[0];
    if (!period) throw new AppError('Período no encontrado', 404);
    if (period.status !== 'DRAFT') throw new AppError('Solo se pueden editar períodos en borrador', 400);
    const billingMode = effectiveBillingMode(period);
    const defaultFixedFee = data.defaultFixedFee ?? (parseFloat(period.default_fixed_fee) || 0);
    const periodConcept = data.periodConcept || period.period_concept || (
      isExtraordinaryPeriod(period) ? 'Alícuota extraordinaria' : 'Gastos Comunes (Alicuota Ordinaria)'
    );
    if (billingMode === 'FIXED_FEE' && defaultFixedFee <= 0) {
      throw new AppError('Configura una cuota fija mensual mayor a cero', 400);
    }
    if (billingMode !== 'FIXED_FEE' && !snapshotItems.length) {
      throw new AppError('Agrega al menos un gasto con monto mayor a cero', 400);
    }

    const hasProvisionSelection = billingMode !== 'FIXED_FEE' && Array.isArray(data.provisionIds);
    const provCatalog = hasProvisionSelection && data.provisionIds.length
      ? await client.query(
          `SELECT * FROM provision_catalog WHERE id = ANY($1) ORDER BY sort_order, created_at`,
          [data.provisionIds]
        )
      : { rows: [] };
    const nonPercentageProvisionTotal = provCatalog.rows.reduce((sum, p) => {
      const pVal = parseFloat(p.value) || 0;
      if (p.calc_type === 'FIXED') return sum + pVal;
      if (p.calc_type === 'VARIABLE') {
        const overrideAmt = data.provisionAmounts?.[p.id];
        return sum + (overrideAmt != null ? parseFloat(String(overrideAmt)) || 0 : 0);
      }
      return sum;
    }, 0);
    const percentageBase = totalExpenses + nonPercentageProvisionTotal;
    const provisionResults = provCatalog.rows.map(p => {
      const pVal = parseFloat(p.value) || 0;
      let amount;
      if (p.calc_type === 'FIXED') {
        amount = Math.round(pVal * 100) / 100;
      } else if (p.calc_type === 'VARIABLE') {
        const overrideAmt = data.provisionAmounts?.[p.id];
        amount = overrideAmt != null ? Math.round(overrideAmt * 100) / 100 : 0;
      } else {
        amount = Math.round(percentageBase * pVal / 100 * 100) / 100;
      }
      return { ...p, calculatedAmount: amount };
    });
    const totalProvisions = Math.round(provisionResults.reduce((s, p) => s + p.calculatedAmount, 0) * 100) / 100;
    const grandTotal      = totalExpenses + totalProvisions;

    const { rows } = await client.query(
      `UPDATE condo_expense_periods
       SET month = $2,
           year = $3,
           fixed_maintenance = $4,
           fixed_security = $5,
           fixed_cleaning = $6,
           fixed_other = $7,
           variable_expenses = $8,
           variable_notes = $9,
           total_expenses = $10,
           capital_reserve = $11,
           bad_debt_provision = $12,
           total_provisions = $13,
           grand_total = $14,
           default_fixed_fee = $15,
           period_concept = $16,
           notes = $17,
           updated_by = $18
       WHERE id = $1
       RETURNING *`,
      [
        req.params.id, data.month, data.year,
        fixedMaintenance, fixedSecurity, fixedCleaning, fixedOther,
        variableTotal, data.variableNotes || null, totalExpenses,
        totalProvisions, 0, totalProvisions, grandTotal,
        defaultFixedFee, periodConcept, data.notes || null, req.user.id,
      ]
    );

    await client.query('DELETE FROM condo_period_expense_items WHERE period_id = $1', [req.params.id]);
    await client.query(
      `DELETE FROM condo_fund_entries
       WHERE period_id = $1 AND entry_type = 'PROVISION'`,
      [req.params.id]
    );

    for (const item of snapshotItems) {
      await client.query(
        `INSERT INTO condo_period_expense_items
           (id, period_id, expense_item_id, name, category, expense_type, amount, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
        [newId(), req.params.id, item.expenseItemId, item.name, item.category, item.expenseType, item.amount, req.user.id]
      );
    }

    for (const p of provisionResults) {
      if (p.calculatedAmount <= 0) continue;
      await client.query(
        `INSERT INTO condo_fund_entries
           (id, fund_type, provision_id, amount, entry_type, period_id, description, registered_by, created_by, updated_by)
         VALUES ($1,'PROVISION',$2,$3,'PROVISION',$4,$5,$6,$6,$6)`,
        [newId(), p.id, p.calculatedAmount, req.params.id,
         `Provisión ${p.name} — Período ${data.month}/${data.year}`, req.user.id]
      );
    }

    if (billingMode === 'FIXED_FEE') {
      await seedFixedFeesForPeriod(client, {
        periodId: req.params.id,
        defaultFixedFee,
        userId: req.user.id,
        useOwnerOverrides: !isExtraordinaryPeriod(period),
      });
    }

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// GET /condominium/periods/:id/expense-items — ítems de gasto del período
router.get('/periods/:id/expense-items', authorizeAnyPermission('condo_period_detail.view', 'condo_periods.view'), async (req, res) => {
  const { rows } = await query(
    `SELECT id, expense_item_id AS "expenseItemId", name, category,
            expense_type AS "expenseType", amount::float, notes, created_at AS "createdAt"
     FROM condo_period_expense_items
     WHERE period_id = $1
     ORDER BY expense_type DESC, amount DESC`,
    [req.params.id]
  );
  success(res, rows);
});

// GET /condominium/periods/:id/fixed-fees — snapshot de cuotas fijas del período
router.get('/periods/:id/fixed-fees', authorizeAnyPermission('condo_period_detail.view', 'condo_periods.view'), async (req, res) => {
  const periodRes = await query('SELECT * FROM condo_expense_periods WHERE id = $1', [req.params.id]);
  const period = periodRes.rows[0];
  if (!period) throw new AppError('Período no encontrado', 404);
  if (effectiveBillingMode(period) !== 'FIXED_FEE') {
    throw new AppError('Este período no usa cuota fija', 400);
  }
  success(res, await getFixedFeesForPeriod(req.params.id));
});

// PATCH /condominium/periods/:id/fixed-fees — editar cuotas fijas en borrador
router.patch('/periods/:id/fixed-fees', authorizeAnyPermission('condo_period_detail.update', 'condo_periods.update'), async (req, res) => {
  const data = z.object({
    defaultFixedFee: z.number().min(0).optional(),
    fees: z.array(z.object({
      ownerId: z.string().min(1),
      amount:  z.number().min(0),
      notes:   z.string().nullable().optional(),
    })).default([]),
  }).parse(req.body);

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const periodRes = await client.query('SELECT * FROM condo_expense_periods WHERE id = $1 FOR UPDATE', [req.params.id]);
    const period = periodRes.rows[0];
    if (!period) throw new AppError('Período no encontrado', 404);
    if (effectiveBillingMode(period) !== 'FIXED_FEE') throw new AppError('Este período no usa cuota fija', 400);
    if (period.status !== 'DRAFT') throw new AppError('Solo se pueden editar cuotas en períodos en borrador', 400);

    const defaultFixedFee = data.defaultFixedFee ?? (parseFloat(period.default_fixed_fee) || 0);
    if (defaultFixedFee <= 0) throw new AppError('Configura una cuota fija mensual mayor a cero', 400);

    if (data.defaultFixedFee !== undefined) {
      await client.query(
        'UPDATE condo_expense_periods SET default_fixed_fee = $1, updated_by = $2 WHERE id = $3',
        [defaultFixedFee, req.user.id, period.id]
      );
    }

    await seedFixedFeesForPeriod(client, {
      periodId: period.id,
      defaultFixedFee,
      userId: req.user.id,
      useOwnerOverrides: !isExtraordinaryPeriod(period),
    });

    for (const fee of data.fees) {
      await client.query(
        `INSERT INTO condo_period_fixed_fees
           (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,'PERIOD_OVERRIDE',$5,$6,$6)
         ON CONFLICT (period_id, owner_id) DO UPDATE SET
           amount = EXCLUDED.amount,
           source = 'PERIOD_OVERRIDE',
           notes = EXCLUDED.notes,
           updated_by = EXCLUDED.updated_by`,
        [newId(), period.id, fee.ownerId, fee.amount, fee.notes || null, req.user.id]
      );
    }

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, await getFixedFeesForPeriod(req.params.id));
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/periods/:id/generate — generar alícuotas
router.post('/periods/:id/generate', authorizeAnyPermission('condo_period_detail.generate', 'condo_periods.generate'), async (req, res) => {
  const periodRes = await query('SELECT * FROM condo_expense_periods WHERE id = $1', [req.params.id]);
  const period = periodRes.rows[0];
  if (!period) throw new AppError('Período no encontrado', 404);
  if (period.status !== 'DRAFT') throw new AppError('Solo se pueden generar alícuotas desde un período en borrador', 400);

  const billingMode = effectiveBillingMode(period);
  const ownersSummaryRes = await query(
    `SELECT COUNT(*)::int AS count,
            COALESCE(SUM(participation_pct), 0)::float AS total_pct
     FROM condo_owners
     WHERE is_active = TRUE`
  );
  const ownersSummary = ownersSummaryRes.rows[0] || { count: 0, total_pct: 0 };
  if (!ownersSummary.count) throw new AppError('No hay propietarios activos', 400);

  if (billingMode !== 'FIXED_FEE') {
    // Validar suma 100% solo para edificios por porcentaje.
    const totalPct = Number(ownersSummary.total_pct || 0);
    if (Math.abs(totalPct - 100) > 0.01) {
      throw new AppError(`Suma de porcentajes es ${totalPct.toFixed(4)}% — debe ser 100%`, 400);
    }
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');

    let generatedCount = 0;
    if (billingMode === 'FIXED_FEE') {
      const defaultFixedFee = parseFloat(period.default_fixed_fee) || 0;
      if (defaultFixedFee <= 0) throw new AppError('Configura una cuota fija mensual mayor a cero', 400);
      await seedFixedFeesForPeriod(client, {
        periodId: period.id,
        defaultFixedFee,
        userId: req.user.id,
        useOwnerOverrides: !isExtraordinaryPeriod(period),
      });
      generatedCount = await upsertAliquotPaymentsFromFixedFees(client, {
        periodId: period.id,
        userId: req.user.id,
      });
    } else {
      const base = parseFloat(period.grand_total) > 0
        ? parseFloat(period.grand_total)
        : parseFloat(period.total_expenses);
      generatedCount = await upsertAliquotPaymentsByParticipation(client, {
        periodId: period.id,
        baseAmount: base,
        userId: req.user.id,
      });
    }

    const discountConfigurationsApplied = !isExtraordinaryPeriod(period)
      ? await applyDiscountConfigurationsToPeriod(client, { periodId: period.id, userId: req.user.id })
      : 0;
    // El saldo libre no está limitado a períodos ordinarios. Se aplica después
    // de las reservas de descuento para cubrir únicamente el remanente.
    const balancesApplied = await applyOwnerBalancesToPeriod(client, {
      periodId: period.id, userId: req.user.id,
    });

    await client.query(
      `UPDATE condo_expense_periods SET status = 'APPROVED', generated_at = NOW(), updated_by = $1 WHERE id = $2`,
      [req.user.id, period.id]
    );

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    success(res, { generatedCount, discountConfigurationsApplied, balancesApplied }, 200,
      `Alícuotas generadas para ${generatedCount} propietarios${discountConfigurationsApplied ? `; ${discountConfigurationsApplied} cubierta(s) por configuración de descuento` : ''}${balancesApplied ? `; ${balancesApplied} aplicación(es) de saldo a favor` : ''}`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// GET /condominium/periods/:id/email-job — progreso de envío masivo
router.get('/periods/:id/email-job', authorizeAnyPermission('condo_period_detail.send_email', 'condo_payments.send_email'), async (req, res) => {
  success(res, await buildAliquotEmailJobStatus(req.params.id));
});

// POST /condominium/periods/:id/send-emails — iniciar envío asíncrono de cobros
router.post('/periods/:id/send-emails', authorizeAnyPermission('condo_period_detail.send_email', 'condo_payments.send_email'), async (req, res) => {
  await cleanupInterruptedAliquotEmailJobs(req.params.id);
  const includeBalance = req.body?.includeBalance !== false;

  const existingJob = aliquotEmailJobs.get(req.params.id);
  if (isActiveAliquotEmailJob(existingJob)) {
    return success(res, await buildAliquotEmailJobStatus(req.params.id), 202, 'Ya hay un envío en proceso');
  }

  const batchId = newId();
  const jobId = newId();

  const noEmailRes = await query(
    `UPDATE aliquot_payments ap
     SET email_send_status = 'SKIPPED_NO_EMAIL',
         email_batch_id = $2,
         email_last_attempt_at = NOW(),
         email_last_error = 'El propietario no tiene correo registrado',
         updated_by = $3
     FROM condo_owners o
     WHERE o.id = ap.owner_id
       AND ap.period_id = $1
       AND ap.status IN ('PENDING', 'PARTIAL', 'OVERDUE')
       AND COALESCE(ap.email_send_status, 'NOT_SENT') <> 'SENT'
       AND NULLIF(TRIM(COALESCE(o.email, '')), '') IS NULL`,
    [req.params.id, batchId, req.user.id]
  );

  const queuedRes = await query(
    `UPDATE aliquot_payments ap
     SET email_send_status = 'QUEUED',
         email_batch_id = $2,
         email_last_error = NULL,
         updated_by = $3
     FROM condo_owners o
     WHERE o.id = ap.owner_id
       AND ap.period_id = $1
       AND ap.status IN ('PENDING', 'PARTIAL', 'OVERDUE')
       AND COALESCE(ap.email_send_status, 'NOT_SENT') <> 'SENT'
       AND NULLIF(TRIM(COALESCE(o.email, '')), '') IS NOT NULL`,
    [req.params.id, batchId, req.user.id]
  );

  const total = Number(noEmailRes.rowCount || 0) + Number(queuedRes.rowCount || 0);
  const job = {
    jobId,
    batchId,
    periodId: req.params.id,
    senderUserId: req.user.id,
    includeBalance,
    status: Number(queuedRes.rowCount || 0) > 0 ? 'QUEUED' : (total > 0 ? 'DONE' : 'EMPTY'),
    total,
    startedAt: new Date().toISOString(),
    finishedAt: Number(queuedRes.rowCount || 0) > 0 ? null : new Date().toISOString(),
  };
  aliquotEmailJobs.set(req.params.id, job);

  if (total > 0 && Number(queuedRes.rowCount || 0) > 0) {
    setImmediate(() => runAliquotEmailJob(req.params.id));
  }

  success(res, await buildAliquotEmailJobStatus(req.params.id), 202, total > 0 ? 'Envío de correos iniciado' : 'No hay correos pendientes para enviar');
});

// POST /condominium/periods/:id/payments/:paymentId/send-email
// Enviar correo de cobro a un solo propietario del período.
router.post('/periods/:id/payments/:paymentId/send-email', authorizeAnyPermission('condo_period_detail.send_email', 'condo_payments.send_email'), async (req, res) => {
  const includeBalance = req.body?.includeBalance !== false;
  const { rows } = await query(
    `SELECT ap.*, o.name AS owner_name, o.email AS owner_email, o.unit_number,
            o.participation_pct, o.mora_amount::float AS owner_mora_amount,
            cep.month, cep.year, cep.total_expenses,
            cep.total_provisions, cep.grand_total,
            cep.billing_mode, cep.default_fixed_fee,
            cfg.name AS condo_name, cfg.admin_email AS condo_admin_email,
            cfg.module_label, cfg.unit_label, cfg.unit_label_short, cfg.unit_placeholder
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     LEFT JOIN condo_config cfg ON TRUE
     WHERE ap.period_id = $1
       AND ap.id = $2
       AND ap.status <> 'PAID'`,
    [req.params.id, req.params.paymentId]
  );

  const payment = rows[0];
  if (!payment) throw new AppError('Alícuota del período no encontrada o ya pagada', 404);
  if (!payment.owner_email) throw new AppError('El propietario no tiene correo registrado', 400);

  await sendAliquotEmailWithTracking(payment, {
    senderUserId: req.user.id,
    batchId: newId(),
    sharedPeriodPdfs: null,
    includeBalance,
  });
  success(res, {
    sent: 1,
    paymentId: payment.id,
    ownerEmail: payment.owner_email,
    ownerName: payment.owner_name,
    unitNumber: payment.unit_number,
    includeBalance,
    emailSendStatus: 'SENT',
  }, 200, 'Email enviado');
});

// POST /condominium/periods/:id/close — cerrar período
router.post('/periods/:id/close', authorizeAnyPermission('condo_period_detail.close', 'condo_periods.close'), async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    const periodRes = await client.query(
      'SELECT * FROM condo_expense_periods WHERE id = $1 FOR UPDATE',
      [req.params.id]
    );
    const period = periodRes.rows[0];
    if (!period) throw new AppError('Período no encontrado', 404);
    if (period.status === 'CLOSED') throw new AppError('Período ya cerrado', 400);

    const closeRes = await client.query(
      `WITH payment_totals AS (
         SELECT ap.id, ap.owner_id,
                GREATEST(0, ap.aliquot_amount + COALESCE(SUM(e.amount), 0) - ap.paid_amount)::numeric AS pending
         FROM aliquot_payments ap
         LEFT JOIN aliquot_payment_extras e ON e.payment_id = ap.id
         WHERE ap.period_id = $1
           AND ap.status IN ('PENDING', 'PARTIAL')
         GROUP BY ap.id, ap.owner_id, ap.aliquot_amount, ap.paid_amount
       ),
       updated_payments AS (
         UPDATE aliquot_payments ap
         SET status = CASE WHEN pt.pending > 0.01 THEN 'OVERDUE'::payment_status ELSE 'PAID'::payment_status END,
             updated_by = $2
         FROM payment_totals pt
         WHERE ap.id = pt.id
         RETURNING ap.owner_id,
                   CASE WHEN pt.pending > 0.01 THEN pt.pending ELSE 0 END AS mora_delta,
                   CASE WHEN pt.pending > 0.01 THEN 1 ELSE 0 END AS overdue_count,
                   CASE WHEN pt.pending <= 0.01 THEN 1 ELSE 0 END AS paid_count
       ),
       owner_delta AS (
         SELECT owner_id, SUM(mora_delta)::numeric AS mora_delta
         FROM updated_payments
         WHERE mora_delta > 0
         GROUP BY owner_id
       ),
       updated_owners AS (
         UPDATE condo_owners o
         SET mora_amount = ROUND((o.mora_amount + od.mora_delta)::numeric, 2),
             updated_by = $2
         FROM owner_delta od
         WHERE o.id = od.owner_id
         RETURNING o.id
       )
       SELECT COUNT(*)::int AS updated_count,
              COALESCE(SUM(overdue_count), 0)::int AS overdue_count,
              COALESCE(SUM(paid_count), 0)::int AS paid_count,
              (SELECT COUNT(*)::int FROM updated_owners) AS owners_updated
       FROM updated_payments`,
      [period.id, req.user.id]
    );

    await client.query(
      `UPDATE condo_expense_periods SET status = 'CLOSED', closed_at = NOW(), updated_by = $1 WHERE id = $2`,
      [req.user.id, period.id]
    );

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    const stats = closeRes.rows[0] || {};
    success(res, {
      paymentsUpdated: Number(stats.updated_count || 0),
      overduePayments: Number(stats.overdue_count || 0),
      paidPayments: Number(stats.paid_count || 0),
      ownersUpdated: Number(stats.owners_updated || 0),
    }, 200, 'Período cerrado');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/periods/:id/reopen — reabrir período cerrado
router.post('/periods/:id/reopen', authorizeAnyPermission('condo_period_detail.reopen', 'condo_periods.reopen'), async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    const periodRes = await client.query(
      'SELECT * FROM condo_expense_periods WHERE id = $1 FOR UPDATE',
      [req.params.id]
    );
    const period = periodRes.rows[0];
    if (!period) throw new AppError('Período no encontrado', 404);
    if (period.status !== 'CLOSED') throw new AppError('Solo se pueden reabrir períodos cerrados', 400);

    const reopenRes = await client.query(
      `WITH payment_totals AS (
         SELECT ap.id, ap.owner_id, ap.paid_amount,
                GREATEST(0, ap.aliquot_amount + COALESCE(SUM(e.amount), 0) - ap.paid_amount)::numeric AS pending
         FROM aliquot_payments ap
         LEFT JOIN aliquot_payment_extras e ON e.payment_id = ap.id
         WHERE ap.period_id = $1
           AND ap.status IN ('OVERDUE', 'PARTIAL')
         GROUP BY ap.id, ap.owner_id, ap.aliquot_amount, ap.paid_amount
       ),
       owner_delta AS (
         SELECT owner_id, SUM(pending)::numeric AS mora_delta
         FROM payment_totals
         WHERE pending > 0
         GROUP BY owner_id
       ),
       updated_owners AS (
         UPDATE condo_owners o
         SET mora_amount = ROUND(GREATEST(0, o.mora_amount - od.mora_delta)::numeric, 2),
             updated_by = $2
         FROM owner_delta od
         WHERE o.id = od.owner_id
         RETURNING o.id
       ),
       updated_payments AS (
         UPDATE aliquot_payments ap
         SET status = CASE
               WHEN pt.pending <= 0.01 THEN 'PAID'::payment_status
               WHEN pt.paid_amount > 0.01 THEN 'PARTIAL'::payment_status
               ELSE 'PENDING'::payment_status
             END,
             updated_by = $2
         FROM payment_totals pt
         WHERE ap.id = pt.id
         RETURNING ap.id
       )
       SELECT
         (SELECT COUNT(*)::int FROM updated_payments) AS payments_updated,
         (SELECT COUNT(*)::int FROM updated_owners) AS owners_updated`,
      [period.id, req.user.id]
    );
    await client.query(
      `UPDATE condo_expense_periods
       SET status = 'APPROVED', closed_at = NULL, updated_by = $1
       WHERE id = $2`,
      [req.user.id, period.id]
    );

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    const stats = reopenRes.rows[0] || {};
    success(res, {
      paymentsUpdated: Number(stats.payments_updated || 0),
      ownersUpdated: Number(stats.owners_updated || 0),
    }, 200, 'Período reabierto. La mora registrada se mantiene.');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/delete-owner-periods
// Elimina únicamente las asignaciones de períodos de un propietario. No borra
// el período global porque puede contener a otros propietarios.
router.post('/delete-owner-periods', authorizeAnyPermission('condo_owners.delete', 'condo_periods.delete'), async (req, res) => {
  await ensureResidentFinancialSchemas();

  const data = deleteOwnerPeriodsPayloadSchema.parse(req.body);
  const ownerRes = await query(
    'SELECT id, unit_number, name, mora_amount::float AS mora_amount FROM condo_owners WHERE unit_number=$1',
    [data.unitNumber]
  );
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError(`Propietario no encontrado: ${data.unitNumber}`, 404);

  const targets = await getOwnerPeriodDeletionTargets(query, owner.id);
  const preview = {
    unitNumber: owner.unit_number,
    ownerId: owner.id,
    ownerName: owner.name,
    periods: targets.map(target => ({
      periodId: target.periodId,
      year: Number(target.year),
      month: Number(target.month),
      periodStatus: target.periodStatus,
      periodType: target.periodType,
      fixedFeeId: target.fixedFeeId,
      fixedFeeAmount: target.fixedFeeAmount,
      paymentId: target.paymentId,
      paymentStatus: target.paymentStatus,
      aliquotAmount: target.aliquotAmount,
      paidAmount: target.paidAmount,
      paymentRecordsCount: Number(target.paymentRecordsCount || 0),
    })),
    periodsCount: targets.length,
    openPeriodsCount: targets.filter(target => target.periodStatus !== 'CLOSED').length,
    closedPeriodsCount: targets.filter(target => target.periodStatus === 'CLOSED').length,
    paymentsCount: targets.filter(target => target.paymentId).length,
    fixedFeesCount: targets.filter(target => target.fixedFeeId).length,
    paymentRecordsCount: targets.reduce((sum, target) => sum + Number(target.paymentRecordsCount || 0), 0),
    currentMoraAmount: Number(owner.mora_amount || 0),
    moraAmountAfterDeletion: 0,
  };

  if (!data.confirm) {
    return success(res, {
      preview: true,
      deleted: false,
      requiresConfirmation: true,
      ...preview,
    }, 200, 'Vista previa generada; no se eliminó nada. Reenvía el mismo request con confirm=true');
  }

  if (!targets.length) {
    throw new AppError(`El predio ${owner.unit_number} no tiene períodos asignados para eliminar.`, 400);
  }

  const client = await getClient();
  let proofPublicIds = [];
  let deletedPayments = 0;
  let deletedFixedFees = 0;
  let deletedRecords = 0;
  let deletedMoraRecords = 0;
  let deletedTransactions = 0;

  try {
    await client.query('BEGIN');
    const lockedOwnerRes = await client.query(
      'SELECT id, unit_number FROM condo_owners WHERE id=$1 FOR UPDATE',
      [owner.id]
    );
    if (!lockedOwnerRes.rows[0]) throw new AppError(`Propietario no encontrado: ${data.unitNumber}`, 404);

    await client.query(`
      CREATE TEMP TABLE _delete_owner_period_targets (
        period_id VARCHAR(36) PRIMARY KEY
      ) ON COMMIT DROP
    `);
    await client.query(`
      INSERT INTO _delete_owner_period_targets (period_id)
      SELECT period_id FROM condo_period_fixed_fees WHERE owner_id = $1
      UNION
      SELECT period_id FROM aliquot_payments WHERE owner_id = $1
    `, [owner.id]);

    await client.query(`
      CREATE TEMP TABLE _delete_owner_payment_ids (
        id VARCHAR(36) PRIMARY KEY
      ) ON COMMIT DROP
    `);
    await client.query(`
      INSERT INTO _delete_owner_payment_ids (id)
      SELECT id FROM aliquot_payments WHERE owner_id = $1
    `, [owner.id]);

    await client.query(`
      CREATE TEMP TABLE _delete_owner_record_ids (
        id VARCHAR(36) PRIMARY KEY
      ) ON COMMIT DROP
    `);
    await client.query(`
      INSERT INTO _delete_owner_record_ids (id)
      SELECT DISTINCT pr.id
      FROM aliquot_payment_records pr
      LEFT JOIN _delete_owner_payment_ids p ON p.id = pr.payment_id
      LEFT JOIN _delete_owner_period_targets t ON t.period_id = pr.period_id
      WHERE p.id IS NOT NULL OR (t.period_id IS NOT NULL AND pr.owner_id = $1)
    `, [owner.id]);

    await client.query(`
      CREATE TEMP TABLE _delete_owner_mora_ids (
        id VARCHAR(36) PRIMARY KEY
      ) ON COMMIT DROP
    `);
    await client.query(`
      INSERT INTO _delete_owner_mora_ids (id)
      SELECT DISTINCT mr.id
      FROM mora_payment_records mr
      LEFT JOIN _delete_owner_payment_ids p ON p.id = mr.aliquot_payment_id
      LEFT JOIN _delete_owner_record_ids r ON r.id = mr.aliquot_payment_record_id
      WHERE mr.owner_id = $1 AND (p.id IS NOT NULL OR r.id IS NOT NULL)
    `, [owner.id]);

    await client.query(`
      CREATE TEMP TABLE _delete_owner_transaction_ids (
        id VARCHAR(36) PRIMARY KEY
      ) ON COMMIT DROP
    `);
    await client.query(`
      INSERT INTO _delete_owner_transaction_ids (id)
      SELECT DISTINCT pr.transaction_id
      FROM aliquot_payment_records pr
      JOIN _delete_owner_record_ids r ON r.id = pr.id
      WHERE pr.transaction_id IS NOT NULL
      UNION
      SELECT DISTINCT mr.transaction_id
      FROM mora_payment_records mr
      JOIN _delete_owner_mora_ids m ON m.id = mr.id
      WHERE mr.transaction_id IS NOT NULL
    `);

    const proofsRes = await client.query(`
      SELECT proof_public_id
      FROM aliquot_payments
      WHERE id IN (SELECT id FROM _delete_owner_payment_ids)
        AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id
      FROM aliquot_payment_records
      WHERE id IN (SELECT id FROM _delete_owner_record_ids)
        AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id
      FROM mora_payment_records
      WHERE id IN (SELECT id FROM _delete_owner_mora_ids)
        AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id
      FROM owner_payment_requests
      WHERE owner_id = $1
        AND (payment_id IN (SELECT id FROM _delete_owner_payment_ids)
          OR period_id IN (SELECT period_id FROM _delete_owner_period_targets))
        AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id
      FROM aliquot_payment_transactions
      WHERE id IN (SELECT id FROM _delete_owner_transaction_ids)
        AND proof_public_id IS NOT NULL
    `, [owner.id]);
    proofPublicIds = [...new Set(proofsRes.rows.map(row => row.proof_public_id).filter(Boolean))];

    // Revertir saldos a favor aplicados a los pagos que se eliminarán.
    await client.query(`
      WITH usage AS (
        SELECT ba.balance_id, SUM(ba.amount)::numeric AS amount
        FROM condo_owner_balance_applications ba
        WHERE ba.payment_id IN (SELECT id FROM _delete_owner_payment_ids)
        GROUP BY ba.balance_id
      )
      UPDATE condo_owner_balances b
      SET available_amount = b.available_amount + usage.amount,
          status = 'ACTIVE',
          updated_by = $1
      FROM usage
      WHERE b.id = usage.balance_id;
    `, [req.user.id]);
    await client.query(`
      DELETE FROM condo_owner_balance_applications
      WHERE payment_id IN (SELECT id FROM _delete_owner_payment_ids);
    `);

    // Revertir reservas y períodos consumidos por configuraciones de descuento.
    await client.query(`
      WITH usage AS (
        SELECT ra.reservation_id, SUM(ra.amount)::numeric AS amount
        FROM condo_discount_configuration_reservation_applications ra
        JOIN condo_discount_configuration_details d ON d.id = ra.detail_id
        WHERE d.payment_id IN (SELECT id FROM _delete_owner_payment_ids)
        GROUP BY ra.reservation_id
      )
      UPDATE condo_discount_configuration_reservations r
      SET consumed_amount = GREATEST(0, r.consumed_amount - usage.amount),
          status = 'ACTIVE',
          updated_by = $1
      FROM usage
      WHERE r.id = usage.reservation_id;
    `, [req.user.id]);

    await client.query(`
      WITH usage AS (
        SELECT d.configuration_id,
               COUNT(*)::int AS periods_count,
               COALESCE(SUM(ra.amount), 0)::numeric AS covered_amount
        FROM condo_discount_configuration_details d
        LEFT JOIN condo_discount_configuration_reservation_applications ra
          ON ra.detail_id = d.id
        WHERE d.payment_id IN (SELECT id FROM _delete_owner_payment_ids)
        GROUP BY d.configuration_id
      )
      UPDATE condo_discount_configurations c
      SET periods_used = GREATEST(0, c.periods_used - usage.periods_count),
          available_reserved_amount = c.available_reserved_amount + usage.covered_amount,
          status = CASE
            WHEN c.periods_used - usage.periods_count <= 0 THEN 'ACTIVE'
            ELSE 'PARTIALLY_USED'
          END,
          updated_by = $1
      FROM usage
      WHERE c.id = usage.configuration_id;
    `, [req.user.id]);

    await client.query(`
      DELETE FROM condo_discount_configuration_reservation_applications
      WHERE detail_id IN (
        SELECT id FROM condo_discount_configuration_details
        WHERE payment_id IN (SELECT id FROM _delete_owner_payment_ids)
      );
    `);
    await client.query(`
      DELETE FROM condo_discount_configuration_details
      WHERE payment_id IN (SELECT id FROM _delete_owner_payment_ids);
    `);

    // Revertir consumo de pagos adelantados.
    await client.query(`
      WITH usage AS (
        SELECT d.advance_payment_id,
               COUNT(*)::int AS periods_count,
               COALESCE(SUM(d.covered_amount), 0)::numeric AS covered_amount
        FROM condo_advance_payment_details d
        WHERE d.payment_id IN (SELECT id FROM _delete_owner_payment_ids)
        GROUP BY d.advance_payment_id
      )
      UPDATE condo_advance_payments a
      SET periods_used = GREATEST(0, a.periods_used - usage.periods_count),
          available_amount = a.available_amount + usage.covered_amount,
          status = CASE
            WHEN a.periods_used - usage.periods_count <= 0 THEN 'ACTIVE'
            ELSE 'PARTIALLY_USED'
          END,
          updated_by = $1
      FROM usage
      WHERE a.id = usage.advance_payment_id;
    `, [req.user.id]);

    await client.query(`
      DELETE FROM condo_advance_payment_details
      WHERE payment_id IN (SELECT id FROM _delete_owner_payment_ids);
    `);

    // Quitar vínculos contractuales que impiden eliminar el pago.
    await client.query(`
      DELETE FROM condo_payment_agreement_initial_payment_allocations
      WHERE payment_id IN (SELECT id FROM _delete_owner_payment_ids)
    `);
    await client.query(`
      DELETE FROM condo_payment_agreement_periods
      WHERE payment_id IN (SELECT id FROM _delete_owner_payment_ids)
    `);
    await client.query(`
      DELETE FROM owner_payment_requests
      WHERE owner_id = $1
        AND (payment_id IN (SELECT id FROM _delete_owner_payment_ids)
          OR period_id IN (SELECT period_id FROM _delete_owner_period_targets))
    `, [owner.id]);

    const moraDeleteRes = await client.query(
      `DELETE FROM mora_payment_records WHERE id IN (SELECT id FROM _delete_owner_mora_ids)`,
    );
    deletedMoraRecords = moraDeleteRes.rowCount || 0;
    const recordDeleteRes = await client.query(
      `DELETE FROM aliquot_payment_records WHERE id IN (SELECT id FROM _delete_owner_record_ids)`,
    );
    deletedRecords = recordDeleteRes.rowCount || 0;

    const paymentDeleteRes = await client.query(
      `DELETE FROM aliquot_payments WHERE id IN (SELECT id FROM _delete_owner_payment_ids)`,
    );
    deletedPayments = paymentDeleteRes.rowCount || 0;

    const fixedFeeDeleteRes = await client.query(
      `DELETE FROM condo_period_fixed_fees
       WHERE owner_id = $1
         AND period_id IN (SELECT period_id FROM _delete_owner_period_targets)`,
      [owner.id]
    );
    deletedFixedFees = fixedFeeDeleteRes.rowCount || 0;

    // Eliminar transacciones que quedaron huérfanas. Las que aún tengan
    // aplicaciones externas se conservan para no afectar dinero no asociado
    // exclusivamente a estos períodos.
    const transactionDeleteRes = await client.query(`
      DELETE FROM aliquot_payment_transactions tx
      WHERE tx.id IN (SELECT id FROM _delete_owner_transaction_ids)
        AND NOT EXISTS (SELECT 1 FROM aliquot_payment_records pr WHERE pr.transaction_id = tx.id)
        AND NOT EXISTS (SELECT 1 FROM mora_payment_records mr WHERE mr.transaction_id = tx.id)
        AND NOT EXISTS (SELECT 1 FROM condo_owner_balances b WHERE b.source_transaction_id = tx.id)
        AND NOT EXISTS (SELECT 1 FROM condo_payment_agreement_applications aa WHERE aa.transaction_id = tx.id)
        AND NOT EXISTS (SELECT 1 FROM condo_payment_agreement_initial_payment_transactions ipt WHERE ipt.transaction_id = tx.id)
        AND NOT EXISTS (SELECT 1 FROM owner_payment_requests opr WHERE opr.payment_transaction_id = tx.id)
    `);
    deletedTransactions = transactionDeleteRes.rowCount || 0;

    const moraAmount = await recalculateOwnerMoraAmount(client, owner.id, req.user.id);
    await client.query('COMMIT');
    invalidateCondoPeriodsCache();

    for (const publicId of proofPublicIds) {
      try { await deleteProofIfUnreferenced(publicId); } catch (_) { /* best-effort */ }
    }

    success(res, {
      preview: false,
      deleted: true,
      unitNumber: owner.unit_number,
      ownerId: owner.id,
      periodsUnassigned: targets.length,
      paymentsDeleted: deletedPayments,
      fixedFeesDeleted: deletedFixedFees,
      paymentRecordsDeleted: deletedRecords,
      moraRecordsDeleted: deletedMoraRecords,
      transactionsDeleted: deletedTransactions,
      moraAmount,
    }, 200, 'Asignaciones de períodos del propietario eliminadas correctamente');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/agreements/cleanup-owner
// Limpia la información financiera de una unidad sin eliminar el período
// global. Está pensado para revertir una importación completa de convenios:
// asignaciones de alícuotas, mora, convenios, cuotas, pagos reales y saldos
// generados para el propietario.
router.post('/agreements/cleanup-owner', authorizePermission('condo_owners.delete'), async (req, res) => {
  await ensureResidentFinancialSchemas();

  const data = cleanupOwnerFinancialDataPayloadSchema.parse(req.body);
  const ownerRes = await query(
    'SELECT id, unit_number, name, mora_amount::float AS mora_amount FROM condo_owners WHERE unit_number = $1',
    [data.unitNumber]
  );
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError(`Propietario no encontrado: ${data.unitNumber}`, 404);

  const summary = await getOwnerFinancialCleanupSummary(query, owner.id);
  const preview = {
    unitNumber: owner.unit_number,
    ownerId: owner.id,
    ownerName: owner.name,
    currentMoraAmount: Number(owner.mora_amount || 0),
    moraAmountAfterCleanup: 0,
    warning: 'Se eliminarán los registros financieros de esta unidad. Los períodos globales del condominio no se eliminarán.',
    ...summary,
  };

  if (!data.confirm) {
    return success(res, {
      preview: true,
      deleted: false,
      requiresConfirmation: true,
      ...preview,
    }, 200, 'Vista previa generada; no se eliminó nada. Reenvía el mismo JSON con confirm=true');
  }

  if (summary.periodsCount === 0 && summary.paymentsCount === 0 && summary.agreementsCount === 0 &&
      summary.transactionsCount === 0 && summary.moraRecordsCount === 0) {
    throw new AppError(`El predio ${owner.unit_number} no tiene registros financieros para limpiar.`, 400);
  }

  const client = await getClient();
  const proofPublicIds = [];
  const deleted = {};

  try {
    await client.query('BEGIN');

    const lockedOwnerRes = await client.query(
      'SELECT id, unit_number FROM condo_owners WHERE id = $1 FOR UPDATE',
      [owner.id]
    );
    if (!lockedOwnerRes.rows[0]) throw new AppError(`Propietario no encontrado: ${data.unitNumber}`, 404);

    await client.query(`
      CREATE TEMP TABLE _cleanup_owner_period_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_payment_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_record_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_mora_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_transaction_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_agreement_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_advance_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_discount_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE _cleanup_owner_balance_ids (id VARCHAR(36) PRIMARY KEY) ON COMMIT DROP;
    `);

    await client.query(`
      INSERT INTO _cleanup_owner_period_ids (id)
      SELECT period_id FROM condo_period_fixed_fees WHERE owner_id = $1
      UNION
      SELECT period_id FROM aliquot_payments WHERE owner_id = $1
      UNION
      SELECT period_id FROM aliquot_payment_records WHERE owner_id = $1
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_payment_ids (id)
      SELECT id FROM aliquot_payments WHERE owner_id = $1
      UNION
      SELECT gap.payment_id
      FROM condo_payment_agreement_periods gap
      JOIN condo_payment_agreements ga ON ga.id = gap.agreement_id
      WHERE ga.owner_id = $1
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_agreement_ids (id)
      SELECT id FROM condo_payment_agreements WHERE owner_id = $1
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_record_ids (id)
      SELECT DISTINCT pr.id
      FROM aliquot_payment_records pr
      WHERE pr.owner_id = $1
         OR pr.payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
         OR pr.period_id IN (SELECT id FROM _cleanup_owner_period_ids)
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_mora_ids (id)
      SELECT DISTINCT mr.id
      FROM mora_payment_records mr
      WHERE mr.owner_id = $1
         OR mr.aliquot_payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
         OR mr.aliquot_payment_record_id IN (SELECT id FROM _cleanup_owner_record_ids)
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_transaction_ids (id)
      SELECT id FROM aliquot_payment_transactions WHERE owner_id = $1
      UNION
      SELECT transaction_id FROM aliquot_payment_records
      WHERE id IN (SELECT id FROM _cleanup_owner_record_ids) AND transaction_id IS NOT NULL
      UNION
      SELECT transaction_id FROM mora_payment_records
      WHERE id IN (SELECT id FROM _cleanup_owner_mora_ids) AND transaction_id IS NOT NULL
      UNION
      SELECT aa.transaction_id
      FROM condo_payment_agreement_applications aa
      JOIN condo_payment_agreement_installments ai ON ai.id = aa.installment_id
      WHERE ai.agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
      UNION
      SELECT transaction_id
      FROM condo_payment_agreement_initial_payment_transactions
      WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_advance_ids (id)
      SELECT id FROM condo_advance_payments WHERE owner_id = $1
      UNION
      SELECT advance_payment_id
      FROM condo_advance_payment_details
      WHERE payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_discount_ids (id)
      SELECT id FROM condo_discount_configurations WHERE owner_id = $1
      UNION
      SELECT configuration_id
      FROM condo_discount_configuration_details
      WHERE payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
    `, [owner.id]);
    await client.query(`
      INSERT INTO _cleanup_owner_balance_ids (id)
      SELECT id FROM condo_owner_balances WHERE owner_id = $1
      UNION
      SELECT balance_id
      FROM condo_owner_balance_applications
      WHERE payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
      UNION
      SELECT id
      FROM condo_owner_balances
      WHERE source_transaction_id IN (SELECT id FROM _cleanup_owner_transaction_ids)
    `, [owner.id]);

    const proofsRes = await client.query(`
      SELECT proof_public_id FROM aliquot_payments
      WHERE id IN (SELECT id FROM _cleanup_owner_payment_ids) AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id FROM aliquot_payment_records
      WHERE id IN (SELECT id FROM _cleanup_owner_record_ids) AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id FROM mora_payment_records
      WHERE id IN (SELECT id FROM _cleanup_owner_mora_ids) AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id FROM aliquot_payment_transactions
      WHERE id IN (SELECT id FROM _cleanup_owner_transaction_ids) AND proof_public_id IS NOT NULL
      UNION
      SELECT proof_public_id FROM owner_payment_requests
      WHERE owner_id = $1 AND proof_public_id IS NOT NULL
    `, [owner.id]);
    proofPublicIds.push(...proofsRes.rows.map(row => row.proof_public_id).filter(Boolean));

    const deleteRows = async (key, sql, params = []) => {
      const result = await client.query(sql, params);
      deleted[key] = result.rowCount || 0;
    };

    // Eliminar primero las tablas hijas que tienen restricciones RESTRICT.
    await deleteRows('agreementInitialPaymentAllocations', `
      DELETE FROM condo_payment_agreement_initial_payment_allocations
      WHERE initial_payment_transaction_id IN (
        SELECT id FROM condo_payment_agreement_initial_payment_transactions
        WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
      )
      OR payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
    `);
    await deleteRows('agreementInitialPaymentTransactions', `
      DELETE FROM condo_payment_agreement_initial_payment_transactions
      WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
    `);
    await deleteRows('agreementBalanceApplications', `
      DELETE FROM condo_payment_agreement_balance_applications
      WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
         OR balance_id IN (SELECT id FROM _cleanup_owner_balance_ids)
    `);
    await deleteRows('agreementInitialBalanceApplications', `
      DELETE FROM condo_payment_agreement_initial_balance_applications
      WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
         OR balance_id IN (SELECT id FROM _cleanup_owner_balance_ids)
    `);
    await deleteRows('agreementApplications', `
      DELETE FROM condo_payment_agreement_applications
      WHERE installment_id IN (
        SELECT id FROM condo_payment_agreement_installments
        WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
      )
    `);
    await deleteRows('agreementPeriods', `
      DELETE FROM condo_payment_agreement_periods
      WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
    `);
    await deleteRows('agreementInstallments', `
      DELETE FROM condo_payment_agreement_installments
      WHERE agreement_id IN (SELECT id FROM _cleanup_owner_agreement_ids)
    `);

    await deleteRows('discountReservationApplications', `
      DELETE FROM condo_discount_configuration_reservation_applications
      WHERE detail_id IN (
        SELECT id FROM condo_discount_configuration_details
        WHERE configuration_id IN (SELECT id FROM _cleanup_owner_discount_ids)
           OR payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
      )
      OR reservation_id IN (
        SELECT id FROM condo_discount_configuration_reservations
        WHERE configuration_id IN (SELECT id FROM _cleanup_owner_discount_ids)
           OR balance_id IN (SELECT id FROM _cleanup_owner_balance_ids)
      )
    `);
    await deleteRows('discountDetails', `
      DELETE FROM condo_discount_configuration_details
      WHERE configuration_id IN (SELECT id FROM _cleanup_owner_discount_ids)
         OR payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
    `);
    await deleteRows('discountReservations', `
      DELETE FROM condo_discount_configuration_reservations
      WHERE configuration_id IN (SELECT id FROM _cleanup_owner_discount_ids)
         OR balance_id IN (SELECT id FROM _cleanup_owner_balance_ids)
    `);
    await deleteRows('discountConfigurations', `
      DELETE FROM condo_discount_configurations
      WHERE id IN (SELECT id FROM _cleanup_owner_discount_ids)
    `);

    await deleteRows('advancePaymentDetails', `
      DELETE FROM condo_advance_payment_details
      WHERE advance_payment_id IN (SELECT id FROM _cleanup_owner_advance_ids)
         OR payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
    `);
    await deleteRows('advancePayments', `
      DELETE FROM condo_advance_payments
      WHERE id IN (SELECT id FROM _cleanup_owner_advance_ids)
    `);

    await deleteRows('ownerBalanceApplications', `
      DELETE FROM condo_owner_balance_applications
      WHERE balance_id IN (SELECT id FROM _cleanup_owner_balance_ids)
         OR payment_id IN (SELECT id FROM _cleanup_owner_payment_ids)
    `);
    await deleteRows('ownerBalances', `
      DELETE FROM condo_owner_balances
      WHERE id IN (SELECT id FROM _cleanup_owner_balance_ids)
    `);

    await deleteRows('paymentRequests', `DELETE FROM owner_payment_requests WHERE owner_id = $1`, [owner.id]);
    await deleteRows('moraRecords', `
      DELETE FROM mora_payment_records
      WHERE id IN (SELECT id FROM _cleanup_owner_mora_ids)
    `);
    await deleteRows('paymentRecords', `
      DELETE FROM aliquot_payment_records
      WHERE id IN (SELECT id FROM _cleanup_owner_record_ids)
    `);
    await deleteRows('aliquotPayments', `
      DELETE FROM aliquot_payments
      WHERE id IN (SELECT id FROM _cleanup_owner_payment_ids)
    `);
    await deleteRows('fixedFees', `
      DELETE FROM condo_period_fixed_fees
      WHERE owner_id = $1
    `, [owner.id]);
    await deleteRows('transactions', `
      DELETE FROM aliquot_payment_transactions
      WHERE id IN (SELECT id FROM _cleanup_owner_transaction_ids)
    `);
    await deleteRows('bankMovementPatterns', `
      DELETE FROM condo_bank_movement_patterns
      WHERE owner_id = $1
    `, [owner.id]);
    await deleteRows('agreements', `
      DELETE FROM condo_payment_agreements
      WHERE id IN (SELECT id FROM _cleanup_owner_agreement_ids)
    `);

    await client.query(
      `UPDATE condo_owners SET mora_amount = 0, updated_by = $1 WHERE id = $2`,
      [req.user.id, owner.id]
    );

    await client.query('COMMIT');
    invalidateCondoConfigCache();
    invalidateCondoPeriodsCache();

    for (const publicId of [...new Set(proofPublicIds)]) {
      try { await deleteProofIfUnreferenced(publicId); } catch (_) { /* best-effort */ }
    }

    return success(res, {
      preview: false,
      deleted: true,
      unitNumber: owner.unit_number,
      ownerId: owner.id,
      moraAmount: 0,
      ...deleted,
    }, 200, 'Información financiera del predio eliminada correctamente');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// DELETE /condominium/periods/:id — eliminar período y todos sus registros
router.delete('/periods/:id', authorizePermission('condo_periods.delete'), async (req, res) => {
  const periodRes = await query('SELECT * FROM condo_expense_periods WHERE id = $1', [req.params.id]);
  const period = periodRes.rows[0];
  if (!period) throw new AppError('Período no encontrado', 404);
  if (period.status === 'CLOSED') throw new AppError('No se puede eliminar un período cerrado', 400);

  const client = await getClient();
  try {
    await client.query('BEGIN');

    // 1. Conservar las referencias para limpiar después del COMMIT. Un mismo
    // PDF de movimientos puede estar asociado a más de una alícuota.
    const proofsRes = await client.query(
      `SELECT proof_public_id FROM aliquot_payments WHERE period_id = $1 AND proof_public_id IS NOT NULL
       UNION
       SELECT proof_public_id FROM aliquot_payment_records WHERE period_id = $1 AND proof_public_id IS NOT NULL`,
      [period.id]
    );
    const proofPublicIds = [...new Set(proofsRes.rows.map((row) => row.proof_public_id))];

    // 2. Revertir mora acumulada en propietarios por pagos OVERDUE de este período
    const overdueRes = await client.query(
      `SELECT ap.owner_id,
              GREATEST(0, ap.aliquot_amount + COALESCE((
                SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
              ), 0) - ap.paid_amount)::numeric AS pending
       FROM aliquot_payments ap
       WHERE ap.period_id = $1 AND ap.status IN ('OVERDUE', 'PARTIAL')`,
      [period.id]
    );
    for (const row of overdueRes.rows) {
      await client.query(
        `UPDATE condo_owners SET mora_amount = GREATEST(0, mora_amount - $1), updated_by = $2 WHERE id = $3`,
        [row.pending, req.user.id, row.owner_id]
      );
    }

    // 3. Revertir el crédito consumido por este período antes de eliminarlo.
    // Así el saldo vuelve a estar disponible y se conserva la transacción
    // fuente, en lugar de perder dinero acreditado al propietario.
    await ensureOwnerBalanceSchema();
    const balanceAppsRes = await client.query(
      `SELECT ba.id, ba.balance_id, ba.amount::float AS amount
         FROM condo_owner_balance_applications ba
        WHERE ba.period_id = $1
        FOR UPDATE`,
      [period.id]
    );
    for (const application of balanceAppsRes.rows) {
      await client.query(
        `UPDATE condo_owner_balances
            SET available_amount = available_amount + $1, status = 'ACTIVE', updated_by = $2
          WHERE id = $3`,
        [application.amount, req.user.id, application.balance_id]
      );
    }
    await client.query('DELETE FROM condo_owner_balance_applications WHERE period_id = $1', [period.id]);

    // 4. Devolver el consumo al cupo reservado de cada configuración. No se
    // devuelve al saldo libre porque sigue comprometido para períodos futuros.
    await ensureDiscountConfigurationSchema();
    const configUsage = await client.query(
      `SELECT d.configuration_id,COUNT(*)::int AS uses,COALESCE(SUM(ra.amount),0)::float AS amount
         FROM condo_discount_configuration_details d
         LEFT JOIN condo_discount_configuration_reservation_applications ra ON ra.detail_id=d.id
        WHERE d.period_id=$1 AND d.status='COVERED'
        GROUP BY d.configuration_id`, [period.id]
    );
    const reservationUsage = await client.query(
      `SELECT ra.reservation_id,COALESCE(SUM(ra.amount),0)::float AS amount
         FROM condo_discount_configuration_reservation_applications ra
         JOIN condo_discount_configuration_details d ON d.id=ra.detail_id
        WHERE d.period_id=$1 GROUP BY ra.reservation_id`, [period.id]
    );
    for (const usage of reservationUsage.rows) {
      await client.query(
        `UPDATE condo_discount_configuration_reservations
            SET consumed_amount=GREATEST(0,consumed_amount-$1),status='ACTIVE',updated_by=$2 WHERE id=$3`,
        [usage.amount,req.user.id,usage.reservation_id]
      );
    }
    for (const usage of configUsage.rows) {
      await client.query(
        `UPDATE condo_discount_configurations
            SET periods_used=GREATEST(0,periods_used-$1),available_reserved_amount=available_reserved_amount+$2,
                status=CASE WHEN periods_used-$1 <= 0 THEN 'ACTIVE' ELSE 'PARTIALLY_USED' END,updated_by=$3
          WHERE id=$4`, [usage.uses,usage.amount,req.user.id,usage.configuration_id]
      );
    }
    await client.query(
      `DELETE FROM condo_discount_configuration_reservation_applications ra
        USING condo_discount_configuration_details d WHERE ra.detail_id=d.id AND d.period_id=$1`, [period.id]
    );
    await client.query('DELETE FROM condo_discount_configuration_details WHERE period_id=$1', [period.id]);

    // 5. Eliminar registros relacionados en orden de dependencia
    await client.query('DELETE FROM aliquot_payment_records WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM aliquot_payments         WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM condo_period_expense_items WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM condo_fund_entries        WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM condo_expense_periods     WHERE id = $1',        [period.id]);

    await client.query('COMMIT');
    invalidateCondoPeriodsCache();
    for (const publicId of proofPublicIds) {
      try { await deleteProofIfUnreferenced(publicId); } catch (_) { /* best-effort */ }
    }
    success(res, null, 200, 'Período eliminado');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// ── Pagos de alícuota ─────────────────────────────────────────

// GET /condominium/payments/:paymentId — detalle pesado de un pago bajo demanda
router.get('/payments/:paymentId', authorizeAnyPermission('condo_period_detail.view', 'condo_payments.view'), async (req, res) => {
  const payment = await getAliquotPaymentDetail(req.params.paymentId);
  if (!payment) throw new AppError('Pago no encontrado', 404);
  success(res, payment);
});

// POST /condominium/payments/:paymentId/register
// Acepta JSON sin archivo o multipart/form-data con comprobante opcional.
router.post('/payments/:paymentId/register', authorizeAnyPermission('condo_period_detail.register_payment', 'condo_payments.register_payment'), uploadSingle, async (req, res) => {
  if (req.file) {
    const canUpload = await hasPermission(req.user, 'condo_period_detail.upload') ||
      await hasPermission(req.user, 'condo_payments.upload');
    if (!canUpload) throw new AppError('No tienes permisos para subir comprobantes', 403);
  }

  const { paidAmount, paymentDate, sourceReference, notes } = z.object({
    paidAmount:  z.preprocess(value => Number(value), z.number().positive()),
    paymentDate: z.string(),
    sourceReference: z.string().trim().max(120).optional(),
    notes:       z.string().optional(),
  }).parse(req.body);

  const apRes = await query(
    `SELECT ap.*, cep.status AS period_status, o.mora_amount::float AS owner_mora_amount,
            o.unit_number AS owner_unit_number
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     JOIN condo_owners o ON o.id = ap.owner_id
     WHERE ap.id = $1`,
    [req.params.paymentId]
  );
  const ap = apRes.rows[0];
  if (!ap) throw new AppError('Pago no encontrado', 404);
  if (ap.status === 'PAID') throw new AppError('Ya fue pagado en su totalidad', 400);

  const total = parseFloat(ap.aliquot_amount) + (await query(
    'SELECT COALESCE(SUM(amount),0)::float AS t FROM aliquot_payment_extras WHERE payment_id = $1',
    [ap.id]
  )).rows[0].t;
  const periodPending = Math.max(0, total - parseFloat(ap.paid_amount));
  const moraAvailable = ap.owner_mora_amount;
  const agreementAvailable = await getPayableAgreementBalance({ query }, ap.owner_id);
  const periodClosed = ap.period_status === 'CLOSED';
  // En períodos cerrados no se registran abonos nuevos al período; todo pago
  // debe entrar como abono a la mora acumulada. En períodos abiertos, la mora
  // histórica conserva prioridad y solo el remanente va al período actual.
  const amountForAgreement = Math.min(paidAmount, agreementAvailable);
  const afterAgreement = Math.max(0, paidAmount - amountForAgreement);
  const amountForMora = periodClosed ? afterAgreement : Math.min(afterAgreement, moraAvailable);
  const amountForPeriod = periodClosed ? 0 : Math.min(Math.max(0, afterAgreement - amountForMora), periodPending);
  const amountForBalance = roundMoney(Math.max(0, paidAmount - amountForAgreement - amountForMora - amountForPeriod));
  const newPaid = parseFloat(ap.paid_amount) + amountForPeriod;
  const status  = newPaid >= total ? 'PAID' : newPaid > 0 ? 'PARTIAL' : ap.status;
  const paymentNotes = [
    notes || null,
    amountForAgreement > 0 ? `Pago aplicado a cuotas de convenio: $${amountForAgreement.toFixed(2)}` : null,
    amountForMora > 0 ? `Pago aplicado a mora de períodos nuevos: $${amountForMora.toFixed(2)}` : null,
    amountForBalance > 0 ? `Saldo a favor acreditado: $${amountForBalance.toFixed(2)}` : null,
  ].filter(Boolean).join('\n') || null;
  let uploadedProof = null;
  if (req.file) {
    uploadedProof = await uploadToCloudinary(
      req.file.buffer,
      paymentProofFolder(String(paymentDate).slice(0, 7)),
      req.file.mimetype,
      paymentProofFilename(ap.owner_unit_number, req.file.originalname)
    );
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    let rows;
    const paymentTransactionId = await createAliquotPaymentTransaction(client, {
      ownerId: ap.owner_id,
      amount: paidAmount,
      paymentDate,
      proofUrl: uploadedProof?.url || null,
      proofPublicId: uploadedProof?.publicId || null,
      notes: paymentNotes,
      sourceType: 'MANUAL',
      sourceReference: sourceReference || null,
      registeredBy: req.user.id,
      billingData: req.body.billingData,
    });
    const agreementApplications = await applyAgreementPayment(client, {
      ownerId: ap.owner_id, amount: amountForAgreement, paymentDate,
      transactionId: paymentTransactionId, registeredBy: req.user.id,
    });
    if (periodClosed) {
      const updateRes = await client.query(
        `UPDATE aliquot_payments SET
           notes = $1,
           proof_url = COALESCE($2, proof_url),
           proof_public_id = COALESCE($3, proof_public_id),
           proof_uploaded_at = CASE WHEN $2::text IS NOT NULL THEN NOW() ELSE proof_uploaded_at END,
           registered_by = $4,
           updated_by = $4
         WHERE id = $5 RETURNING *`,
        [paymentNotes, uploadedProof?.url || null, uploadedProof?.publicId || null, req.user.id, ap.id]
      );
      rows = updateRes.rows;
    } else {
      const updateRes = await client.query(
        `UPDATE aliquot_payments SET
           paid_amount = $1,
           payment_date = CASE WHEN $2::numeric > 0 THEN $3 ELSE payment_date END,
           status = $4,
           notes = $5,
           proof_url = COALESCE($6, proof_url),
           proof_public_id = COALESCE($7, proof_public_id),
           proof_uploaded_at = CASE WHEN $6::text IS NOT NULL THEN NOW() ELSE proof_uploaded_at END,
           registered_by = $8,
           updated_by = $8
         WHERE id = $9 RETURNING *`,
        [newPaid, amountForPeriod, paymentDate, status, paymentNotes,
         uploadedProof?.url || null, uploadedProof?.publicId || null, req.user.id, ap.id]
      );
      rows = updateRes.rows;
    }
    const paymentRecordId = await createAliquotPaymentRecord(client, {
      paymentId: ap.id,
      ownerId: ap.owner_id,
      periodId: ap.period_id,
      amount: paidAmount,
      amountForPeriod,
      amountForMora,
      paymentDate,
      proofUrl: uploadedProof?.url || null,
      proofPublicId: uploadedProof?.publicId || null,
      notes: paymentNotes,
      sourceType: 'MANUAL',
      sourceReference: sourceReference || null,
      transactionId: paymentTransactionId,
      registeredBy: req.user.id,
    });
    let moraPaymentRecordIds = [];
    if (amountForMora > 0) {
      moraPaymentRecordIds = await applyMoraPayment(client, {
        ownerId: ap.owner_id, amount: amountForMora, paymentDate,
        paymentType: 'ALIQUOT_EXCESS', sourceAliquotPaymentId: ap.id,
        aliquotPaymentRecordId: paymentRecordId,
        transactionId: paymentTransactionId,
        proofUrl: uploadedProof?.url || null, proofPublicId: uploadedProof?.publicId || null,
        notes: 'Pago de alícuota aplicado prioritariamente a mora.', registeredBy: req.user.id,
      });
      if (periodClosed) {
        const refreshed = await client.query('SELECT * FROM aliquot_payments WHERE id = $1', [ap.id]);
        rows = refreshed.rows;
      }
    }
    const balance = await createOwnerBalance(client, {
      ownerId: ap.owner_id, sourceTransactionId: paymentTransactionId,
      amount: amountForBalance, userId: req.user.id,
    });
    await client.query('COMMIT');
    if (uploadedProof && ap.proof_public_id && ap.proof_public_id !== uploadedProof.publicId) {
      try { await deleteProofIfUnreferenced(ap.proof_public_id); } catch (_) { /* best-effort */ }
    }
    success(res, { ...rows[0], agreementApplications, moraPaymentRecordIds, paymentRecordId, paymentTransactionId, balance, amountForBalance }, 200, `Pago registrado (${status})`);
  } catch (err) {
    await client.query('ROLLBACK');
    if (uploadedProof?.publicId) {
      try { await deleteFromCloudinary(uploadedProof.publicId); } catch (_) { /* best-effort */ }
    }
    throw err;
  } finally {
    client.release();
  }
});

// GET /condominium/payment-requests — solicitudes enviadas por propietarios
router.get('/payment-requests', authorizeAnyPermission('condo_period_detail.register_payment', 'condo_payments.register_payment'), async (req, res) => {
  const data = z.object({
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
    ownerId: z.string().max(36).optional(),
    paymentId: z.string().max(36).optional(),
    periodId: z.string().max(36).optional(),
  }).parse(req.query);

  const conditions = ['1=1'];
  const params = [];
  let idx = 1;
  if (data.status) {
    conditions.push(`opr.status = $${idx++}`);
    params.push(data.status);
  }
  if (data.ownerId) {
    conditions.push(`opr.owner_id = $${idx++}`);
    params.push(data.ownerId);
  }
  if (data.paymentId) {
    conditions.push(`opr.payment_id = $${idx++}`);
    params.push(data.paymentId);
  }
  if (data.periodId) {
    conditions.push(`opr.period_id = $${idx++}`);
    params.push(data.periodId);
  }

  const { rows } = await query(
    `SELECT opr.id, opr.payment_id AS "paymentId", opr.owner_id AS "ownerId",
            opr.period_id AS "periodId", opr.amount::float AS amount,
            opr.amount_for_period::float AS "amountForPeriod",
            opr.amount_for_mora::float AS "amountForMora",
            opr.payment_date AS "paymentDate", opr.proof_url AS "proofUrl",
            opr.notes, opr.status, opr.review_notes AS "reviewNotes",
            opr.reviewed_at AS "reviewedAt", opr.created_at AS "createdAt",
            co.name AS "ownerName", co.unit_number AS "unitNumber",
            co.mora_amount::float AS "currentMoraAmount",
            cep.month, cep.year,
            reviewer.email AS "reviewedByEmail"
     FROM owner_payment_requests opr
     JOIN condo_owners co ON co.id = opr.owner_id
     JOIN condo_expense_periods cep ON cep.id = opr.period_id
     LEFT JOIN users reviewer ON reviewer.id = opr.reviewed_by
     WHERE ${conditions.join(' AND ')}
     ORDER BY CASE opr.status WHEN 'PENDING' THEN 0 ELSE 1 END, opr.created_at DESC
     LIMIT 200`,
    params
  );
  success(res, rows);
});

// PATCH /condominium/payment-requests/:id/review — aprobar o rechazar solicitud
router.patch('/payment-requests/:id/review', authorizeAnyPermission('condo_period_detail.register_payment', 'condo_payments.register_payment'), async (req, res) => {
  const data = z.object({
    status: z.enum(['APPROVED', 'REJECTED']),
    reviewNotes: z.string().max(500).optional(),
  }).parse(req.body);

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const requestRes = await client.query(
      `SELECT opr.*, ap.paid_amount::float AS paid_amount, ap.aliquot_amount::float AS aliquot_amount,
              ap.status AS payment_status, ap.proof_public_id AS current_proof_public_id,
              cep.status AS period_status, cep.month, cep.year,
              o.mora_amount::float AS owner_mora_amount
       FROM owner_payment_requests opr
       JOIN aliquot_payments ap ON ap.id = opr.payment_id
       JOIN condo_expense_periods cep ON cep.id = opr.period_id
       JOIN condo_owners o ON o.id = opr.owner_id
       WHERE opr.id = $1
       FOR UPDATE OF opr, ap, o`,
      [req.params.id]
    );
    const paymentRequest = requestRes.rows[0];
    if (!paymentRequest) throw new AppError('Solicitud de pago no encontrada', 404);
    if (paymentRequest.status !== 'PENDING') throw new AppError('La solicitud ya fue revisada', 400);

    if (data.status === 'REJECTED') {
      const { rows } = await client.query(
        `UPDATE owner_payment_requests
         SET status = 'REJECTED', reviewed_by = $1, reviewed_at = NOW(),
             review_notes = $2, updated_by = $1
         WHERE id = $3
         RETURNING *`,
        [req.user.id, data.reviewNotes || null, paymentRequest.id]
      );
      await client.query('COMMIT');
      success(res, rows[0], 200, 'Solicitud rechazada');
      return;
    }

    const extras = (await client.query(
      'SELECT COALESCE(SUM(amount), 0)::float AS total FROM aliquot_payment_extras WHERE payment_id = $1',
      [paymentRequest.payment_id]
    )).rows[0].total;
    const totalDue = Number(paymentRequest.aliquot_amount || 0) + Number(extras || 0);
    const periodPending = Math.max(0, totalDue - Number(paymentRequest.paid_amount || 0));
    const moraAvailable = Number(paymentRequest.owner_mora_amount || 0);
    const agreementAvailable = await getPayableAgreementBalance(client, paymentRequest.owner_id);
    const periodClosed = paymentRequest.period_status === 'CLOSED';
    const amount = Number(paymentRequest.amount || 0);
    const amountForAgreement = Math.min(amount, agreementAvailable);
    const afterAgreement = Math.max(0, amount - amountForAgreement);
    const amountForMora = periodClosed ? afterAgreement : Math.min(afterAgreement, moraAvailable);
    const amountForPeriod = periodClosed ? 0 : Math.min(Math.max(0, afterAgreement - amountForMora), periodPending);
    const amountForBalance = roundMoney(Math.max(0, amount - amountForAgreement - amountForMora - amountForPeriod));
    const newPaid = Number(paymentRequest.paid_amount || 0) + amountForPeriod;
    const status = newPaid >= totalDue - 0.01 ? 'PAID' : newPaid > 0 ? 'PARTIAL' : paymentRequest.payment_status;
    const reviewNote = [
      paymentRequest.notes || null,
      data.reviewNotes ? `Revisión administración: ${data.reviewNotes}` : null,
      amountForAgreement > 0 ? `Pago aprobado aplicado a cuotas de convenio: $${amountForAgreement.toFixed(2)}` : null,
      amountForMora > 0 ? `Pago aprobado aplicado a mora de períodos nuevos: $${amountForMora.toFixed(2)}` : null,
      amountForBalance > 0 ? `Saldo a favor acreditado: $${amountForBalance.toFixed(2)}` : null,
    ].filter(Boolean).join('\n') || null;

    const paymentTransactionId = await createAliquotPaymentTransaction(client, {
      ownerId: paymentRequest.owner_id,
      amount,
      paymentDate: paymentRequest.payment_date,
      proofUrl: paymentRequest.proof_url,
      proofPublicId: paymentRequest.proof_public_id,
      notes: reviewNote,
      sourceType: 'OWNER_REQUEST',
      ownerPaymentRequestId: paymentRequest.id,
      registeredBy: req.user.id,
      billingData: req.body.billingData,
    });
    const agreementApplications = await applyAgreementPayment(client, {
      ownerId: paymentRequest.owner_id, amount: amountForAgreement, paymentDate: paymentRequest.payment_date,
      transactionId: paymentTransactionId, registeredBy: req.user.id,
    });

    const { rows } = await client.query(
      `UPDATE aliquot_payments SET
         paid_amount = CASE WHEN $1::numeric > 0 THEN $2 ELSE paid_amount END,
         payment_date = CASE WHEN $1::numeric > 0 THEN $3 ELSE payment_date END,
         status = $4,
         proof_url = $5,
         proof_public_id = $6,
         proof_uploaded_at = NOW(),
         notes = $7,
         registered_by = $8,
         updated_by = $8
       WHERE id = $9
       RETURNING *`,
      [
        amountForPeriod, newPaid, paymentRequest.payment_date, status,
        paymentRequest.proof_url, paymentRequest.proof_public_id,
        reviewNote, req.user.id, paymentRequest.payment_id,
      ]
    );

    const paymentRecordId = await createAliquotPaymentRecord(client, {
      paymentId: paymentRequest.payment_id,
      ownerId: paymentRequest.owner_id,
      periodId: paymentRequest.period_id,
      amount,
      amountForPeriod,
      amountForMora,
      paymentDate: paymentRequest.payment_date,
      proofUrl: paymentRequest.proof_url,
      proofPublicId: paymentRequest.proof_public_id,
      notes: reviewNote,
      sourceType: 'PROOF',
      transactionId: paymentTransactionId,
      registeredBy: req.user.id,
    });
    let moraPaymentRecordIds = [];
    if (amountForMora > 0) {
      moraPaymentRecordIds = await applyMoraPayment(client, {
        ownerId: paymentRequest.owner_id,
        amount: amountForMora,
        paymentDate: paymentRequest.payment_date,
        paymentType: 'ALIQUOT_EXCESS',
        sourceAliquotPaymentId: paymentRequest.payment_id,
        aliquotPaymentRecordId: paymentRecordId,
        transactionId: paymentTransactionId,
        proofUrl: paymentRequest.proof_url,
        proofPublicId: paymentRequest.proof_public_id,
        notes: 'Solicitud de propietario aprobada y aplicada prioritariamente a mora.',
        registeredBy: req.user.id,
      });
    }
    const balance = await createOwnerBalance(client, {
      ownerId: paymentRequest.owner_id, sourceTransactionId: paymentTransactionId,
      amount: amountForBalance, userId: req.user.id,
    });

    await client.query(
      `UPDATE owner_payment_requests
       SET status = 'APPROVED', amount_for_period = $1, amount_for_mora = $2,
           reviewed_by = $3, reviewed_at = NOW(), review_notes = $4,
           payment_record_id = $5, mora_record_ids = $6, payment_transaction_id = $8, updated_by = $3
       WHERE id = $7`,
      [amountForPeriod, amountForMora, req.user.id, data.reviewNotes || null,
       paymentRecordId, moraPaymentRecordIds, paymentRequest.id, paymentTransactionId]
    );

    await client.query('COMMIT');
    if (paymentRequest.current_proof_public_id && paymentRequest.current_proof_public_id !== paymentRequest.proof_public_id) {
      try { await deleteProofIfUnreferenced(paymentRequest.current_proof_public_id); } catch (_) { /* best-effort */ }
    }
    success(res, { payment: rows[0], agreementApplications, paymentRecordId, moraPaymentRecordIds, paymentTransactionId, balance, amountForBalance }, 200, `Solicitud aprobada y pago registrado (${status})`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// POST /condominium/payments/:paymentId/ocr-confirm
// Confirma una coincidencia previamente revisada: guarda el comprobante en el
// bucket y registra el valor contra la alícuota del mismo período.
router.post('/payments/:paymentId/ocr-confirm', authorizeAnyPermission('condo_period_detail.scan_ocr', 'condo_payments.scan_ocr'), uploadSingle, async (req, res) => {
  const data = z.object({
    amount:        z.coerce.number().positive(),
    paymentDate:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de pago inválida'),
    ocrSenderName: z.string().max(200).optional(),
    ocrBank:       z.string().max(200).optional(),
    movementProofUrl: z.string().url().optional(),
    movementProofPublicId: z.string().min(1).optional(),
    movementSourceType: z.enum(['OCR', 'BANK_MOVEMENT']).optional(),
    movementRowData: z.string().max(20000).optional(),
  }).refine(
    (value) => Boolean(value.movementProofUrl) === Boolean(value.movementProofPublicId),
    { message: 'La referencia al archivo de movimientos está incompleta' }
  ).parse(req.body);

  const sharedMovementProof = !!data.movementProofUrl && !!data.movementProofPublicId;
  if (!req.file && !sharedMovementProof) throw new AppError('Comprobante requerido', 400);
  if (
    sharedMovementProof &&
    !data.movementProofPublicId.startsWith('habbita/condominio/movimientos/') &&
    !data.movementProofPublicId.startsWith('rrhh-admin/condominio/movimientos/') &&
    !data.movementProofPublicId.startsWith(`${cloudinaryRootFolder()}/movimientos/`) &&
    !data.movementProofPublicId.startsWith(`${MOVEMENT_EXCEL_CLOUDINARY_FOLDER}/`)
  ) {
    throw new AppError('La referencia al archivo de movimientos no es válida', 400);
  }
  let movementRowData = null;
  if (data.movementRowData) {
    try {
      movementRowData = JSON.parse(data.movementRowData);
    } catch (_) {
      throw new AppError('Los datos del movimiento no son válidos', 400);
    }
    if (!movementRowData || typeof movementRowData !== 'object' || Array.isArray(movementRowData)) {
      throw new AppError('Los datos del movimiento no son válidos', 400);
    }
  }

  const apRes = await query(
    `SELECT ap.*, cep.month, cep.year, cep.status AS period_status,
            o.mora_amount::float AS owner_mora_amount,
            o.unit_number AS owner_unit_number
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     JOIN condo_owners o ON o.id = ap.owner_id
     WHERE ap.id = $1`,
    [req.params.paymentId]
  );
  const ap = apRes.rows[0];
  if (!ap) throw new AppError('Pago no encontrado', 404);
  if (ap.period_status === 'CLOSED') throw new AppError('El período está cerrado', 400);
  if (ap.status === 'PAID') throw new AppError('La alícuota ya está pagada', 400);

  const expectedMonth = `${ap.year}-${String(ap.month).padStart(2, '0')}`;
  // if (data.paymentDate.slice(0, 7) !== expectedMonth) {
  //   throw new AppError(`La fecha del comprobante no corresponde al período ${expectedMonth}`, 400);
  // }

  const extras = (await query(
    'SELECT COALESCE(SUM(amount), 0)::float AS total FROM aliquot_payment_extras WHERE payment_id = $1',
    [ap.id]
  )).rows[0].total;
  const totalDue = parseFloat(ap.aliquot_amount) + extras;
  const periodPending = Math.max(0, totalDue - parseFloat(ap.paid_amount));
  const moraAvailable = ap.owner_mora_amount;
  const agreementAvailable = await getPayableAgreementBalance({ query }, ap.owner_id);
  const amountForAgreement = Math.min(data.amount, agreementAvailable);
  const afterAgreement = Math.max(0, data.amount - amountForAgreement);
  const amountForMora = Math.min(afterAgreement, moraAvailable);
  const amountForPeriod = Math.min(Math.max(0, afterAgreement - amountForMora), periodPending);
  const amountForBalance = roundMoney(Math.max(0, data.amount - amountForAgreement - amountForMora - amountForPeriod));
  const newPaid = parseFloat(ap.paid_amount) + amountForPeriod;
  const status = newPaid >= totalDue ? 'PAID' : newPaid > 0 ? 'PARTIAL' : ap.status;

  const uploadedNewProof = !sharedMovementProof;
  const proof = sharedMovementProof
    ? { url: data.movementProofUrl, publicId: data.movementProofPublicId }
    : await uploadToCloudinary(
      req.file.buffer,
      paymentProofFolder(expectedMonth),
      req.file.mimetype,
      paymentProofFilename(ap.owner_unit_number, req.file.originalname)
    );
  const { url, publicId } = proof;
  const sourceType = data.movementSourceType === 'BANK_MOVEMENT' ? 'BANK_MOVEMENT' : 'OCR';
  const sourceReference = sourceType === 'BANK_MOVEMENT'
    ? movementReferenceFromRow(movementRowData)
    : null;
  if (sourceType === 'BANK_MOVEMENT' || data.ocrSenderName) {
    await ensureBankMovementSchema();
  }
  const sourceLabel = sourceType === 'BANK_MOVEMENT'
    ? 'Excel de movimientos bancarios'
    : 'Comprobante OCR';
  const ocrNote = [
    `${sourceLabel}: ${req.file?.originalname || 'archivo de movimientos bancarios'}`,
    sourceReference ? `referencia ${sourceReference}` : null,
    data.ocrSenderName ? `remitente ${data.ocrSenderName}` : null,
    data.ocrBank ? `banco ${data.ocrBank}` : null,
    amountForAgreement > 0 ? `pago aplicado a convenio $${amountForAgreement.toFixed(2)}` : null,
    amountForMora > 0 ? `pago aplicado a mora de períodos nuevos $${amountForMora.toFixed(2)}` : null,
    amountForBalance > 0 ? `saldo a favor acreditado $${amountForBalance.toFixed(2)}` : null,
  ].filter(Boolean).join(' — ');

  const client = await getClient();
  try {
    await client.query('BEGIN');
    if (sourceType === 'BANK_MOVEMENT' && sourceReference) {
      const duplicate = await client.query(
        `SELECT pr.id,
                o.name AS "ownerName",
                o.unit_number AS "apartmentNumber"
         FROM aliquot_payment_records pr
         JOIN condo_owners o ON o.id = pr.owner_id
         WHERE pr.period_id = $1
           AND pr.source_type = 'BANK_MOVEMENT'
           AND pr.source_reference = $2
         LIMIT 1`,
        [ap.period_id, sourceReference]
      );
      if (duplicate.rows[0]) {
        throw new AppError(duplicateBankMovementMessage(sourceReference, duplicate.rows[0]), 400);
      }
    }
    const { rows } = await client.query(
      `UPDATE aliquot_payments SET
         paid_amount = $1,
         payment_date = CASE WHEN $2::numeric > 0 THEN $3 ELSE payment_date END,
         status = $4, proof_url = $5, proof_public_id = $6, proof_uploaded_at = NOW(),
         notes = $7, registered_by = $8, updated_by = $8
       WHERE id = $9
       RETURNING *`,
      [newPaid, amountForPeriod, data.paymentDate, status, url, publicId,
       [ap.notes, ocrNote].filter(Boolean).join('\n'), req.user.id, ap.id]
    );

    const paymentTransactionId = await createAliquotPaymentTransaction(client, {
      ownerId: ap.owner_id,
      amount: data.amount,
      paymentDate: data.paymentDate,
      proofUrl: url,
      proofPublicId: publicId,
      notes: ocrNote,
      sourceType,
      sourceReference,
      registeredBy: req.user.id,
      billingData: req.body.billingData,
    });
    const agreementApplications = await applyAgreementPayment(client, {
      ownerId: ap.owner_id, amount: amountForAgreement, paymentDate: data.paymentDate,
      transactionId: paymentTransactionId, registeredBy: req.user.id,
    });

    const paymentRecordId = await createAliquotPaymentRecord(client, {
      paymentId: ap.id,
      ownerId: ap.owner_id,
      periodId: ap.period_id,
      amount: data.amount,
      amountForPeriod,
      amountForMora,
      paymentDate: data.paymentDate,
      proofUrl: url,
      proofPublicId: publicId,
      notes: ocrNote,
      sourceType,
      sourceReference,
      transactionId: paymentTransactionId,
      registeredBy: req.user.id,
    });
    if (amountForMora > 0) {
      await applyMoraPayment(client, {
        ownerId: ap.owner_id, amount: amountForMora, paymentDate: data.paymentDate,
        paymentType: 'ALIQUOT_EXCESS', sourceAliquotPaymentId: ap.id,
        aliquotPaymentRecordId: paymentRecordId,
        transactionId: paymentTransactionId,
        proofUrl: url, proofPublicId: publicId,
        notes: 'Comprobante OCR aplicado prioritariamente a mora.', registeredBy: req.user.id,
      });
    }
    const balance = await createOwnerBalance(client, {
      ownerId: ap.owner_id, sourceTransactionId: paymentTransactionId,
      amount: amountForBalance, userId: req.user.id,
    });

    if (sourceType === 'BANK_MOVEMENT' && movementRowData) {
      await learnBankMovementPatterns(client, {
        ownerId: ap.owner_id,
        periodId: ap.period_id,
        movementRowData,
        registeredBy: req.user.id,
      });
    } else if (data.ocrSenderName) {
      // Los comprobantes confirmados alimentan la misma base de aprendizaje
      // usada por movimientos. Así un remitente puede sugerir otro predio que
      // ya pagó anteriormente, sin depender del valor del comprobante.
      await learnBankMovementPatterns(client, {
        ownerId: ap.owner_id,
        periodId: ap.period_id,
        movementRowData: { payerName: data.ocrSenderName },
        registeredBy: req.user.id,
      });
    }

    await client.query('COMMIT');

    // No se elimina el comprobante anterior hasta que el nuevo ya quedó
    // persistido. Si Cloudinary falla al borrar, el pago nuevo sigue siendo válido.
    if (ap.proof_public_id && ap.proof_public_id !== publicId) {
      try { await deleteProofIfUnreferenced(ap.proof_public_id); } catch (_) { /* best-effort */ }
    }
    success(res, { ...rows[0], agreementApplications, paymentRecordId, paymentTransactionId, balance, amountForBalance }, 200, `Comprobante confirmado y pago registrado (${status})`);
  } catch (err) {
    await client.query('ROLLBACK');
    if (uploadedNewProof) {
      try { await deleteFromCloudinary(publicId); } catch (_) { /* best-effort */ }
    }
    throw err;
  } finally {
    client.release();
  }
});

// ── Extras por pago ────────────────────────────────────────────

// POST /condominium/payments/:paymentId/extras — agregar cargo extra
router.post('/payments/:paymentId/extras', authorizeAnyPermission('condo_period_detail.update', 'condo_payments.update'), async (req, res) => {
  const { amount, notes } = z.object({
    amount: z.number().positive(),
    notes:  z.string().min(1).max(500),
  }).parse(req.body);

  const apRes = await query(
    `SELECT ap.id, ap.status, cep.status AS period_status
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.id = $1`,
    [req.params.paymentId]
  );
  if (!apRes.rows[0]) throw new AppError('Pago no encontrado', 404);
  if (apRes.rows[0].period_status === 'CLOSED') throw new AppError('No se pueden agregar cargos extra a un período cerrado', 400);
  if (apRes.rows[0].status === 'PAID') throw new AppError('No se puede modificar un pago ya completado', 400);

  const { rows } = await query(
    `INSERT INTO aliquot_payment_extras (id, payment_id, amount, notes, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $5)
     RETURNING id, payment_id AS "paymentId", amount::float, notes, created_at AS "createdAt"`,
    [newId(), req.params.paymentId, amount, notes, req.user.id]
  );
  success(res, rows[0], 201, 'Cargo extra agregado');
});

// PATCH /condominium/extras/:extraId — editar cargo extra
router.patch('/extras/:extraId', authorizeAnyPermission('condo_period_detail.update', 'condo_payments.update'), async (req, res) => {
  const { amount, notes } = z.object({
    amount: z.number().positive(),
    notes:  z.string().min(1).max(500),
  }).parse(req.body);

  const exRes = await query(
    `SELECT e.id, ap.status, cep.status AS period_status FROM aliquot_payment_extras e
     JOIN aliquot_payments ap ON ap.id = e.payment_id
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE e.id = $1`,
    [req.params.extraId]
  );
  if (!exRes.rows[0]) throw new AppError('Cargo extra no encontrado', 404);
  if (exRes.rows[0].period_status === 'CLOSED') throw new AppError('No se pueden editar cargos extra de un período cerrado', 400);
  if (exRes.rows[0].status === 'PAID') throw new AppError('No se puede modificar un pago ya completado', 400);

  const { rows } = await query(
    `UPDATE aliquot_payment_extras SET amount = $1, notes = $2, updated_by = $3
     WHERE id = $4
     RETURNING id, payment_id AS "paymentId", amount::float, notes, created_at AS "createdAt"`,
    [amount, notes, req.user.id, req.params.extraId]
  );
  success(res, rows[0], 200, 'Cargo extra actualizado');
});

// DELETE /condominium/extras/:extraId — eliminar cargo extra
router.delete('/extras/:extraId', authorizeAnyPermission('condo_period_detail.delete', 'condo_payments.delete'), async (req, res) => {
  const exRes = await query(
    `SELECT e.id, ap.status, cep.status AS period_status FROM aliquot_payment_extras e
     JOIN aliquot_payments ap ON ap.id = e.payment_id
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE e.id = $1`,
    [req.params.extraId]
  );
  if (!exRes.rows[0]) throw new AppError('Cargo extra no encontrado', 404);
  if (exRes.rows[0].period_status === 'CLOSED') throw new AppError('No se pueden eliminar cargos extra de un período cerrado', 400);
  if (exRes.rows[0].status === 'PAID') throw new AppError('No se puede eliminar un cargo de un pago ya completado', 400);

  await query('DELETE FROM aliquot_payment_extras WHERE id = $1', [req.params.extraId]);
  success(res, null, 200, 'Cargo extra eliminado');
});

// POST /condominium/payments/:paymentId/proof — subir comprobante
router.post('/payments/:paymentId/proof', authorizeAnyPermission('condo_period_detail.upload', 'condo_payments.upload'), uploadSingle, async (req, res) => {
  if (!req.file) throw new AppError('Archivo requerido', 400);

  const apRes = await query(
    `SELECT ap.*, o.unit_number AS owner_unit_number
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     WHERE ap.id = $1`,
    [req.params.paymentId]
  );
  const ap = apRes.rows[0];
  if (!ap) throw new AppError('Pago no encontrado', 404);

  let moraPaymentRecordIds = [];
  let paymentRecordId = null;
  try {
    moraPaymentRecordIds = req.body.moraPaymentRecordIds ? JSON.parse(req.body.moraPaymentRecordIds) :
      (req.body.moraPaymentRecordId ? [req.body.moraPaymentRecordId] : []);
    paymentRecordId = req.body.paymentRecordId || null;
  } catch (_) {
    throw new AppError('Registros de abono a mora inválidos', 400);
  }
  if (!Array.isArray(moraPaymentRecordIds) || !moraPaymentRecordIds.every(id => typeof id === 'string')) {
    throw new AppError('Registros de abono a mora inválidos', 400);
  }
  if (paymentRecordId && typeof paymentRecordId !== 'string') {
    throw new AppError('Registro de pago inválido', 400);
  }
  if (paymentRecordId) {
    const recordRes = await query(
      'SELECT id FROM aliquot_payment_records WHERE id = $1 AND payment_id = $2',
      [paymentRecordId, ap.id]
    );
    if (!recordRes.rows[0]) throw new AppError('Registro de pago no encontrado', 404);
  }
  if (moraPaymentRecordIds.length) {
    const recordRes = await query(
      'SELECT id FROM mora_payment_records WHERE id = ANY($1) AND aliquot_payment_id = $2',
      [moraPaymentRecordIds, ap.id]
    );
    if (recordRes.rows.length !== moraPaymentRecordIds.length) {
      throw new AppError('Registro de abono a mora no encontrado', 404);
    }
  }

  const month = String(ap.created_at).slice(0, 7);
  const folder = paymentProofFolder(month);
  const { url, publicId } = await uploadToCloudinary(
    req.file.buffer, folder, req.file.mimetype, paymentProofFilename(ap.owner_unit_number, req.file.originalname)
  );

  const newStatus = ap.status === 'PENDING' && parseFloat(ap.paid_amount) > 0.01 ? 'PARTIAL' : ap.status;

  const { rows } = await query(
    `UPDATE aliquot_payments SET
       proof_url = $1, proof_public_id = $2, proof_uploaded_at = NOW(), status = $3,
       updated_by = $4
     WHERE id = $5 RETURNING *`,
    [url, publicId, newStatus, req.user.id, ap.id]
  );

  if (moraPaymentRecordIds.length) {
    await query(
      `UPDATE mora_payment_records SET proof_url = $1, proof_public_id = $2, updated_by = $3
       WHERE id = ANY($4)`,
      [url, publicId, req.user.id, moraPaymentRecordIds]
    );
  }
  if (paymentRecordId) {
    await query(
      `UPDATE aliquot_payment_records SET proof_url = $1, proof_public_id = $2, updated_by = $3
       WHERE id = $4`,
      [url, publicId, req.user.id, paymentRecordId]
    );
  }
  if (paymentRecordId || moraPaymentRecordIds.length) {
    await ensurePaymentTransactionSchema();
    await query(
      `UPDATE aliquot_payment_transactions
       SET proof_url = $1, proof_public_id = $2, updated_by = $3
       WHERE id IN (
         SELECT transaction_id FROM aliquot_payment_records WHERE id = $4
         UNION
         SELECT transaction_id FROM mora_payment_records WHERE id = ANY($5)
       )`,
      [url, publicId, req.user.id, paymentRecordId || '', moraPaymentRecordIds]
    );
  }

  if (ap.proof_public_id && ap.proof_public_id !== publicId) {
    try { await deleteProofIfUnreferenced(ap.proof_public_id); } catch (_) { /* best-effort */ }
  }

  success(res, rows[0], 200, 'Comprobante subido');
});

// DELETE /condominium/payments/:paymentId/proof
router.delete('/payments/:paymentId/proof', authorizeAnyPermission('condo_period_detail.delete', 'condo_payments.delete'), async (req, res) => {
  const apRes = await query(
    'SELECT proof_public_id FROM aliquot_payments WHERE id = $1',
    [req.params.paymentId]
  );
  const ap = apRes.rows[0];
  if (!ap) throw new AppError('Pago no encontrado', 404);
  if (!ap.proof_public_id) throw new AppError('No hay comprobante', 400);

  await query(
    `UPDATE aliquot_payments SET proof_url = NULL, proof_public_id = NULL, proof_uploaded_at = NULL,
     updated_by = $1
     WHERE id = $2`,
    [req.user.id, req.params.paymentId]
  );
  try { await deleteProofIfUnreferenced(ap.proof_public_id); } catch (_) { /* best-effort */ }
  success(res, null, 200, 'Comprobante eliminado');
});

// DELETE /condominium/payment-records/:recordId — eliminar registro de pago y revertir saldos
router.delete('/payment-records/:recordId', authorizeAnyPermission('condo_period_detail.delete', 'condo_payments.delete'), async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    const recordRes = await client.query(
      `SELECT pr.*, cep.status AS period_status, ap.status AS payment_status
       FROM aliquot_payment_records pr
       JOIN condo_expense_periods cep ON cep.id = pr.period_id
       JOIN aliquot_payments ap ON ap.id = pr.payment_id
       WHERE pr.id = $1
       FOR UPDATE OF pr`,
      [req.params.recordId]
    );
    const record = recordRes.rows[0];
    if (!record) throw new AppError('Registro de pago no encontrado', 404);
    const amountForPeriod = Number(record.amount_for_period || 0);
    if (record.period_status === 'CLOSED' && amountForPeriod > 0.01) {
      throw new AppError('No se puede eliminar la parte aplicada a un período cerrado. Reabre el período donde se registró el pago primero.', 400);
    }

    const transactionId = record.transaction_id;
    await ensureOwnerBalanceSchema();
    const balanceApplicationRes = await client.query(
      `SELECT ba.id, ba.balance_id, ba.amount::float AS amount,
              b.available_amount::float AS available_amount
         FROM condo_owner_balance_applications ba
         JOIN condo_owner_balances b ON b.id = ba.balance_id
        WHERE ba.payment_record_id = $1
        FOR UPDATE OF ba, b`,
      [record.id]
    );
    const balanceApplication = balanceApplicationRes.rows[0] || null;
    if (transactionId && !balanceApplication) {
      const sourceBalanceRes = await client.query(
        `SELECT b.id
           FROM condo_owner_balances b
          WHERE b.source_transaction_id = $1
          LIMIT 1
          FOR UPDATE`,
        [transactionId]
      );
      if (sourceBalanceRes.rows[0]) {
        throw new AppError('No se puede eliminar este pago porque mantiene saldo a favor o aplicaciones asociadas.', 400);
      }
    }
    const proofPublicIds = [record.proof_public_id].filter(Boolean);
    if (transactionId) {
      const txProofRes = await client.query(
        'SELECT proof_public_id FROM aliquot_payment_transactions WHERE id = $1',
        [transactionId]
      );
      if (txProofRes.rows[0]?.proof_public_id) proofPublicIds.push(txProofRes.rows[0].proof_public_id);
    }

    const moraRecordsRes = await client.query(
      `SELECT mr.id, mr.debt_payment_id, mr.amount::float AS amount, mr.proof_public_id,
              debt_period.status AS debt_period_status
       FROM mora_payment_records mr
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       WHERE aliquot_payment_record_id = $1
       FOR UPDATE OF mr`,
      [record.id]
    );
    const moraRecords = moraRecordsRes.rows;
    if (moraRecords.some(row => row.debt_payment_id && row.debt_period_status === 'CLOSED')) {
      throw new AppError('No se pueden eliminar abonos aplicados a mora de un período cerrado. Reabre el período de mora primero.', 400);
    }
    for (const moraRecord of moraRecords) {
      if (moraRecord.proof_public_id) proofPublicIds.push(moraRecord.proof_public_id);
      if (!moraRecord.debt_payment_id) continue;
      await client.query(
        `UPDATE aliquot_payments
         SET paid_amount = GREATEST(0, paid_amount - $1), updated_by = $2
         WHERE id = $3`,
        [moraRecord.amount, req.user.id, moraRecord.debt_payment_id]
      );
    }

    if (amountForPeriod > 0.01) {
      await client.query(
        `UPDATE aliquot_payments
         SET paid_amount = GREATEST(0, paid_amount - $1), updated_by = $2
         WHERE id = $3`,
        [amountForPeriod, req.user.id, record.payment_id]
      );
    }
    await updatePaymentStatusFromPaid(
      client,
      record.payment_id,
      record.payment_status === 'OVERDUE' ? 'CLOSED' : record.period_status,
      req.user.id
    );

    const debtPaymentIds = [...new Set(moraRecords.map(row => row.debt_payment_id).filter(Boolean))];
    if (debtPaymentIds.length) {
      const debtPeriodRes = await client.query(
        `SELECT ap.id, cep.status AS period_status
         FROM aliquot_payments ap
         JOIN condo_expense_periods cep ON cep.id = ap.period_id
         WHERE ap.id = ANY($1)`,
        [debtPaymentIds]
      );
      for (const debtPayment of debtPeriodRes.rows) {
        await updatePaymentStatusFromPaid(
          client,
          debtPayment.id,
          debtPayment.period_status,
          req.user.id
        );
      }
    }

    const unassignedMoraTotal = moraRecords
      .filter(row => !row.debt_payment_id)
      .reduce((sum, row) => sum + Number(row.amount || 0), 0);
    if (unassignedMoraTotal > 0.01) {
      await client.query(
        `UPDATE condo_owners
         SET mora_amount = mora_amount + $1, updated_by = $2
         WHERE id = $3`,
        [unassignedMoraTotal, req.user.id, record.owner_id]
      );
    }

    await client.query('DELETE FROM mora_payment_records WHERE aliquot_payment_record_id = $1', [record.id]);
    if (balanceApplication) {
      await client.query(
        `UPDATE condo_owner_balances
            SET available_amount = available_amount + $1, status = 'ACTIVE', updated_by = $2
          WHERE id = $3`,
        [balanceApplication.amount, req.user.id, balanceApplication.balance_id]
      );
      await client.query('DELETE FROM condo_owner_balance_applications WHERE id = $1', [balanceApplication.id]);
    }
    await client.query('DELETE FROM aliquot_payment_records WHERE id = $1', [record.id]);

    if (transactionId && !balanceApplication) {
      const txUsageRes = await client.query(
        `SELECT
           (SELECT COUNT(*) FROM aliquot_payment_records WHERE transaction_id = $1)::int AS aliquot_count,
           (SELECT COUNT(*) FROM mora_payment_records WHERE transaction_id = $1)::int AS mora_count`,
        [transactionId]
      );
      const usage = txUsageRes.rows[0];
      if (Number(usage.aliquot_count || 0) === 0 && Number(usage.mora_count || 0) === 0) {
        await client.query('DELETE FROM aliquot_payment_transactions WHERE id = $1', [transactionId]);
      } else {
        await client.query(
          `UPDATE aliquot_payment_transactions
           SET amount = GREATEST(0, amount - $1), updated_by = $2
           WHERE id = $3`,
          [record.amount, req.user.id, transactionId]
        );
      }
    }

    await client.query('COMMIT');
    for (const publicId of [...new Set(proofPublicIds.filter(Boolean))]) {
      try { await deleteProofIfUnreferenced(publicId); } catch (_) { /* best-effort */ }
    }
    success(res, null, 200, 'Registro de pago eliminado');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// DELETE /condominium/mora-payment-records/:recordId — eliminar abono directo a mora y revertir saldos
router.delete('/mora-payment-records/:recordId', authorizeAnyPermission('condo_period_detail.delete', 'condo_payments.delete', 'condo_morosidad.register_payment'), async (req, res) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    const targetRes = await client.query(
      `SELECT mr.*, debt_period.status AS debt_period_status
       FROM mora_payment_records mr
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       WHERE mr.id = $1
       FOR UPDATE OF mr`,
      [req.params.recordId]
    );
    const target = targetRes.rows[0];
    if (!target) throw new AppError('Abono a mora no encontrado', 404);
    if (target.aliquot_payment_record_id) {
      throw new AppError('Este abono de mora pertenece a un pago de alícuota. Elimina el registro de pago asociado para revertir todas sus aplicaciones.', 400);
    }
    if (target.transaction_id) {
      await ensureOwnerBalanceSchema();
      const sourceBalance = await client.query(
        `SELECT id FROM condo_owner_balances
          WHERE source_transaction_id = $1
          LIMIT 1 FOR UPDATE`,
        [target.transaction_id]
      );
      if (sourceBalance.rows[0]) {
        throw new AppError('No se puede eliminar este pago porque mantiene saldo a favor o aplicaciones asociadas.', 400);
      }
    }

    const recordsRes = await client.query(
      `SELECT mr.*, debt_period.status AS debt_period_status
       FROM mora_payment_records mr
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       WHERE mr.aliquot_payment_record_id IS NULL
         AND (
           ($1::varchar IS NOT NULL AND mr.transaction_id = $1)
           OR ($1::varchar IS NULL AND mr.id = $2)
         )
       FOR UPDATE OF mr`,
      [target.transaction_id, target.id]
    );
    const records = recordsRes.rows;
    if (records.some(row => row.debt_period_status === 'CLOSED')) {
      throw new AppError('No se pueden eliminar abonos de mora de un período cerrado. Reabre el período primero.', 400);
    }

    const proofPublicIds = records.map(row => row.proof_public_id).filter(Boolean);
    const debtPaymentIds = [...new Set(records.map(row => row.debt_payment_id).filter(Boolean))];
    for (const record of records) {
      if (!record.debt_payment_id) continue;
      await client.query(
        `UPDATE aliquot_payments
         SET paid_amount = GREATEST(0, paid_amount - $1), updated_by = $2
         WHERE id = $3`,
        [record.amount, req.user.id, record.debt_payment_id]
      );
    }

    if (debtPaymentIds.length) {
      const debtPeriodRes = await client.query(
        `SELECT ap.id, cep.status AS period_status
         FROM aliquot_payments ap
         JOIN condo_expense_periods cep ON cep.id = ap.period_id
         WHERE ap.id = ANY($1)`,
        [debtPaymentIds]
      );
      for (const debtPayment of debtPeriodRes.rows) {
        await updatePaymentStatusFromPaid(client, debtPayment.id, debtPayment.period_status, req.user.id);
      }
    }

    const moraTotal = records.reduce((sum, row) => sum + Number(row.amount || 0), 0);
    const unassignedMoraTotal = records
      .filter(row => !row.debt_payment_id)
      .reduce((sum, row) => sum + Number(row.amount || 0), 0);
    if (unassignedMoraTotal > 0.01) {
      await client.query(
        `UPDATE condo_owners
         SET mora_amount = mora_amount + $1, updated_by = $2
         WHERE id = $3`,
        [unassignedMoraTotal, req.user.id, target.owner_id]
      );
    }

    await client.query('DELETE FROM mora_payment_records WHERE id = ANY($1)', [records.map(row => row.id)]);

    if (target.transaction_id) {
      const txUsageRes = await client.query(
        `SELECT
           (SELECT COUNT(*) FROM aliquot_payment_records WHERE transaction_id = $1)::int AS aliquot_count,
           (SELECT COUNT(*) FROM mora_payment_records WHERE transaction_id = $1)::int AS mora_count`,
        [target.transaction_id]
      );
      const usage = txUsageRes.rows[0];
      if (Number(usage.aliquot_count || 0) === 0 && Number(usage.mora_count || 0) === 0) {
        await client.query('DELETE FROM aliquot_payment_transactions WHERE id = $1', [target.transaction_id]);
      } else {
        await client.query(
          `UPDATE aliquot_payment_transactions
           SET amount = GREATEST(0, amount - $1), updated_by = $2
           WHERE id = $3`,
          [moraTotal, req.user.id, target.transaction_id]
        );
      }
    }

    await client.query('COMMIT');
    for (const publicId of [...new Set(proofPublicIds.filter(Boolean))]) {
      try { await deleteProofIfUnreferenced(publicId); } catch (_) { /* best-effort */ }
    }
    success(res, null, 200, 'Abono a mora eliminado');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// GET /condominium/payments/:paymentId/pdf
router.get('/payments/:paymentId/pdf', authorizeAnyPermission('condo_period_detail.download_pdf', 'condo_payments.download_pdf'), async (req, res) => {
  const { rows } = await query(
    `SELECT ap.*, o.name AS owner_name, o.unit_number, o.email AS owner_email,
            o.participation_pct, o.mora_amount::float AS owner_mora_amount,
            cep.month, cep.year, cep.total_expenses,
            cep.total_provisions, cep.grand_total,
            cep.billing_mode, cep.default_fixed_fee,
            cfg.module_label, cfg.unit_label, cfg.unit_label_short, cfg.unit_placeholder
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     LEFT JOIN condo_config cfg ON TRUE
     WHERE ap.id = $1`,
    [req.params.paymentId]
  );
  if (!rows[0]) throw new AppError('Pago no encontrado', 404);

  const payment = rows[0];
  const periodSummaryData = await getPeriodSummaryPdfData(payment.period_id);
  const extras = await getPaymentExtras(payment.id);
  const moraDebts = await getOwnerMoraDebts(payment.owner_id, payment.owner_mora_amount);
  const unitSlug = String(periodSummaryData.unitLabelShort || 'unidad')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unidad';
  const unitNumberSlug = String(payment.unit_number || 'sin-unidad')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sin-unidad';

  const pdfBuffer = await generateAliquotEmailSummaryPdf({
    ...periodSummaryData,
    payment: { ...payment, extras },
    extras,
    moraDebts,
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="resumen-alicuota-${unitSlug}-${unitNumberSlug}-${payment.year}-${String(payment.month).padStart(2, '0')}.pdf"`,
  });
  res.send(pdfBuffer);
});

// GET /condominium/payment-records/:recordId/pdf
router.get('/payment-records/:recordId/pdf', authorizeAnyPermission('condo_reports.download_pdf', 'condo_period_detail.download_pdf', 'condo_payments.download_pdf'), async (req, res) => {
  const data = await getPaymentRecordReceiptData(req.params.recordId);
  if (!data) throw new AppError('Registro de pago no encontrado', 404);
  const pdfBuffer = await generatePaymentRecordReceiptPdf({
    condoName: data.record.condoName,
    unitLabel: data.record.unitLabel || 'Unidad',
    record: data.record,
    appliedMoraPeriods: data.appliedMoraPeriods,
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="comprobante-pago-${slugText(data.record.unitNumber, 'unidad')}-${slugText(data.record.paymentDate, 'fecha')}.pdf"`,
  });
  res.send(pdfBuffer);
});

// GET /condominium/payment-transactions/:transactionId/pdf
router.get('/payment-transactions/:transactionId/pdf', authorizeAnyPermission('condo_reports.download_pdf', 'condo_period_detail.download_pdf', 'condo_payments.download_pdf'), async (req, res) => {
  const data = await getPaymentTransactionReceiptData(req.params.transactionId);
  if (!data) throw new AppError('Pago registrado no encontrado', 404);
  const pdfBuffer = await generatePaymentRecordReceiptPdf({
    condoName: data.record.condoName,
    unitLabel: data.record.unitLabel || 'Unidad',
    record: data.record,
    appliedMoraPeriods: data.appliedMoraPeriods,
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="comprobante-pago-${slugText(data.record.unitNumber, 'unidad')}-${slugText(data.record.paymentDate, 'fecha')}.pdf"`,
  });
  res.send(pdfBuffer);
});

// POST /condominium/payment-records/:recordId/send-email
router.post('/payment-records/:recordId/send-email', authorizeAnyPermission('condo_period_detail.send_email', 'condo_payments.send_email'), async (req, res) => {
  const data = await getPaymentRecordReceiptData(req.params.recordId);
  if (!data) throw new AppError('Registro de pago no encontrado', 404);
  const pdfBuffer = await generatePaymentRecordReceiptPdf({
    condoName: data.record.condoName,
    unitLabel: data.record.unitLabel || 'Unidad',
    record: data.record,
    appliedMoraPeriods: data.appliedMoraPeriods,
  });
  await sendPaymentRecordEmail({
    record: data.record,
    condoName: data.record.condoName,
    unitLabel: data.record.unitLabel || 'Unidad',
    pdfBuffer,
  });
  success(res, {
    sent: 1,
    recordId: data.record.id,
    ownerEmail: data.record.ownerEmail,
    ownerName: data.record.ownerName,
    unitNumber: data.record.unitNumber,
  }, 200, 'Comprobante enviado por correo');
});

// ── Morosidad ─────────────────────────────────────────────────

// GET /condominium/reports/morosidad.pdf
router.get('/reports/morosidad.pdf', authorizeAnyPermission('condo_reports.download_pdf', 'condo_morosidad.view'), async (_req, res) => {
  await ensureCondoBrandingConfigSchema();
  const { rows: owners } = await query(
    `SELECT o.name AS "fullName", o.unit_number AS "apartmentNumber", o.phone,
            earliest_debt.month AS "debtMonth", earliest_debt.year AS "debtYear",
            GREATEST(
              0,
              o.mora_amount,
              COALESCE((
                SELECT SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
                  SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
                ), 0) - ap.paid_amount))
                FROM aliquot_payments ap
                WHERE ap.owner_id = o.id AND ap.status IN ('OVERDUE', 'PARTIAL')
              ), 0)
            )::float AS "portfolioTotal"
     FROM condo_owners o
     LEFT JOIN LATERAL (
       SELECT cep.month, cep.year
       FROM aliquot_payments ap
       JOIN condo_expense_periods cep ON cep.id = ap.period_id
       WHERE ap.owner_id = o.id
         AND ap.status IN ('OVERDUE', 'PARTIAL')
         AND GREATEST(0, ap.aliquot_amount + COALESCE((
           SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
         ), 0) - ap.paid_amount) > 0
       ORDER BY cep.year ASC, cep.month ASC
       LIMIT 1
     ) earliest_debt ON TRUE
     WHERE o.mora_amount > 0 OR EXISTS (
       SELECT 1 FROM aliquot_payments ap
       WHERE ap.owner_id = o.id AND ap.status IN ('OVERDUE', 'PARTIAL')
     )
     ORDER BY o.unit_number ASC, o.name ASC`
  );
  const [{ rows: configRows }, { rows: periodRangeRows }] = await Promise.all([
    query('SELECT name, module_label, unit_label, legal_name, logo_url FROM condo_config LIMIT 1'),
    query(`SELECT
      TO_CHAR(MIN(MAKE_DATE(year::int, month::int, 1)), 'DD/MM/YYYY') AS "fromDate",
      TO_CHAR(COALESCE(
        MAX((MAKE_DATE(year::int, month::int, 1) + INTERVAL '1 month - 1 day')::date)
          FILTER (WHERE status = 'CLOSED'),
        MAX((MAKE_DATE(year::int, month::int, 1) + INTERVAL '1 month - 1 day')::date)
      ), 'DD/MM/YYYY') AS "toDate"
      FROM condo_expense_periods`),
  ]);
  const cfg = configRows[0] || {};
  const pdfBuffer = await generateMorosidadReportPdf({
    condoName: cfg.name,
    moduleLabel: cfg.module_label || 'Condominio',
    legalName: cfg.legal_name || '',
    logoUrl: cfg.logo_url || '',
    unitLabel: cfg.unit_label || 'Unidad',
    owners: owners.map(owner => ({
      ...owner,
      debtSince: owner.debtMonth && owner.debtYear
        ? `${MONTHS_ES[owner.debtMonth]} ${owner.debtYear}`
        : 'Sin período',
    })),
    fromDate: periodRangeRows[0]?.fromDate || '—',
    toDate: periodRangeRows[0]?.toDate || '—',
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="reporte-morosidad-${new Date().toISOString().slice(0, 10)}.pdf"`,
  });
  res.send(pdfBuffer);
});

// GET /condominium/reports/morosidad  (alias /morosidad para compatibilidad)
const morosidadHandler = async (req, res) => {
  const filters = z.object({
    search: z.string().trim().min(2).max(120).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }).parse(req.query);
  const searchMode = !!filters.search;
  const conditions = [`(
    o.mora_amount > 0 OR EXISTS (
      SELECT 1 FROM aliquot_payments ap
      WHERE ap.owner_id = o.id AND ap.status IN ('OVERDUE', 'PARTIAL')
    )
  )`];
  const params = [];
  if (filters.search) {
    params.push(`%${filters.search}%`);
    conditions.push(`(
      o.name ILIKE $${params.length}
      OR o.document_number ILIKE $${params.length}
      OR o.email ILIKE $${params.length}
      OR o.phone ILIKE $${params.length}
      OR o.unit_number ILIKE $${params.length}
    )`);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;
  const countParams = [...params];
  const pagination = searchMode
    ? `LIMIT $${params.push(filters.limit)} OFFSET $${params.push((filters.page - 1) * filters.limit)}`
    : '';
  const { rows } = await query(
    `SELECT
       o.id,
       o.name              AS "fullName",
       o.unit_number       AS "apartmentNumber",
       o.document_number   AS "documentNumber",
       o.email,
       o.phone,
       o.mora_amount::float AS "moraAmount",
       COALESCE((
         SELECT SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
           SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
         ), 0) - ap.paid_amount))::float
         FROM aliquot_payments ap
         WHERE ap.owner_id = o.id AND ap.status IN ('OVERDUE', 'PARTIAL')
       ), 0)::float AS "debtPeriodsTotal",
       GREATEST(0, o.mora_amount - COALESCE((
         SELECT SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
           SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
         ), 0) - ap.paid_amount))
         FROM aliquot_payments ap
         WHERE ap.owner_id = o.id AND ap.status IN ('OVERDUE', 'PARTIAL')
       ), 0))::float AS "unassignedMoraAmount",
       o.is_active          AS "isActive",
       o.created_at         AS "createdAt",
       COALESCE((
         SELECT COUNT(*)::int
         FROM aliquot_payments ap
         WHERE ap.owner_id = o.id AND ap.status IN ('OVERDUE', 'PARTIAL')
       ), 0)                AS "debtPeriodsCount",
       COALESCE((
         SELECT JSON_AGG(debt ORDER BY debt.year DESC, debt.month DESC)
         FROM (
           SELECT
           cep.id                         AS "periodId",
           ap.id                          AS "paymentId",
           cep.month,
           cep.year,
           cep.closed_at                  AS "closedAt",
           ap.status,
           ap.aliquot_amount::float       AS "aliquotAmount",
             COALESCE((
               SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
             ), 0)::float                   AS "extrasTotal",
             ap.paid_amount::float          AS "amountPaid",
             GREATEST(0, ap.aliquot_amount + COALESCE((
               SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
             ), 0) - ap.paid_amount)::float AS "pendingAmount"
           FROM aliquot_payments ap
           JOIN condo_expense_periods cep ON cep.id = ap.period_id
           WHERE ap.owner_id = o.id
             AND ap.status IN ('OVERDUE', 'PARTIAL')
         ) debt
       ), '[]'::json)       AS "debtPeriods"
       , COALESCE((
         SELECT JSON_AGG(mora_payment ORDER BY mora_payment."paymentDate" DESC, mora_payment."createdAt" DESC)
         FROM (
           SELECT mr.id, mr.debt_payment_id AS "debtPaymentId", mr.amount::float,
                  mr.payment_date AS "paymentDate", mr.payment_type AS "paymentType",
                  mr.proof_url AS "proofUrl", mr.notes, mr.created_at AS "createdAt",
                  debt_period.month AS "debtMonth", debt_period.year AS "debtYear",
                  (debt_payment.aliquot_amount + COALESCE((
                    SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
                  ), 0))::float AS "debtTotalAmount",
                  GREATEST(0, debt_payment.aliquot_amount + COALESCE((
                    SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = debt_payment.id
                  ), 0) - debt_payment.paid_amount)::float AS "debtCurrentPending"
           FROM mora_payment_records mr
           LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
           LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
           WHERE mr.owner_id = o.id
         ) mora_payment
       ), '[]'::json)       AS "moraPayments"
     FROM condo_owners o
     ${where}
     ORDER BY o.mora_amount DESC
     ${pagination}`,
    params
  );
  if (!searchMode) return success(res, rows);

  const { rows: countRows } = await query(
    `SELECT COUNT(*)::int AS total FROM condo_owners o ${where}`,
    countParams
  );
  const total = countRows[0]?.total || 0;
  success(res, {
    rows,
    total,
    page: filters.page,
    limit: filters.limit,
    totalPages: Math.max(1, Math.ceil(total / filters.limit)),
  });
};
router.get('/morosidad',         authorizePermission('condo_morosidad.view'), morosidadHandler);
router.get('/reports/morosidad', authorizePermission('condo_morosidad.view'), morosidadHandler);

// GET /condominium/reports/solar-account-status.xlsx
// Una fila por solar activo, incluso cuando su saldo sea cero. Incluye tanto
// alícuotas del período actual (PENDING) como períodos en mora (PARTIAL/OVERDUE).
router.get('/reports/solar-account-status.xlsx', authorizePermission('condo_reports.download_pdf'), async (_req, res) => {
  await ensureCondoBrandingConfigSchema();
  const [{ rows }, { rows: configRows }] = await Promise.all([
    query(
      `WITH payment_balances AS (
       SELECT
         ap.owner_id,
         COALESCE(SUM(CASE WHEN ap.status = 'PENDING' THEN GREATEST(
           0, ap.aliquot_amount + COALESCE((
             SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
           ), 0) - ap.paid_amount
         ) ELSE 0 END), 0)::float AS current_pending,
         COALESCE(SUM(CASE WHEN ap.status IN ('PARTIAL', 'OVERDUE') THEN GREATEST(
           0, ap.aliquot_amount + COALESCE((
             SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
           ), 0) - ap.paid_amount
         ) ELSE 0 END), 0)::float AS overdue_pending
       FROM aliquot_payments ap
       GROUP BY ap.owner_id
     )
     SELECT
       o.unit_number AS solar,
       ROUND(GREATEST(
         0,
         COALESCE(pb.current_pending, 0)
           + COALESCE(pb.overdue_pending, 0)
           + GREATEST(0, COALESCE(o.mora_amount, 0) - COALESCE(pb.overdue_pending, 0))
       )::numeric, 2)::float AS balance
     FROM condo_owners o
     LEFT JOIN payment_balances pb ON pb.owner_id = o.id
       WHERE o.is_active = TRUE`,
    ),
    query('SELECT name, legal_name, module_label, logo_url FROM condo_config LIMIT 1'),
  ]);
  const condoConfig = configRows[0] || null;

  rows.sort((first, second) => String(first.solar).localeCompare(String(second.solar), 'es', {
    numeric: true,
    sensitivity: 'base',
  }));

  const now = new Date();
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).reduce((parts, item) => {
    if (item.type !== 'literal') parts[item.type] = item.value;
    return parts;
  }, {});
  const cutoffDate = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const cutoffLabel = `${dateParts.day}/${dateParts.month}/${dateParts.year}`;
  const logo = await loadExcelLogo(condoConfig?.logo_url);
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Estado de cuenta', {
    pageSetup: { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    views: [{ showGridLines: false }],
  });
  worksheet.columns = [{ width: 8 }, { width: 18 }, { width: 28 }];

  const condoName = String(condoConfig?.name || 'Portón').toUpperCase();
  const administrationName = String(condoConfig?.legal_name || `ADMINISTRACIÓN DE ${condoConfig?.module_label || 'CONDOMINIO'}`).toUpperCase();
  let titleRow = 3;
  if (logo) {
    const logoId = workbook.addImage(logo);
    worksheet.addImage(logoId, 'A1:A3');
    worksheet.mergeCells('B1:C1');
    worksheet.getCell('B1').value = condoName;
    worksheet.getCell('B1').font = { name: 'Arial', size: 15, bold: true };
    worksheet.getCell('B1').alignment = { vertical: 'middle' };
    worksheet.mergeCells('B2:C2');
    worksheet.getCell('B2').value = administrationName;
    worksheet.getCell('B2').font = { name: 'Arial', size: 9 };
    titleRow = 4;
  } else {
    worksheet.mergeCells('A1:C1');
    worksheet.getCell('A1').value = condoName;
    worksheet.getCell('A1').font = { name: 'Arial', size: 15, bold: true };
    worksheet.getCell('A1').alignment = { horizontal: 'left', vertical: 'middle' };
    worksheet.mergeCells('A2:C2');
    worksheet.getCell('A2').value = administrationName;
    worksheet.getCell('A2').font = { name: 'Arial', size: 9 };
  }

  worksheet.mergeCells(`A${titleRow}:C${titleRow}`);
  const titleCell = worksheet.getCell(`A${titleRow}`);
  titleCell.value = 'ESTADO DE CUENTA DE SOLARES';
  titleCell.font = { name: 'Arial', size: 12, bold: true };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  titleCell.border = { bottom: { style: 'thin', color: { argb: 'FF1F4E78' } } };

  worksheet.mergeCells(`A${titleRow + 1}:C${titleRow + 1}`);
  const cutoffCell = worksheet.getCell(`A${titleRow + 1}`);
  cutoffCell.value = `Fecha de corte: ${cutoffLabel}`;
  cutoffCell.font = { name: 'Arial', size: 10, italic: true };
  cutoffCell.alignment = { horizontal: 'center' };

  const tableHeaderRow = titleRow + 3;
  const header = worksheet.getRow(tableHeaderRow);
  header.values = ['No.', 'Solar', 'Saldo a la fecha de corte'];
  header.height = 20;
  header.eachCell(cell => {
    cell.font = { name: 'Arial', size: 10, bold: true, color: { argb: 'FF000000' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF8ED1E8' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF000000' } },
      left: { style: 'thin', color: { argb: 'FF000000' } },
      bottom: { style: 'thin', color: { argb: 'FF000000' } },
      right: { style: 'thin', color: { argb: 'FF000000' } },
    };
  });

  rows.forEach((row, index) => {
    const excelRow = worksheet.getRow(tableHeaderRow + index + 1);
    excelRow.values = [index + 1, row.solar, Number(row.balance || 0)];
    excelRow.eachCell((cell, columnNumber) => {
      cell.font = { name: 'Arial', size: 10 };
      cell.alignment = { horizontal: columnNumber === 1 ? 'center' : columnNumber === 3 ? 'right' : 'left', vertical: 'middle' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FF000000' } },
        left: { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        right: { style: 'thin', color: { argb: 'FF000000' } },
      };
    });
    excelRow.getCell(3).numFmt = '$#,##0.00;[Red]-$#,##0.00';
  });

  const file = await workbook.xlsx.writeBuffer();
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="estado-cuenta-solares-${cutoffDate}.xlsx"`,
  });
  res.send(file);
});

// ── Fondos de Reserva ─────────────────────────────────────────

// GET /condominium/funds/summary — saldo actual por provisión
router.get('/funds/summary', authorizePermission('condo_funds.view'), async (_req, res) => {
  const catalogRes = await query(
    `SELECT * FROM provision_catalog ORDER BY sort_order, created_at`
  );
  const balancesRes = await query(
    `SELECT provision_id, COALESCE(SUM(amount), 0)::float AS balance
     FROM condo_fund_entries WHERE provision_id IS NOT NULL
     GROUP BY provision_id`
  );
  const balanceMap = {};
  for (const r of balancesRes.rows) balanceMap[r.provision_id] = parseFloat(r.balance);

  const recentRes = await query(
    `SELECT fe.*, pc.name AS provision_name
     FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY provision_id ORDER BY entry_date DESC, created_at DESC) AS rn
       FROM condo_fund_entries WHERE provision_id IS NOT NULL
     ) fe
     LEFT JOIN provision_catalog pc ON pc.id = fe.provision_id
     WHERE fe.rn <= 5 ORDER BY fe.provision_id, fe.entry_date DESC`
  );

  const result = {};
  for (const p of catalogRes.rows) {
    result[p.id] = {
      id: p.id, name: p.name, is_active: p.is_active,
      balance: balanceMap[p.id] || 0,
      last_entries: recentRes.rows.filter(r => r.provision_id === p.id),
    };
  }
  success(res, result);
});

// GET /condominium/fund-entries — historial paginado del libro auxiliar
router.get('/fund-entries', authorizePermission('condo_funds.view'), async (req, res) => {
  const { provision_id, limit = 100, offset = 0 } = req.query;

  // Calcular running balance en orden cronológico
  const allRes = await query(
    `SELECT id, provision_id, amount FROM condo_fund_entries
     ${provision_id ? 'WHERE provision_id = $1' : ''}
     ORDER BY entry_date ASC, created_at ASC`,
    provision_id ? [provision_id] : []
  );
  const cumMap = {};
  let running = 0;
  for (const r of allRes.rows) {
    running += parseFloat(r.amount);
    cumMap[r.id] = Math.round(running * 100) / 100;
  }

  const params = provision_id
    ? [provision_id, parseInt(limit), parseInt(offset)]
    : [parseInt(limit), parseInt(offset)];
  const { rows } = await query(
    `SELECT fe.*, u.email AS registered_by_email, pc.name AS provision_name
     FROM condo_fund_entries fe
     LEFT JOIN users u ON u.id = fe.registered_by
     LEFT JOIN provision_catalog pc ON pc.id = fe.provision_id
     ${provision_id ? 'WHERE fe.provision_id = $1' : ''}
     ORDER BY fe.entry_date DESC, fe.created_at DESC
     LIMIT $${provision_id ? 2 : 1} OFFSET $${provision_id ? 3 : 2}`,
    params
  );

  success(res, rows.map(r => ({ ...r, running_balance: cumMap[r.id] ?? null })));
});

// POST /condominium/fund-entries — registrar egreso / ajuste / reversión
router.post('/fund-entries', authorizePermission('condo_funds.create'), async (req, res) => {
  const data = z.object({
    provision_id: z.string(),
    amount:       z.number().positive(),
    entry_type:   z.enum(['EXPENDITURE', 'WRITE_OFF', 'ADJUSTMENT', 'REVERSAL']),
    description:  z.string().min(3),
    entry_date:   z.string().optional(),
    is_negative:  z.boolean().default(true),
  }).parse(req.body);

  const provRes = await query('SELECT id FROM provision_catalog WHERE id = $1', [data.provision_id]);
  if (!provRes.rows.length) throw new AppError('Provisión no encontrada', 404);

  let amount = data.amount;
  if (['EXPENDITURE', 'WRITE_OFF'].includes(data.entry_type)) amount = -data.amount;
  else if (data.entry_type === 'ADJUSTMENT' && data.is_negative) amount = -data.amount;

  const { rows } = await query(
    `INSERT INTO condo_fund_entries
       (id, fund_type, provision_id, amount, entry_type, description, entry_date, registered_by, created_by, updated_by)
     VALUES ($1,'PROVISION',$2,$3,$4,$5,$6,$7,$7,$7) RETURNING *`,
    [newId(), data.provision_id, amount, data.entry_type,
     data.description, data.entry_date || null, req.user.id]
  );
  success(res, rows[0], 201);
});

// ── Libro de Ingresos y Egresos ───────────────────────────────

// GET /condominium/reports/balance
router.get('/reports/balance', authorizePermission('condo_reports.view'), async (req, res) => {
  const { year, month_from, month_to } = req.query;

  const conditions = [];
  const params = [];
  if (year)       { params.push(parseInt(year));       conditions.push(`cep.year = $${params.length}`); }
  if (month_from) { params.push(parseInt(month_from)); conditions.push(`cep.month >= $${params.length}`); }
  if (month_to)   { params.push(parseInt(month_to));   conditions.push(`cep.month <= $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const periodsRes = await query(
    `SELECT cep.*,
            COUNT(ap.id)::int AS total_payments,
            SUM(CASE WHEN ap.status = 'PAID' THEN 1 ELSE 0 END)::int AS paid_count,
            COALESCE(SUM(CASE WHEN ap.status = 'PAID' THEN ap.paid_amount ELSE 0 END), 0) AS total_collected,
            COALESCE(SUM(ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0)), 0) AS total_billed
     FROM condo_expense_periods cep
     LEFT JOIN aliquot_payments ap ON ap.period_id = cep.id
     ${where}
     GROUP BY cep.id
     ORDER BY cep.year ASC, cep.month ASC`,
    params
  );

  const periodIds = periodsRes.rows.map(p => p.id);
  let expenseItems = [], periodFundEntries = [];
  if (periodIds.length > 0) {
    const [itemsRes, fundRes] = await Promise.all([
      query(`SELECT * FROM condo_period_expense_items WHERE period_id = ANY($1) ORDER BY created_at`, [periodIds]),
      query(`SELECT fe.*, pc.name AS provision_name
             FROM condo_fund_entries fe
             LEFT JOIN provision_catalog pc ON pc.id = fe.provision_id
             WHERE fe.period_id = ANY($1) ORDER BY fe.entry_date ASC`, [periodIds]),
    ]);
    expenseItems       = itemsRes.rows;
    periodFundEntries  = fundRes.rows;
  }

  const adminConditions = [];
  const adminParams = [];
  if (year) {
    adminParams.push(parseInt(year, 10));
    adminConditions.push(`EXTRACT(YEAR FROM ae.expense_date)::int = $${adminParams.length}`);
  }
  if (month_from) {
    adminParams.push(parseInt(month_from, 10));
    adminConditions.push(`EXTRACT(MONTH FROM ae.expense_date)::int >= $${adminParams.length}`);
  }
  if (month_to) {
    adminParams.push(parseInt(month_to, 10));
    adminConditions.push(`EXTRACT(MONTH FROM ae.expense_date)::int <= $${adminParams.length}`);
  }
  const adminWhere = adminConditions.length ? `WHERE ${adminConditions.join(' AND ')}` : '';
  const adminExpensesRes = await query(
    `SELECT id, expense_date::text AS "expenseDate",
            EXTRACT(YEAR FROM expense_date)::int AS year,
            EXTRACT(MONTH FROM expense_date)::int AS month,
            expense_type AS "expenseType", category, vendor, description,
            amount::float AS amount, receipt_url AS "receiptUrl"
     FROM condo_admin_expenses ae
     ${adminWhere}
     ORDER BY expense_date ASC, created_at ASC`,
    adminParams
  );

  const fundsRes = await query(
    `SELECT pc.id, pc.name, COALESCE(SUM(fe.amount), 0)::float AS balance
     FROM provision_catalog pc
     LEFT JOIN condo_fund_entries fe ON fe.provision_id = pc.id
     GROUP BY pc.id, pc.name ORDER BY pc.sort_order`
  );
  const fundBalances = {};
  for (const r of fundsRes.rows) fundBalances[r.id] = { name: r.name, balance: parseFloat(r.balance) };

  let cumulative = 0;
  const rows = periodsRes.rows.map(period => {
    const items     = expenseItems.filter(i => i.period_id === period.id);
    const fundMoves = periodFundEntries.filter(e => e.period_id === period.id && e.entry_type !== 'PROVISION');
    const adminItems = adminExpensesRes.rows.filter(e => e.year === period.year && e.month === period.month);

    const total_billed       = parseFloat(period.total_billed) || 0;
    const total_collected    = parseFloat(period.total_collected) || 0;
    const total_expenses     = parseFloat(period.total_expenses) || 0;
    const total_admin_expenses = adminItems.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    const total_operating_expenses = Math.round((total_expenses + total_admin_expenses) * 100) / 100;
    const total_provisions   = parseFloat(period.total_provisions) || 0;
    const grand_total        = parseFloat(period.grand_total) > 0 ? parseFloat(period.grand_total) : total_expenses;
    const balance = Math.round((total_collected - total_operating_expenses) * 100) / 100;
    cumulative = Math.round((cumulative + balance) * 100) / 100;

    // Provisiones de este período desde condo_fund_entries
    const periodProvisions = periodFundEntries
      .filter(e => e.period_id === period.id && e.entry_type === 'PROVISION')
      .map(e => ({ provision_id: e.provision_id, name: e.provision_name || e.fund_type, amount: parseFloat(e.amount) }));

    return {
      period: { id: period.id, month: period.month, year: period.year, period_type: period.period_type, period_concept: period.period_concept, status: period.status, generated_at: period.generated_at },
      ingresos: {
        total_billed, total_collected,
        total_payments: period.total_payments || 0,
        paid_count: period.paid_count || 0,
        collection_pct: total_billed > 0 ? Math.round(total_collected / total_billed * 100) : 0,
      },
      egresos: {
        items: items.map(i => ({ name: i.name, category: i.category, expense_type: i.expense_type, amount: parseFloat(i.amount) })),
        provisions: periodProvisions,
        admin_items: adminItems,
        total_admin_expenses,
        total_operating_expenses,
        total_expenses, total_provisions, grand_total,
      },
      fund_moves: fundMoves,
      balance,
      cumulative,
    };
  });

  const summary = rows.reduce((acc, r) => ({
    total_billed:     acc.total_billed     + r.ingresos.total_billed,
    total_collected:  acc.total_collected  + r.ingresos.total_collected,
    total_expenses:   acc.total_expenses   + r.egresos.total_expenses,
    total_admin_expenses: acc.total_admin_expenses + (r.egresos.total_admin_expenses || 0),
    total_operating_expenses: acc.total_operating_expenses + (r.egresos.total_operating_expenses || r.egresos.total_expenses),
    total_provisions: acc.total_provisions + r.egresos.total_provisions,
    grand_total:      acc.grand_total      + r.egresos.grand_total,
    net_result:       acc.net_result       + r.balance,
  }), { total_billed: 0, total_collected: 0, total_expenses: 0, total_admin_expenses: 0, total_operating_expenses: 0, total_provisions: 0, grand_total: 0, net_result: 0 });

  success(res, { rows, summary, funds: fundBalances });
});

// GET /condominium/reports/balance/pdf
router.get('/reports/balance/pdf', authorizePermission('condo_reports.download_pdf'), async (req, res) => {
  const { year, month_from, month_to } = req.query;

  // Reutilizar la misma lógica del balance
  const conditions = [];
  const params = [];
  if (year)       { params.push(parseInt(year));       conditions.push(`cep.year = $${params.length}`); }
  if (month_from) { params.push(parseInt(month_from)); conditions.push(`cep.month >= $${params.length}`); }
  if (month_to)   { params.push(parseInt(month_to));   conditions.push(`cep.month <= $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const periodsRes = await query(
    `SELECT cep.*,
            COALESCE(SUM(CASE WHEN ap.status = 'PAID' THEN ap.paid_amount ELSE 0 END), 0) AS total_collected,
            COALESCE(SUM(ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0)), 0) AS total_billed
     FROM condo_expense_periods cep
     LEFT JOIN aliquot_payments ap ON ap.period_id = cep.id
     ${where}
     GROUP BY cep.id
     ORDER BY cep.year ASC, cep.month ASC`,
    params
  );

  const periodIds = periodsRes.rows.map(p => p.id);
  let expenseItems = [], periodProvisions = [];
  if (periodIds.length > 0) {
    const [itemsRes, provisionsRes] = await Promise.all([
      query(
        `SELECT period_id, name, category, expense_type, amount::float AS amount
         FROM condo_period_expense_items
         WHERE period_id = ANY($1)
         ORDER BY created_at`,
        [periodIds]
      ),
      query(
        `SELECT fe.period_id, fe.provision_id, COALESCE(pc.name, fe.fund_type) AS name,
                fe.amount::float AS amount
         FROM condo_fund_entries fe
         LEFT JOIN provision_catalog pc ON pc.id = fe.provision_id
         WHERE fe.period_id = ANY($1) AND fe.entry_type = 'PROVISION'
         ORDER BY fe.entry_date ASC`,
        [periodIds]
      ),
    ]);
    expenseItems = itemsRes.rows;
    periodProvisions = provisionsRes.rows;
  }

  const adminConditions = [];
  const adminParams = [];
  if (year) {
    adminParams.push(parseInt(year, 10));
    adminConditions.push(`EXTRACT(YEAR FROM ae.expense_date)::int = $${adminParams.length}`);
  }
  if (month_from) {
    adminParams.push(parseInt(month_from, 10));
    adminConditions.push(`EXTRACT(MONTH FROM ae.expense_date)::int >= $${adminParams.length}`);
  }
  if (month_to) {
    adminParams.push(parseInt(month_to, 10));
    adminConditions.push(`EXTRACT(MONTH FROM ae.expense_date)::int <= $${adminParams.length}`);
  }
  const adminWhere = adminConditions.length ? `WHERE ${adminConditions.join(' AND ')}` : '';
  const adminExpensesRes = await query(
    `SELECT id, expense_date::text AS "expenseDate",
            EXTRACT(YEAR FROM expense_date)::int AS year,
            EXTRACT(MONTH FROM expense_date)::int AS month,
            expense_type AS "expenseType", category, vendor, description,
            amount::float AS amount
     FROM condo_admin_expenses ae
     ${adminWhere}
     ORDER BY expense_date ASC, created_at ASC`,
    adminParams
  );

  const periods = periodsRes.rows.map(period => ({
    ...period,
    expense_items: expenseItems.filter(item => item.period_id === period.id),
    provisions: periodProvisions.filter(provision => provision.period_id === period.id),
    admin_expenses: adminExpensesRes.rows.filter(expense => expense.year === period.year && expense.month === period.month),
  }));

  const moraRes = await query(
    `SELECT COALESCE(SUM(mora_amount), 0)::float AS total_mora FROM condo_owners WHERE mora_amount > 0`
  );
  const totalMora = parseFloat(moraRes.rows[0]?.total_mora) || 0;

  const cfgRes = await query('SELECT name FROM condo_config LIMIT 1');
  const condoName = cfgRes.rows[0]?.name || 'Condominio';

  const buf = await generateBalancePdf({ condoName, periods, totalMora, year, month_from, month_to });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="balance-${year || 'todo'}.pdf"`);
  res.send(buf);
});

// Se registra al final para no capturar rutas POST específicas como
// /agreements/cleanup-owner o /agreements/import-excel.
router.post('/agreements/:id', authorizePermission('condo_agreements.create'), uploadAgreementDocuments, updateAgreement);

module.exports = router;
