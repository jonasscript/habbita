# HABBITA

Sistema de administración de Recursos Humanos con módulo de condominio.

## Stack
- **Frontend:** Angular 17 + PrimeNG
- **Backend:** Express.js + TypeScript + Prisma
- **Base de datos:** PostgreSQL

## Módulos
- Autenticación con JWT
- Gestión de Empleados y Departamentos
- Nómina (Ecuador — Costa/Galápagos): IESS, horas extras, décimos, fondos de reserva
- Vacaciones con flujo de aprobación
- Turnos rotativos para guardias
- Comunicados internos con envío automático por email
- Condominio: alícuotas, co-propietarios, mora, comprobantes (Cloudinary)

## Setup rápido

### 1. Backend
```bash
cd backend
cp .env.example .env
# Editar .env con tus credenciales
npm install
npx prisma migrate dev --name init
npx prisma db seed
npm run dev
```

### 2. Frontend
```bash
cd frontend
npm install
ng serve
```

### Acceso inicial
- URL: `http://localhost:4200`
- Email: `admin@rrhh.com`
- Password: `Admin123!`

## Variables de entorno requeridas (backend/.env)
| Variable | Descripción |
|----------|-------------|
| `DATABASE_URL` | Cadena de conexión PostgreSQL |
| `JWT_SECRET` | Clave secreta JWT |
| `EMAIL_HOST` / `EMAIL_PORT` | Servidor SMTP. Amazon SES us-east-2: `email-smtp.us-east-2.amazonaws.com`; puerto `587` |
| `EMAIL_USER` / `EMAIL_PASS` | Credenciales SMTP creadas desde Amazon SES |
| `EMAIL_DELIVERY` | Debe quedar en `SES` |
| `EMAIL_AUTH_METHOD` | Debe quedar en `PASSWORD` para Amazon SES SMTP |
| `AWS_SES_REGION` / `AWS_SES_DOMAIN` | Región y dominio verificado en SES. Por defecto: `us-east-2` y `nubbik.com` |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret |

## API Base URL
```
http://localhost:3000/api/v1
```

## Cron Jobs activos
| Job | Frecuencia | Descripción |
|-----|-----------|-------------|
| Anuncios programados | Cada minuto | Envía comunicados en fecha programada |
| Recordatorio alícuotas | Día 5 de cada mes | Email de cobro a propietarios pendientes |
| Actualización mora | Cada lunes | Marca pagos vencidos y acumula mora |
# HABBITA

## Configurar envío con Amazon SES

1. Verifica en Amazon SES que el dominio `nubbik.com` esté aprobado en la región `us-east-2`.
2. Crea credenciales SMTP de SES para esa región.
3. En `backend/.env` usa:
   `EMAIL_DELIVERY=SES`, `EMAIL_HOST=email-smtp.us-east-2.amazonaws.com`, `EMAIL_PORT=587`, `EMAIL_AUTH_METHOD=PASSWORD`.
4. Configura `EMAIL_USER` y `EMAIL_PASS` con las credenciales SMTP de SES.
5. Mantén `AWS_SES_FROM_LOCAL_PART=no-reply` y `AWS_SES_DOMAIN=nubbik.com`. El sistema fuerza el remitente como `no-reply@nubbik.com`.
6. Reinicia el backend y prueba desde Condominio > período > Enviar correos.
