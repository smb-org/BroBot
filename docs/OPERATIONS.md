# Betriebshandbuch

## Erstaufsetzen

1. In der [Twitch Developer Console](https://dev.twitch.tv/console/apps) eine Twitch-Anwendung anlegen. Client-ID und Client-Secret gehören in den sicheren Betreiberbestand. Die spätere OAuth-Callback-URL muss unter `PUBLIC_ORIGIN` auf `/auth/twitch/callback` zeigen. Für Spotify die zentrale Development-Mode-App verwenden und für Staging sowie Produktion `${PUBLIC_ORIGIN}/auth/spotify/callback` als Redirect-URI registrieren. Development Mode erlaubt höchstens fünf Spotify-Konten auf der Allowlist; das App-Eigentümerkonto braucht Premium. Der Plattformbetreiber kann höchstens fünf BroBot-Kanäle freischalten. Streamer benötigen für das Einreihen Premium und ein aktives Spotify-Gerät; Zuschauer verbinden Spotify nicht.
2. Für jede Umgebung eine D1-Datenbank erzeugen, zum Beispiel:

   ```bash
   pnpm exec wrangler d1 create brobot-local
   pnpm exec wrangler d1 create brobot-staging
   pnpm exec wrangler d1 create brobot-production
   ```

   Die D1-IDs sind in `wrangler.jsonc` bereits eingetragen; die früher dokumentierten Null-UUID-Platzhalter sind überholt. Für eine neu angelegte Umgebung die von Wrangler gelieferte `database_id` in der passenden Umgebung eintragen und vor der Migration prüfen. Danach alle Migrationen aus `migrations/` der Reihe nach mit Wrangler ausführen, sobald die Datenbank verfügbar ist.
3. Für Schlüssel jeweils erzeugen:

   ```bash
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
   ```

   Für `SESSION_COOKIE_KEYS` und `TOKEN_ENCRYPTION_KEYS` jeweils einen
   eigenen aktiven Schlüsselring mit optionalen `retired`-Einträgen verwenden.
   `TWITCH_EVENTSUB_SECRET` hat dasselbe Format; sein aktiver Eintrag signiert
   neue Abonnements, ausgemusterte Einträge werden während der Rotation noch
   gelesen. Für `OVERLAY_TOKEN_PEPPER` einen einzelnen, getrennten Wert und
   für die übrigen Variablen echte Betreiber-Secrets festlegen. `SPOTIFY_CLIENT_ID`
   und `SPOTIFY_CLIENT_SECRET` sind Zugangsdaten der zentralen Spotify-App und
   werden nur als Worker-Secrets gesetzt. Die lokale Beispielkonfiguration
   enthält dafür nicht funktionsfähige Testwerte. Der Authorization-Code-Flow
   mit Client-Secret und HTTP-Basic-Authentisierung tauscht die
   Streamer-Autorisierung ein; PKCE wird nicht verwendet. Access- und
   Refresh-Token werden je Kanal im verschlüsselten Modul-Secret gespeichert.
   Nur das ChannelObject erneuert Access-Tokens; Worker-Routen beziehen sie
   über einen ChannelObject-RPC. Kommt bei einer Erneuerung kein neues
   Refresh-Token zurück, bleibt das bisherige erhalten. Bei einem Konflikt der
   D1-Rotation wird der gespeicherte Token erneut gelesen und ein abgelaufener
   Token nicht verwendet. `invalid_grant` erfordert eine neue Verbindung. Die
   Beispieldateien zeigen die lokale Struktur. Wird der Plattform-Slot eines
   Kanals entzogen, löscht BroBot dessen gespeicherte Spotify-Zugangsdaten und
   setzt den Verbindungsstatus auf „nicht verbunden“.
4. Für lokal `.dev.vars.example` nach `.dev.vars` kopieren und die Platzhalter ersetzen. Die produktiven Staging- und Production-Secrets werden einmalig mit `wrangler secret put` in Cloudflare gesetzt. `.env.staging` und `.env.production` bleiben nur als sicherer Betreiberbestand für den ausdrücklich benannten lokalen Notfallweg erhalten.
5. Einen neuen Kanal gibt der Betreiber frei, indem er ihn in `channels` anlegt
   und den Broadcaster in `channel_members` einträgt. Der Bot wird anschließend
   als reine Twitch-Aktion gemoddet. Der Betreiber autorisiert den Bot einmal
   über `GET /auth/bot/login`; diese Autorisierung wird nicht je Kanal kopiert.
   Eine Broadcaster-Autorisierung entsteht erst mit einem Modul, das sie
   benötigt.

## Overlay einrichten und verwalten

Öffne im Dashboard den gewünschten Kanal und wähle **Overlays**. Erstelle ein
Overlay, lege Leinwandgröße und Namen fest und öffne den Editor, um
Kanalvariablen als Elemente hinzuzufügen. Position, Skalierung, Ebenen und
Sichtbarkeit werden im gespeicherten Overlay verwaltet.

### OBS-Browserquelle

1. Stelle im Overlay unter **Zugänge** einen benannten Zugang aus, zum Beispiel
   „OBS“. Die vollständige URL wird nur beim Ausstellen angezeigt; kopiere sie
   dort oder zeige sie über **Link erneut anzeigen**.
2. Öffne den Einrichtungsassistenten und wähle **OBS**. Entscheide, ob die
   Quelle das ganze Overlay oder ein einzelnes Element ausgibt, und kopiere
   den passenden Link.
3. Lege in OBS eine **Browserquelle** an, füge den Link als URL ein und setze
   Breite und Höhe auf die im Assistenten angezeigten Maße. Lass
   „Browser aktualisieren, wenn Szene aktiv wird“ und „Quelle schließen, wenn
   nicht sichtbar“ ausgeschaltet; die Quelle aktualisiert sich selbst.
4. Lass OBS-„Benutzerdefiniertes CSS“ leer. Passe die Darstellung stattdessen
   im CSS des gespeicherten Overlays an. Die Seite bleibt transparent.
5. Aktiviere in den Eigenschaften der Browserquelle **„Audio über OBS steuern“**,
   damit OBS den Sound der Einblendungen übernimmt.

### StreamElements und Sound Alerts

Wähle im selben Einrichtungsassistenten **StreamElements** oder **Sound
Alerts**. Für StreamElements kopiere die HTML-, JS- und Fields-Inhalte in ein
Custom Widget. Für Sound Alerts folge dem Import- oder Custom-Widget-Pfad im
Assistenten und übernimm dieselben Inhalte; der Assistent kennzeichnet den
Importpfad als noch nicht verifiziert. Setze in Fields `brobotAddress`
auf den HTTPS-Ursprung des Overlay-Links und `overlayUrl` auf die vollständige
URL mit Token. Lass das CSS-Feld des Widget-Anbieters leer. Der Assistent
zeigt auch, ob das ganze Overlay oder ein einzelnes Element ausgegeben wird
und welche Platzierung dazu passt.

### Zugänge ersetzen und widerrufen

Jeder gespeicherte Zugang ist kanal- und overlaygebunden. In der Zugangsliste
kannst du ihn erneut anzeigen, ersetzen oder widerrufen. Ersetzen stellt einen
neuen Link aus. Aktualisiere die zugehörige OBS- oder Widget-Quelle mit dem
neuen Link und widerrufe den alten Zugang, sobald die neue Quelle läuft. Beim
Widerruf werden verbundene Echtzeitverbindungen geschlossen; eine Quelle mit
widerrufenem Link bleibt leer. Ein Zugang bleibt gültig, bis er widerrufen
wird oder das zugehörige Overlay gelöscht wird.

### Vorhandene Alt-Links importieren

Die Dashboard-Seite **Overlays** zeigt aktive ungebundene Alt-Links im Bereich
**Alte Links**. Wähle **Importieren** und füge den bisherigen Overlay-Link mit
`#token=…&var=<name>&text=<Vorlage>` ein. Der Import erstellt ein gespeichertes
Overlay mit der ausgewählten Kanalvariable und dem Anzeigetext und bindet den
bestehenden Token daran. Benutzerdefiniertes OBS-CSS und dortige Positionen
werden nicht übernommen. Da derselbe Token mehrere alte Fragment-Links bedient
haben kann, zeigen alle diese Quellen nach dem Import dasselbe gespeicherte
Overlay. Der Import speichert kein wiederherstellbares Secret für den
übernommenen Token; die bestehende OBS- oder Widget-Quelle mit dem alten Link
läuft unverändert weiter, aber der Einrichtungsassistent kann diesen Zugang
danach nicht mehr erneut anzeigen. Um dieselbe Quelle über den Assistenten neu
einzurichten oder eine zusätzliche Quelle anzubinden, stelle einen neuen
benannten Zugang aus (oder ersetze den importierten Zugang) und verwende
dessen Link.

Aktive Alt-Links können im selben Bereich gelistet und widerrufen werden. Neue
ungebundene Links lassen sich nicht mehr ausstellen; neue Quellen erhalten
immer einen Zugang zu einem gespeicherten Overlay.

## Umgebungsvariablen und Bindings

**Konfigurationsvariablen** (stehen als `vars` in `wrangler.jsonc`, sind keine Secrets, landen im Repo):

| Name | Bedeutung |
|---|---|
| `APP_ENV` | `local`, `staging` oder `production`; unterscheidet Umgebungsverhalten und wird vom Deploy-Preflight geprüft |
| `TIMEZONE` | IANA-Zeitzone für die Laufzeit; Kanalvorlagen verwenden stattdessen die Zeitzone aus den Kanal-Einstellungen |
| `TWITCH_BOT_LOGIN` | Öffentlicher Twitch-Login des einzigen Bot-Accounts; der Bot-Callback akzeptiert keine andere Identität |

**Secrets** (erforderliche Namen stehen unter `secrets.required` in `wrangler.jsonc`; produktive Werte liegen als Secret-Bindings in Cloudflare, lokal kommen sie aus `.dev.vars`):

| Name | Bedeutung | Format |
|---|---|---|
| `TWITCH_CLIENT_ID` | Client-ID der Twitch-Anwendung | Zeichenkette aus der Developer Console |
| `TWITCH_CLIENT_SECRET` | Client-Secret derselben Anwendung; trägt den OAuth-Austausch | Zeichenkette aus der Developer Console |
| `TWITCH_EVENTSUB_SECRET` | Schlüsselring für die HMAC-Signaturprüfung eingehender EventSub-Webhooks | JSON `{"active":{"id":"...","key":"..."},"retired":[...]}` |
| `PUBLIC_ORIGIN` | öffentliche Origin der Umgebung; bestimmt OAuth-Redirect und Overlay-URLs | absolute URL ohne Schrägstrich am Ende |
| `SESSION_COOKIE_KEYS` | Schlüsselsatz für die Signatur der Session-Cookies | JSON `{"active":{"id":"...","key":"..."},"retired":[...]}`, Schlüssel 32 Byte base64url |
| `TOKEN_ENCRYPTION_KEYS` | Schlüsselsatz für verschlüsselte Twitch-Login- und Bot-Tokens | JSON `{"active":{"id":"...","key":"..."},"retired":[...]}`, Schlüssel 32 Byte base64url |
| `OVERLAY_TOKEN_PEPPER` | Pepper für die Hashes widerrufbarer Overlay-Tokens | 32 Byte base64url |
| `SPOTIFY_CLIENT_ID` | Client-ID der zentralen Spotify-Development-App | Zeichenkette aus der Spotify Developer Console |
| `SPOTIFY_CLIENT_SECRET` | Client-Secret derselben Spotify-App für den Authorization-Code-Austausch | vertrauliche Zeichenkette aus der Spotify Developer Console |
| `DISCORD_CLIENT_ID` (optional) | Client-ID der zentralen Discord-App für Konto-Verknüpfung und Server-Invite (`/auth/discord/callback` und `/auth/discord/server/callback`) | Zeichenkette aus dem Discord Developer Portal |
| `DISCORD_CLIENT_SECRET` (optional) | Client-Secret derselben Discord-App für beide Authorization-Code-Austausche | vertrauliche Zeichenkette aus dem Discord Developer Portal |
| `DISCORD_BOT_TOKEN` (optional) | Bot-Token zum Lesen der verbundenen Server und Rollen | vertraulicher Bot-Token aus dem Discord Developer Portal |

Die drei Discord-Secrets sind nur erforderlich, wenn Discord verwendet wird. Fehlt
eines davon, meldet das Discord-Modul „nicht eingerichtet“; `/healthz` bleibt
grün. Teilweise gesetzte Werte schalten Discord nicht frei.

Für lokale Läufe stehen die Namen mit nicht funktionsfähigen Werten in
`.dev.vars.example`; lokal werden sie in `.dev.vars` gesetzt. Für Staging und
Produktion fragt Wrangler die Pflicht-Secrets interaktiv ab. Die Discord-Befehle
gelten nur für Umgebungen, in denen Discord verwendet wird:

```bash
pnpm exec wrangler secret put SPOTIFY_CLIENT_ID --env staging
pnpm exec wrangler secret put SPOTIFY_CLIENT_SECRET --env staging
pnpm exec wrangler secret put SPOTIFY_CLIENT_ID --env production
pnpm exec wrangler secret put SPOTIFY_CLIENT_SECRET --env production
pnpm exec wrangler secret put DISCORD_CLIENT_ID --env staging
pnpm exec wrangler secret put DISCORD_CLIENT_SECRET --env staging
pnpm exec wrangler secret put DISCORD_BOT_TOKEN --env staging
pnpm exec wrangler secret put DISCORD_CLIENT_ID --env production
pnpm exec wrangler secret put DISCORD_CLIENT_SECRET --env production
pnpm exec wrangler secret put DISCORD_BOT_TOKEN --env production
```

Wenn Discord verwendet wird, bleibt `DISCORD_BOT_TOKEN` als Worker-Secret
hinterlegt und wird ausschließlich für Discord-Server- und Rollenabfragen
verwendet. Spotify-Streamer-Access- und
Refresh-Tokens liegen je Kanal im verschlüsselten Modul-Secret `song_requests`;
sie gehören nicht in die Wrangler-Konfiguration. Die Erneuerung erfolgt nur im
ChannelObject; Worker-Routen lesen den Access-Token über dessen RPC.

Das Song-Request-Modul bietet die Zahlungsarten „Bot-Punkte“ und „Kostenlos“.
Bot-Punkte setzen ein aktives `points`-Modul voraus. Wird es deaktiviert,
bleiben die gespeicherten Song-Request-Einstellungen unverändert; die Seite
zeigt den Grund an und `!sr` kann in diesem Modus nicht abbuchen. Kostenlose
Anfragen bleiben unabhängig vom Punkte-Modul nutzbar und lassen sich auf
Abonnenten, VIPs oder Moderatoren beschränken.

„Auch offline“ ist standardmäßig ausgeschaltet. Im eingeschalteten Zustand
arbeitet das Modul in einer eigenen Offline-Runde: `!sr`, Song-Abstimmung,
Now-Playing-Abfrage und Overlay sind verfügbar. Die Poll-Abfrage läuft dann
langsamer und verwendet dieselbe Fehler-Backoff-Logik. Beim nächsten
`stream.online`, beim Ausschalten der Einstellung oder durch „Liste leeren“
endet die Runde. Noch nicht gesendete Song-Wünsche werden abgelehnt und
erstattet. Wünsche während einer laufenden Spotify-Übermittlung oder mit
unklarem Ergebnis werden als fehlgeschlagen abgeschlossen und erstattet.
Spotify-Einträge, die bereits gesendet wurden, werden durch die Bereinigung
nicht aus Spotify entfernt.

Automatische Annahme reiht nach erfolgreicher Prüfung über den keyed Alarm
`submit:<requestId>` ein. Im moderierten Modus bleiben alle Anfragen bis zur
Freigabe oder Ablehnung in der Cockpit-Warteschlange. Jeder Punkte-Abzug und
jede Erstattung verwendet eine stabile Operations-ID im Punkte-Ledger; die
Erstattung ist damit bei wiederholter Bereinigung idempotent. Kostenlose
Anfragen erzeugen keine Punkteoperationen.

Die vier Schlüsselwerte (`TWITCH_EVENTSUB_SECRET`, `SESSION_COOKIE_KEYS`,
`TOKEN_ENCRYPTION_KEYS` und `OVERLAY_TOKEN_PEPPER`) werden mit dem im
Erstaufsetzen dokumentierten `openssl`-Befehl erzeugt und sind je Umgebung und
je Zweck unterschiedlich — niemals denselben Wert doppelt verwenden.

Bei `SESSION_COOKIE_KEYS` und `TWITCH_EVENTSUB_SECRET` signiert nur `active`
neu. Ein Eintrag unter `retired` bleibt so lange erhalten, bis keine alten
Cookies beziehungsweise EventSub-Abonnements mehr existieren.

Bei `TOKEN_ENCRYPTION_KEYS` verschlüsselt `active` neue Twitch-Tokens sowie
neue Overlay-Zugangs-Secrets. Ein `retired`-Eintrag bleibt erhalten, bis die
Prüfung auf verbleibende Ciphertexte mit seiner `keyId` keinen Treffer mehr
liefert. Die Prüfung muss vier Bestände umfassen: `bot_identity` sowie
`twitch_login_identity`, jeweils für Access- und Refresh-Ciphertext, und
`overlay_tokens.secret_envelope` für die erneut anzeigbaren Overlay-Zugänge
sowie `module_secrets.key_id` für die Modul-Secrets.
Erst wenn diese Bestandsprüfung null Treffer ergibt, darf der alte Eintrag aus
dem Ring entfernt werden. Ein fehlgeschlagener Refresh kann einen alten
Ciphertext länger als die normale Übergangszeit erhalten; sieben Tage sind
deshalb keine ausreichende Freigabe allein aufgrund des Alters. Wird ein alter
Schlüssel entfernt, während noch ein `secret_envelope` damit verschlüsselt
ist, schlägt **Link erneut anzeigen** für diesen Zugang fehl.

Der Worker bevorzugt `TOKEN_ENCRYPTION_KEYS`. Während der Übergangsphase
akzeptiert er ersatzweise noch `SESSION_ENCRYPTION_KEYS`, damit ein
schrittweises Secret-Rollout keine Entschlüsselungslücke erzeugt. Dieser
Fallback ist ausdrücklich vorübergehend und wird in einem eigenen späteren
Schritt entfernt; erst danach darf der alte Secret-Name aus dem
Betreiberbestand verschwinden.

### Cloudflare-Secrets, CI und GitHub

Die Anwendungs-Secrets werden je Umgebung einmalig beziehungsweise bei
einer Rotation direkt in Cloudflare gepflegt. `wrangler secret put` fragt den
Wert interaktiv ab; Secret-Werte nicht in Befehlszeilen, Shell-Historien oder
Logs schreiben. Die folgende Schleife setzt die Pflicht-Secrets:

```bash
for environment in staging production; do
  for name in \
    TWITCH_CLIENT_ID \
    TWITCH_CLIENT_SECRET \
    TWITCH_EVENTSUB_SECRET \
    PUBLIC_ORIGIN \
    SESSION_COOKIE_KEYS \
    TOKEN_ENCRYPTION_KEYS \
    OVERLAY_TOKEN_PEPPER \
    SPOTIFY_CLIENT_ID \
    SPOTIFY_CLIENT_SECRET; do
    pnpm exec wrangler secret put "$name" --env "$environment"
  done
done
```

Nur wenn Discord in der Umgebung verwendet wird, zusätzlich alle drei
Discord-Secrets setzen:

```bash
for environment in staging production; do
  for name in DISCORD_CLIENT_ID DISCORD_CLIENT_SECRET DISCORD_BOT_TOKEN; do
    pnpm exec wrangler secret put "$name" --env "$environment"
  done
done
```

Für eine Rotation genügt derselbe Befehl für das betroffene Secret. Bei einem
Schlüsselring den neuen Schlüssel als `active` setzen und den bisherigen
Schlüssel zunächst unter `retired` behalten. Bei `TOKEN_ENCRYPTION_KEYS` vor
dem Entfernen die oben beschriebene Ciphertext-Bestandsprüfung ausführen; erst
bei null Treffern darf der alte Eintrag entfernt werden. Der CI-Deploy überträgt ausschließlich den Code:
Er verwendet weder `--secrets-file` noch `wrangler secret put` und benötigt
keine `.env.staging`- oder `.env.production`-Datei. `/healthz` schlägt nach dem
Deploy fehl, wenn ein erwartetes Secret oder Binding in Cloudflare fehlt.

Für den CI-Deploy werden in GitHub nur folgende Werte hinterlegt:

- Repository-Variable `CLOUDFLARE_ACCOUNT_ID` mit der Cloudflare-Account-ID.
- Repository-Secret `CLOUDFLARE_API_TOKEN` mit einem auf diesen Account
  beschränkten API-Token.

Der Token braucht auf **Kontoebene**: **Workers Scripts: Edit**,
**Account Settings: Read** und **D1: Edit** (letzteres für die automatische
Staging-Migration). Dazu eine zweite Richtlinie auf **Zonenebene** für die
Domain mit **Workers Routes: Edit** und **Zone: Read**, weil die Umgebungen
über Custom Domains laufen.

Die Trennung ist wesentlich: Workers Scripts und D1 sind Konto-Berechtigungen.
Hängt man sie an eine Domain-Richtlinie, sind sie wirkungslos, und der Deploy
scheitert mit `No access to the specified service`, obwohl der Haken gesetzt
aussieht. Weitere Berechtigungen (KV, R2, Pages, Container) braucht die
CI-Strecke nicht und sollte sie nicht haben. Anwendungs-Secrets werden von der
CI-Strecke nicht verändert. In GitHub unter **Settings → Environments** die
Umgebung `production` anlegen und dort unter **Required reviewers** die
Freigabepflicht konfigurieren. Der Production-Job ist ausschließlich über
`workflow_dispatch` von `main` startbar und wartet vor dem Deploy auf diese
Freigabe.

**Bindings** (keine Umgebungsvariablen, sondern Cloudflare-Ressourcen aus `wrangler.jsonc`):

| Binding | Ressource |
|---|---|
| `DB` | D1-Datenbank der Umgebung |
| `CHANNEL` | Durable-Object-Namespace `ChannelObject`, ein Objekt je Kanal |
| `ASSETS` | statische Dashboard- und Overlay-Dateien aus `dist/client` |
| `CF_VERSION_METADATA` | Versionsmetadaten des Deployments |

`/healthz` prüft die erforderlichen Secret-Namen aus der im Worker hinterlegten Liste
(`REQUIRED_SECRET_NAMES`), die Ressourcen-Bindings `DB`, `CHANNEL`, `ASSETS` und
`CF_VERSION_METADATA`, `PUBLIC_ORIGIN` als absolute Origin sowie die jüngste
D1-Migration samt ihrem Schema-Sentinel. Bei Fehlern meldet die Antwort nur
Namen wie `PUBLIC_ORIGIN`, `DB` oder `DB_SCHEMA`, niemals Secret-Werte. Die
Prüfung liest das Schema mit einem einzelnen Metadaten-Read und schreibt nichts.
`pnpm run config:verify` stellt sicher, dass die Secret-Liste im Worker,
`secrets.required` in `wrangler.jsonc` (alle Umgebungen) und das Verify-Script
selbst übereinstimmen; weichen sie voneinander ab, schlägt die Prüfung fehl.
Optionale Discord-Secrets werden vom Health-Check nur dann geprüft, wenn sie
gesetzt sind; Platzhalterwerte bleiben ein Konfigurationsfehler.

## Lokale Entwicklung

```bash
cp .dev.vars.example .dev.vars
pnpm install
pnpm run dev
```

Das Dashboard ist unter `http://localhost:5180/` und das Overlay lokal unter
`http://localhost:5180/overlay.html` erreichbar. Die Twitch-Anwendung braucht dafür
die Redirect-URL `http://localhost:5180/auth/twitch/callback`. In der ausgelieferten Umgebung
ist `/overlay` der kanonische Pfad; `/overlay.html` ist dort nur der
weiterleitende Alias. Lokale Cloudflare-Bindings werden durch Vite/Wrangler
simuliert. Die Beispielwerte sind absichtlich keine produktiven Secrets.

## Prüfung und Deployment

Vor jedem Deployment:

```bash
pnpm install --frozen-lockfile
pnpm run check
```

Vor dem ersten Rollout dieser Version alle ausstehenden D1-Migrationen aus
`migrations/` in jeder Zielumgebung anwenden. Der Worker darf erst danach
ausgerollt werden: Er erwartet bereits das Schema, das diese Migrationen
anlegen. Welche Tabellen oder Daten eine Migration betrifft, ergibt sich aus
den SQL-Anweisungen in der jeweiligen Datei — eine Liste hier würde bei jeder
neuen Migration veralten.

**Staging migriert automatisch.** Der Deploy-Workflow wendet ausstehende
Migrationen vor dem Code-Deploy an. Schlägt eine Migration fehl, stoppt der
Job vor dem Code-Deploy und der bisherige Worker bleibt aktiv; bereits
erfolgreich angewandte Migrationen aus demselben Lauf bleiben jedoch im
Schema, D1 rollt nur die fehlgeschlagene Migration selbst zurück.

**Production migriert von Hand.** Das ist Absicht: Bei mehreren ausstehenden
Migrationen kann derselbe Effekt eintreten — nur die fehlschlagende Migration
wird zurückgerollt, bereits erfolgreich angewandte bleiben bestehen —, sodass
das Schema zwischen zwei Ständen landen kann, ohne dass jemand hingesehen
hat. Eine vergessene Migration fängt stattdessen der Healthcheck ab:
`/healthz` lässt den CI-Job nach dem Production-Code-Deploy fehlschlagen, wenn
die jüngste verzeichnete Migration älter als die erwartete ist (eine neuere
wird akzeptiert, damit der alte Code, der direkt nach einer Migration noch
ausliefert, keinen falschen Fehlschlag auslöst; Migrationen sind meist
additiv, manche entfernen aber Spalten oder Tabellen, die Annahme beweist also
keine Kompatibilität älteren Codes nach einem Rollback) oder eine
Sentinel-Tabelle fehlt; es prüft nicht das gesamte Schema und rollt den
Deploy nicht zurück.

Migration vor dem Deploy, nie danach: Der neue Code erwartet das neue Schema.

Migration `0016_text_library.sql` legt die Bibliothek, Textblöcke und Varianten
an; ihre damalige Zeitzone pro Bibliothek ist nur noch die Quelle der Migration
`0018_template_value_providers.sql`. `0017_text_library_variant_choices.sql`
ergänzt den gespeicherten Auswahlindex für mehrtextige Varianten. Migration
`0018` kopiert die bisherigen Zeitzonen in `channels.time_zone`, setzt für
Kanäle ohne Bibliothekswert die Standardzeitzone, entfernt die alte
Bibliothekseinstellung und migriert gespeicherte Ads-Texte auf die Namen
`{ads.duration}` und `{ads.seconds}`. Sie muss wie alle Schemaänderungen vor
dem zugehörigen Worker-Deploy angewendet werden.

Neue Modulwerte werden mit `resolveTemplateValues(names, context)` registriert.
Der Host rendert den Ursprungstext einmal und verarbeitet eingesetzte Werte
nicht ein zweites Mal. Neue Datenquellenvariablen verwenden punktgetrennte
Namen; einfache Namen bleiben Textblöcken und den bereits reservierten
Hostvariablen vorbehalten. Alle Picker laden die Registrierung über die
Host-Route `/api/channels/:channelId/template-variables`; Twitch-Spielsuche
läuft über `/api/channels/:channelId/games?q=...`. Die Textbibliothek liest
Spiel- und Zeitzonenbedingungen aus dem Hostkontext.

```bash
pnpm exec wrangler d1 migrations apply DB
pnpm exec wrangler d1 migrations apply DB --env staging --remote
pnpm exec wrangler d1 migrations apply DB --env production --remote
```

Als Argument akzeptiert Wrangler sowohl den **Bindungsnamen** `DB` als auch
den Datenbanknamen selbst (den beim Anlegen vergebenen Namen); `--env
staging` beziehungsweise `--env production` wählt die Zielumgebung. Die
Befehle verändern ausschließlich die angegebene D1-Datenbank; die
Betreiberdateien mit Secrets werden dabei nicht gelesen.

**Wenn ein Schema von Hand eingespielt wurde**, ohne `migrations apply`,
fehlen möglicherweise Einträge in der Buchführungstabelle `d1_migrations`,
oder die Tabelle existiert noch gar nicht. Der Healthcheck meldet dann ein
fehlendes Schema, obwohl alle Tabellen stehen, und jeder spätere
`migrations apply` scheitert mit `table … already exists`. In diesem Fall vor
dem Nachtragen Existenz und Schema von `d1_migrations` prüfen und nur die
tatsächlich bereits angewandten Dateinamen aus `migrations/`, in der
Reihenfolge ihrer Nummern, verzeichnen:

```bash
pnpm exec wrangler d1 execute DB --env staging --remote \
  --command "INSERT INTO d1_migrations (name, applied_at) VALUES ('0000_baseline.sql', CURRENT_TIMESTAMP), ...;"
```

Staging und Production werden im Normalfall durch GitHub deployed: Staging nach
einem erfolgreichen `quality`-Job bei einem Push auf `main`, Production nur
manuell über `workflow_dispatch` nach der Freigabe der GitHub-Umgebung
`production`. Beide CI-Skripte deployen code-only und bringen keine
Anwendungs-Secrets mit.

Für Erstsetzen der Cloudflare-Secrets sowie für Notfälle bleibt der lokale Weg
mit den sicheren Betreiberdateien erhalten:

```bash
pnpm run deploy:staging:local-with-secrets
pnpm run deploy:production:local-with-secrets
```

Diese beiden Skripte prüfen vor dem Deploy Umgebung, Worker-Namen, `APP_ENV`,
Secret-Namen, die absolute Origin und Platzhalter und übergeben ausnahmsweise mit
`--secrets-file` alle erforderlichen Werte sowie gesetzte optionale Discord-Werte.
Die `.env`-Dateien bleiben außerhalb des Repositories. Die CI-Skripte heißen
ausdrücklich
`deploy:staging:ci-code-only` und `deploy:production:ci-code-only`; sie
verwenden keine Secret-Datei. Beide Wege verwenden die vollständige Wrangler-
Umgebung; `env.*` erbt Bindings nicht automatisch.

Nach einem Deploy prüfen:

```bash
curl -i https://<öffentlicher-origin>/healthz
```

`200` bedeutet, dass die erwarteten Secrets und Ressourcen-Bindings vorhanden,
die Origin gültig und das Schema der jüngsten Migration verfügbar ist. Bei
`503` enthält die Antwort ausschließlich Fehlernamen wie `DB`, `CHANNEL`,
`ASSETS`, `CF_VERSION_METADATA`, `PUBLIC_ORIGIN`, `DB_SCHEMA` oder einen der
betroffenen Secret-Namen, niemals Werte.

## Twitch-Login und Bot-Verbindung

`GET /auth/login` startet den Panel-Login mit dem Scope
`user:read:moderated_channels`. Twitch leitet immer auf
`PUBLIC_ORIGIN/auth/twitch/callback` zurück. Die Session ist ein verschlüsseltes
und signiertes `HttpOnly`-Cookie; ihre D1-Zeile bleibt beim Logout als
widerrufen nachvollziehbar. `POST /auth/logout` widerruft die Zeile und löscht
die Cookies; der Request benötigt das Token aus `GET /api/csrf` zusätzlich als
`X-CSRF-Token` und im `__Host-brobot_csrf`-Cookie. Access- und Refresh-Token dieses
Logins liegen verschlüsselt in
`twitch_login_identity`, nicht in der Session. Der stündliche Lauf validiert
und erneuert sie nur für Identitäten mit mindestens einer aktiven Session:
`auth_sessions.user_id` muss passen, `revoked_at` muss `NULL` sein und
`expires_at` in der Zukunft liegen. Die Prüfung läuft mit höchstens vier
gleichzeitigen Twitch-Aufrufen. Bei einem Widerruf werden die zugehörigen
Sessions serverseitig widerrufen; Identitäten ohne aktive Session werden
nicht künstlich am Leben gehalten.

Die Betreiberaufgabe `GET /auth/bot/login` verwendet denselben Callback, legt
aber keine Session an. Sie schreibt die globale Ein-Zeilen-Identität in
`bot_identity`. Access- und Refresh-Token liegen dort nur verschlüsselt. Eine
Zeile in `twitch_connections` wird für diesen globalen Bot nicht angelegt.

### Wenn die Bot-Scopes erweitert wurden

Die erneute Zustimmung ist eine Betreiberaufgabe. `GET /auth/bot/login`
verlangt eine Panel-Sitzung, die zum **Bot-Konto** gehört
(`TWITCH_BOT_LOGIN`); Sitzungen anderer Konten, auch der Betreiber, erhalten
403 (`bot_account_only_connects_itself`). Reihenfolge:

1. Bei Twitch mit dem **Bot-Konto** anmelden.
2. Am Panel mit diesem Bot-Konto anmelden. Dadurch entsteht die Panel-Sitzung
   des Bot-Kontos.
3. `GET /auth/bot/login` aufrufen und den Zustimmungsdialog bestätigen.

Der richtige Dialog listet alle Bot-Scopes auf, nicht nur die beiden Login-
Scopes. Sieht man nur „Lies die Liste von Kanälen, für die du
Moderator-Berechtigungen hast“ und „Tritt dem Chat deines Kanals als
Bot-Nutzer bei“, ist man im Panel-Login gelandet und bei Twitch mit dem
falschen Konto angemeldet.

Der Bot fordert alle Bot-Scopes in einem Zug an (`BOT_SCOPES` in
`src/worker/auth/oauth.ts`). Scopes werden nur angefordert, wenn ein Feature
sie nutzt (Twitch-Vorgabe). AutoMod-Einstellungen, Shield Mode und Guest Star
folgen später mit dem nutzenden Modul; dann ist eine erneute Zustimmung nötig.

| Scope | Zweck |
|---|---|
| `user:bot` | als Bot-Nutzer im Chat auftreten |
| `user:read:chat` | Chatnachrichten über EventSub lesen |
| `user:write:chat` | Chatnachrichten senden |
| `user:read:moderated_channels` | Kanäle auflisten, in denen der Bot Moderator ist |
| `clips:edit` | Clips erstellen |
| `moderator:manage:shoutouts` / `moderator:read:shoutouts` | Shoutouts senden / lesen |
| `moderator:manage:announcements` | Ankündigungen senden |
| `moderator:read:chatters` | Liste der Chatter lesen |
| `moderator:read:followers` | Follower lesen |
| `moderator:manage:chat_messages` / `moderator:read:chat_messages` | Nachrichten löschen / gelöschte Nachrichten lesen |
| `moderator:manage:blocked_terms` / `moderator:read:blocked_terms` | gesperrte Begriffe ändern / lesen |
| `moderator:manage:chat_settings` / `moderator:read:chat_settings` | Chat-Einstellungen ändern / lesen |
| `moderator:manage:unban_requests` / `moderator:read:unban_requests` | Entsperranträge bearbeiten / lesen |
| `moderator:manage:banned_users` / `moderator:read:banned_users` | bannen, timeouten, entbannen / Bann-Ereignisse (EventSub) lesen |
| `moderator:manage:warnings` / `moderator:read:warnings` | Verwarnungen aussprechen / lesen |
| `moderator:read:moderators` | Moderator-Ereignisse (EventSub) lesen |
| `moderator:read:vips` | VIP-Ereignisse (EventSub) lesen |
| `moderator:manage:automod` | zurückgehaltene Nachrichten freigeben oder ablehnen |
| `moderator:read:suspicious_users` | Twitchs Bann-Umgehungs-Erkennung lesen |
| AutoMod-Einstellungen, Shield Mode, Guest Star | später mit dem nutzenden Modul |

Die routinemäßige Erneuerung läuft automatisch über den Refresh-Token im
stündlichen Lauf. Manuell ist die Autorisierung nur nötig, wenn Scopes
hinzukommen oder das Refresh-Token ungültig wurde — einmal je Scope-Änderung,
nicht je Kanal.

Timeouts und Banns benötigen den vorhandenen Bot-Scope
`moderator:manage:banned_users`; der Bot muss außerdem im betroffenen Kanal
Moderator sein. Ein Helix-429 setzt eine 60-sekündige Abklingzeit nur für
diesen Kanal im Channel Durable Object. Moderationsereignisse enthalten die
Ziel-ID im Ereignisprotokoll und werden mit dessen 14-Tage-Frist gelöscht.
Die geschützte Votekick-Timeout-Aufhebung prüft den aktuellen Twitch-Eintrag
vor dem Löschen zusätzlich mit dem verbundenen Kanal-Konto und benötigt dafür
`moderation:read` auf diesem Konto. Das DELETE selbst verwendet weiterhin das
Bot-Konto mit `moderator:manage:banned_users`.

Der Scheduled-Handler läuft in jeder Umgebung stündlich. Er validiert den
Bot-Token über Twitch, erneuert Token mit weniger als einer Stunde Restlaufzeit
und ersetzt Access- und Refresh-Token in einem D1-Schreibvorgang. Danach prüft
er den Bot über Get Moderated Channels für alle Zeilen in `channels` und hält
den Status in `bot_channel_status` fest. Abgelaufene OAuth-Transaktionen
werden im selben Lauf entfernt. Außerdem räumt er `event_log` auf und löscht
Ereignisse, die älter als 14 Tage sind.

Votekick-Datensätze behalten Ziel-ID, Ziel-Login und Starter-ID für höchstens
14 Tage. Der gleiche stündliche Lauf setzt diese Spalten danach auf `NULL`; die anonymisierten
Abstimmungsergebnisse bleiben für die Panelhistorie bestehen.

Aktive Chatter liegen nur im Channel Durable Object. Ein zufälliger
kanalgebundener HMAC-Schlüssel mit `created_at` wird spätestens nach 24 Stunden
rotiert; dabei werden Schlüssel und alle Einträge in derselben Transaktion
gelöscht. Ein keyed Host-Alarm löscht Einträge spätestens rund 60 Minuten nach
ihrer letzten Aktivität, zuzüglich Alarmverzögerung, und löscht den Schlüssel,
wenn keine Einträge mehr bestehen. `stream.offline` löscht Schlüssel und
Einträge sofort und ohne Stream-ID-Abgleich. Eine bereits laufende
Chatverarbeitung kann danach wieder Daten anlegen; der Alarm entfernt sie
innerhalb des gleichen Aufbewahrungsfensters. Diese flüchtigen Daten liegen
nicht in D1 und werden nicht vom stündlichen Bereinigungslauf erfasst.

`chat_votes` speichert nach dem Schließen nur die Beschriftungen sowie die
aggregierten Stimmenzahlen und die Gesamtzahl der Stimmen. Einzelne
Abstimmende oder deren Auswahl stehen nicht in D1; die Zeilen werden als
Ergebnisdaten ohne zeitliche Löschfrist aufbewahrt.

Bei `invalid_grant` oder einer widerrufenen Autorisierung wird der globale
Status mit Ursache `revoked` gespeichert. Der Scheduled-Handler versucht einen
solchen Zustand nicht endlos erneut; der Betreiber startet zur erneuten
Autorisierung wieder `/auth/bot/login`.

Die Scope-Entscheidung in `docs/decisions/0002-twitch-scopes-und-token-handling.md`
führt `user:read:moderated_channels` bewusst sowohl für Login-Tokens als auch
für den Bot-Token auf. Der stündliche Lauf nutzt diesen Bot-Scope für Get
Moderated Channels und speichert den Moderatorstatus je freigegebenem Kanal.

## Secret-Rotation

Eine Rotation erfolgt grundsätzlich mit `wrangler secret put` direkt in der
betroffenen Cloudflare-Umgebung. Cookie- und Token-Schlüssel getrennt erzeugen
und den bisherigen Token-Schlüssel wie oben beschrieben als `retired` behalten.
Vor dem Entfernen des alten Token-Schlüssels die verbleibenden Ciphertexte
prüfen. Der bisherige Wert darf weder in Logs noch in Tickets oder Git landen.
Der lokale Deploy mit `--secrets-file` ist nur der dokumentierte Notfall- und
Erstsetzungsweg.

`OVERLAY_TOKEN_PEPPER` ist kein Schlüsselring und hat keine `retired`-Einträge.
Der Pepper kann aus den bestehenden HMAC-Hashes nicht zurückgerechnet werden;
ein Austausch macht deshalb alle bisher ausgegebenen Overlay-Zugänge
ungültig. Vor der Rotation benötigte ungebundene Alt-Links zuerst importieren.
Danach einen neuen Pepper als Secret setzen, in jedem gespeicherten Overlay
neue Zugänge ausstellen und sämtliche OBS- und Widget-Quellen mit den neuen
Links aktualisieren. Alte Links können nach dem Austausch weder genutzt noch
importiert werden. Alle Quellen prüfen, bevor die Rotation als abgeschlossen
gilt.

Eine Pepper-Rotation darf daher nicht nach der Token-Schlüsselring-Anleitung
mit einem ausgemusterten Eintrag durchgeführt werden.

`.env.staging` und `.env.production` sind ignoriert und werden aus dem Betreiber-Backup bereitgestellt. Ihre Inhalte gehören niemals in Terminalausgaben, Tickets, Pull Requests oder das Repository. Gleiches gilt für `.dev.vars`.

## Sicherheits- und Betriebsgrenzen

- Ein Kanal wird durch eine Zeile in `channels` freigegeben; dafür gibt es bewusst keine Konfigurationsvariable.
- `channelId` darf nicht durch eine globale Rolle oder eine globale Token-Tabelle ersetzt werden.
- Die alte Twitch- oder Session-Autorisierung bei einem Incident bewusst über die vorgesehenen Secrets rotieren.
- Die BELABOX-Statistik-URL wird im Modul über `module_secrets` verschlüsselt gespeichert und im Panel weder vollständig noch teilweise angezeigt. Die Statistikantwort wird auf das normalisierte Sample reduziert; der Publisher-Schlüssel wird nicht als Sample gespeichert.
- BELABOX-URLs über `http:` senden den Schlüssel im Klartext zum Relay. Das ist für Port 8080 als akzeptiertes Risiko freigegeben. Cloudflare-Traces können die ausgehende URL enthalten; auch das ist ein akzeptiertes Risiko. Die Anwendung protokolliert diese URL nicht. Port 8080 und die Einheiten der Relay-Werte sind noch nicht mit einem laufenden Encoder bestätigt; die Einheiten bleiben vorerst in `contracts/index.ts` als Annahmen markiert.
- BELABOX pollt nur bei aktiviertem Intervallmodus, gespeicherter Statistik-URL und aktuellem Streamzustand `online`. Vor der ersten verbundenen Encoder-Messung gilt ein 60-Sekunden-Prüfintervall; danach das Kanalintervall. Der Modus „bei Bedarf“ hält keinen Alarm und cached erfolgreiche Messwerte zehn Sekunden. Pause und Stummschaltung stoppen die Datenerfassung nicht.
- Das verpflichtende `statistics`-Modul speichert in `channel_statistics` je vollständigem UTC-Fünf-Minuten-Fenster ein Aggregat. Streamstart und Streamende ergeben sich aus dem ersten und letzten Fenster mit der Stream-ID (Fünf-Minuten-Präzision); die Stream-Timeline (#558) liefert nur Ereignisse, Titel und Kategorie. Das DO hält absolute Summen und schreibt geänderte Fenster idempotent. Viewer-, Chatters- und Active-Chatter-Werte werden einmal an der Fenstergrenze erfasst und bei Wiederholungen wiederverwendet. Get Streams verwendet das App-Token; Get Chatters verwendet das Bot-Token mit `moderator:read:chatters`. API-Fehler oder fehlende Berechtigungen ergeben `NULL`. Streamzustands-Wiederherstellung plant den Alarm auch für bereits laufende Streams ohne Chat; eine gezählte Chatnachricht stellt einen fehlenden Alarm wieder her. 15 Minuten nach bestätigtem oder wiederhergestelltem Streamende ruft derselbe UTC-Fünf-Minuten-Alarm Get Clips für den gespeicherten Streamzeitraum ab und schreibt Clip-ID, Titel, Erstellungszeitpunkt, Aufrufzahl und Dauer in die Timeline. Fehlgeschlagene Timeline-D1-Schreibvorgänge halten den Import bis zu 24 Stunden nach Streamende offen; ein erfolgreicher Import löscht den DO-Eintrag. Pro Stream werden höchstens zwei Seiten beziehungsweise 200 Clips geladen, passend zum Alarmbudget von drei externen Anfragen inklusive Tokenabruf. Später verfügbare Clips und Clips über diesem Limit können fehlen. Scheitert der `ChannelObject`-RPC `transitionTimerStream`, der `endedSession` überträgt, wird dieser Aufruf nicht wiederholt. Die Wiederherstellung nach einem Helix-Abgleich übernimmt die Sitzung aus dem Zustand vor der Anfrage; ersetzt ein gleichzeitiger EventSub-Schreibvorgang sie dazwischen, wird möglicherweise die ältere Sitzung eingereiht. Viewer-Clips eines Streams können also fehlen, wenn die Übergabe des Sitzungsendes verloren geht oder mit einem Schreibvorgang konkurriert. Bot-Clips sind davon nicht betroffen.
- `channel_statistics` enthält nur Nachrichten-, Emote-, Viewer- und Chatter-Zahlen sowie Fensterzeiten. Die Tabelle hat unbegrenzte Aufbewahrung und löscht Kanalzeilen mit `ON DELETE CASCADE`; es gibt weder Einzelchat-Zeilen noch Namen oder Nutzer-IDs.
- `channel_timeline_events` speichert rohe Stream-Online-/Offline-Fakten, Metadatenbeobachtungen aus `channel.update`, bestätigte Clip-IDs mit öffentlichem Titel und Statistik-Snapshot, Werbepausen und Emote-Spitzen. Creator-, Broadcaster- und Spiel-IDs werden nicht in Clipdetails gespeichert. Lifecycle-Wiederholungen verwenden Art und Zeitpunkt, bei `stream.online` zusätzlich die Payload-Stream-ID; Metadaten verwenden Art, Zeitpunkt und Inhalts-Hash. Clips, Werbepausen und Emote-Spitzen behalten ihre bisherigen stabilen Ereignisschlüssel. Drops und Titel-/Kategorieübergänge werden bei der Analyse abgeleitet: Ein Drop ist ein Offline-Ereignis mit anschließendem Online-Ereignis innerhalb von zehn Minuten. Nur Online-Zeilen enthalten eine Stream-ID; andere Ereignisse werden nach Zeit der Fensterspanne eines Streams zugeordnet; beide Drop-Ereignisse müssen in dieser Spanne liegen. Fehler bei gewöhnlichen Timeline-Beobachtungen werden protokolliert und verworfen, damit Streamzustand und EventSub-Dispatch weiterlaufen; Clipimporte behalten ihren DO-Eintrag bis zu einem erfolgreichen D1-Schreibversuch. Werbepausen sind nur bei verbundenem Broadcaster mit `channel:read:ads` abonniert, unabhängig von der Aktivierung des Ads-Moduls.
- `channel.raid` schreibt `raid_incoming` für den betroffenen Zielkanal und `raid_outgoing` für den betroffenen Quellkanal; Ereignisse, bei denen der Kanal auf keiner Seite steht, werden ignoriert. `event_key` verwendet Art und EventSub-Nachrichten-ID, `occurred_at` den EventSub-Zeitpunkt. Im Detail bleiben die Zuschauerzahl und die öffentliche ID, der Login und der Anzeigename des Partnerkanals erhalten; Zuschauer-IDs werden nicht gespeichert. Schreibfehler werden protokolliert und unterbrechen den übrigen Dispatch nicht.
- Eine Emote-Spitze wird beim Speichern des Fensters notiert, wenn dessen Emotezahl mindestens 10 und mindestens dreimal so hoch wie der Median der bis zu zwölf vorigen Kanalfenster ist. Der Median nutzt alle vorhandenen Vorfenster, wenn noch keine zwölf existieren. Zeitpunkte, Stream-ID, Titel/Kategorie und Clip-ID bleiben aggregierte Ereignismetadaten; keine Detailspalte enthält Zuschauer- oder Clip-Creator-IDs. Raid-Details enthalten stattdessen die öffentliche ID des Partner-Broadcasters. Die Timeline ist unbegrenzt und kanalgebunden mit `ON DELETE CASCADE`.
- Statistikfenster bleiben im DO bis 60 Minuten nach ihrem Fensterende erhalten. Das Pruning läuft bei jedem Alarmlauf, auch wenn Streamzustandsabfrage oder D1-Schreibversuch scheitern; ein D1-Ausfall über 60 Minuten kann deshalb ungeflushte Fenster verlieren. Der Alarmhandler löscht seinen Alarm nie selbst: Endet die Kette (Kanal offline, kein Fensterzustand), schließt der Host den abgelaufenen Eintrag nur, wenn er unverändert ist; ein bei `stream.online` neu geplanter Alarm bleibt erhalten. Der Alarm läuft auf UTC-Fünf-Minuten-Grenzen, solange der Stream online ist, Fensterzustand besteht, Wortzähler auf Zusammenführung oder Alterslöschung warten oder ein Clipimport aussteht. `active_chatters` ist die ungefähre Anzahl unterschiedlicher Chatter aus den fünf Minuten vor der Fenstergrenze, berechnet mit dem bestehenden rollierenden Chatter-Tracking; ohne Stichprobe an der Grenze ist der Wert `NULL`. Statistikfenster speichern keine Personen-Hashes.
- Die Themen-Erkennung zählt ausschließlich Textfragmente im Channel DO. NFKC-Normalisierung, Kleinschreibung und das Entfernen von Satzzeichen, Links, Mentions und Emote-Codes laufen vor einer gepflegten deutschen/englischen Stopwortliste. Emote-, Mention- und Cheermote-Fragmente, Zahlen sowie Tokens unter drei oder über 40 Zeichen werden ausgelassen; kombinierende Unicode-Zeichen bleiben in Wörtern erhalten. Jedes normalisierte Wort zählt höchstens einmal je Nachricht über alle Textfragmente hinweg, höchstens 20 verschiedene Wörter je Nachricht. Nachrichten, Namen und Mentions werden nicht gespeichert.
- Das DO puffert Wortzähler in einer instanzgebundenen Map und schreibt sie erst beim Fünf-Minuten-Statistik-Alarm mit mehrzeiligen SQLite-Upserts in Gruppen von höchstens 100 Wörtern und drei Bindings pro Anweisung. Bei einer Eviction vor dem Alarm kann ungefähr das ungeflushte Intervall verloren gehen. Je Stream bleiben höchstens 20.000 verschiedene Wörter erhalten; nach Erreichen der Grenze steigen nur bekannte Wörter weiter. Ein Stream-Bucket wird nur gemerged, wenn D1 den Kanal als offline oder mit einer anderen Stream-ID meldet und seit mindestens 15 Minuten kein Zuwachs im Bucket erfolgte (auch ein noch gepufferter Zuwachs zählt). Das Merge läuft unabhängig davon, ob Statistikfenster vorhanden sind. Die Bucket-Nummer rotiert vor dem D1-Aufruf, sodass verspätete Zähler in den nächsten Batch gelangen. Pro Batch gehen höchstens die 1.000 häufigsten Wörter in fünf D1-Anweisungen (vier Schreibvorgänge und ein bestätigendes SELECT) in die Baseline; Marker je Stream und Batch machen Wiederholungen idempotent. Je Wort speichert die Baseline nur Gesamtzahl und letzten Zeitpunkt.
- Ein erfolgreicher Merge löscht nur seinen DO-Bucket. Nach 24 Stunden ab akzeptiertem `stream.offline` oder erkannter Offline-Zeit löscht der nächste Statistik-Alarm sämtliche Streamdaten unabhängig von D1-Erfolg. Die Baseline hält pro Kanal unbegrenzt die 5.000 häufigsten Wörter. Ein Fünf-Minuten-Alarm schreibt außerdem je geändertem Statistikfenster einen absoluten D1-Upsert; die Wortzählung verursacht keine DO-SQL-Schreibvorgänge pro Nachricht.
- EventSub-IDs für `channel.chat.message` werden im DO nach Zeit für das gesamte Ingress-Replayfenster gespeichert: zehn Minuten plus beidseitige 30-Sekunden-Uhrabweichung. Sie werden nur nach Alter entfernt; selbst 150 Nachrichten pro Sekunde ergeben über elf Minuten rund 99.000 kleine SQLite-Zeilen. Der ID-Anspruch passiert vor dem Dispatch. Wenn danach die Verarbeitung fehlschlägt, wird eine Wiederholung übersprungen; das bekannte Claim-before-dispatch-Verlustfenster entspricht dem vorherigen D1-Belegverhalten. Andere EventSub-Typen behalten ihre D1-Belege.
- Die stündliche BELABOX-Wartung rollt vor der 30-Tage-Löschung abgeschlossene Minuten in permanente Fünf-Minuten-Fenster je Kanal und Stream. Fensterstarts werden als UTC-Epoch-Millisekunden gespeichert und sind durch 300.000 teilbar; jedes Fenster enthält Bitrate-Min/Max, gewichteten Mittelwert, P10 aus Minutenmittelwerten, RTT-Mittelwert, Paketverlustdelta und Stichprobenzahl. Pro Lauf werden höchstens 64 Fenster (Schreibbudget gegen das tägliche D1-Limit) verarbeitet. Minuten ohne Roll-up bleiben erhalten und werden in späteren Läufen verarbeitet.
- Drei aufeinanderfolgende Abruffehler erzeugen einmal `belabox.fetch_failing`; der erste folgende Erfolg erzeugt einmal `belabox.fetch_recovered`. Beide Einträge enthalten nur einen festen Grundcode. Abruffehler werden normal gespeichert; vorübergehende D1- oder Secret-Lesefehler planen ohne Fehlerdetails einen weiteren Versuch spätestens nach 60 Sekunden. Der Alarmhandler wirft diese Fehler nicht in den Host zurück.
- Änderungen an Streamzustand, Aktivierung, Einstellungen und URL gleichen den Alarm nach dem Speichern mit dem aktuellen Streamzustand ab. Ein Fehler bei dieser nachgelagerten Abstimmung ändert die erfolgreiche Antwort der bereits gespeicherten Mutation nicht.
- Vor einem öffentlichen Betrieb die aktuellen Cloudflare-Quoten und Wrangler-Dokumentation erneut prüfen.
