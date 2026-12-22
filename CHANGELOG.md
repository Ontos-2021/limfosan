# Changelog

Todos los cambios relevantes de este proyecto se documentan en este archivo.

El formato se basa en [Keep a Changelog](https://keepachangelog.com/es/1.0.0/).

## [Sin publicar]

### Añadido

- Truquito (`app/`): reglamento v1 y scaffold del monorepo (E0+E1, 6fee501).
- Motor de truco v1 jugable contra la CPU, con baraja dual (E3, edcc9ab).
- Identidad (invitados, cuentas, admin con MFA) y multijugador online con motor autoritativo (E2+E4, 5e2bccf).
- Microcopy de producción y healthcheck para Coolify (14075e4, 29a3dd8).
- Baraja «Moderna» ilustrada, por defecto; la clásica (PNG sin licencia verificada) queda solo en desarrollo.

### Cambiado

- El nombre visible pasa de Truquito a **Truquemos**; los identificadores internos no cambian.

## [1.1.0] - 2026-08-02

### Corregido

- **TallerAyDS**: arreglada la creación de un juego. La ruta `GET /newgame` nunca instanciaba el juego (código comentado) y además crasheaba al desreferenciar un usuario `null`, tirando abajo el servidor con `TypeError: Cannot read properties of null`.
- **TallerAyDS**: corregido el ensombrecimiento (shadowing) en `models/player.js` y `models/game.js`. La asignación `var Player = mongoose.model(...)` pisaba el constructor de dominio `function Player(name)`, de modo que `require('./models/player').player` devolvía el modelo de Mongoose en lugar del objeto del motor de juego. Se renombraron los modelos de Mongoose a `PlayerModel`/`GameModel`.
- **TallerAyDS**: reparados los tests de `test/game.js` que dependían del comportamiento anterior (persistencia con `.save()` y estado `currentHand` incorrecto). La suite completa pasa: `13 passing`.

## [1.0.0] - 2026-08-02

### Añadido

- Versión inicial del proyecto **Truco** (TallerAyDS) y del repositorio **Limfosan**.
