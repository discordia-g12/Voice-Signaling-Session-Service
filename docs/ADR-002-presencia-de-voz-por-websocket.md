# ADR-002: Presencia de los canales de voz por WebSocket

- **Estado:** Aceptado
- **Fecha:** 04/10/2026 (actualizado el 27/10/2026)

## Contexto
La historia [#4](https://github.com/discordia-g12/Voice-Signaling-Session-Service/issues/4) pide ver quién está
conectado a **cada** canal de voz del servidor antes de unirse, y que la lista se actualice sin recargar. El
cliente solo conocía a los participantes de su propia sala, porque LiveKit informa únicamente esa. El dato ya
estaba en Redis, y los webhooks de LiveKit lo mantienen al día aun si alguien se va sin avisar.

## Decisión
- **WebSocket** en `/ws/voice` (`@fastify/websocket`). El Gateway ya tenía la ruta, con validación del token,
  igual que el WebSocket del chat.
- **Redis es la fuente de verdad** de quién está en cada canal. Cada aviso manda la lista completa del canal, no
  deltas: un mensaje perdido se corrige con el siguiente.
- **Las suscripciones viven en memoria** del proceso.
- **Se suscribe solo a lo que se puede ver** (`VIEW_CHANNELS`, endpoint `access` de Server-Roles): como en
  Discord, se ve quién está aunque no se pueda entrar. Entrar sigue pidiendo `can-connect`. (Hasta el 27/10 la
  presencia usaba `can-connect`.)

## Alternativas descartadas
- **Polling:** con un intervalo de 5 s el cambio tarda demasiado en verse, y bajarlo multiplica los requests.
- **Server-Sent Events:** es viable, pero al cambiar de servidor habría que cerrar y reabrir la conexión. Con
  WebSocket el cliente cambia su suscripción sin reconectar.

## Consecuencias
- Los cambios se ven en decenas de milisegundos (medido en local). Un corte abrupto de red se ve recién cuando
  llega el webhook de LiveKit (hasta ~20 s).
- Una conexión abierta por usuario mientras mira un servidor.
- **Una sola instancia:** con varias, un join atendido por una no avisaría a los sockets de otra; habría que
  repartir los avisos con Redis pub/sub.
- El permiso se chequea al suscribirse: si se lo quitan con la app abierta, sigue viendo la presencia hasta que
  vuelva a suscribirse.
