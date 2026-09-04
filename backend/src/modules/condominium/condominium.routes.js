const { Router } = require('express');
const { z }      = require('zod');
const multer     = require('multer');
const XLSX       = require('xlsx');
const bcrypt     = require('bcryptjs');
const { query, getClient } = require('../../config/db');
const AppError   = require('../../utils/AppError');
const { success } = require('../../utils/response');
const { authenticate, authorizePermission, authorizeAnyPermission } = require('../../middleware/auth.middleware');
const { validateParsedInput } = require('../../middleware/input-validation.middleware');
const { isSafeUploadFilename, uploadSingle, uploadSingleWithXml } = require('../../services/upload.service');
const { uploadToCloudinary, deleteFromCloudinary } = require('../../services/cloudinary.service');
const { sendAliquotEmail, sendPaymentRecordEmail } = require('../../services/email.service');
const { hasPermission } = require('../../services/rbac.service');
const {
  generateAliquotEmailSummaryPdf,
  generatePeriodSummaryPdf,
  generateBalancePdf,
  generateNoDebtCertificatePdf,
  generateDebtCertificatePdf,
  generatePaymentRecordReceiptPdf,
} = require('../../services/pdf.service');
const { newId }  = require('../../utils/id');
const config     = require('../../config/config');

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
const aliquotEmailJobs = new Map();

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
  const senderTokens = new Set(nameTokens(senderName));
  if (!senderTokens.size) return [];
  return payments.filter(payment => nameTokens(payment.ownerName).some(token => senderTokens.has(token)));
}

function numericAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const normalized = String(value || '').trim().replace(/[$\s]/g, '');
  if (!normalized) return null;
  const amount = normalized.includes(',') && normalized.includes('.')
    ? Number(normalized.replace(/,/g, ''))
    : Number(normalized.replace(',', '.'));
  return Number.isFinite(amount) ? amount : null;
}

async function ensureCondoBrandingConfigSchema() {
  if (!condoBrandingConfigSchemaReady) {
    condoBrandingConfigSchemaReady = query(`
      ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS legal_name VARCHAR(255);
      ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS logo_url TEXT;
      ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS logo_public_id TEXT;
    `).catch((err) => {
      condoBrandingConfigSchemaReady = null;
      throw err;
    });
  }
  return condoBrandingConfigSchemaReady;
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
  for (const [key, value] of Object.entries(row)) {
    if (wanted.has(normalizeImportText(key))) return value;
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

const MOVEMENT_EXCEL_CLOUDINARY_FOLDER = 'nubbik/vicrieel/movimiento/fecha';
const MAX_MOVEMENT_EXCEL_ROWS = 5000;
const MAX_MOVEMENT_EXCEL_COLUMNS = 80;
const MOVEMENT_REQUIRED_COLUMNS = ['Fecha', 'Tipo', 'Monto'];
let bankMovementSchemaReady = null;
let paymentTransactionSchemaReady = null;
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
    bankMovementSchemaReady = query(`
      ALTER TABLE aliquot_payment_records
        DROP CONSTRAINT IF EXISTS aliquot_payment_records_source_type_check;

      ALTER TABLE aliquot_payment_records
        ADD CONSTRAINT aliquot_payment_records_source_type_check
        CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT'));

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
    paymentTransactionSchemaReady = query(`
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
                             CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT')),
        source_reference   VARCHAR(120),
        owner_payment_request_id VARCHAR(36),
        registered_by      VARCHAR(36),
        created_by         VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        updated_by         VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE aliquot_payment_records ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);
      ALTER TABLE mora_payment_records ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);
      ALTER TABLE owner_payment_requests ADD COLUMN IF NOT EXISTS payment_transaction_id VARCHAR(36);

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
  const date = cleanImportText(value);
  const iso = date.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  const slash = date.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
  if (slash) {
    const year = slash[3].length === 2 ? `20${slash[3]}` : slash[3];
    return `${year}-${slash[2].padStart(2, '0')}-${slash[1].padStart(2, '0')}`;
  }
  return null;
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
  const unit = duplicate?.apartmentNumber || 'sin departamento';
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

function toOcrOwnerMatch(row) {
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
  };
}

// Aplica un abono a mora siguiendo FIFO: primero el período vencido más
// antiguo. Cada tramo queda auditado y enlazado a la alícuota que lo originó.
async function applyMoraPayment(client, {
  ownerId, amount, paymentDate, paymentType, sourceAliquotPaymentId = null,
  aliquotPaymentRecordId = null,
  transactionId = null,
  proofUrl = null, proofPublicId = null, notes = null, registeredBy,
}) {
  const debtsRes = await client.query(
    `SELECT ap.id, ap.aliquot_amount::float AS aliquot_amount, ap.paid_amount::float AS paid_amount,
            (ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0))::float AS period_due
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1 AND ap.status = 'OVERDUE'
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
    const debtStatus = newPaid >= debt.period_due - 0.01 ? 'PAID' : 'OVERDUE';
    await client.query(
      'UPDATE aliquot_payments SET paid_amount = $1, status = $2, payment_date = $3, updated_by = $4 WHERE id = $5',
      [newPaid, debtStatus, paymentDate, registeredBy, debt.id]
    );

    const recordId = newId();
    await client.query(
      `INSERT INTO mora_payment_records
         (id, owner_id, transaction_id, debt_payment_id, aliquot_payment_id, aliquot_payment_record_id, amount, payment_date, payment_type,
          proof_url, proof_public_id, notes, registered_by, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$13)`,
      [recordId, ownerId, transactionId, debt.id, sourceAliquotPaymentId,
       aliquotPaymentRecordId, applied, paymentDate, paymentType, proofUrl, proofPublicId, notes, registeredBy]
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
          proof_url, proof_public_id, notes, registered_by, created_by, updated_by)
       VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$12)`,
      [recordId, ownerId, transactionId, sourceAliquotPaymentId, aliquotPaymentRecordId, remaining, paymentDate, paymentType,
       proofUrl, proofPublicId, [notes, 'Abono a mora sin período asociado'].filter(Boolean).join(' — '), registeredBy]
    );
    recordIds.push(recordId);
  }

  await client.query(
    'UPDATE condo_owners SET mora_amount = GREATEST(0, mora_amount - $1), updated_by = $2 WHERE id = $3',
    [amount, registeredBy, ownerId]
  );
  return recordIds;
}

async function createAliquotPaymentTransaction(client, {
  ownerId, amount, paymentDate, paymentMethod = 'UNKNOWN',
  proofUrl = null, proofPublicId = null, notes = null,
  sourceType = 'MANUAL', sourceReference = null,
  ownerPaymentRequestId = null, registeredBy,
}) {
  await ensurePaymentTransactionSchema();
  const transactionId = newId();
  await client.query(
    `INSERT INTO aliquot_payment_transactions
       (id, owner_id, amount, payment_date, payment_method, proof_url,
        proof_public_id, notes, source_type, source_reference,
        owner_payment_request_id, registered_by, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$12)`,
    [
      transactionId, ownerId, amount, paymentDate, paymentMethod, proofUrl,
      proofPublicId, notes, sourceType, sourceReference, ownerPaymentRequestId,
      registeredBy,
    ]
  );
  return transactionId;
}

