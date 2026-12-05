# ADR-001: Pipeline de CI con el toolchain de Node

- **Estado:** Aceptado
- **Fecha:** 14/09/2026

> **No es una decisión de diseño** según la guía de documentación (describe el pipeline). Se conserva como
> registro; el pipeline vigente está en [`ci.yml`](../.github/workflows/ci.yml) y resumido en el
> [README](../README.md#deploy).

## Contexto
La consigna exige un CI que corra en cada push y bloquee el merge si fallan los tests, con cobertura mínima del
70 % en los servicios backend, y recomienda análisis estático de seguridad (SAST). También exige CD desde `main`
o por tags. El repo no tenía ningún workflow. El servicio se había migrado antes a TypeScript
([ADR 0002 de la organización](https://github.com/discordia-g12/org-docs/blob/main/docs/architecture/decisions/0002-backend-technology-stack.md)).

## Decisión
- Tests con `node:test` (vía `tsx --test`) y cobertura con `c8`, con umbral del 85 %: mismo criterio que
  Chat-Engine, sin sumar un framework de testing.
- `tsc --noEmit` como paso propio.
- ESLint (flat config) con `typescript-eslint` y `eslint-plugin-security` como SAST.
- `npm audit --audit-level=high` informativo: no bloquea.
- Redis real como service container; LiveKit y los demás servicios se simulan.
- El CD quedó fuera de este ADR: todavía no estaba decidida la plataforma de despliegue.

## Alternativas descartadas
> Pendiente: completar.

## Consecuencias
- Positivas: el mismo toolchain y umbral que el resto de los servicios, con pocas dependencias.
- Negativas: `npm audit` puede reportar vulnerabilidades sin frenar el merge.
- Cambios posteriores: el CI publica la imagen en GHCR y despliega desde `main`. El job de tests corre
  `npm test`, no `npm run test:coverage`: **el umbral del 85 % hoy no se verifica en CI**.
