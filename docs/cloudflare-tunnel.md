# Cloudflare Tunnel + Access: HTTPS y login con Google

> 🇬🇧 English summary at the end.

Con esto publicas tu Life Projector local en `https://lp.tudominio.com` con certificado válido y login con Google, sin abrir puertos en tu router. Con HTTPS válido funcionan el botón **Cast** de Chrome, el micrófono, el wake-lock y la segunda pantalla.

## Cómo funciona

```
 Celular / PC ──(login Google)──┐
                                ├─▶ Cloudflare Access ─▶ Cloudflare Tunnel ─▶ cloudflared ─▶ life-projector:8080
 TV / Chromecast ──(/screen/…)──┘        (Bypass solo en /screen/*)
```

- **Personas** (controlador): Cloudflare Access pide login con Google antes de llegar a la app.
- **Pantallas** (TV, Chromecast, proyector): no pueden iniciar sesión.
  - Google bloquea su login dentro de WebViews como el de la app de Android TV.
  - Chrome dibuja una página casteada en un perfil aislado, sin la sesión de Access.
  
  Por eso entran por `/screen/…`, una ruta que Access deja pasar, y la **app** exige una **llave de pantalla**. La llave la generas desde tu celular ya logueado: sirve solo para *mostrar*, nunca para controlar, y se puede revocar.

### Quién controla qué

| Lo configuras tú en Cloudflare / Google | Lo hace la app (este repositorio) |
|---|---|
| Dominio y DNS en Cloudflare | Servicio `cloudflared` en `docker-compose.yml` (perfil `tunnel`) |
| App OAuth de Google y métodos de login | Validar el token de Access en cada petición (`CF_ACCESS_*`) |
| Aplicaciones de Access y sus políticas (quién entra, duración de la sesión) | Llaves de pantalla, `/screen`, revocación |
| El túnel y sus rutas publicadas | Fotos privadas (`401` sin login o llave, sin caché en el CDN) |
| | Detectar sesión vencida y volver al login; avisar del límite de 100 MB |

## Requisitos

- Un **dominio** cuyo DNS esté en Cloudflare (plan Free).
- **Cloudflare Zero Trust**, plan Free (equipos de menos de 50 usuarios).
- Un proyecto de **Google Cloud** para crear el cliente OAuth. No hace falta Google Workspace.

## Pasos (en este orden)

> ⚠️ Crea las aplicaciones de Access **antes** de publicar la ruta del túnel. Si publicas primero, durante ese rato la app y tus fotos quedan abiertas a internet.
>
> Los nombres del panel de Cloudflare cambian seguido. Si algo no coincide, sigue los enlaces a la documentación oficial.

### 1. Métodos de login

En Zero Trust → **Integrations → Identity providers** (en paneles anteriores: *Settings → Authentication*):

- Agrega **Google**. Necesitas un *Client ID* y un *Client secret* de Google Cloud. Sigue la [guía de Cloudflare para Google](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/).
- Opcional: activa **One-time PIN** (código por email). Sirve si alguna vez quieres abrir el **controlador** en un navegador donde Google no deja iniciar sesión.

### 2. Aplicación de Access para el controlador

Zero Trust → **Access controls → Applications → Add an application → Self-hosted**:

- **Destino**: `lp.tudominio.com`, con la **ruta vacía** (toda la app).
- **Política**: *Allow*, *Include → Emails* (tu email y los de quien quieras).
- **Duración de la sesión**: puede llegar a **1 mes** (por defecto son 24 h). Al vencer, el controlador vuelve solo al login.
- Copia el **AUD tag** de la aplicación. Lo vas a usar en el paso 5.

### 3. Aplicación de Access para las pantallas (Bypass)

Otra aplicación *Self-hosted*:

- **Destino**: `lp.tudominio.com` con ruta **`screen/*`**.
- **Política**: acción **Bypass**, *Include → Everyone*.

En Access, la regla de la ruta más específica gana, así que `/screen/*` queda abierta y todo lo demás sigue protegido. Lo que entra por `/screen` lo controla la app: sin llave de pantalla no hay fotos, ni estado, ni WebSocket.

> ⚠️ Desde que exista esta regla, **`CF_ACCESS_TEAM_DOMAIN` y `CF_ACCESS_AUD` son obligatorias** (paso 5). La app solo responde en `/screen` cuando las dos están configuradas: si faltan, devuelve 404 ahí. Y si pones solo una, el servidor se niega a arrancar.

