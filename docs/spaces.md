# Espacios (aislamiento por usuario)

> 🇬🇧 English summary at the end.

Con **Cloudflare Access** activado, cada persona que entra tiene **su propio espacio**: sus pantallas, escenas, fotos, efectos propios y enlaces de TV. Nadie ve lo de otro espacio salvo que lo inviten. En modo LAN (sin Access) no hay espacios: todo funciona como siempre, con un único espacio compartido.

## Quién decide qué

| Lo configuras tú | Lo hace la app |
|---|---|
| Quién puede **entrar**: la política de Cloudflare Access (lista de emails) | En qué **espacio** trabaja cada uno, y qué ve |
| `LP_LEGACY_OWNER`, `LP_LEGACY_MEMBERS`, `LP_ADMIN_EMAILS` en `.env` | Comprobar la membresía en cada petición, foto, WebSocket y pantalla |

Invitar a alguien en la app **no** le da acceso: su email también tiene que estar en la política de Access.

## Roles

- **Dueño**: usa todo, invita y quita miembros, revoca los enlaces de TV del espacio y le cambia el nombre.
- **Miembro**: usa todo (pantallas, fotos, escenas, efectos, crear enlaces de TV), pero no administra miembros ni revoca enlaces.
- **Administrador** (`LP_ADMIN_EMAILS`): ve la lista de espacios con su dueño, miembros, pantallas y uso de disco, y puede borrar un espacio. **No ve su contenido** salvo que sea miembro.

## Cómo funciona

- **Primer ingreso**: quien no es dueño de ningún espacio recibe uno propio vacío.
- **Al entrar** aparece primero un espacio con contenido (el propio, o uno al que te invitaron). El selector arriba a la derecha cambia de espacio.
- **Pantallas**: el enlace para TV queda atado al espacio donde se creó. Una TV emparejada por ti solo recibe lo de tu espacio.
- **Fotos**: las de un espacio nuevo viven en `/s/<espacio>/media/…` y solo las cargan sus miembros y sus pantallas. Las de antes siguen en `/media/…` y pertenecen al espacio `main`.
- **Quitar un miembro** lo desconecta al instante.

## Actualizar una instancia que ya tiene datos

1. **Haz una copia del volumen de datos** antes de actualizar:
   ```bash
   docker run --rm -v life-projector_lp-data:/data -v "$PWD":/backup alpine tar czf /backup/lp-data-backup.tgz -C /data .
   ```
2. En el `.env`, **antes** de levantar la versión nueva:
   ```bash
   LP_LEGACY_OWNER=tu@email.com
   LP_LEGACY_MEMBERS=otra@persona.com     # opcional: quienes comparten tus datos desde el principio
   LP_ADMIN_EMAILS=tu@email.com           # opcional
   ```
3. `git pull` y `docker compose up -d --build`.

Lo que ya existía (pantallas calibradas, escenas, fotos, efectos y enlaces de TV ya emparejados) pasa a ser el espacio **`main`**, del dueño indicado. **No se mueve ningún archivo.** Si `LP_LEGACY_OWNER` falta, esos datos quedan inaccesibles (no se borran) y el log del servidor lo avisa hasta que lo configures.

---

## 🇬🇧 English summary

With Cloudflare Access on, everyone who gets in has their **own space**: displays, scenes, photos, custom effects and TV links. Owners invite members (who use everything but don't manage members or revoke links). Admins (`LP_ADMIN_EMAILS`) see spaces' metadata and can delete them, never their content. Display links are bound to their space; photos of new spaces live under `/s/<space>/media/…`. In LAN mode there are no spaces.

**Upgrading an instance with data:** back up the data volume, set `LP_LEGACY_OWNER` (and optionally `LP_LEGACY_MEMBERS`, `LP_ADMIN_EMAILS`) **before** starting the new version. Existing data becomes the space `main` without moving any file; without `LP_LEGACY_OWNER` it stays locked (not deleted) and the server logs a warning. Inviting someone in the app does not let them past Cloudflare Access: add their email to the Access policy too.
