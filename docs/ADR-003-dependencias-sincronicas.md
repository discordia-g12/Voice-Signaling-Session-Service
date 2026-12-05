# ADR-003: Dependencias sincrónicas con timeout y reintentos

- **Estado:** Aceptado
- **Fecha:** 04/10/2026 (actualizado el 27/10/2026)

## Contexto
La consigna pide que la comunicación entre servicios sea asíncrona por defecto, que toda llamada sincrónica se
justifique en un ADR, que se contemplen fallos transitorios (recomienda Retry con backoff y Circuit Breaker) y
que `/readyz` verifique las dependencias críticas. Voice depende en forma sincrónica de:

- **Server-Roles-Core:** decide si un usuario puede conectarse a un canal (join) o verlo (presencia).
- **LiveKit** ([ADR 0007](https://github.com/discordia-g12/org-docs/blob/main/docs/architecture/decisions/0007-webrtc-voice-channel-topology.md)):
  transporta el audio; sin él no hay voz.

La llamada a Server-Roles no tenía timeout, sus errores salían como `500` y `/readyz` solo miraba Redis.

## Decisión
- **La consulta de permisos se mantiene sincrónica:** sin la respuesta no se puede ni firmar el token ni
  rechazar el join, y la consigna exige validar el acceso antes de admitir la conexión.
- **Timeout de 2 s por intento y hasta 3 intentos** con backoff exponencial. Se reintentan timeout, red y `5xx`;
  `403` y `404` son respuestas válidas.
- Agotados los intentos, el join responde `503` y la presencia trata al canal como sin acceso (falla cerrada).
- **`/readyz` verifica Redis y LiveKit, no Server-Roles:** sin él el servicio sigue siendo útil (salir,
  webhooks, presencia ya suscripta) y sacarlo de rotación propagaría la caída en cascada.

## Alternativas descartadas
- **Réplica local de permisos por eventos:** elimina la llamada, pero duplica la lógica de roles, overrides y
  bans, y exige eventos que no existían.
- **Validar el permiso en el Gateway:** Kong solo valida el token; sumar lógica de dominio rompe la separación
  de responsabilidades ([ADR 0005](https://github.com/discordia-g12/org-docs/blob/main/docs/architecture/decisions/0005-api-gateway-selection.md)).
- **Circuit Breaker:** con timeouts cortos y reintentos acotados el peor caso ya está limitado. Reconsiderar si
  aparecen más dependencias o los reintentos sobrecargan a Server-Roles durante una caída.
- **Incluir Server-Roles en `/readyz`:** falla en cascada.

## Consecuencias
- El join no puede quedar colgado y distingue "sin permiso" (`403`) de "no se puede verificar" (`503`).
- Con Server-Roles caído, cada join tarda hasta ~6,6 s en fallar.
- El deploy usa `/readyz` para saber si la instancia quedó sana.
- La dependencia con Chat que sumaron las llamadas privadas sigue el mismo criterio
  ([ADR-004](ADR-004-llamadas-privadas.md)).