async function createAliquotPaymentRecord(client, {
  paymentId, ownerId, periodId, amount, amountForPeriod = 0, amountForMora = 0,
  paymentDate, proofUrl = null, proofPublicId = null, notes = null,
  sourceType = 'MANUAL', sourceReference = null, transactionId = null, registeredBy,
}) {
  await ensurePaymentTransactionSchema();
  await ensureBankMovementSchema();
  const recordId = newId();
  await client.query(
    `INSERT INTO aliquot_payment_records
       (id, transaction_id, payment_id, owner_id, period_id, amount, amount_for_period,
        amount_for_mora, payment_date, proof_url, proof_public_id, notes,
        source_type, source_reference, registered_by, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$15)`,
    [
      recordId, transactionId, paymentId, ownerId, periodId, amount, amountForPeriod,
      amountForMora, paymentDate, proofUrl, proofPublicId, notes,
      sourceType, sourceReference, registeredBy,
    ]
  );
  return recordId;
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
  return status;
}

async function recalculateOwnerMoraAmount(client, ownerId, updatedBy) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
       SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
     ), 0) - ap.paid_amount)), 0)::numeric AS mora_amount
     FROM aliquot_payments ap
     WHERE ap.owner_id = $1
       AND ap.status = 'OVERDUE'`,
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
  email,
  phone,
  unit_number       AS "apartmentNumber",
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
    unit_label: row.unit_label || 'Departamento',
    unit_label_short: row.unit_label_short || 'Depto.',
    unit_placeholder: row.unit_placeholder || 'Ej: 101, A-3',
  };
}

function fixedFeeSource(owner) {
  return owner.fixed_fee_override !== null && owner.fixed_fee_override !== undefined
    ? 'OWNER_OVERRIDE'
    : 'DEFAULT';
}

function fixedFeeAmount(owner, defaultFixedFee) {
  const ownerOverride = owner.fixed_fee_override !== null && owner.fixed_fee_override !== undefined
    ? parseFloat(owner.fixed_fee_override)
    : null;
  return Math.round((ownerOverride ?? defaultFixedFee) * 100) / 100;
}

async function seedFixedFeesForPeriod(client, { periodId, defaultFixedFee, userId, replaceNonOverrides = false, useOwnerOverrides = true }) {
  const ownersRes = await client.query(
    'SELECT id, fixed_fee_override, fixed_fee_notes FROM condo_owners WHERE is_active = TRUE ORDER BY unit_number'
  );
  for (const owner of ownersRes.rows) {
    const amount = useOwnerOverrides ? fixedFeeAmount(owner, defaultFixedFee) : Math.round(defaultFixedFee * 100) / 100;
    const source = useOwnerOverrides ? fixedFeeSource(owner) : 'DEFAULT';
    const notes = source === 'OWNER_OVERRIDE' ? owner.fixed_fee_notes : null;
    await client.query(
      `INSERT INTO condo_period_fixed_fees
         (id, period_id, owner_id, amount, source, notes, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
       ON CONFLICT (period_id, owner_id) DO UPDATE SET
         amount = CASE
           WHEN condo_period_fixed_fees.source = 'PERIOD_OVERRIDE' AND $8 = FALSE
             THEN condo_period_fixed_fees.amount
           ELSE EXCLUDED.amount
         END,
         source = CASE
           WHEN condo_period_fixed_fees.source = 'PERIOD_OVERRIDE' AND $8 = FALSE
             THEN condo_period_fixed_fees.source
           ELSE EXCLUDED.source
         END,
         notes = CASE
           WHEN condo_period_fixed_fees.source = 'PERIOD_OVERRIDE' AND $8 = FALSE
             THEN condo_period_fixed_fees.notes
           ELSE EXCLUDED.notes
         END,
         updated_by = EXCLUDED.updated_by`,
      [newId(), periodId, owner.id, amount, source, notes, userId, replaceNonOverrides]
    );
  }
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
          payment_date, status, notes, registered_by, created_by, updated_by)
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
         user_id text
       )
       ON CONFLICT (period_id, owner_id) DO UPDATE SET
         aliquot_amount = EXCLUDED.aliquot_amount,
         mora_at_billing = 0,
         paid_amount = EXCLUDED.paid_amount,
         payment_date = EXCLUDED.payment_date,
         status = EXCLUDED.status,
         notes = EXCLUDED.notes,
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

async function insertAprovicPaymentRecords(client, rows) {
  await ensurePaymentTransactionSchema();
  for (const chunk of chunkArray(rows)) {
    await client.query(
      `INSERT INTO aliquot_payment_transactions
         (id, owner_id, amount, payment_date, notes, source_type, registered_by, created_by, updated_by)
       SELECT
         x.transaction_id,
         x.owner_id,
         x.amount,
         x.payment_date,
         x.notes,
         'IMPORT',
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
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(chunk)]
    );

    await client.query(
      `INSERT INTO aliquot_payment_records
         (id, transaction_id, payment_id, owner_id, period_id, amount, amount_for_period,
          amount_for_mora, payment_date, notes, source_type, registered_by, created_by, updated_by)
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
       )`,
      [JSON.stringify(chunk)]
    );
  }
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
  await ensureCondoBrandingConfigSchema();
  const { rows } = await query('SELECT * FROM condo_config LIMIT 1');
  success(res, rows[0] || null);
});

