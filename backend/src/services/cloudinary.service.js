const cloudinary = require('cloudinary').v2;
const { randomUUID } = require('crypto');
const config     = require('../config/config');

cloudinary.config({
  cloud_name: config.cloudinary.cloudName,
  api_key:    config.cloudinary.apiKey,
  api_secret: config.cloudinary.apiSecret,
});

const pad2 = value => String(value).padStart(2, '0');
const timestampForFilename = () => {
  const now = new Date();
  return [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
  ].join('') + '-' + [
    pad2(now.getHours()),
    pad2(now.getMinutes()),
    pad2(now.getSeconds()),
  ].join('');
};

/**
 * Sube un buffer a Cloudinary.
 * @param {Buffer} buffer
 * @param {string} folder
 * @param {string} mimetype
 * @param {string} originalFilename
 * @param {{ publicId?: string }} uploadOptions
 * @returns {Promise<{url: string, publicId: string}>}
 */
const uploadToCloudinary = (buffer, folder, mimetype, originalFilename = 'comprobante', uploadOptions = {}) => {
  const isPdf = mimetype === 'application/pdf';
  const isHeic = ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'].includes(mimetype) ||
    /\.(heic|heif)$/i.test(originalFilename || '');
  const isXml = mimetype === 'application/xml' || mimetype === 'text/xml' || /\.xml$/i.test(originalFilename || '');
  const isImage = /^image\//i.test(mimetype) && !isHeic && mimetype !== 'image/svg+xml';
  const extension = (String(originalFilename || '').match(/(\.[a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  const isRaw = isXml || (!isPdf && !isImage && !isHeic);
  const baseName = String(originalFilename)
    .replace(/\.[a-z0-9]+$/i, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'comprobante';
  const requestedPublicId = uploadOptions.publicId
    ? String(uploadOptions.publicId)
      .replace(/\.[a-z0-9]+$/i, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120)
    : '';
  const fileName = requestedPublicId || `${baseName}-${timestampForFilename()}-${randomUUID()}`;
  const options = {
    folder,
    // Cloudinary clasifica los PDFs como recursos de imagen. Esto genera una
    // URL PDF utilizable en el visor; `raw` preserva bytes, pero no admite
    // transformaciones ni la misma entrega orientada a visualización.
    resource_type: isRaw ? 'raw' : 'image',
    use_filename: false,
    public_id: fileName,
  };

  if (isPdf) {
    options.public_id = fileName;
    options.format = 'pdf';
    options.filename_override = `${fileName}.pdf`;
  }
  if (isHeic) {
    options.public_id = fileName;
    options.format = 'jpg';
    options.filename_override = `${fileName}.jpg`;
  }
  if (isXml) {
    options.public_id = `${fileName}.xml`;
    options.filename_override = `${fileName}.xml`;
  }
  if (isRaw && !isXml) {
    options.public_id = `${fileName}${extension}`;
    options.filename_override = `${fileName}${extension}`;
  }

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      options,
      (error, result) => {
        if (error) return reject(error);
        resolve({ url: result.secure_url, publicId: result.public_id });
      }
    );
    stream.end(buffer);
  });
};

/**
 * Elimina un asset de Cloudinary por public_id.
 * No lanza error si ya no existe (silencioso).
 */
const deleteFromCloudinary = async (publicId) => {
  for (const resourceType of ['image', 'raw']) {
    try {
      await cloudinary.uploader.destroy(publicId, { resource_type: resourceType, invalidate: true });
    } catch {
      // Silencioso — puede que el archivo ya no exista o sea de otro tipo.
    }
  }
};

module.exports = { uploadToCloudinary, deleteFromCloudinary };
