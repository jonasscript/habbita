const multer = require('multer');
const AppError = require('../utils/AppError');

const ALLOWED_MIMETYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
];
const XML_MIMETYPES = ['application/xml', 'text/xml'];

const storage = multer.memoryStorage();

const hasXmlExtension = (file) => /\.xml$/i.test(file.originalname || '');

const buildUploadSingle = (allowedMimetypes, label, allowXmlExtension = false) => {
  const fileFilter = (_req, file, cb) => {
    const isAllowed = allowedMimetypes.includes(file.mimetype) ||
      (allowXmlExtension && hasXmlExtension(file));
    if (isAllowed) return cb(null, true);
    return cb(new AppError(`Tipo de archivo no permitido (${label})`, 400));
  };

  const upload = multer({
    storage,
    fileFilter,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  });

  return (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return next(new AppError(`Error de carga: ${err.message}`, 400));
      }
      if (err) return next(err);
      next();
    });
  };
};

const uploadSingle = buildUploadSingle(ALLOWED_MIMETYPES, 'JPG, PNG, WEBP, PDF');
const uploadSingleWithXml = buildUploadSingle(
  [...ALLOWED_MIMETYPES, ...XML_MIMETYPES],
  'JPG, PNG, WEBP, PDF, XML',
  true
);

module.exports = { uploadSingle, uploadSingleWithXml };