// PUT /condominium/config
router.put('/config', authorizePermission('condo_config.update'), async (req, res) => {
  await ensureCondoBrandingConfigSchema();
  const data = z.object({
    name:               z.string().optional(),
    legalName:          z.string().trim().max(255).optional().nullable(),
    adminEmail:         z.string().email().optional(),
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
         (id, name, legal_name, admin_email, module_label, unit_label, unit_label_short, unit_placeholder,
          fixed_maintenance, fixed_security, fixed_cleaning, fixed_other,
          billing_mode, default_fixed_fee,
          mora_enabled, mora_rate, mora_grace_days,
          capital_reserve_pct, capital_reserve_type, bad_debt_pct, bad_debt_type,
          created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$22) RETURNING *`,
      [
        newId(),
        data.name || 'Condominio',
        data.legalName || null,
        data.adminEmail || null,
        data.moduleLabel || 'Condominio',
        data.unitLabel || 'Departamento',
        data.unitLabelShort || 'Depto.',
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
    return success(res, rows[0], 201);
  }

  const { rows } = await query(
      `UPDATE condo_config SET
       name                 = COALESCE($1,  name),
       legal_name           = $2,
       admin_email          = COALESCE($3,  admin_email),
       module_label         = COALESCE($4,  module_label),
       unit_label           = COALESCE($5,  unit_label),
       unit_label_short     = COALESCE($6,  unit_label_short),
       unit_placeholder     = COALESCE($7,  unit_placeholder),
       fixed_maintenance    = COALESCE($8,  fixed_maintenance),
       fixed_security       = COALESCE($9,  fixed_security),
       fixed_cleaning       = COALESCE($10, fixed_cleaning),
       fixed_other          = COALESCE($11, fixed_other),
       billing_mode         = COALESCE($12, billing_mode),
       default_fixed_fee    = COALESCE($13, default_fixed_fee),
       mora_enabled         = COALESCE($14, mora_enabled),
       mora_rate            = COALESCE($15, mora_rate),
       mora_grace_days      = COALESCE($16, mora_grace_days),
       capital_reserve_pct  = COALESCE($17, capital_reserve_pct),
       capital_reserve_type = COALESCE($18, capital_reserve_type),
       bad_debt_pct         = COALESCE($19, bad_debt_pct),
       bad_debt_type        = COALESCE($20, bad_debt_type),
       updated_by           = $21
     WHERE id = $22 RETURNING *`,
    [
      data.name || null, data.legalName || null, data.adminEmail || null,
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
    success(res, rows[0], current ? 200 : 201, 'Logo actualizado');
  } catch (err) {
    try { await deleteFromCloudinary(publicId); } catch (_) { /* best-effort */ }
    throw err;
  }
});

// ── Propietarios ──────────────────────────────────────────────

// GET /condominium/owners
router.get('/owners', authorizePermission('condo_owners.view'), async (req, res) => {
  const activeOnly = String(req.query.activeOnly || '').toLowerCase() === 'true';
  const { rows } = await query(
    `SELECT ${OWNER_COLS} FROM condo_owners
     ${activeOnly ? 'WHERE is_active = TRUE' : ''}
     ORDER BY unit_number`
  );
  const totalParticipationPct = Math.round(
    rows.reduce((s, o) => s + (o.participationPct || 0), 0) * 100
  ) / 100;
  success(res, { owners: rows, totalParticipationPct });
});

// GET /condominium/owners/payment-history — reporte de pagos y moras
router.get('/owners/payment-history', authorizePermission('condo_reports.view'), async (req, res) => {
  const filters = z.object({
    ownerId:  z.string().optional(),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.query);

  const params = [];
  const conditions = [];
  if (filters.ownerId) {
    params.push(filters.ownerId);
    conditions.push(`movement.owner_id = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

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
             WHEN ap.status = 'OVERDUE' THEN 0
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
    params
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

// GET /condominium/payment-transactions — pagos reales recibidos y sus aplicaciones
router.get('/payment-transactions', authorizePermission('condo_reports.view'), async (req, res) => {
  await ensurePaymentTransactionSchema();
  const filters = z.object({
    ownerId:  z.string().optional(),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.query);

  const params = [];
  const conditions = [];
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
    `SELECT
       tx.id,
       tx.owner_id AS "ownerId",
       o.name AS "ownerName",
       o.unit_number AS "apartmentNumber",
       tx.amount::float AS amount,
       COALESCE(period_alloc.amount_for_period, 0)::float AS "amountForPeriod",
       COALESCE(period_alloc.amount_for_mora, direct_mora.amount_for_mora, 0)::float AS "amountForMora",
       GREATEST(
         0,
         tx.amount
           - COALESCE(period_alloc.amount_for_period, 0)
           - COALESCE(period_alloc.amount_for_mora, direct_mora.amount_for_mora, 0)
       )::float AS "unappliedAmount",
       tx.payment_date AS "paymentDate",
       tx.payment_method AS "paymentMethod",
       tx.proof_url AS "proofUrl",
       tx.proof_public_id AS "proofPublicId",
       tx.notes,
       tx.source_type AS "sourceType",
       tx.source_reference AS "sourceReference",
       tx.owner_payment_request_id AS "ownerPaymentRequestId",
       tx.registered_by AS "registeredBy",
       u.email AS "registeredByEmail",
       COALESCE(period_alloc.items, '[]'::json) AS "periodApplications",
       COALESCE(mora_alloc.items, '[]'::json) AS "moraApplications",
       tx.created_at AS "createdAt",
       tx.updated_at AS "updatedAt"
     FROM aliquot_payment_transactions tx
     JOIN condo_owners o ON o.id = tx.owner_id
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
           'paymentDate', pr.payment_date,
           'month', cep.month,
           'year', cep.year
         ) ORDER BY cep.year ASC, cep.month ASC, pr.created_at ASC) AS items
       FROM aliquot_payment_records pr
       JOIN condo_expense_periods cep ON cep.id = pr.period_id
       WHERE pr.transaction_id = tx.id
     ) period_alloc ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         SUM(mr.amount) AS amount_for_mora,
         JSON_AGG(JSON_BUILD_OBJECT(
           'id', mr.id,
           'amount', mr.amount::float,
           'paymentDate', mr.payment_date,
           'paymentType', mr.payment_type,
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
     ${where}
     ORDER BY tx.payment_date DESC, tx.created_at DESC`,
    params
  );

  const summary = rows.reduce((acc, row) => {
    acc.totalAmount += Number(row.amount || 0);
    acc.totalForPeriod += Number(row.amountForPeriod || 0);
    acc.totalForMora += Number(row.amountForMora || 0);
    acc.totalUnapplied += Number(row.unappliedAmount || 0);
    return acc;
  }, { totalAmount: 0, totalForPeriod: 0, totalForMora: 0, totalUnapplied: 0 });

  success(res, { rows, summary });
});

// GET /condominium/owners/:id/statement — ficha integral de residente
router.get('/owners/:id/statement', authorizePermission('condo_reports.view'), async (req, res) => {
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
  const historyRes = await query(
    `WITH movement AS (
       SELECT 'CHARGE'::text AS movement_type,
              ap.id AS payment_id,
              NULL::text AS record_id,
              MAKE_DATE(cep.year::int, cep.month::int, 1) AS movement_date,
              cep.month, cep.year,
              ap.status::text AS status,
              (ap.aliquot_amount + COALESCE((
                SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
              ), 0))::float AS charged_amount,
              0::float AS paid_amount,
              0::float AS amount_for_period,
              0::float AS amount_for_mora,
              ap.notes AS notes,
              ap.proof_url AS proof_url,
              ap.created_at AS created_at
       FROM aliquot_payments ap
       JOIN condo_expense_periods cep ON cep.id = ap.period_id
       WHERE ap.owner_id = $1

       UNION ALL

       SELECT 'PAYMENT'::text AS movement_type,
              pr.payment_id,
              pr.id AS record_id,
              pr.payment_date AS movement_date,
              cep.month, cep.year,
              ap.status::text AS status,
              0::float AS charged_amount,
              pr.amount::float AS paid_amount,
              pr.amount_for_period::float AS amount_for_period,
              pr.amount_for_mora::float AS amount_for_mora,
              pr.notes AS notes,
              pr.proof_url AS proof_url,
              pr.created_at AS created_at
       FROM aliquot_payment_records pr
       JOIN aliquot_payments ap ON ap.id = pr.payment_id
       JOIN condo_expense_periods cep ON cep.id = pr.period_id
       WHERE pr.owner_id = $1

       UNION ALL

       SELECT 'MORA'::text AS movement_type,
              mr.aliquot_payment_id AS payment_id,
              mr.id AS record_id,
              mr.payment_date AS movement_date,
              debt_period.month, debt_period.year,
              NULL::text AS status,
              0::float AS charged_amount,
              mr.amount::float AS paid_amount,
              0::float AS amount_for_period,
              mr.amount::float AS amount_for_mora,
              mr.notes AS notes,
              mr.proof_url AS proof_url,
              mr.created_at AS created_at
       FROM mora_payment_records mr
       LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
       LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
       WHERE mr.owner_id = $1 AND mr.payment_type = 'DIRECT'
     )
     SELECT movement_type AS "movementType", payment_id AS "paymentId", record_id AS "recordId",
            movement_date AS "movementDate", month, year, status,
            charged_amount AS "chargedAmount", paid_amount AS "paidAmount",
            amount_for_period AS "amountForPeriod", amount_for_mora AS "amountForMora",
            notes, proof_url AS "proofUrl", created_at AS "createdAt"
     FROM movement`,
    [owner.id]
  );

  const dateOnly = (value) => value ? String(value).slice(0, 10) : '';
  const typeMatches = (row) => filters.movementType === 'ALL' || row.movementType === filters.movementType;
  const dateMatches = (row) => {
    const rowDate = dateOnly(row.movementDate);
    return (!filters.dateFrom || rowDate >= filters.dateFrom) &&
      (!filters.dateTo || rowDate <= filters.dateTo);
  };
  const history = historyRes.rows.filter(row => typeMatches(row) && dateMatches(row));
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
    `SELECT pr.id, pr.transaction_id AS "paymentTransactionId",
            pr.payment_id AS "paymentId", pr.owner_id AS "ownerId", pr.period_id AS "periodId",
            pr.amount::float AS amount, pr.amount_for_period::float AS "amountForPeriod",
            pr.amount_for_mora::float AS "amountForMora", pr.payment_date AS "paymentDate",
            pr.proof_url AS "proofUrl", pr.proof_public_id AS "proofPublicId",
            pr.notes, pr.source_type AS "sourceType", pr.source_reference AS "sourceReference",
            pr.created_at AS "createdAt", cep.month, cep.year,
            COALESCE((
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
            ), '[]'::json) AS "appliedMoraPeriods"
     FROM aliquot_payment_records pr
     JOIN condo_expense_periods cep ON cep.id = pr.period_id
     WHERE pr.owner_id = $1
     ORDER BY pr.payment_date DESC, pr.created_at DESC`,
    [owner.id]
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
    unitLabel: cfg.unit_label || 'Unidad',
    owner,
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="certificado-no-adeudar-${slugText(owner.apartmentNumber || owner.fullName, 'propietario')}.pdf"`,
  });
  res.send(pdfBuffer);
});

// GET /condominium/owners/:id/debt-certificate.pdf
router.get('/owners/:id/debt-certificate.pdf', authorizePermission('condo_reports.download_pdf'), async (req, res) => {
  const ownerRes = await query(`SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [req.params.id]);
  const owner = ownerRes.rows[0];
  if (!owner) throw new AppError('Propietario no encontrado', 404);
  const debtStatus = await getOwnerDebtStatus(owner.id);
  await ensureCondoBrandingConfigSchema();
  const cfg = (await query('SELECT name, module_label, unit_label, unit_label_short, legal_name, logo_url FROM condo_config LIMIT 1')).rows[0] || {};
  const pdfBuffer = await generateDebtCertificatePdf({
    condoName: cfg.name,
    moduleLabel: cfg.module_label || 'Condominio',
    legalName: cfg.legal_name || '',
    logoUrl: cfg.logo_url || '',
    unitLabel: cfg.unit_label || 'Unidad',
    unitLabelShort: cfg.unit_label_short || cfg.unit_label || 'Unidad',
    owner,
    debtPeriods: debtStatus.debtPeriods,
    totalPending: debtStatus.totalPending,
    moraAmount: debtStatus.moraAmount,
    periodPending: debtStatus.periodPending,
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="certificado-de-deuda-${slugText(owner.apartmentNumber || owner.fullName, 'propietario')}.pdf"`,
  });
  res.send(pdfBuffer);
});

// POST /condominium/owners
router.post('/owners', authorizePermission('condo_owners.create'), async (req, res) => {
  const data = z.object({
    fullName:         z.string().min(2),
    email:            z.string().email().optional(),
    phone:            z.string().optional(),
    apartmentNumber:  z.string().min(1),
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
         (id, name, email, phone, unit_number, participation_pct, fixed_fee_override, fixed_fee_notes, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
       RETURNING ${OWNER_COLS}`,
      [
        newId(), data.fullName, data.email || null, data.phone || null,
        data.apartmentNumber, data.participationPct,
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

  const wb       = XLSX.read(req.file.buffer, { type: 'buffer', cellFormula: false, cellNF: false });
  const ws       = wb.Sheets[wb.SheetNames[0]];
  const allRows  = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });

  // Detectar la fila de cabeceras buscando "DPTO" + "NOMBRE"
  let dataStart = 3; // fallback para el formato conocido
  for (let i = 0; i < Math.min(allRows.length, 10); i++) {
    const c0 = String(allRows[i][0] ?? '').toUpperCase();
    const c1 = String(allRows[i][1] ?? '').toUpperCase();
    if (c0.includes('DPTO') && c1.includes('NOMBRE')) { dataStart = i + 1; break; }
  }

  let inserted = 0, updated = 0;
  const errors = [];

  for (let i = dataStart; i < allRows.length; i++) {
    const row  = allRows[i];
    const raw0 = row[0], raw1 = row[1], raw2 = row[2];
    const raw3 = row[3], raw4 = row[4];

    // Fila vacía → fin del bloque de datos
    if (raw0 === null && raw1 === null) continue;

    const unitNumber = raw0 !== null ? String(raw0).trim() : null;
    const name       = raw1 !== null ? String(raw1).trim() : null;
    const pct        = raw2 !== null ? parseFloat(raw2) : 0;
    const fixedFee   = raw3 !== null && raw3 !== undefined && raw3 !== ''
      ? parseFloat(raw3)
      : null;
    const fixedNotes = raw4 !== null && raw4 !== undefined ? String(raw4).trim() : null;

    if (!unitNumber || !name || isNaN(pct) || pct < 0 || (fixedFee !== null && (isNaN(fixedFee) || fixedFee < 0))) {
      errors.push({ row: i + 1, unit: unitNumber ?? '—', reason: 'Datos incompletos o inválidos' });
      continue;
    }

    const existing = await query(
      'SELECT id FROM condo_owners WHERE unit_number = $1',
      [unitNumber]
    );

    if (existing.rows.length) {
      await query(
        `UPDATE condo_owners
            SET name = $1,
                participation_pct = $2,
                fixed_fee_override = $3,
                fixed_fee_notes = $4,
                updated_by = $5
          WHERE unit_number = $6`,
        [name, pct, fixedFee, fixedNotes, req.user.id, unitNumber]
      );
      updated++;
    } else {
      await query(
        `INSERT INTO condo_owners
           (id, name, unit_number, participation_pct, fixed_fee_override, fixed_fee_notes, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
        [newId(), name, unitNumber, pct, fixedFee, fixedNotes, req.user.id]
      );
      inserted++;
    }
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
            total_expenses, grand_total, status, notes, generated_at, closed_at, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,'FIXED_FEE',$6,0,0,'CLOSED',$7,NOW(),NOW(),$8,$8)
         ON CONFLICT (month, year, period_type, period_concept) DO UPDATE SET
           billing_mode = 'FIXED_FEE',
           default_fixed_fee = EXCLUDED.default_fixed_fee,
           total_expenses = 0,
           grand_total = 0,
           status = 'CLOSED',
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

// PUT /condominium/owners/:id  (y PATCH alias — el service llama PATCH)
const updateOwnerHandler = async (req, res) => {
  const data = z.object({
    fullName:         z.string().min(2).optional(),
    email:            z.string().email().optional().nullable(),
    phone:            z.string().optional().nullable(),
    apartmentNumber:  z.string().min(1).optional(),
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
         email             = COALESCE($2, email),
         phone             = COALESCE($3, phone),
         unit_number       = COALESCE($4, unit_number),
         participation_pct = COALESCE($5, participation_pct),
         fixed_fee_override = CASE WHEN $6 THEN $7 ELSE fixed_fee_override END,
         fixed_fee_notes    = CASE WHEN $8 THEN $9 ELSE fixed_fee_notes END,
         is_active         = COALESCE($10, is_active),
         updated_by        = $11
       WHERE id = $12
       RETURNING ${OWNER_COLS}`,
      [
        data.fullName || null, data.email ?? null, data.phone ?? null,
        data.apartmentNumber || null, data.participationPct ?? null,
        Object.prototype.hasOwnProperty.call(data, 'fixedFeeOverride'),
        data.fixedFeeOverride ?? null,
        Object.prototype.hasOwnProperty.call(data, 'fixedFeeNotes'),
        data.fixedFeeNotes ?? null,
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
  if (data.amount > currentMora + 0.01) {
    throw new AppError(`El abono excede la mora disponible de $${currentMora.toFixed(2)}`, 400);
  }

  const folder = `habbita/condominio/comprobantes/mora/${data.paymentDate.slice(0, 7)}`;
  const { url, publicId } = await uploadToCloudinary(
    req.file.buffer, folder, req.file.mimetype, req.file.originalname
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
      notes: data.notes || null,
      sourceType: 'DIRECT_MORA',
      sourceReference: data.sourceReference || null,
      registeredBy: req.user.id,
    });
    const recordIds = await applyMoraPayment(client, {
      ownerId: owner.id, amount: data.amount, paymentDate: data.paymentDate,
      transactionId: paymentTransactionId,
      paymentType: 'DIRECT', proofUrl: url, proofPublicId: publicId,
      notes: data.notes || null, registeredBy: req.user.id,
    });
    const ownerUpdate = await client.query(
      `SELECT ${OWNER_COLS} FROM condo_owners WHERE id = $1`, [owner.id]
    );
    await client.query('COMMIT');
    success(res, { owner: ownerUpdate.rows[0], recordIds, paymentTransactionId }, 201, 'Abono a mora registrado');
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
// Recibe el archivo desde la web y lo reenvía al servicio OCR. Así el
// navegador no necesita conocer ni tener acceso a una segunda URL base.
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
    ocrResponse = await fetch(config.ocr.scanUrl, { method: 'POST', body: form });
  } catch (_) {
    throw new AppError('No fue posible conectar con el servicio OCR', 502);
  }

  let ocrResult;
  try {
    ocrResult = await ocrResponse.json();
  } catch (_) {
    throw new AppError('El servicio OCR devolvió una respuesta inválida', 502);
  }
  if (!ocrResponse.ok || !ocrResult.success) {
    throw new AppError(ocrResult.error || 'No se pudo leer el comprobante', 422);
  }

  const extractedData = ocrResult.extracted_data || {};
  let matches = [];
  let suggestedMatches = [];

  // El período es opcional para conservar un endpoint OCR reutilizable. Al
  // recibirlo, la respuesta ya incluye el pago del período que puede confirmarse.
  if (req.body.periodId) {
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
      [req.body.periodId]
    );
    matches = findOwnerMatches(extractedData.sender_name, rows).map(toOcrOwnerMatch);
    if (!matches.length) {
      suggestedMatches = findPaymentAmountMatches(numericAmount(extractedData.amount), rows).map(toOcrOwnerMatch);
    }
  }

  success(res, {
    filename: ocrResult.filename || req.file.originalname,
    extractedData,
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
    `habbita/condominio/movimientos/${periodId}`,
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
       AND ap.status = 'OVERDUE'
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
  sourceType === 'IMPORT' ? 'Importación' : 'Manual'
);

const slugText = (value, fallback = 'archivo') => (
  String(value || fallback)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || fallback
);

async function getOwnerDebtStatus(ownerId) {
  const debtRes = await query(
    `SELECT ap.id AS "paymentId", cep.month, cep.year,
            (ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0))::float AS "totalDue",
            ap.paid_amount::float AS "amountPaid",
            GREATEST(0, ap.aliquot_amount + COALESCE((
              SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
            ), 0) - ap.paid_amount)::float AS "pendingAmount"
     FROM aliquot_payments ap
     JOIN condo_expense_periods cep ON cep.id = ap.period_id
     WHERE ap.owner_id = $1
       AND GREATEST(0, ap.aliquot_amount + COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0) - ap.paid_amount) > 0.01
     ORDER BY cep.year ASC, cep.month ASC`,
    [ownerId]
  );
  const moraRes = await query(
    `SELECT COALESCE(mora_amount, 0)::float AS "moraAmount" FROM condo_owners WHERE id = $1`,
    [ownerId]
  );
  const periodPending = debtRes.rows.reduce((sum, row) => sum + Number(row.pendingAmount || 0), 0);
  const moraAmount = Number(moraRes.rows[0]?.moraAmount || 0);
  return {
    debtPeriods: debtRes.rows,
    periodPending: Math.round(periodPending * 100) / 100,
    moraAmount: Math.round(moraAmount * 100) / 100,
    totalPending: Math.round(Math.max(periodPending, moraAmount) * 100) / 100,
    isDebtFree: periodPending <= 0.01 && moraAmount <= 0.01,
  };
}

async function getPaymentRecordReceiptData(recordId) {
  await ensureCondoBrandingConfigSchema();
  const { rows } = await query(
    `SELECT pr.id, pr.transaction_id AS "paymentTransactionId",
            pr.payment_id AS "paymentId", pr.owner_id AS "ownerId", pr.period_id AS "periodId",
            pr.amount::float AS amount, pr.amount_for_period::float AS "amountForPeriod",
            pr.amount_for_mora::float AS "amountForMora", pr.payment_date AS "paymentDate",
            pr.proof_url AS "proofUrl", pr.proof_public_id AS "proofPublicId",
            pr.notes, pr.source_type AS "sourceType", pr.source_reference AS "sourceReference",
            pr.created_at AS "createdAt",
            o.name AS "ownerName", o.email AS "ownerEmail", o.unit_number AS "unitNumber",
            cep.month, cep.year,
            cfg.name AS "condoName", cfg.admin_email AS "condoAdminEmail",
            cfg.module_label AS "moduleLabel",
            cfg.legal_name AS "legalName", cfg.logo_url AS "logoUrl",
            cfg.unit_label AS "unitLabel", cfg.unit_label_short AS "unitLabelShort"
     FROM aliquot_payment_records pr
     JOIN condo_owners o ON o.id = pr.owner_id
     JOIN condo_expense_periods cep ON cep.id = pr.period_id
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
  const { rows } = await query(
    `SELECT tx.id,
            tx.owner_id AS "ownerId",
            tx.amount::float AS amount,
            COALESCE((
              SELECT SUM(pr.amount_for_period)::float
              FROM aliquot_payment_records pr
              WHERE pr.transaction_id = tx.id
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
            tx.payment_date AS "paymentDate",
            tx.proof_url AS "proofUrl",
            tx.proof_public_id AS "proofPublicId",
            tx.notes,
            tx.source_type AS "sourceType",
            tx.source_reference AS "sourceReference",
            tx.created_at AS "createdAt",
            o.name AS "ownerName", o.email AS "ownerEmail", o.unit_number AS "unitNumber",
            primary_period.month, primary_period.year,
            cfg.name AS "condoName", cfg.admin_email AS "condoAdminEmail",
            cfg.module_label AS "moduleLabel",
            cfg.legal_name AS "legalName", cfg.logo_url AS "logoUrl",
            cfg.unit_label AS "unitLabel", cfg.unit_label_short AS "unitLabelShort"
     FROM aliquot_payment_transactions tx
     JOIN condo_owners o ON o.id = tx.owner_id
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
     WHERE pr.transaction_id = $1 AND pr.amount_for_period > 0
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
  const { rows } = await query(
    `SELECT cep.*,
            COUNT(ap.id)::int     AS total_payments,
            SUM(CASE WHEN ap.status = 'PAID' THEN 1 ELSE 0 END)::int AS paid_count,
            COALESCE(SUM(ap.paid_amount), 0) AS total_collected,
            COALESCE((
              SELECT SUM(pff.amount) FROM condo_period_fixed_fees pff WHERE pff.period_id = cep.id
            ), 0)::float AS fixed_fee_total
     FROM condo_expense_periods cep
     LEFT JOIN aliquot_payments ap ON ap.period_id = cep.id
     GROUP BY cep.id
     ORDER BY cep.year DESC, cep.month DESC, cep.period_type ASC`
  );
  success(res, rows);
});

// GET /condominium/periods/:id
router.get('/periods/:id', authorizeAnyPermission('condo_period_detail.view', 'condo_periods.view'), async (req, res) => {
  const periodRes = await query('SELECT * FROM condo_expense_periods WHERE id = $1', [req.params.id]);
  if (!periodRes.rows[0]) throw new AppError('Período no encontrado', 404);

  const paymentsRes = await query(
    `SELECT
       ap.id,
       ap.period_id              AS "periodId",
       ap.owner_id               AS "ownerId",
       ap.aliquot_amount::float  AS "aliquotAmount",
       ap.mora_at_billing::float AS "moraAtBilling",
       COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0)::float              AS "extrasTotal",
       (ap.aliquot_amount + COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0))::float             AS "totalDue",
       ap.paid_amount::float     AS "amountPaid",
       ap.payment_date           AS "paymentDate",
       ap.proof_url              AS "proofUrl",
       ap.proof_public_id        AS "proofPublicId",
       EXISTS (
         SELECT 1 FROM mora_payment_records mr WHERE mr.debt_payment_id = ap.id
       )                         AS "wasOverdue",
       COALESCE((
         SELECT JSON_AGG(
           JSON_BUILD_OBJECT(
             'id',          mr.id,
             'amount',      mr.amount::float,
             'paymentDate', mr.payment_date,
             'debtPaymentId', mr.debt_payment_id,
             'debtMonth',   debt_period.month,
             'debtYear',    debt_period.year,
             'aliquotPaymentRecordId', mr.aliquot_payment_record_id,
             'paymentTransactionId', mr.transaction_id,
             'proofUrl',    mr.proof_url,
             'notes',       mr.notes
           ) ORDER BY mr.payment_date ASC, mr.created_at ASC
         )
         FROM mora_payment_records mr
         LEFT JOIN aliquot_payments debt_payment ON debt_payment.id = mr.debt_payment_id
         LEFT JOIN condo_expense_periods debt_period ON debt_period.id = debt_payment.period_id
         WHERE mr.debt_payment_id = ap.id
       ), '[]'::json)            AS "moraPaymentProofs",
       COALESCE((
         SELECT JSON_AGG(
             JSON_BUILD_OBJECT(
               'id',              pr.id,
               'paymentTransactionId', pr.transaction_id,
               'amount',          pr.amount::float,
             'amountForPeriod', pr.amount_for_period::float,
             'amountForMora',   pr.amount_for_mora::float,
             'paymentDate',     pr.payment_date,
             'proofUrl',        pr.proof_url,
             'proofPublicId',   pr.proof_public_id,
             'notes',           pr.notes,
             'sourceType',      pr.source_type,
             'createdAt',       pr.created_at,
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
         )
         FROM aliquot_payment_records pr
         WHERE pr.payment_id = ap.id
       ), '[]'::json)            AS "paymentRecords",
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
       COALESCE((
         SELECT JSON_AGG(
           JSON_BUILD_OBJECT(
             'id',        e.id,
             'amount',    e.amount::float,
             'notes',     e.notes,
             'createdAt', e.created_at
           ) ORDER BY e.created_at
         )
         FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), '[]'::json)            AS extras
     FROM aliquot_payments ap
     JOIN condo_owners o ON o.id = ap.owner_id
     WHERE ap.period_id = $1
     ORDER BY o.unit_number`,
    [req.params.id]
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
          billing_mode, default_fixed_fee, period_type, period_concept, notes, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$20) RETURNING *`,
      [
        periodId, data.month, data.year,
        fixedMaintenance, fixedSecurity, fixedCleaning, fixedOther,
        variableTotal, data.variableNotes || null, totalExpenses,
        capitalReserve, badDebtProvision, totalProvisions, grandTotal,
        billingMode, defaultFixedFee, data.periodType, periodConcept, data.notes || null, req.user.id,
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
  const ownersRes = await query('SELECT * FROM condo_owners WHERE is_active = TRUE ORDER BY unit_number');
  const owners = ownersRes.rows;
  if (!owners.length) throw new AppError('No hay propietarios activos', 400);

  if (billingMode !== 'FIXED_FEE') {
    // Validar suma 100% solo para edificios por porcentaje.
    const totalPct = owners.reduce((s, o) => s + parseFloat(o.participation_pct), 0);
    if (Math.abs(totalPct - 100) > 0.01) {
      throw new AppError(`Suma de porcentajes es ${totalPct.toFixed(4)}% — debe ser 100%`, 400);
    }
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');

    let rowsToGenerate;
    if (billingMode === 'FIXED_FEE') {
      const defaultFixedFee = parseFloat(period.default_fixed_fee) || 0;
      if (defaultFixedFee <= 0) throw new AppError('Configura una cuota fija mensual mayor a cero', 400);
      await seedFixedFeesForPeriod(client, {
        periodId: period.id,
        defaultFixedFee,
        userId: req.user.id,
        useOwnerOverrides: !isExtraordinaryPeriod(period),
      });
      const fixedFeeRes = await client.query(
        `SELECT pff.owner_id AS id, pff.amount::float AS aliquot_amount
         FROM condo_period_fixed_fees pff
         JOIN condo_owners o ON o.id = pff.owner_id
         WHERE pff.period_id = $1 AND o.is_active = TRUE
         ORDER BY o.unit_number`,
        [period.id]
      );
      rowsToGenerate = fixedFeeRes.rows.map(row => ({
        id: row.id,
        aliquotAmount: Math.round((parseFloat(row.aliquot_amount) || 0) * 100) / 100,
      }));
    } else {
      const base = parseFloat(period.grand_total) > 0
        ? parseFloat(period.grand_total)
        : parseFloat(period.total_expenses);
      rowsToGenerate = owners.map(owner => ({
        id: owner.id,
        aliquotAmount: Math.round(
          base * parseFloat(owner.participation_pct) / 100 * 100
        ) / 100,
      }));
    }

    for (const owner of rowsToGenerate) {
      const aliquotAmount = owner.aliquotAmount;

      await client.query(
        `INSERT INTO aliquot_payments
           (id, period_id, owner_id, aliquot_amount, mora_at_billing, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (period_id, owner_id) DO UPDATE SET
           aliquot_amount = EXCLUDED.aliquot_amount,
           mora_at_billing = EXCLUDED.mora_at_billing,
           updated_by = EXCLUDED.updated_by`,
        // La mora pertenece al saldo del propietario; no se factura de nuevo
        // dentro de la alícuota mensual.
        [newId(), period.id, owner.id, aliquotAmount, 0, req.user.id]
      );
    }

    await client.query(
      `UPDATE condo_expense_periods SET status = 'APPROVED', generated_at = NOW(), updated_by = $1 WHERE id = $2`,
      [req.user.id, period.id]
    );

    await client.query('COMMIT');
    success(res, null, 200, `Alícuotas generadas para ${rowsToGenerate.length} propietarios`);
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
  const periodRes = await query('SELECT * FROM condo_expense_periods WHERE id = $1', [req.params.id]);
  const period = periodRes.rows[0];
  if (!period) throw new AppError('Período no encontrado', 404);
  if (period.status === 'CLOSED') throw new AppError('Período ya cerrado', 400);

  const client = await getClient();
  try {
    await client.query('BEGIN');

    const periodOwnersRes = await client.query(
      `SELECT owner_id
       FROM aliquot_payments
       WHERE period_id = $1
       FOR UPDATE`,
      [period.id]
    );
    const periodOwnerIds = [...new Set(periodOwnersRes.rows.map(row => row.owner_id))];

    // Solo los pagos que todavía no estaban marcados como vencidos cambian de
    // estado aquí. El saldo de mora del propietario se recalcula al final para
    // evitar duplicados cuando un período se reabre y se vuelve a cerrar.
    const unpaidRes = await client.query(
      `SELECT ap.*, COALESCE((
         SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
       ), 0)::float AS extras_total
       FROM aliquot_payments ap
       WHERE ap.period_id = $1 AND ap.status IN ('PENDING', 'PARTIAL')`,
      [period.id]
    );

    for (const ap of unpaidRes.rows) {
      const periodDue = parseFloat(ap.aliquot_amount) + ap.extras_total;
      const pending = Math.max(0, periodDue - parseFloat(ap.paid_amount));
      await client.query(
        `UPDATE aliquot_payments SET status = $1, updated_by = $2 WHERE id = $3`,
        [pending > 0.01 ? 'OVERDUE' : 'PAID', req.user.id, ap.id]
      );
    }

    for (const ownerId of periodOwnerIds) {
      await recalculateOwnerMoraAmount(client, ownerId, req.user.id);
    }

    await client.query(
      `UPDATE condo_expense_periods SET status = 'CLOSED', closed_at = NOW(), updated_by = $1 WHERE id = $2`,
      [req.user.id, period.id]
    );

    await client.query('COMMIT');
    success(res, null, 200, 'Período cerrado');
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

    await client.query(
      'SELECT id FROM aliquot_payments WHERE period_id = $1 FOR UPDATE',
      [period.id]
    );
    const periodOwnersRes = await client.query(
      'SELECT DISTINCT owner_id FROM aliquot_payments WHERE period_id = $1',
      [period.id]
    );
    await client.query(
      `UPDATE condo_expense_periods
       SET status = 'APPROVED', closed_at = NULL, updated_by = $1
       WHERE id = $2`,
      [req.user.id, period.id]
    );
    for (const owner of periodOwnersRes.rows) {
      await recalculateOwnerMoraAmount(client, owner.owner_id, req.user.id);
    }

    await client.query('COMMIT');
    success(res, null, 200, 'Período reabierto. La mora registrada se mantiene.');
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
       WHERE ap.period_id = $1 AND ap.status = 'OVERDUE'`,
      [period.id]
    );
    for (const row of overdueRes.rows) {
      await client.query(
        `UPDATE condo_owners SET mora_amount = GREATEST(0, mora_amount - $1), updated_by = $2 WHERE id = $3`,
        [row.pending, req.user.id, row.owner_id]
      );
    }

    // 3. Eliminar registros relacionados en orden de dependencia
    await client.query('DELETE FROM aliquot_payment_records WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM aliquot_payments         WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM condo_period_expense_items WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM condo_fund_entries        WHERE period_id = $1', [period.id]);
    await client.query('DELETE FROM condo_expense_periods     WHERE id = $1',        [period.id]);

    await client.query('COMMIT');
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
    `SELECT ap.*, cep.status AS period_status, o.mora_amount::float AS owner_mora_amount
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
  const periodClosed = ap.period_status === 'CLOSED';
  const maxAllowed = periodClosed ? moraAvailable : periodPending + moraAvailable;
  if (paidAmount > maxAllowed + 0.01) {
    const limitLabel = periodClosed ? 'mora disponible' : 'saldo del período y la mora disponible';
    throw new AppError(`El valor excede ${limitLabel} ($${maxAllowed.toFixed(2)})`, 400);
  }
  // En períodos cerrados no se registran abonos nuevos al período; todo pago
  // debe entrar como abono a la mora acumulada. En períodos abiertos, la mora
  // histórica conserva prioridad y solo el remanente va al período actual.
  const amountForMora = periodClosed ? paidAmount : Math.min(paidAmount, moraAvailable);
  const amountForPeriod = periodClosed ? 0 : Math.min(Math.max(0, paidAmount - amountForMora), periodPending);
  const newPaid = parseFloat(ap.paid_amount) + amountForPeriod;
  const status  = newPaid >= total ? 'PAID' : newPaid > 0 ? 'PARTIAL' : ap.status;
  const paymentNotes = [
    notes || null,
    amountForMora > 0 ? `Pago aplicado prioritariamente a mora: $${amountForMora.toFixed(2)}` : null,
  ].filter(Boolean).join('\n') || null;
  let uploadedProof = null;
  if (req.file) {
    uploadedProof = await uploadToCloudinary(
      req.file.buffer,
      `habbita/condominio/comprobantes/${String(paymentDate).slice(0, 7)}`,
      req.file.mimetype,
      req.file.originalname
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
    await client.query('COMMIT');
    if (uploadedProof && ap.proof_public_id && ap.proof_public_id !== uploadedProof.publicId) {
      try { await deleteProofIfUnreferenced(ap.proof_public_id); } catch (_) { /* best-effort */ }
    }
    success(res, { ...rows[0], moraPaymentRecordIds, paymentRecordId, paymentTransactionId }, 200, `Pago registrado (${status})`);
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
    const periodClosed = paymentRequest.period_status === 'CLOSED';
    const amount = Number(paymentRequest.amount || 0);
    const maxAllowed = periodClosed ? moraAvailable : periodPending + moraAvailable;
    if (amount > maxAllowed + 0.01) {
      throw new AppError(`La solicitud excede el saldo actual disponible ($${maxAllowed.toFixed(2)}). Recházala o solicita corrección.`, 400);
    }

    const amountForMora = periodClosed ? amount : Math.min(amount, moraAvailable);
    const amountForPeriod = periodClosed ? 0 : Math.min(Math.max(0, amount - amountForMora), periodPending);
    const newPaid = Number(paymentRequest.paid_amount || 0) + amountForPeriod;
    const status = newPaid >= totalDue - 0.01 ? 'PAID' : newPaid > 0 ? 'PARTIAL' : paymentRequest.payment_status;
    const reviewNote = [
      paymentRequest.notes || null,
      data.reviewNotes ? `Revisión administración: ${data.reviewNotes}` : null,
      amountForMora > 0 ? `Pago aprobado aplicado prioritariamente a mora: $${amountForMora.toFixed(2)}` : null,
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
    success(res, { payment: rows[0], paymentRecordId, moraPaymentRecordIds, paymentTransactionId }, 200, `Solicitud aprobada y pago registrado (${status})`);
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
            o.mora_amount::float AS owner_mora_amount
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
  if (data.amount > periodPending + moraAvailable + 0.01) {
    throw new AppError(`El valor excede el saldo del período y la mora disponible ($${(periodPending + moraAvailable).toFixed(2)})`, 400);
  }
  // Mantener la misma regla que el registro manual: mora antigua primero,
  // después el período abierto al que se asignó el comprobante.
  const amountForMora = Math.min(data.amount, moraAvailable);
  const amountForPeriod = Math.min(Math.max(0, data.amount - amountForMora), periodPending);
  const newPaid = parseFloat(ap.paid_amount) + amountForPeriod;
  const status = newPaid >= totalDue ? 'PAID' : newPaid > 0 ? 'PARTIAL' : ap.status;

  const uploadedNewProof = !sharedMovementProof;
  const proof = sharedMovementProof
    ? { url: data.movementProofUrl, publicId: data.movementProofPublicId }
    : await uploadToCloudinary(
      req.file.buffer,
      `habbita/condominio/comprobantes/${expectedMonth}`,
      req.file.mimetype,
      req.file.originalname
    );
  const { url, publicId } = proof;
  const sourceType = data.movementSourceType === 'BANK_MOVEMENT' ? 'BANK_MOVEMENT' : 'OCR';
  const sourceReference = sourceType === 'BANK_MOVEMENT'
    ? movementReferenceFromRow(movementRowData)
    : null;
  if (sourceType === 'BANK_MOVEMENT') {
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
    amountForMora > 0 ? `pago aplicado prioritariamente a mora $${amountForMora.toFixed(2)}` : null,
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

    if (sourceType === 'BANK_MOVEMENT' && movementRowData) {
      await learnBankMovementPatterns(client, {
        ownerId: ap.owner_id,
        periodId: ap.period_id,
        movementRowData,
        registeredBy: req.user.id,
      });
    }

    await client.query('COMMIT');

    // No se elimina el comprobante anterior hasta que el nuevo ya quedó
    // persistido. Si Cloudinary falla al borrar, el pago nuevo sigue siendo válido.
    if (ap.proof_public_id && ap.proof_public_id !== publicId) {
      try { await deleteProofIfUnreferenced(ap.proof_public_id); } catch (_) { /* best-effort */ }
    }
    success(res, { ...rows[0], paymentRecordId, paymentTransactionId }, 200, `Comprobante confirmado y pago registrado (${status})`);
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

  const apRes = await query('SELECT * FROM aliquot_payments WHERE id = $1', [req.params.paymentId]);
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
  const folder = `habbita/condominio/comprobantes/${month}`;
  const { url, publicId } = await uploadToCloudinary(
    req.file.buffer, folder, req.file.mimetype, req.file.originalname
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
    await client.query('DELETE FROM aliquot_payment_records WHERE id = $1', [record.id]);

    if (transactionId) {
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

// GET /condominium/reports/morosidad  (alias /morosidad para compatibilidad)
const morosidadHandler = async (_req, res) => {
  const { rows } = await query(
    `SELECT
       o.id,
       o.name              AS "fullName",
       o.unit_number       AS "apartmentNumber",
       o.email,
       o.phone,
       o.mora_amount::float AS "moraAmount",
       COALESCE((
         SELECT SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
           SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
         ), 0) - ap.paid_amount))::float
         FROM aliquot_payments ap
         WHERE ap.owner_id = o.id AND ap.status = 'OVERDUE'
       ), 0)::float AS "debtPeriodsTotal",
       GREATEST(0, o.mora_amount - COALESCE((
         SELECT SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
           SELECT SUM(e.amount) FROM aliquot_payment_extras e WHERE e.payment_id = ap.id
         ), 0) - ap.paid_amount))
         FROM aliquot_payments ap
         WHERE ap.owner_id = o.id AND ap.status = 'OVERDUE'
       ), 0))::float AS "unassignedMoraAmount",
       o.is_active          AS "isActive",
       o.created_at         AS "createdAt",
       COALESCE((
         SELECT COUNT(*)::int
         FROM aliquot_payments ap
         WHERE ap.owner_id = o.id AND ap.status = 'OVERDUE'
       ), 0)                AS "overduePeriods",
       COALESCE((
         SELECT JSON_AGG(debt ORDER BY debt.year DESC, debt.month DESC)
         FROM (
           SELECT
             cep.id                         AS "periodId",
             ap.id                          AS "paymentId",
             cep.month,
             cep.year,
             cep.closed_at                  AS "closedAt",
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
           WHERE ap.owner_id = o.id AND ap.status = 'OVERDUE'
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
     WHERE o.mora_amount > 0 OR EXISTS (
       SELECT 1 FROM aliquot_payments ap WHERE ap.owner_id = o.id AND ap.status = 'OVERDUE'
     ) OR EXISTS (
       SELECT 1 FROM mora_payment_records mr WHERE mr.owner_id = o.id
     )
     ORDER BY o.mora_amount DESC`
  );
  success(res, rows);
};
router.get('/morosidad',         authorizePermission('condo_morosidad.view'), morosidadHandler);
router.get('/reports/morosidad', authorizePermission('condo_morosidad.view'), morosidadHandler);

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

module.exports = router;
