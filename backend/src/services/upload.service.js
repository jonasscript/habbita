const multer = require('multer');
const AppError = require('../utils/AppError');
const { validateParsedInput } = require('../middleware/input-validation.middleware');

const ALLOWED_MIMETYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
  'application/pdf',
];
const XML_MIMETYPES = ['application/xml', 'text/xml'];
const ALLOWED_FILE_EXTENSIONS = /\.(jpe?g|png|webp|heic|heif|pdf)$/i;
const ANNOUNCEMENT_MIMETYPES = [
  ...ALLOWED_MIMETYPES,
  'image/gif',
  'image/bmp',
  'image/tiff',
  'image/avif',
  'image/x-icon',
  'image/svg+xml',
  'text/csv',
  'application/csv',
  'application/rtf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'text/plain',
  'application/zip',
  'application/x-zip-compressed',
];
const ANNOUNCEMENT_FILE_EXTENSIONS = /\.(jpe?g|png|webp|gif|bmp|tiff?|avif|ico|svg|heic|heif|pdf|csv|xls|xlsx|doc|docx|ppt|pptx|odt|ods|odp|rtf|txt|zip)$/i;

const storage = multer.memoryStorage();

const isSafeFilename = (name) => {
  const value = String(name || '');
  return value.length > 0 &&
    value.length <= 180 &&
    !/[<>:"/\\|?*\x00-\x1F\x7F-\x9F]/.test(value) &&
    !value.includes('..');
};
const hasAllowedExtension = (file) => ALLOWED_FILE_EXTENSIONS.test(file.originalname || '');
const hasAnnouncementExtension = (file) => ANNOUNCEMENT_FILE_EXTENSIONS.test(file.originalname || '');
const hasXmlExtension = (file) => /\.xml$/i.test(file.originalname || '');

const buildUploader = ({ allowedMimetypes, label, allowExtension, allowXmlExtension = false, fileSize = 5 * 1024 * 1024 }) => {
  const fileFilter = (_req, file, cb) => {
    if (!isSafeFilename(file.originalname)) {
      return cb(new AppError('Nombre de archivo inválido', 400));
    }
    const isAllowed = allowedMimetypes.includes(file.mimetype) ||
      (file.mimetype === 'application/octet-stream' && allowExtension(file)) ||
      (allowXmlExtension && hasXmlExtension(file));
    if (isAllowed) return cb(null, true);
    return cb(new AppError(`Tipo de archivo no permitido (${label})`, 400));
  };

  const upload = multer({
    storage,
    fileFilter,
    limits: { fileSize },
  });

  const handleError = (req, res, next, err) => {
      if (err instanceof multer.MulterError) {
        return next(new AppError(`Error de carga: ${err.message}`, 400));
      }
      if (err) return next(err);
      validateParsedInput(req, res, next);
  };

  return {
    single: (fieldName) => (req, res, next) => {
      upload.single(fieldName)(req, res, (err) => handleError(req, res, next, err));
    },
    array: (fieldName, maxCount) => (req, res, next) => {
      upload.array(fieldName, maxCount)(req, res, (err) => handleError(req, res, next, err));
    },
    fields: (fields) => (req, res, next) => {
      upload.fields(fields)(req, res, (err) => handleError(req, res, next, err));
    },
  };
};

const paymentUploader = buildUploader({
  allowedMimetypes: ALLOWED_MIMETYPES,
  label: 'JPG, PNG, WEBP, HEIC, HEIF, PDF',
  allowExtension: hasAllowedExtension,
});
const paymentXmlUploader = buildUploader({
  allowedMimetypes: [...ALLOWED_MIMETYPES, ...XML_MIMETYPES],
  label: 'JPG, PNG, WEBP, HEIC, HEIF, PDF, XML',
  allowExtension: hasAllowedExtension,
  allowXmlExtension: true,
});
const announcementUploader = buildUploader({
  allowedMimetypes: ANNOUNCEMENT_MIMETYPES,
  label: 'PDF, imágenes, Excel, Word, PowerPoint, CSV, TXT o ZIP',
  allowExtension: hasAnnouncementExtension,
  fileSize: 15 * 1024 * 1024,
});

const uploadSingle = paymentUploader.single('file');
const uploadSingleWithXml = paymentXmlUploader.single('file');
const uploadAgreementDocuments = paymentUploader.fields([
  { name: 'notarizedDocument', maxCount: 1 },
  { name: 'initialPaymentProof', maxCount: 1 },
  // Compatibilidad temporal para clientes que aún envían el PDF como `file`.
  { name: 'file', maxCount: 1 },
]);
const uploadAnnouncementFiles = announcementUploader.array('attachments', 8);

module.exports = {
  isSafeUploadFilename: isSafeFilename,
  uploadSingle,
  uploadSingleWithXml,
  uploadAgreementDocuments,
  uploadAnnouncementFiles,
};
