# Nubbik Propietarios

Aplicación Flutter para propietarios. Funciona en Android, iOS y Web.

## API

Por defecto usa:

```bash
http://localhost:3001/api/v1
```

Para cambiarlo:

```bash
flutter run --dart-define=API_URL=https://tu-dominio.com/api/v1
```

En emulador Android local normalmente usa:

```bash
flutter run --dart-define=API_URL=http://10.0.2.2:3001/api/v1
```

## Compartir comprobantes

Android queda registrado para recibir imágenes y PDF desde el menú nativo de compartir.

iOS declara los tipos de documento para abrir imágenes/PDF con la app. Para aparecer como Share Extension completa en todas las apps, termina de crear el target de extensión en Xcode siguiendo la integración de `receive_sharing_intent` y reutiliza el mismo flujo Dart: los archivos recibidos se precargan en la pantalla de carga de comprobante.
