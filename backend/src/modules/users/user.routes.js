const { Router } = require('express');
const { z }       = require('zod');
const bcrypt      = require('bcryptjs');
const { query }   = require('../../config/db');
const AppError    = require('../../utils/AppError');
const { success, paginated } = require('../../utils/response');
const { newId }   = require('../../utils/id');
const { sqlAssignment } = require('../../utils/sql-security');
const { authenticate, authorizePermission } = require('../../middleware/auth.middleware');
const { LEGACY_ROLE_MAP, getRoleByCode, invalidateRbacCache } = require('../../services/rbac.service');

const router = Router();

// ── Schemas ───────────────────────────────────────────────────
const createSchema = z.object({
  email:    z.string().email('Email inválido'),
  password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres'),
});

const updateSchema = z.object({
  roleId:    z.string().min(1).max(36).optional(),
  roleCode:  z.string().min(2).max(50).optional(),
  isActive:  z.boolean().optional(),
}).refine(d => d.roleId !== undefined || d.roleCode !== undefined || d.isActive !== undefined, {
  message: 'Debe enviar al menos rol o isActive',
});

const resetPasswordSchema = z.object({
  newPassword: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres'),
});

// ── POST /users ───────────────────────────────────────────────
// Registro público de un nuevo usuario del sistema
async function resolveRole({ roleId, roleCode }) {
  if (roleId) {
    const { rows } = await query('SELECT * FROM roles WHERE id = $1 AND is_active = TRUE', [roleId]);
    if (!rows[0]) throw new AppError('Rol inválido o inactivo', 400);
    return rows[0];
  }
  const code = LEGACY_ROLE_MAP[roleCode] || roleCode || 'EMPLEADO';
  const resolved = await getRoleByCode(code);
  if (!resolved || !resolved.is_active) throw new AppError('Rol inválido o inactivo', 400);
  return resolved;
}

router.post('/', async (req, res) => {
  const { email, password } = createSchema.parse(req.body);

  // Verificar duplicado
  const existing = await query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rows[0]) throw new AppError('Ya existe un usuario con ese correo', 409);

  const hashed = await bcrypt.hash(password, 12);
  const id     = newId();
  const resolvedRole = await resolveRole({ roleCode: 'EMPLEADO' });

  const { rows } = await query(
    `INSERT INTO users (id, email, password, role_id, created_by, updated_by)
     VALUES ($1, $2, $3, $4, NULL, NULL)
     RETURNING id, email, role_id, is_active, created_at`,
    [id, email, hashed, resolvedRole.id]
  );

  success(res, rows[0], 201, 'Usuario registrado exitosamente');
});

// Las demás rutas de usuarios requieren autenticación.
router.use(authenticate);

// ── GET /users ─────────────────────────────────────────────────
// Lista paginada; filtros: search (email), role, isActive
router.get('/', authorizePermission('users.view'), async (req, res) => {
  const page   = Math.max(1, parseInt(req.query.page  || '1',  10));
  const limit  = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const offset = (page - 1) * limit;

  const conditions = ['1=1'];
  const params     = [];
  let   idx        = 1;

  if (req.query.search) {
    conditions.push(`u.email ILIKE $${idx}`);
    params.push(`%${req.query.search}%`);
    idx++;
  }
  if (req.query.role) {
    conditions.push(`r.code = $${idx}`);
    params.push(LEGACY_ROLE_MAP[req.query.role] || req.query.role);
    idx++;
  }
  if (req.query.isActive !== undefined) {
    conditions.push(`u.is_active = $${idx}`);
    params.push(req.query.isActive === 'true');
    idx++;
  }

  const where = conditions.join(' AND ');

  const countRes = await query(
    `SELECT COUNT(*)
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE ${where}`,
    params
  );
  const dataRes = await query(
    `SELECT u.id, u.email, u.role_id,
            r.code AS role_code, r.name AS role_name,
            u.is_active, u.created_at, u.updated_at,
            e.first_name, e.last_name, e.photo_url
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN employees e ON e.user_id = u.id
     WHERE ${where}
     ORDER BY u.created_at DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, limit, offset]
  );

  paginated(res, dataRes.rows, parseInt(countRes.rows[0].count, 10), page, limit);
});

// ── GET /users/:id ────────────────────────────────────────────
router.get('/:id', authorizePermission('users.view'), async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email, u.role_id,
            r.code AS role_code, r.name AS role_name,
            u.is_active, u.created_at, u.updated_at,
            e.first_name, e.last_name, e.cedula, e.position, e.photo_url
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN employees e ON e.user_id = u.id
     WHERE u.id = $1`,
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Usuario no encontrado', 404);
  success(res, rows[0]);
});

// ── PUT /users/:id ────────────────────────────────────────────
// Actualizar rol y/o estado activo de un usuario
router.put('/:id', authorizePermission('users.update'), async (req, res) => {
  const data = updateSchema.parse(req.body);

  const existing = await query('SELECT id FROM users WHERE id = $1', [req.params.id]);
  if (!existing.rows[0]) throw new AppError('Usuario no encontrado', 404);

  const fields = [];
  const params = [];
  let   idx    = 1;

  if (data.roleId !== undefined || data.roleCode !== undefined) {
    const resolvedRole = await resolveRole(data);
    fields.push(sqlAssignment('role_id', idx, ['role_id', 'is_active', 'updated_by']));
    params.push(resolvedRole.id);
    idx++;
  }
  if (data.isActive !== undefined) { fields.push(sqlAssignment('is_active', idx, ['role_id', 'is_active', 'updated_by'])); params.push(data.isActive); idx++; }
  fields.push(sqlAssignment('updated_by', idx, ['role_id', 'is_active', 'updated_by']));
  params.push(req.user.id);
  idx++;

  params.push(req.params.id);

  const { rows } = await query(
    `UPDATE users SET ${fields.join(', ')}
     WHERE id = $${idx}
     RETURNING id, email, role_id, is_active, updated_at`,
    params
  );
  invalidateRbacCache(req.params.id);
  success(res, rows[0], 200, 'Usuario actualizado');
});

// ── DELETE /users/:id ─────────────────────────────────────────
// Desactivar usuario (soft delete — no borra el registro)
router.delete('/:id', authorizePermission('users.delete'), async (req, res) => {  const { rows } = await query(
    `UPDATE users SET is_active = false, updated_by = $1
     WHERE id = $2
     RETURNING id, email, is_active`,
    [req.user.id, req.params.id]
  );
  if (!rows[0]) throw new AppError('Usuario no encontrado', 404);
  invalidateRbacCache(req.params.id);
  success(res, rows[0], 200, 'Usuario desactivado');
});

// ── POST /users/:id/reset-password ────────────────────────────
// El admin restablece la contraseña de otro usuario
router.post('/:id/reset-password', authorizePermission('users.update'), async (req, res) => {
  const { newPassword } = resetPasswordSchema.parse(req.body);

  const existing = await query('SELECT id FROM users WHERE id = $1', [req.params.id]);
  if (!existing.rows[0]) throw new AppError('Usuario no encontrado', 404);

  const hashed = await bcrypt.hash(newPassword, 12);
  await query(
    'UPDATE users SET password = $1, updated_by = $2 WHERE id = $3',
    [hashed, req.user.id, req.params.id]
  );

  success(res, null, 200, 'Contraseña restablecida exitosamente');
});

module.exports = router;
