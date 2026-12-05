# ADR-004: Llamadas privadas 1 a 1 con estado en Voice y reglas en Chat

- **Estado:** Aceptado
- **Fecha:** 14/11/2026 (actualizado el 16/11/2026)

## Contexto
La historia [#41](https://github.com/discordia-g12/Voice-Signaling-Session-Service/issues/41) (#50 del backlog)
pide llamar desde una conversación directa: suena del otro lado, se acepta o rechaza, cualquiera corta y quien
llama se entera de cómo terminó. Condicionan el diseño:

- El join de Voice solo sirve para canales de servidor (permisos de Server-Roles).
- Las conversaciones, el bloqueo, la suspensión y la regla de "¿puede escribirle?" viven en Chat-Engine, que
  además ya tiene un inbox por usuario que el cliente escucha siempre.
- Voice y Chat corren en el mismo nodo, y Voice tiene una sola instancia.
- `X-User-Id` puede ser un alias (login federado): el id canónico lo conoce Chat.

La decisión entre servicios está en el
[ADR 0015 de la organización](https://github.com/discordia-g12/org-docs/blob/main/docs/architecture/decisions/0015-llamadas-privadas.md).

## Decisión
- **Una sala de LiveKit de 2 personas por llamada** (`call-<uuid>`). El token deja publicar micrófono, cámara y
  pantalla: no hay roles que lo limiten.
- **Voice es dueño del estado**, en su Redis y separado de las claves de canales. La reserva de "ocupado" y cada
  transición son atómicas (scripts Lua), para que dos eventos simultáneos no ganen los dos.
- **El timbre (30 s) es un timer en el proceso**, con TTLs en Redis como red de seguridad.
- **La autorización se delega a Chat**, al iniciar y al aceptar (el bloqueo pudo aparecer mientras sonaba).
- **El aviso sale por el inbox de Chat.** Si falla al iniciar, la llamada no se crea; si falla al terminar, se
  loguea y no frena el corte.
- **Dependencia sincrónica con Chat** con el criterio del [ADR-003](ADR-003-dependencias-sincronicas.md). Publicar
  en el inbox no se reintenta, para no duplicar el evento. Chat no entra en `/readyz`.

## Alternativas descartadas
- **WebRTC P2P, sin SFU:** exige señalización propia y TURN; LiveKit ya está desplegado y el cliente ya lo usa.
- **WebSocket propio de Voice para avisar:** el cliente ya tiene abierto el inbox de Chat; otro socket duplica
  reconexión, autenticación y multi-dispositivo.
- **Eventos por RabbitMQ:** al iniciar no se sabría si el aviso salió, y sin aviso no hay llamada. Además suma
  una dependencia del nodo infra para algo que pasa entero en realtime.
- **Escribir directo en el Redis de Chat:** acopla Voice al formato interno de otro servicio.
- **Consultar bloqueos a Auth o tener una lista propia:** duplica una regla que ya está en Chat.
- **Timer distribuido:** con una instancia no hace falta, y las expiraciones por notificación de Redis no son
  confiables.

## Consecuencias
- Iniciar o aceptar depende de Chat (`503` si no responde). Cortar funciona igual.
- Con varias instancias habría que mover el timer. Si la instancia muere mientras suena, nadie publica `missed`:
  el TTL de 45 s libera el "ocupado".
- Si el proceso cae con una llamada activa, el "ocupado" dura hasta que LiveKit cierre la sala o venza el TTL de
  12 h.
- **Deuda:** bloquear durante una llamada activa no la corta.
