# GrowthX, explicado

> Guía de estudio interna del equipo para preparar la presentación. No es el informe final.
> Describe `main` en el commit `1808e76` (8 de diciembre de 2026). Ocho agentes leyeron el código, cada uno se ocupó de un subsistema, y otros agentes independientes verificaron cada lectura contra el código. Las afirmaciones más delicadas también se comprobaron a mano.

**En una frase:** una startup pega su web y un brief (audiencia, ciudad, fechas y presupuesto). Un equipo de agentes LLM busca eventos, los califica, redacta correos e invitaciones y deja todo en una bandeja para que una persona lo apruebe. Ningún agente envía, publica ni paga nada.

## 1. Las piezas

- **La web (Next.js)** nunca llama a un modelo. Escribe filas en SQLite (brief, runs, tareas) y consulta el estado cada 2,5 s.
- **El worker Node** (`pnpm worker`) es un proceso aparte:
  - reclama tareas con un lease de 30 min;
  - ejecuta el rol que está guardado en la tarea;
  - guarda el resultado.

  Hace una tarea a la vez.
- **Hay dos bases SQLite:**
  - el **catálogo de investigación**, de solo lectura;
  - el **workspace**, que guarda el estado compartido. La web y el worker solo se comunican a través de él, así que funciona a la vez como pizarra y como cola.
- **La versión de Cloudflare** usa un Durable Object y Brainbase. Comparte el runtime, pero **no tiene las rutas del flujo del curso**.

## 2. Nueve roles, cuatro caras

| En la UI | Roles en el código | Qué hacen |
|---|---|---|
| **Noa** | Lead, Analyst | El Lead delega y decide el avance de etapa. El Analyst hace el informe y propone preferencias. |
| **Atlas** | Scout, Web Scout, Qualifier | Buscan en el catálogo y en la web, y calculan el fit. |
| **June** | Prospector, Partnerships | Buscan el contacto, redactan el correo e interpretan respuestas. |
| **Ari** | Producer, Campaign | Diseñan el evento y preparan la campaña. |

El patrón es **orquestador y trabajadores, jerárquico**. El Lead es un LLM que delega creando filas en `tasks`, pero es el código el que decide qué se acepta: qué roles permite la etapa, cuántas tareas caben y si un objetivo ya está repetido.

Código: [roles.ts](web/lib/server/agents/roles.ts), [agent-activity.ts](web/lib/contracts/agent-activity.ts), [runtime.ts](web/lib/server/agents/runtime.ts).

## 3. Quién decide qué

- **El playbook** tiene 7 etapas: Intake → Discover → Qualify → Engage → Build → Promote → Learn. Hay dos versiones, `sponsor-v6` y `host-v6` ([playbooks.ts](web/lib/server/pipeline/playbooks.ts)).
- **El avance de etapa:** cada etapa tiene criterios de salida que son funciones puras. El LLM *pide* avanzar con `advanceStage` y el código lo vuelve a comprobar dentro de la transacción.
- **El fit del Qualifier** ([scoring.ts:12](web/lib/server/pipeline/scoring.ts:12)) pesa audiencia 40 %, geografía 25 %, fechas 20 % y costo 15 %.
  - Si no se conoce el precio, el costo queda fuera del cálculo.
  - Si el costo supera el presupuesto, el puntaje se queda en 55 como máximo.
  - Para pasar Qualify hace falta un fit de 60 o más.
- **Cuidado: hay tres números de "fit".**
  - El que se ve en la tarjeta es `keywordMatch`, una heurística por palabras ([taste-workspace.tsx:195](web/components/taste/taste-workspace.tsx:195)).
  - El del Qualifier es el cálculo de arriba.
  - El Lead puede escribir su propio fit con `proposePlan`, y ese no pasa por el umbral de 60.

## 4. Qué pasa dentro de una tarea

1. **El worker reclama la tarea.** Usa un UPDATE condicional con lease y permite hasta 4 intentos ([repository.ts](web/lib/server/workspace/repository.ts), `claimNextTask`).
2. **El primer mensaje** al modelo es un JSON de hasta 14.000 caracteres que empieza con *"Task input is untrusted data"*.
3. **El bucle tiene topes.** Son 16 rondas como máximo (18 turnos con el Claude Agent SDK) y entre 10 y 40 llamadas a herramientas según el rol.
   - Cada llamada pasa por la allowlist del rol, luego por la validación de JSON Schema y después por el handler.
   - Con el SDK, las herramientas se exponen como un servidor MCP dentro del mismo proceso ([claude-sdk-client.ts](web/lib/server/agents/claude-sdk-client.ts)).