### 4. El túnel

Zero Trust → **Networking → Tunnels → Create a tunnel → Cloudflared**:

1. Ponle un nombre (por ejemplo, el de tu máquina).
2. En "instalar con Docker", copia el **token**, que es lo que va después de `--token`.
3. **Routes → Add route → Published application**:
   - Hostname: `lp.tudominio.com`
   - Servicio: `http://life-projector:8080`, si usas el `cloudflared` de este compose.
   - Si usas el túnel independiente (`deploy/cloudflared/`) o el modo de red *host*: `http://localhost:8080`.

### 5. Configurar y levantar

```bash
cp .env.example .env
# Edita .env:
#   TUNNEL_TOKEN=…                                  (paso 4)
#   CF_ACCESS_TEAM_DOMAIN=tu-equipo.cloudflareaccess.com
#   CF_ACCESS_AUD=…                                 (paso 2)
#   MAX_UPLOAD_MB=100
#   LP_BIND=127.0.0.1    # opcional: solo se entra por el túnel
docker compose --profile tunnel up -d --build
```

**Puertos del host:** con el túnel **no hace falta publicar ninguno**. `cloudflared` llega a la app por la red interna de Docker (`http://life-projector:8080`). Lo recomendado es no publicar puertos: nada puede saltarse Cloudflare Access y no chocas con otras apps de la máquina. Agrega al `.env`:

```bash
COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel-only.yml
COMPOSE_PROFILES=tunnel
```

Desde ahí basta con `docker compose up -d --build`. Si de todos modos quieres acceso directo por la LAN y el 8080 u 8443 ya están ocupados, cambia el puerto del host con `LP_HTTP_PORT` y `LP_HTTPS_PORT`.

Con `CF_ACCESS_TEAM_DOMAIN` y `CF_ACCESS_AUD` definidos, la app **rechaza** cualquier petición que no traiga un token válido de Access (salvo pantallas con llave). Así, si un día publicas el hostname sin la aplicación de Access, la app falla cerrada en vez de quedar pública. Además rechaza cambios y conexiones que vengan de otro sitio web (cabecera `Origin` ajena), para que nadie aproveche tu sesión desde otra página.

> Consecuencia: abrir el controlador directo por la LAN (`http://192.168…:8080`) deja de funcionar. Todo pasa por `https://lp.tudominio.com`.

### 6. Verificar desde cualquier computadora

```bash
curl -sI https://lp.tudominio.com/ | head -3                     # 302 → …cloudflareaccess.com (pide login)
curl -sI https://lp.tudominio.com/screen/display | head -1       # 200 (Bypass funcionando)
curl -s  https://lp.tudominio.com/screen/api/info                # …"access":{"enabled":true,"role":"none"}…
curl -sI https://lp.tudominio.com/screen/media/x.jpg | head -1   # 401 (las fotos piden llave)
```

- Si la primera línea devuelve `200`, **la app está pública**: revisa el paso 2.
- Si el tercer comando devuelve `"enabled":false` o un 404, **las variables `CF_ACCESS_*` no se cargaron**: detén el túnel (`docker compose --profile tunnel stop cloudflared`) y revisa el `.env`.
- Si el controlador carga pero no conecta, y el log de la app dice `refused a request from Origin https://lp.tudominio.com`, agrega `PUBLIC_URL=https://lp.tudominio.com` al `.env`.

## Uso

1. **Celular o PC**: abre `https://lp.tudominio.com` e inicia sesión con Google.
2. **Pantallas** → **Enlace para TV / Chromecast**: muestra un QR y un enlace `…/screen/display?…&key=…`.
   - **App de Android / Google TV**: escribe el enlace en el campo *Servidor*. Tiene unos 135 caracteres: con el control remoto es tedioso. Lo más práctico es usar el teclado del celular a través de la app de control remoto de Google TV, que permite escribir (y normalmente pegar) en los campos de texto de la TV. Una vez guardado, la app lo recuerda.
     *Pendiente:* emparejar con un código corto (la TV muestra 6 dígitos y tú los apruebas desde el celular) evitaría escribir el enlace.
   - **Navegador del proyector o de una PC**: abre el enlace.
   - **Botón Cast** (Chrome de escritorio) y **Segunda pantalla**: usan la llave automáticamente.
3. **Revocar todos los enlaces** desconecta todas las pantallas al instante. Después hay que volver a emparejarlas.

