# Operación y verificación de mesas por equipos

Las mesas privadas admiten duelo, parejas y tríos. Crear sin indicar modalidad abre un duelo. En parejas o tríos, quien recibe el enlace o código elige su equipo antes de tomar asiento. Un código se puede reenviar. Compartilo con quienes quieras invitar.

## Alta y retirada en runtime

1. Usar el mismo servidor para duelo y equipos, con una instancia. La migración [0001_team_tables.sql](../packages/server/drizzle/0001_team_tables.sql) agrega capacidad con valor inicial 2, revisión, reservas y configuración de espera para revancha. El servidor la aplica al arrancar. Antes de publicar, verificar la copia de seguridad y el ensayo de migración con datos sintéticos.
2. Con una sesión de administrador que tenga MFA verificada y el token CSRF vigente, consultar `GET /api/admin/flags`. `team_tables` viene apagado. `new_tables` controla las altas generales.
3. Enviar `POST /api/admin/flags/team_tables` con `{"enabled":true}` para habilitar parejas y tríos. La siguiente consulta autenticada de `GET /api/mesas/opciones` ofrece las tres modalidades. Probar que una mesa nueva llega a la primera mano con todos presentes.
4. Enviar `POST /api/admin/flags/team_tables` con `{"enabled":false}` para detener altas de equipos, incluidas sus revanchas. Las mesas ya creadas admiten sus ingresos, reconexiones y jugadas. Con `new_tables` apagado, solamente los titulares pueden volver a sentarse. Los votos de una revancha pendiente se conservan.
5. Para reactivar, volver a habilitar `team_tables`. Una revancha pendiente se reevalúa al volver un titular o al volver a votar. Mantener un servidor capaz de leer `eq1` mientras existan mesas de equipos accesibles.

El socket negocia `v: 2` antes de reservar en equipos. La cookie identifica al usuario y el servidor resuelve su asiento en cada operación. La transición y el reloj quedan en la misma transacción que el evento. `seq` identifica la decisión de juego y `revision` ordena también los cambios de presencia y de espera. En equipos se persiste el reparto concreto y se mezcla otra vez al cerrar cada mano. Los relojes de `eq1` se recuperan al consultar, entrar o actuar en la mesa. Si hay un vencimiento pendiente se reconcilia en esa misma operación.

El duelo conserva su formato `v: 1`, incluida su revancha inmediata. Un duelo nuevo espera las dos conexiones antes del primer reparto. Las filas históricas de duelo se cargan con su formato original. El plazo absoluto persistido y la espera reservada de revancha pertenecen a `eq1`.

## Pruebas locales

Desde `app/`, con Node 24, dependencias del lock y PostgreSQL 16 recién creado para la corrida. Usar una instancia propia ligada a loopback. Las URLs se leen del entorno explícito de pruebas. Elegir un puerto libre y usar credenciales sintéticas de esa instancia. Por ejemplo, para una instancia descartable iniciada en el puerto 55433:

```sh
export TEST_DATABASE_URL=postgres://truco:truco-qa@127.0.0.1:55433/truco_test
export DATABASE_URL="$TEST_DATABASE_URL"
export LOAD_DATABASE_URL=postgres://truco:truco-qa@127.0.0.1:55433/postgres
npm run format:check
npm run lint
npm run build -w @limfosan/juego-truco
npm run build -w @limfosan/shared
npm run typecheck
npm test
npm run build
npm exec -- playwright install --with-deps chromium webkit
npm run test -w @limfosan/web -- --workers=2
docker build -t limfosan-app:ci --build-arg COMMIT_SHA="$(git rev-parse HEAD)" .
npm run load:teams
```

Vitest prepara y trunca `truco_test`. El ensayo de migración crea una base única con el primer SQL del repositorio y carga partidas sintéticas antes de aplicar la migración nueva. Playwright prepara `truco_e2e` en la misma instancia descartable, con backend en 3210 y web en 5178 y 5179. El fixture de navegador habilita equipos en esa base.

La carga arranca sus propios backends en puertos loopback efímeros y crea una base nueva por corrida. Completa partidas a 30 en una mesa y en diez mesas concurrentes por cada tamaño. Incluye reconexión, votos y comparación de vistas públicas. Imprime mediana y p95 de confirmación, convergencia y tamaño de vistas, más variación de RSS y heap y número de consultas Drizzle. Espera cuando se agotan los cupos por minuto. Las cifras describen la instancia local.

Para aislar verificaciones de equipos:

```sh
npm run test -w @limfosan/juego-truco -- test/teams.test.ts
npm run test -w @limfosan/shared -- test/contracts.test.ts
npm run test -w @limfosan/server -- test/tables.test.ts test/timeouts.test.ts test/admin.test.ts test/team-migration.test.ts
npm run test -w @limfosan/web -- test/online.spec.ts --project=desktop-chromium --workers=1
npm run test -w @limfosan/web -- test/online.spec.ts --project=mobile-webkit --workers=1
```

## Capturas de interfaz

Playwright guarda `espera-<ancho>x<alto>.png`, `comienzo-…`, `baza-…`, `respuesta-…`, `reconexion-…` y `fin-…` en `packages/web/test-results/`. `baza-intermedia-768x1024.png` corresponde al tamaño intermedio. Estos archivos se generan al ejecutar las pruebas. WebKit móvil está emulado.