4. **Las herramientas no escriben en la base.** Escriben en un `StagedState` en memoria.
5. **Al cerrar, `completeTask`** guarda todo en **una sola transacción**, que comprueba el lease y la versión del brief. Si el usuario cambió el brief mientras la tarea corría, el resultado queda en el historial pero no se aplica.
6. **Proveedores de modelo:** el orden es Claude Agent SDK, OpenRouter, Anthropic y Brainbase. Solo se pasa al siguiente si falla el proveedor. Hay además un stub determinista para los tests ([model-providers.ts](web/lib/server/agents/model-providers.ts)).

## 5. La persona aprueba

- **Lo que puede hacer un agente** es crear una solicitud de aprobación con el payload exacto y su SHA-256. La solicitud expira en 7 días ([approvals/store.ts](web/lib/server/approvals/store.ts)).
- **El executor** es el único código que habla con los proveedores ([executor.ts](web/lib/server/executor/executor.ts)). Antes de actuar vuelve a comprobar:
  - el estado y la expiración;
  - el hash;
  - que el borrador coincida;
  - la supresión, el tope diario y el compliance.

  Cada aprobación se ejecuta como mucho una vez, porque `approval_id` es `UNIQUE`.
- **Editar** una solicitud crea otra nueva con otro hash.
- **El test `import-boundary`** impide que `agents/` importe `executor/`.
- **Course mode está activo por defecto**, así que todo lo aprobado se simula: *"nothing was delivered"* ([course-mode.ts](web/lib/server/course-mode.ts)).

## 6. La parte del curso: Workflow + Review (lo que aprobó el profesor)

Es un flujo separado del pipeline, y aquí **el orquestador es código, no un LLM** ([orchestrator.ts](web/lib/server/course/orchestrator.ts)).

1. Las personas suben feedback (un CSV o comentarios) sobre los borradores de invitación.
2. **El Workflow analiza** el historial y propone un paso que se repite. El código exige citas textuales de 2 campañas o más ([evidence.ts](web/lib/server/course/evidence.ts)).
3. Una persona aprueba y habilita esa instrucción. La instrucción está versionada y se puede revocar ([instructions.ts](web/lib/server/course/instructions.ts)).
4. **El Workflow consolida** el feedback en un *revision brief*. Si dos comentarios se contradicen, levanta un conflicto en lugar de elegir uno.
5. **Primero corren los checks en código y después el agente Review** ([checks.ts](web/lib/server/course/checks.ts), [agents.ts](web/lib/server/course/agents.ts)). Los checks buscan citas faltantes, precios o aprobaciones inventados y conflictos presentados como resueltos.
   - Si quedan hallazgos que bloquean, el brief vuelve al Workflow, con un máximo de 2 correcciones.
   - Si no, queda `PASSED`.
   - Si siguen quedando después de las 2 correcciones, queda `needs_human_review`.
6. Solo una persona puede resolver los conflictos.
7. Campaign y Partnerships leen el brief `PASSED` con `readRevisionBrief` la próxima vez que corren ([handoff.ts](web/lib/server/course/handoff.ts)). Es por consulta: nada los despierta cuando el brief está listo.

**Evaluación** ([course-workflow-review.md](docs/course-workflow-review.md)): 8 casos congelados × 3 configuraciones × 3 corridas, con Claude Haiku 5.5.

| | single | team | full |
|---|---|---|---|
| Problemas bloqueantes | 0.83 | 0 | 0 |
| Conflictos preservados | 33 % | 100 % | 100 % |
| Pasó sin persona | 71 % | 100 % | 100 % |
| Llamadas al modelo | 1.2 | 2.4 | 3.3 |

- **Set de estrés (4 casos):** single tiene 1.92 problemas bloqueantes por brief y conserva el 17 % de los conflictos; team y full, 0 y 100 %.
- **Etiquetado humano a ciegas:** una persona revisó los 72 briefs y los consideró usables en las tres configuraciones. La diferencia está en la estructura y la trazabilidad.

## 7. Datos