La llave es un secreto de solo lectura: quien la tenga puede *ver* lo que se proyecta, no controlarlo. Trátala como una contraseña. Dura 365 días (`LP_DISPLAY_KEY_DAYS`).

## Varias apps en la misma máquina

Sí: **un túnel por máquina, muchas apps**. Cada app es una *Published application route* (hostname → servicio local), y cada hostname lleva su propia aplicación de Access y su política.

| Hostname | Servicio |
|---|---|
| `lp.tudominio.com` | `http://localhost:8080` (Life Projector) |
| `fotos.tudominio.com` | `http://localhost:2283` (otra app) |
| `casa.tudominio.com` | `http://localhost:8123` (otra app) |

**Recomendación:** si vas a publicar más de una app, usa el túnel independiente de `deploy/cloudflared/`, con red *host* para llegar a cada app por su puerto. Si el `cloudflared` vive dentro del compose de Life Projector, un `docker compose down` aquí desconecta también las otras apps.

```bash
cd deploy/cloudflared
cp .env.example .env   # TUNNEL_TOKEN=…
docker compose up -d
```

En Docker Desktop (Mac/Windows) no hay red *host*: usa `http://host.docker.internal:PUERTO` como servicio en cada ruta.

## Límites y cosas a saber

- **Subidas de hasta 100 MB**: es el máximo por petición del plan Free de Cloudflare. La app avisa antes de subir.
- **El tráfico pasa por internet**, aunque el celular y la TV estén en la misma sala: los videos grandes dependen de tu subida de internet.
- **Sesión del controlador**: dura hasta 1 mes. Las pantallas no dependen de ella, usan su llave.
- **Túneles rápidos** (`trycloudflare.com`): sirven para probar, pero no tienen Access. No los uses con fotos reales.

## Lista de comprobación (qué probar la primera vez)

Esto no se pudo probar contra Cloudflare real durante el desarrollo; el flujo se probó con una simulación local de Access.

1. [ ] Los cuatro `curl` del paso 6 devuelven lo esperado.
2. [ ] El login con Google en el celular funciona y vuelve a la app.
3. [ ] **Cast** desde Chrome de escritorio a un Chromecast o Google TV muestra la escena (era el motivo de este cambio).
4. [ ] La app de Android TV con el enlace para TV muestra la escena y una foto.
5. [ ] Segunda pantalla y "Abrir pantalla aquí" funcionan.
6. [ ] *Revocar todos los enlaces* corta la TV y pide un enlace nuevo.
7. [ ] Al vencer la sesión, el controlador vuelve al login de Google sin quedar en un bucle.

---

## 🇬🇧 English summary

Publish your local Life Projector at `https://lp.example.com` with a valid certificate and Google sign-in, with no ports opened on your router. Valid HTTPS enables Chrome's **Cast** button, the microphone, wake-lock and second-screen APIs.

- **People** sign in with Google through Cloudflare Access.
- **Screens** can't sign in: Google blocks its login in WebViews, and Chrome renders a cast page in an isolated profile with no Access session. They use `/screen/…`, which Access bypasses, plus a revocable, view-only **display key** minted from a signed-in phone (*Displays → Link for TV*).

Order: login methods (Google, optional one-time PIN) → Access app for `lp.example.com` (empty path, Allow your emails, copy the AUD tag) → Access app for `lp.example.com/screen/*` with a **Bypass** policy → tunnel and route (`http://life-projector:8080`) → `.env` (`TUNNEL_TOKEN`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `MAX_UPLOAD_MB=100`) → `docker compose --profile tunnel up -d --build` → verify with the `curl` commands above.

With both `CF_ACCESS_*` variables set, the app rejects any request without a valid Access token (paired screens excepted), so a hostname published without Access fails closed. It also refuses changes and WebSocket connections from a foreign `Origin`. Plain LAN access to the controller ends. The variables are **mandatory** once the `screen/*` Bypass rule exists: without them `/screen` answers 404, and setting only one stops the server from starting.

Entering a pairing link on Android TV means typing about 135 characters; the Google TV phone-remote keyboard helps. Short-code pairing is a planned follow-up.

One machine can publish many apps through one tunnel: one published route per hostname, each with its own Access application. For several apps, run the standalone tunnel in `deploy/cloudflared/`.

Limits: 100 MB uploads on Cloudflare's free plan; traffic goes through the internet; controller sessions last up to a month.
