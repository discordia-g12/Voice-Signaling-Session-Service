# Voice-Signaling-Session-Service

Señalización de voz de Discordia: canales de voz de los servidores y llamadas privadas 1 a 1. El audio y el video
no pasan por este servicio, los transporta **LiveKit** (un SFU de WebRTC): acá se decide quién entra, se firma su
token, se mantiene quién está en cada llamada y se saca a quien ya no debe estar.
Cómo encaja con el resto: [arquitectura del sistema](https://github.com/discordia-g12/discordia-orchestrator/blob/develop/docs/ARQUITECTURA.md).

## Stack

- **Lenguaje:** TypeScript sobre Node.js.
- **Framework:** Fastify 4, con `@fastify/websocket`.
- **Estado:** Redis (sesiones, presencia y llamadas).
- **Media:** LiveKit.
- **Mensajería:** RabbitMQ (solo consume).

## Requisitos

- Docker, para Redis y LiveKit.
- Node.js y npm, para correrlo fuera de Docker. La imagen y el CI usan Node 26.
- Según lo que se quiera probar:

| Servicio | Para qué | Sin él |
|---|---|---|
| [Server-Roles-Core](https://github.com/discordia-g12/Server-Roles-Core-Service) en `localhost:8080` | Entrar a un canal y ver presencia | El join responde `503` |
| [Chat-Engine](https://github.com/discordia-g12/Chat-Engine-Service) en `localhost:3000` | Llamadas privadas | Iniciar o aceptar responde `503` |
| RabbitMQ (`RABBITMQ_URL`) | Eventos de moderación | No se saca de la llamada a baneados ni suspendidos |

## Correr en local

### En contenedores

```bash
docker compose up -d --build
curl localhost:8082/readyz        # {"status":"ready"}: llega a Redis y a LiveKit
```

Levanta el servicio (8082), Redis (6379) y LiveKit en modo `--dev` (7880, 7881/tcp, 7882/udp; claves `devkey` /
`secret`). Busca Server-Roles y Chat en el host; se cambia con `CORE_SERVICE_URL` y `CHAT_SERVICE_URL`. Este
compose no configura RabbitMQ. Para bajarlo: `docker compose down`.

### Desde el host, con recarga

El servicio tiene que escuchar en el **8082**, que es adonde LiveKit manda los webhooks. No lee archivos `.env`:
las variables van exportadas.

```bash
npm install
docker compose up -d redis_voice livekit
export PORT=8082 CORE_SERVICE_URL=http://localhost:8080 CHAT_SERVICE_URL=http://localhost:3000 \
  LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret \
  LIVEKIT_URL=ws://localhost:7880 LIVEKIT_PUBLIC_URL=ws://localhost:7880
npm run dev
```

### Probarlo

Sin Kong adelante, la identidad va en el header `x-user-id`. Hace falta el id de un canal de voz creado en
Server-Roles:

```bash
CANAL=<id del canal de voz>
curl -X POST localhost:8082/api/v1/voice/rooms/$CANAL/join -H "x-user-id: auth0|local-test"
# {"token":"...","url":"ws://localhost:7880","permissions":{"canSpeak":true,"canVideo":true,"canScreenShare":true}}
curl -X POST localhost:8082/api/v1/voice/rooms/leave -H "x-user-id: auth0|local-test"
```

Para hablar de verdad hace falta un cliente de LiveKit con ese token, como los de
[Discordia-WebApp](https://github.com/discordia-g12/Discordia-WebApp).

Para levantar todo el sistema, usar el compose de
[discordia-orchestrator](https://github.com/discordia-g12/discordia-orchestrator). Si se corre junto al compose
propio de Chat-Engine, los dos publican Redis en el 6379: cambiar uno.

## Configuración

| Variable | Default | Descripción |
|---|---|---|
| `PORT` | `8080` | Puerto HTTP y WebSocket |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | obligatorias | Firman los tokens y validan los webhooks. Las mismas que usa LiveKit |
| `LIVEKIT_URL` | obligatoria | URL interna de LiveKit (su API y `/readyz`) |
| `LIVEKIT_PUBLIC_URL` | obligatoria | URL de LiveKit que se le entrega al cliente |
| `REDIS_HOST` / `REDIS_PORT` | `127.0.0.1` / `6379` | Redis |
| `CORE_SERVICE_URL` | `http://server-roles-service:8080` | Server-Roles-Core |
| `CHAT_SERVICE_URL` | `http://chat-engine-service:3000` | Chat-Engine |
| `INTERNAL_API_TOKEN` | vacío | Secreto compartido con Chat, va en `X-Internal-Token` al publicar en su inbox |
| `RABBITMQ_URL` | vacío | Broker. Sin él no se consumen eventos |
| `RABBITMQ_EXCHANGE` | `server.events` | Exchange de Server-Roles |
| `RABBITMQ_USER_EXCHANGE` | `user.events` | Exchange de Auth-User |
| `RABBITMQ_QUEUE` | `voice_signaling_events` | Cola propia |

## Tests

```bash
docker compose up -d redis_voice   # los tests usan un Redis real
npm test                           # node:test; LiveKit, RabbitMQ, Server-Roles y Chat se simulan
npm run test:coverage              # con cobertura (mínimo 85 %)
npm run lint                       # ESLint con reglas de seguridad
npm run typecheck                  # tsc --noEmit
```

## API

OpenAPI: pendiente. En producción las rutas `/api/v1/voice` y `/ws/voice` pasan por Kong
([Gateway](https://github.com/discordia-g12/Gateway)), que valida el token y agrega `x-user-id`.

### HTTP

| Método y ruta | Descripción | Errores |
|---|---|---|
| `POST /api/v1/voice/rooms/:channelId/join` | Entra a un canal de voz: `200 {token, url, permissions}`. El token dura 10 min y limita micrófono, cámara y pantalla según los roles | `400`, `403`, `404`, `503` |
| `POST /api/v1/voice/rooms/leave` | Sale del canal actual | `400` |
| `POST /api/v1/voice/calls` | Inicia una llamada privada, body `{conversationId}`: `201 {call, token, url, permissions}`. Suena 30 s | `400`, `403`, `404`, `409 CALL_BUSY`, `503` |
| `POST /api/v1/voice/calls/:callId/accept` | Solo quien recibe: `200 {call, token, url, permissions}` | `403`, `404`, `409 CALL_NOT_RINGING`, `503` |
| `POST /api/v1/voice/calls/:callId/decline` | Solo quien recibe: `204` | `403`, `404`, `409`, `503` |
| `POST /api/v1/voice/calls/:callId/end` | Cualquiera de los dos: `204`, idempotente | `404`, `503` |
| `GET /api/v1/voice/calls/current` | Llamada sonando o activa de quien pide: `{call}` o `{call: null}` | `503` |
| `POST /webhooks/livekit` | Webhooks de LiveKit, firmados. No pasa por Kong | `401` |
| `GET /livez` / `GET /readyz` | Proceso vivo / llega a Redis y LiveKit | `503` |

Los errores de `/calls` usan Problem Details (`application/problem+json`, con `code`).

### WebSocket `/ws/voice` (presencia)

| Dirección | Mensaje |
|---|---|
| cliente → servidor | `{"type":"subscribe","channelIds":[...]}`: hasta 100; reemplaza la suscripción anterior |
| servidor → cliente | `{"type":"presence","channelId","userIds"}`: al suscribirse y en cada cambio, solo de canales que puede ver |
| servidor → cliente | `{"type":"error","error":"Invalid message"}` |

Cierra con `1008` si falta `x-user-id` y con `4010` si la cuenta fue suspendida.

Las llamadas privadas se avisan por el inbox de Chat-Engine con los eventos `CALL_RINGING`, `CALL_ACCEPTED` y
`CALL_ENDED` (`call.endReason`: `declined`, `missed`, `canceled`, `ended`, `unavailable`).

### RabbitMQ

No publica eventos. Consume en la cola `voice_signaling_events`:

| Evento (exchange) | Efecto |
|---|---|
| `member.banned`, `member.kicked`, `member.left` (`server.events`) | Saca al usuario de las llamadas de ese servidor |
| `server.suspended`, `server.deleted` (`server.events`) | Saca a todos de los canales de voz del servidor |
| `role.permissions_updated`, `role.deleted`, `member.role_assigned`, `member.role_removed`, `role.channel_permissions_updated` (`server.events`) | Recalcula con `can-connect` lo que pueden publicar (micrófono, cámara, pantalla) quienes están en una llamada del servidor y se lo actualiza en la sala de LiveKit, que corta al instante lo que ya no está permitido. Si perdió el acceso al canal, lo saca de la llamada |
| `server.unsuspended` (`server.events`) | Quita la marca de suspendido |
| `user.suspended` (`user.events`) | Saca a la cuenta de su llamada, termina su llamada privada y cierra su WebSocket |
| `user.reactivated` (`user.events`) | Le permite volver a entrar |

Las marcas de bloqueo duran 24 h: si alguien entra con un token de LiveKit anterior, el webhook lo vuelve a sacar.

Los permisos de publicación del token de `/join` valen solo al entrar: los cambios durante la llamada llegan por los eventos de arriba, y el cliente se entera con `ParticipantPermissionsChanged` de LiveKit.

## Deploy

[`ci.yml`](.github/workflows/ci.yml), en push y PR a `main` y `develop`: lint, typecheck, `npm audit`
(informativo) y tests. En push publica la imagen en `ghcr.io/discordia-g12/voice-signaling-service:<sha>`, y en
`main` la despliega en el nodo **realtime** con el
[workflow del orquestador](https://github.com/discordia-g12/discordia-orchestrator/blob/main/.github/workflows/deploy.yml),
que vuelve a la versión anterior si no queda sana.

## Documentación

- [ADR-001: Pipeline de CI](docs/ADR-001-pipeline-de-ci.md) — toolchain de tests, lint y SAST.
- [ADR-002: Presencia por WebSocket](docs/ADR-002-presencia-de-voz-por-websocket.md) — quién está en cada canal, en vivo.
- [ADR-003: Dependencias sincrónicas](docs/ADR-003-dependencias-sincronicas.md) — timeouts, reintentos y `/readyz`.
- [ADR-004: Llamadas privadas](docs/ADR-004-llamadas-privadas.md) — sala de LiveKit, estado en Redis y autorización en Chat.