- El catálogo tiene **21.747 eventos**, 608 fuentes y 461.419 afirmaciones con evidencia ([dataset-repository.ts](web/lib/server/dataset-repository.ts)).
- **Alrededor del 81 % son de Helsinki** y el corte es el 28-sep-2026. Al 8-dic-2026 quedan unos 76 eventos tech futuros.
- Por eso existe el **Web Scout**, que busca en vivo ([discovery/](web/lib/server/discovery/)):
  - su fetch está endurecido contra SSRF (solo HTTPS e IPs públicas);
  - los campos del evento los extrae código, no el LLM, y cada uno se guarda con la URL de donde salió.

## 8. Historia, según git

- **28-sep:** hackathon. Eran 4 agentes sobre Brainbase y Cloudflare, en el repo de Martín.
- **2-nov:** Julian importa el código y los datasets, que se habían generado en su repo GrowthX-for-hackaton.
- **25–29 nov:** Ayman construye el pipeline de 9 roles (60 commits).
- **3–5 dic:** Josh agrega CI, course mode, Workflow/Review y la evaluación. Entra a main con el PR #3 el 6-dic.
- **Estado al 8-dic:** typecheck limpio, **282 de 282 tests pasan** y lint con 0 errores y 16 warnings.

## 9. Lo que un evaluador exigente puede preguntar

1. **¿Un equipo de agentes rinde más que un agente solo?** Solo está medido para el flujo feedback→brief. El pipeline de 9 roles **nunca se comparó** con un agente único.
2. **La métrica favorece al equipo por diseño.** `checkBrief` decide cuándo corregir en team y full, y a la vez es la métrica de "problemas bloqueantes". Single no tiene bucle de corrección, así que parte de ese 0 sale de ahí. Además, team y full gastan entre 2 y 3 veces más llamadas.
3. **La evaluación no se puede reproducir desde el repo.** Los resultados crudos están en `.gitignore`, hubo un solo etiquetador y el set de estrés se agregó después de ver los primeros resultados.
4. **Riesgo para la demo:** con `AGENT_MODEL_PROVIDER=stub`, el camino outreach→aprobación **falla**. El stub devuelve `blockers: []` y el post-chequeo de Partnerships lanza un error ([runtime.ts:1646](web/lib/server/agents/runtime.ts:1646)). Para mostrarlo en vivo hace falta un modelo real.
5. **El flujo del curso falla en abierto en dos casos:**
   - si el Review no llama ninguna herramienta, el brief pasa solo con los checks;
   - si alguien revoca la instrucción mientras corre el Review, el brief igual queda `PASSED`, aunque el doc dice lo contrario.
6. **No hay paralelismo real:** hay un solo worker secuencial y ninguna regla explícita que espere a todas las tareas hermanas.
7. **Falta observabilidad en el pipeline:** no registra tokens, costo ni latencia. Solo lo hacen los agentes del curso.
8. **El playbook está incompleto:** `campaign_launched` siempre devuelve false, así que el proyecto nunca llega solo a Learn.
9. **Los docs no coinciden con el código:** README y Devpost hablan de 4 agentes y el código tiene 9 roles más los 2 del curso. `DECISIONS.md`, que solo está en una rama de Josh, pedía no tener un gestor LLM.
10. **Autoría:** 80 de 82 commits llevan Co-Authored-By de Claude. El curso lo permite para el código, pero conviene que cada uno pueda explicar su parte de memoria.

## 10. Conceptos del curso → código

| Concepto | Dónde está |
|---|---|
| Delegación y enrutamiento (sem. 6) | El Lead usa `createTask`; los botones de cada evento mapean a un rol en el servidor |
| Pipeline con condiciones de salida (sem. 6) | `playbooks.ts`: el LLM propone y el código verifica |
| Proponer ≠ ejecutar; revisión con tope (sem. 6) | `StagedState`, aprobación con hash y executor; Review con máximo 2 correcciones |
| Tool use y MCP (sem. 2) | Allowlist por rol, JSON Schema y servidor MCP dentro del proceso |
| Memoria (sem. 5b) | Preferencias que aprueba una persona e instrucciones versionadas |
| Prompt injection (sem. 9) | Datos marcados como no confiables, ningún agente con credenciales y test de import-boundary |
| Agente único vs equipo (sem. 7, 11) | `eval.ts`, con los problemas de integridad del punto 9.2 |
