# Module

Ein Modul ist ein isolierter Feature-Slice unter `src/modules/<id>/`.

## Pflichtstruktur

```text
src/modules/<id>/
├── contracts/     # öffentliche Typen und fachliche Ein-/Ausgabeverträge
├── domain/        # reine Regeln und Werte ohne Worker-, UI- oder I/O-Abhängigkeit
├── service.ts     # Anwendungsfälle; orchestriert Domain und Repository
├── repository.ts  # kleines Interface für dauerhafte Daten
├── adapters/      # konkrete D1-, Durable-Object- oder externe Adapter
├── overlay/       # optionale schlanke Overlay-Ansicht mit strikten Bundle-Grenzen
└── panel/         # Panel-Ansicht für Formulare und Bedienung
```

`contracts/` beschreibt, was das Modul nach außen anbietet. `domain/` kennt keine Cloudflare-Bindings und kein React. `service.ts` verbindet die fachlichen Regeln mit dem Repository-Interface. `repository.ts` beschreibt nur die benötigte Persistenz. `adapters/` enthält die Infrastrukturimplementierungen. `overlay/` und `panel/` rendern und sammeln Eingaben, greifen aber nur über die jeweils beschriebenen Grenzen auf den Rest des Moduls zu.

`overlay/` enthält ausschließlich die möglichst kleine Overlay-Ansicht. Dort darf kein Worker-, Service-, Repository- oder Adaptercode und kein Zod importiert werden. `panel/` enthält Formulare und Bedienung; dort sind Zod für Formularvalidierung und Zugriffe auf `service.ts` für das Auslösen von Anwendungsfällen erlaubt. Worker-, Repository- und Adaptercode bleibt auch dort verboten. Das wird durch ESLint geprüft.

Eine Panel-Ansicht rendert keine eigene Überschrift mit dem Modulnamen. Der
Host trägt Name, Kennung und Kurzbeschreibung im Eigenschaften-Inspektor; die
Ansicht beginnt direkt mit ihrem fachlichen Inhalt.

## Trockenlauf (`dryRunChatMessage`)

Module, die Chatnachrichten verarbeiten, können `dryRunChatMessage` anbieten.
Der Host übergibt dasselbe `ModuleEvent` wie bei der Produktion sowie einen
`ModuleDryRunContext` mit ausschließlich lesenden Fähigkeiten. Implementierungen
sollen den Produktionsservice mit einem lesenden Repository ausführen und dessen
Treffer, Sperrgründe und möglichen Effekte beschreiben. Sie dürfen keine
Mutationen, Alarme, Durable-Object-Aufrufe oder externen Aktionen auslösen.
Schreibversuche gegen `context.DB` werden zur Laufzeit abgewiesen und als
`write_blocked` gemeldet.

### Chatnachrichten verarbeitende Module

Derzeit abonnieren `text_commands`, `faq`, `chat_voting`, `timers`,
`votekick` und `discord` `channel.chat.message`. Textbefehle prüfen Namen, Aliase,
Berechtigungen, Filter und Abklingzeiten und bereiten ihre Antwort oder
Aktionen vor. FAQ wählt den ersten passenden Eintrag und bereitet dessen
Antwort vor. Chat-Abstimmungen verarbeiten Start-, Hilfe- und Endbefehle und
zählen passende Stimmen für die laufende Abstimmung. Votekick verarbeitet
Startbefehle und Stimmen; jede Chatnachricht kann außerdem einen laufenden
Votekick finalisieren.

`timers` hat keinen Nachrichtenhandler: Der Host zählt Chataktivität für
zeitgesteuerte Nachrichten. Der Trockenlauf meldet das Modul deshalb mit
`status: "silent"` und `reasonCode: "activity_tracking"`. The `clips` module
subscribes to `channel.chat.message`, checks the configured role and channel
cooldown for `!clip`, and only posts its configured message after Twitch
confirms the clip is available.

Abstimmungs- und Votekick-Auswertungen führen dieselben Produktionsservices
mit simulierten Schreibadaptern aus. Laufende Ballot- und Aktivitätsdaten
kommen aus reinen Durable-Object-Snapshots. Der Trockenlauf liest den D1- und
Ballot-Zustand zu Beginn einmal ein und wertet ausschließlich diesen Snapshot
aus; Auswertung und Bericht verwenden dieselben gelesenen Werte. Änderungen,
die während der Anfrage parallel eintreten, sind außerhalb dieses Trockenlaufs
und werden erst beim nächsten sichtbar. Der Trockenlauf öffnet oder ändert
keinen Ballot, schreibt keine D1- oder Durable-Object-Daten und plant keinen
Alarm.

### Hülle und Bauteile der Panel-Ansicht

Die äußerste Ansicht liegt in `.module-stack` (normalerweise als `<section>`
mit `aria-label`). Diese Hülle ist die Gestaltungskonvention des Hosts: Sie
vererbt die Regeln für Beschriftungen, Eingabefelder, Textareas, Selects und
Hinweise an die Modul-Ansicht. Ohne `.module-stack` bleibt eine neue Ansicht
unformatiert und fällt auf das Browser-Standardaussehen zurück. Panel-Autoren
übernehmen außerdem die Regeln aus [DESIGN.md, „Stabile Layouts"](../../DESIGN.md#stabile-layouts):
Statuswechsel belegen reservierte Zeilen oder erscheinen als Toast-Overlay,
und Lade-, Leer- und Fehlerzustände behalten dieselbe Mindesthöhe.

Eine Konfigurationsfläche teilt ihren Inhalt in `.config-section`-Abschnitte.
Jeder Abschnitt beginnt mit einer Überschrift in `.section-heading`, die von
einer Haarlinie getrennt wird; Container-Karten gehören nicht zu dieser Welt.
Felder nutzen die gemeinsamen Komponenten aus `src/dashboard/ui` (`Field`,
`Select`, `UnitInput`, `SwitchRow`).

Für wiederkehrende Panel-Inhalte stellt `src/dashboard/ui` `InspectorSection`,
`InspectorFieldRow`, `InspectorActions`, `ActionMenu`, `Badge` und `FilterBar`
bereit. Inspektorabschnitte verwenden kurze Haarlinien-Überschriften;
Feldzeilen setzen das Label links und füllen die rechte Kontrollspalte. Hilfen
stehen am Info-Symbol, Speichern und Verwerfen bleiben am Inspektorfuß, und
zerstörende Handlungen stehen an ihrem Objekt: als letzter roter Menüpunkt nach
einer Trennlinie bei einer Zeile oder ohne eigene Überschrift im
`InspectorActions`-Fuß des geöffneten Objekts als roter Knopf. Zerstörende
Aktionen fragen mit `ConfirmDialog` nach; der Titel nennt das Objekt als Frage,
die Beschreibung nennt in einem Satz die Folge und die Bestätigung nennt Verb
und Objekt. Entwurfsschritte bleiben neutral und ohne Nachfrage. Gesperrte
Aktionen bleiben für Operatoren sichtbar und deaktiviert; der Grund steht einmal
am Abschnitt. Tabellen zeigen
Status-Badges; ihre Spalten folgen dem Inhalt und kurze Werte werden nicht
abgeschnitten. Module importieren diese Bauteile und den Toast-Helfer aus dem
UI-Seam; UI-Bauteile kommen aus dem Kit und nicht aus Feature-Modulen:

```ts
import { notify } from "../../../dashboard/ui";

notify({ tone: "success", message: labels.saved });
```

Der Toast-Host sitzt einmal im Dashboard-Shell; der Host enthält keine
modulabhängigen Sonderfälle.

Eine Tabelle mit wählbaren Zeilen und ihrem Inspektor verwendet das gemeinsame
`ListDetail`: Die Ansicht übergibt `list` und `inspector`, die Komponente hält
Reihenfolge und Layout konsistent. Ab 1280 px steht der 592-px-Inspektor rechts
neben der Liste; darunter öffnet er als überlagernde Fläche mit bis zu 480 px
Breite. Auf kleinen Viewports bleibt die Seite selbst in der Viewportbreite.
Ein Anlegen-Formular belegt dieselbe Fläche wie der Zeileninspektor; beide
schließen sich gegenseitig aus. Die Ansicht stellt Tabellen, Plus-Knopf,
Überschrift sowie Lade-, Fehler- und Leerzustand bereit. Inspektor wie Formular
beginnen mit dem gemeinsamen Kopf (Titel, optionale Kennung in Mono,
Schließen-Taste) und verwenden denselben Schließen-Rückruf für Taste und
Escape. Die Auswahl bleibt beim Nachladen bestehen, solange die Zeile noch
existiert. Zerstörende Handlungen folgen dem Muster am Objekt und bestätigen
mit `ConfirmDialog`. Eine Liste fehlender Berechtigungen ist kein Inspektor und
trägt `.sub-inspector` nicht.
## Registrierung

1. Das Modulverzeichnis mit der Pflichtstruktur anlegen.
2. Einen `BotModule`-Wert definieren. Pflicht sind `id`, `navigationCategory`,
   `settingsSchema` und `defaultSettings`; alles andere (EventSub-Typen,
   `handleEvent`, Routen, Panel, Overlay-Elemente, Alarme, Secrets-Nutzung)
   kommt nur bei Bedarf dazu. Jedes Feld ist in `src/modules/contract.ts`
   dokumentiert; der Contract ist die Quelle, dieser Leitfaden erklärt, wann man
   welches Feld braucht.
3. Genau diesen Wert in `src/modules/registry.ts` in `MODULES` eintragen. Das ist
   die einzige globale Kenntnis aller Module; die Reihenfolge bestimmt auch die
   Dispatch-Reihenfolge je Ereignis.
4. Prüfen: `pnpm run check`.

Die Registry validiert beim Laden und bricht bei Verstößen ab: Overlay-`kind`
mit Modulpräfix und eindeutig, Ereigniszeit-Kennungen (`^[a-z][a-z0-9_]*$`,
zweisprachiges Label), punktgetrennte Variablennamen, eine Variablengruppe sowie
zweisprachige Picker-Texte für jede deklarierte Variable.

Optionale Lebenszyklusfelder: `defaultEnabled` (neue Kanäle erhalten das Modul
aktiviert; Bestandskanäle brauchen eine Backfill-Migration), `mandatory` mit
`mandatoryReason` (nicht abschaltbar), `broadcasterScopes` (Zustimmung, die der
Host vor dem EventSub-Abo prüft), `onEnable` (einmalige Initialdaten),
`scheduledMaintenance` (stündliche Aufräumarbeit) und `variableReferences`
(Kanalvariablen in eigenen Daten; für Einstellungen genügt
`settingsVariableReferences(moduleId, fields)`).

Modules that mutate one persisted scheduler from alarms, activation changes,
stream transitions, and point-round lifecycle callbacks can set
`serializeLifecycleMutations`. The ChannelObject routes those callbacks through
one per-channel queue; each callback must still re-read persisted state after
entering the queue.

## Wie ein Modul zu seinem Ereignis kommt

`handleEvent` ist der fachliche Einstiegspunkt. Es beschreibt weiterhin in
`ModuleResult.actions`, was geschehen soll, und führt Chataktionen nicht selbst
aus; der Host führt sie aus und protokolliert ihren Ausgang. Für Module mit
eigenem Zustand erhält der Einstiegspunkt zusätzlich den
`ModuleExecutionContext`: Er enthält den D1-Binding und eine vom Host erzeugte,
kanalgebundene Mutationsautorisierung. Das Modul kapselt den Bindingzugriff in
seinem Adapter und kennt weder `channel_members` noch die Sitzungsprüfung.
Das Modul begründet Handeln oder Nicht-Handeln mit `diagnostics` (Entscheidung
0004).

Ein Ereignis erreicht ein Modul nur, wenn alle drei Bedingungen gelten: Das
Modul ist in diesem Kanal aktiviert, es steht in `MODULES`, und der Abo-Typ
steht in seinen `eventSubTypes`.

Der Zielkanal kommt aus dem geprüften Ereignis und wird dem Modul in
`ModuleEvent.channelId` mitgeteilt. Der Host löst außerdem den Akteur anhand
von `channel_members` auf und übergibt `actor` mit User-ID, Login und Rolle.
Eine Rolle `null` bedeutet, dass der Nutzer kein Mitglied dieses Kanals ist;
`actor: null` bedeutet nur, dass der Payload kein `chatter_user_id` trägt: Der
Host wertet ausschließlich dieses Feld aus. Ein Raid-Ereignis enthält
`from_broadcaster_user_id`, erhält aber trotzdem `actor: null`. Wer
Berechtigungen aus `actor` ableitet, darf `null` daher nicht als „kein Nutzer
beteiligt“ lesen.
Bei `channel.chat.message` leitet der Host zusätzlich aus den Twitch-Badges
den eigenständigen `ModuleEvent.chatStatus` ab. `founder` zählt dabei als
`subscriber`; `moderator` und `broadcaster` erfüllen auch niedrigere Stufen.
Ereignisse ohne Chatbezug tragen dort `null`. Ein Modul kann keinen anderen
Kanal angeben — die Mandantentrennung liegt beim Host.

Wirft `handleEvent`, hält das weder den Worker noch die übrigen Module auf. Der
Fehler landet als `host.module.error` im Ereignisprotokoll.

Ein Modul beschreibt gewünschte Aktionen in der geordneten Liste
`ModuleResult.actions`; die Reihenfolge bleibt erhalten, neue Aktionsarten kommen
additiv hinzu. Es gibt `chat`, `announcement`, `shoutout`, `timeout`, `ban` und
`overlay`; das Modul führt keine davon selbst aus. Ausgabeziele,
Ausgabegrenze und Moderation stehen unter „Contract-Fähigkeiten“.

Zusätzlich meldet ein Modul eine fachliche Entscheidung über das Feld
`diagnostics`. Das gilt auch dann, wenn es keine Aktion erzeugt. So kann der
Host erklären, warum eine Aktion bewusst unterblieben ist.

```ts
return {
  actions: [{ kind: "chat", text: "Danke für den Raid!", target: "source_only" }],
  diagnostics: [{
    code: "shoutout.suppressed",
    detail: { reason: "raid_detected", viewers: 8, threshold: 10 },
  }],
};
```

`code` ist eine stabile, maschinenlesbare Kennung. `detail` enthält nur die
kleinen Werte, die den Grund erklären, und wird vom Host als JSON gespeichert.
Das Modul schreibt weder selbst in `event_log` noch verwendet es eine
Logging-API. Das Modul begründet Nicht-Handeln. Der Host kennt Kanal, Modul,
`triggerId`, auslösenden Nutzer und Zeitpunkt und protokolliert Handeln und
dessen Ausgang mit host-erzeugten Diagnosen wie `host.chat.sent` oder
`host.shoutout.failed` samt Ursache. Die Schreibfunktion
fügt nur ein; Aufbewahrungsfrist und Zeilenlimit setzt die geplante Wartung
(`scheduled`) separat durch.

### Raids

Das Raid-Modul sendet Shoutout und Willkommensgruß standardmäßig sofort und in
dieser Reihenfolge. Die Einstellungen können Reihenfolge, Wartezeit vor der
ersten Aktion und Abstand vor der zweiten Aktion ändern; verzögerte Aktionen
laufen als eigene Modulalarme mit gespeichertem Text und Ziel. Sie werden bei
offline gegangenem Stream oder deaktiviertem Modul übersprungen. Einen wegen
Twitchs Abklingzeit abgelehnten Shoutout versucht BroBot einmal nach zwei
Minuten erneut.

Der Host mountet registrierte Modulrouten kanalbezogen unter
`/api/channels/:channelId/modules/<id>`. Textbefehle stellen dort die
CRUD-Routen unter `/commands` bereit. Die Host-Middleware prüft Session,
CSRF und Mitgliedschaft und gibt dem Modul anschließend den Akteur, eine
SQL-gebundene Mutationsautorisierung und eine vorbereitete Audit-Funktion für
Moduldatenänderungen weiter. Das Modul entscheidet selbst, ob es diese
Funktion nutzt; der Host erzwingt sie nicht rückwirkend.

Das optionale Feld `panel` ist eine Funktion, die ein `import()`-Promise
zurückgibt. So kann Vite für die Panel-Ansicht einen eigenen Chunk schneiden;
ein deaktiviertes Modul kostet im Panel-Bundle null Bytes. Panel-Ansichten
erhalten über `ModulePanelProperties` den bereits geprüften `channelId`.

## Contract-Fähigkeiten

Jeder Abschnitt nennt Zweck, Einsatz, ein kurzes Beispiel und die Grenzen.
Architekturhintergrund (Durable Objects, Datenfluss) steht in
[`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) und wird hier nicht
wiederholt.

### Vorlagenvariablen, Value-Provider und `nextChangeAt`

**Zweck:** Ein Modul stellt Werte für Chattexte, Textblöcke und Overlays
bereit, ohne Vorlagentexte selbst zu rendern.

**Einsatz:** Deklarieren über `templateFields` (je Einstellungsfeld),
`templateVariableCatalog` (statisch, Pflicht bei `templateVariables`) oder
`templateVariables(db, channelId)` (dynamisch), dazu `templateVariableGroup` und
zweisprachige `picker`-Texte. Auflösen über `resolveTemplateValues(names,
context)`; parametrisierte Werte wie `{currency.convert USD EUR}` über
`resolveTemplateParameter`. `templateUnavailableText` ist der zweisprachige
Rückfalltext.

```ts
templateVariableGroup: { label: { de: "Sonne", en: "Sun" }, icon: { paths: ["M12 3v3"] } },
templateVariableCatalog: [{ name: "sun.set", maxLength: 5, sample: "20:41", picker }],
resolveTemplateValues: async (names, context) => {
  const location = await context.channelLocation();
  return location === null ? {} : { "sun.set": formatSunset(location, context.now) };
},
```

**Grenzen:**

- Neue Variablen sind **punktgetrennt** (`{sun.set}`, `{weather.temp}`). Bare
  Namen sind Textblöcke aus `text_library` (nur dort mit
  `templateVariableNamespace: "text_blocks"`) oder bereits reservierte
  Host-Namen; die Registry lehnt alles andere ab.
- Der Host extrahiert die Namen aus dem Originaltext, fragt nur zuständige
  Provider ab und rendert genau einmal. Eingefügte Werte werden nie erneut als
  Vorlage gelesen; ein Provider liefert nur Name-zu-Zeichenketten-Zuordnungen.
- Kontextwerte kommen aus `ModuleTemplateValueContext` (`channelLocation`,
  `channelTimeZone`, `channelInfo`, `mode`, `secrets` nur lesend,
  `externalFetchBudget`); `mode` unterscheidet `chat`, `preview` und `overlay`.
  Vorschau und Overlay dürfen keinen Zustand schreiben (z. B. keine
  gespeicherte Zufallsauswahl).
- `{date}`, `{time}` und zeitabhängige Bedingungen nutzen die Kanalzeitzone.
- **`nextChangeAt`:** Zeitabhängige Overlaywerte liefert
  `resolveOverlayTemplateValues` als `{ available, targetAt?, targetAts?,
  nextChangeAt? }`. `nextChangeAt` ist der UTC-Zeitpunkt (ISO), ab dem sich der
  Wert ändern kann; der Overlay-Host baut den Text dann neu auf. Browserseitig
  formatierte Werte (Countdowns) werden zusätzlich in
  `dynamicTemplateVariableNames` genannt. Bedingungen melden den Zeitpunkt über
  `addTemplateConditionNextChangeAt` bzw. `resolveTemplateConditionTransitions`.
  Der Host kennt dabei keine Modulnamen.
- Bedingungen für Textblockvarianten: `textBlockConditions` (oder
  `textBlockConditionsForChannel`) mit punktgetrennter Kennung; der aktuelle Wert
  kommt aus `resolveTemplateConditions`, `timeDependent: true` markiert
  zeitabhängige Werte.
- `templateUsageSources` meldet eigene Vorlagentexte für die generische
  Nutzungsanzeige; Module fragen dafür keine Tabellen anderer Module ab.
- Host-Variablen (`src/template-variables.ts`) und Modulvariablen: Eine
  Modulvariable darf innerhalb der Felder des Moduls einen gleichnamigen
  Systemnamen überlagern; Kanalvariablen liegen immer im Namensraum `var.`.
- BELABOX stellt seine Relay-Werte unter `belabox.*` bereit. Der Intervallmodus
  liest ausschließlich den normalisierten D1-Status; der Modus „bei Bedarf“
  darf über den lesenden Secret-Contract ein frisches Sample abrufen. Fehler
  und überalterte Samples lösen den zweisprachigen Rückfalltext aus. Das
  gespeicherte Sample enthält nur normalisierte Messwerte, die Summe der
  Paketverlust-Deltas sowie Anzeigephase und Beginn der laufenden Störung;
  Relay-Rohantwort und Stats-URL werden nie persistiert.

Der Host stellt `/api/channels/:channelId/template-variables` für die
Variablenpicker und `/api/channels/:channelId/games?q=...` für die
Twitch-Kategoriesuche bereit; Module nutzen diese Routen statt die eines
Geschwistermoduls aufzurufen. Eigene Einstellungen eines Moduls gehören auf
dessen Seite (`panel` oder `settingsEditor`), nicht in die Kanaleinstellungen.

### Ereigniszeiten (`eventTimeSources`)

**Zweck:** Ein Modul nennt Zeitpunkte, auf die andere Module planen können
("vor der nächsten Werbepause"), ohne einander zu kennen.

**Einsatz:** `eventTimeSources: [{ id, label: {de, en}, resolve }]`. `resolve`
liefert die künftigen Zeitpunkte als ISO-Strings. Verbraucher rufen
`ModuleAlarmContext.resolveEventTimes(now)` bzw. in Routen `listEventTimeSources`
und `resolveEventTimes` auf; die Kennung erhält vom Host einen Namensraum
(`<moduleId>.<id>`).

```ts
eventTimeSources: [{
  id: "next_ad_break",
  label: { de: "Nächste Werbepause", en: "Next ad break" },
  resolve: async ({ DB, channelId, now }) => (await nextAdAt(DB, channelId, now)) ?? [],
}],
```

**Grenzen:** Nur Zeitpunkte in der Zukunft liefern, keine Modulkennung im
Label. Ändert sich eine Quelle oder die Kanalzeitzone, ruft der Host
`onScheduleInputsChanged` der betroffenen Alarmdefinitionen mit
`event_times` bzw. `channel_time_zone` auf; Verbraucher planen dort neu.

### Werbung (`ads`)

Chat-Vorwarnung und Overlay-Karten teilen einen Alarm. Karten sind zunächst
ausgeschaltet; bei Aktivierung sind die Marken fünf und eine Minute vor der
Werbepause gewählt. Snooze und neue Zeitpläne planen nur Marken der aktuellen
Werbung. Die optionale Abschlusskarte wird aus Startzeit und Dauer des
EventSub-Ereignisses geplant. Der Countdown im Overlay bietet Text, Ring und
Balken; bestehende Textkonfigurationen bleiben im Textstil.

### Inhaltsprüfung (`validateTemplateContent`)

**Zweck:** Ein Verbraucher von Textblöcken (etwa FAQ oder Timer) kann Änderungen
an einem bereits verwendeten Block ablehnen, ohne dass die Textbibliothek ihn
oder seine Tabellen kennt.

**Einsatz:** `validateTemplateContent({ DB, channelId, candidate,
registeredVariables })` liefert eine Liste von `{ reason: "input_dependent",
consumerName }`. Der Host ruft die Prüfung beim Anlegen und Bearbeiten eines
Textblocks mit dem vorgeschlagenen Inhalt auf (in Routen über
`validateTemplateContentMutation`); die Textbibliothek übersetzt die Gründe in
eine lokalisierte Fehlermeldung.

**Grenzen:** Nur maschinenlesbare Gründe und der Name des betroffenen Eintrags,
keine Texte. Eine leere Liste bedeutet "zulässig".

### Chat-Ausgabeziele und Namensnennung

**Zweck:** Chatausgaben wählen, ob sie bei Shared Chat in allen Chats oder nur
im Quellchat erscheinen.

**Einsatz:** `chat` und `announcement` setzen `target: "all_chats"` oder
`"source_only"`; Antworten (`replyToMessageId`) dürfen zusätzlich
`"where_asked"`. Für neue Einträge ohne eigenes Ziel verwendet der Host das
kanalweite Standard-Chat-Ziel; vorhandene Ziele bleiben erhalten. Ohne
Kanalvorgabe gilt `source_only`. In Panels bietet `ChatTargetField` das
Zielmenü (zweisprachig, mit Infoknopf); in
`SettingsEditorSpec` gibt es dafür ein eigenes Bauteil.

Für ein manuell gewähltes Twitch-Konto verwenden Host und Modulpanels
`TwitchUserField` aus dem Dashboard-UI-Seam. Das Feld liefert eine aufgelöste
Identität mit Twitch-ID und Login; Modulservices erhalten diese Werte über
ihren eigenen Contract statt selbst nach dem Login zu suchen.

```ts
return { actions: [{ kind: "chat", text, target: "source_only" }], diagnostics: [] };
```

**Grenzen:**

- Module kennen weder Twitchs `for_source_only` noch eigene
  Shared-Chat-Logik; der Host reicht den Quellkanal der Nachricht weiter.
- **Namensnennung:** Meldet ein Provider Quellenangaben
  (`addTemplateValueAttribution`, `ModuleResult.attributions`), ergänzt der Host
  sie einmal je Chatnachricht und zeigt sie bei Textblock-Overlays am Element.
  Das Modul platziert sie nicht selbst.
- **Automatisierungsgrenze:** Automatische Chat-Ausgaben laufen durch eine
  gemeinsame Kanalbegrenzung von höchstens einer Nachricht je fünf Sekunden
  (isolatübergreifend). Event-Aktionen ohne freien Platz werden verworfen, nicht
  vorgemerkt; der Host protokolliert `automated_output_rate_limited`. Als
  automatisch gilt jede Ausgabe, außer das Modul setzt `automated: false`
  (direkt angeforderte Befehlsantworten). Alarme senden über
  `ModuleAlarmContext.sendChat` mit Idempotenzschlüssel; bei Ratenbegrenzung
  liefert es `retryable: true`, der Alarm-Handler wirft dann und der Host
  wiederholt ihn (Timer und Chat-Abstimmung tun das); Nachrichten sind auf
  500 Zeichen begrenzt.
- `onDelivery(delivery)` an einer Chataktion meldet `sent`, `rejected`,
  `ambiguous` oder `not_attempted`, damit ein Modul einen Claim (z. B.
  Abkühlzeit) abschließen oder freigeben kann.

### Host-Moderationsaktionen

**Zweck:** Ein Modul beschreibt eine Moderationsmaßnahme; der Host führt sie über
Twitch Helix mit dem Bot-Token aus (`src/worker/moderation.ts`).

**Einsatz:** `{ kind: "timeout", userId, durationSeconds, reason, onSuccess?,
onFailure? }`. `onSuccess`/`onFailure` sind vorgerenderte Chataktionen; der Host
sendet höchstens eine, bei unklarem Helix-Ausgang keine. Die Hilfen
`rollTimeoutSeconds`, `TimeoutDurationRange` und `formatTimeoutDuration` liegen
in `src/modules/contracts/moderation.ts`.

**Grenzen:**

- Dauer 1 bis 1.209.600 Sekunden, Grund höchstens 500 Zeichen. Der Host schützt
  Broadcaster und Bot, verlangt den gespeicherten Moderatorstatus, beachtet die
  kanalgebundene 429-Abklingzeit und wiederholt nie.
- Bei **Stummschaltung oder Pause** wird die Aktion unterdrückt
  (`channel_muted`, `channel_paused`); der Host prüft das vor und nochmals kurz
  vor dem Helix-Aufruf, weil sich die Kanalsteuerung dazwischen ändern kann.
  Aufheben ist davon ausgenommen.
- Alarme, die eine Maßnahme nachholen, rufen `ModuleAlarmContext.executeTimeout`
  auf (Ergebnis `applied`, `rejected`, `ambiguous` oder `suppressed`). Wer
  zeitversetzt handelt, prüft Aktivierung und Zustand dort erneut, statt der
  Planung zu vertrauen (siehe Alarme).
- Der Aktionstyp `ban` ist im Contract vorhanden, aber **derzeit keinem Modul
  oder Panel angeboten**; nur `timeout` ist offen.
- `ModuleRouteVariables.liftModerationBan(channelId, userId, expected)` hebt eine
  Sperre aus einer Modulroute auf. `expected` (Grund, Dauer, Beginn) sichert ab,
  dass nur der erwartete Timeout aufgehoben wird; Twitch bietet keine bedingte
  Löschung, ein Wechsel direkt zwischen Prüfung und Löschung bleibt daher
  möglich.

### Ballot-Speicher

**Zweck:** Flüchtige, personenfreie Abstimmungen im Channel Durable Object
(Chat-Abstimmung, Votekick), ohne einzelne Stimmen in D1 zu speichern.

**Einsatz:** `context.ballots` (Ereignis, Alarm) bzw. `ballots(channelId)`
(Route) ist bereits an Kanal und Modul gebunden:

```ts
const opened = await context.ballots.open(id, 2, expiresAt, {
  passIf: { yes: 0, no: 1, netAtLeast: 5 },
});
if (opened.status === "busy") return busyResult(opened.moduleId);
const choice = ballotChoiceFromMessage(text, 2);        // null unless a lone digit
if (choice !== null) await context.ballots.cast(id, userId, choice);
const { outcome, counts } = await context.ballots.finalize(id); // passed | expired | open | not_open
```

**Grenzen:**

- **Ein offener Ballot je Kanal**, modulübergreifend: `open` meldet `busy` mit
  der Modulkennung des Besitzers; `hasOpenBallot()` fragt die Sperre ab, damit
  ein Panel den Start deaktivieren und erklären kann.
- Stimmen nur über `ballotChoiceFromMessage(text, optionCount)` (einzelne Ziffer
  1 bis 9, höchstens `optionCount`). Ein Nutzer darf umentscheiden, die letzte
  Wahl zählt. Der Ablaufzeitpunkt liegt höchstens 24 Stunden in der Zukunft.
- Die **Passregel** wird beim Öffnen als Daten (`BallotFinalizeRule`) gespeichert
  und bei `finalize` atomar gegen den aktuellen Stand ausgewertet; ein Modul
  rechnet nie selbst nach.
- `finalize` ist **idempotent**: Wiederholen liefert denselben Ausgang. Ein
  finalisierter Ballot bleibt mit eingefrorenem Zählerstand lesbar und weist
  Stimmen mit `not_open` ab. `close` löscht die Ballotdaten und legt einen
  Wiederholungs-Snapshot für wiederholte Closes ab; erst `acknowledgeClosed`
  (nach dem Persistieren des Ergebnisses) entfernt ihn**. Den
  Kanalplatz gibt bereits die terminale Finalisierung frei, ein anderes Modul
  kann also schon vorher einen neuen Ballot öffnen.
- Gespeichert werden nur Zähler, Revision und je Person ein HMAC; Ergebniszeilen
  in D1 enthalten keine einzelnen Wählerkennungen (Votekick speichert zusätzlich
  Ziel und Initiator und löscht sie nach 14 Tagen). Overlays lesen über
  `ModuleOverlayElementContext.readBallot` ausschließlich den Ballot des eigenen
  Moduls.

### Aktive Chatter (`needsActiveChatters`)

**Zweck:** Schwellen, die von der Zahl aktiver Chatter abhängen (Votekick),
ohne dass jedes Modul Chatverläufe mitschreibt.

**Einsatz:** `needsActiveChatters: true` im Modul; dann liefert
`ModuleExecutionContext.activeChatters` `count(windowMs)` (verschiedene Chatter
im Fenster) und `seen(userId)` (erster und letzter Aktivitätszeitpunkt).

```ts
const active = await context.activeChatters.count(10 * 60_000);
const threshold = Math.max(minNetYes, Math.ceil(active * share));
```

**Grenzen:** Der Host speichert Aktivität nur, solange mindestens ein Modul mit
dieser Deklaration im Kanal aktiviert ist. Das ist ein rollendes Fenster pro
Chatter unter einem HMAC mit kanalgebundenem Zufallsschlüssel (spätestens nach
24 Stunden rotiert, dabei werden alle Einträge gelöscht). **Aufbewahrung:** Ein
keyed Host-Alarm löscht Einträge nach 60 Minuten Inaktivität plus
Alarmverzögerung; `stream.offline` löscht sofort. Eine laufende
Chatverarbeitung kann Daten neu anlegen, die der Alarm wieder entfernt.

### Navigation (`navigationCategory`) und Seitenleiste

**Zweck:** Der Host baut die Seitenleiste aus den Modulen; Namen, Texte und
Symbole bleiben beim Modul.

**Einsatz:** Jedes Modul deklariert genau eine `navigationCategory`: `chat`,
`participation`, `twitch`, `data`, `stream` oder `admin`. Der Host gruppiert
aktivierte, berechtigte Module unter den lokalisierten Kategorieüberschriften
(Chat, Teilnahme, Twitch, Daten, Stream und Verwaltung) und nutzt den Modulnamen
als Eintrag. Eigene
`navigationEntries` (`id`, zweisprachiges `label` und `description`, `iconKind`,
`keywords`) ersetzen Namen und Symbol für Seitenleiste und Befehlspalette; sie wählen
keine eigene Kategorie. `panelIcon` liefert Pfaddaten für das Symbol.

**Grenzen:** Die frühere Angabe `group: "channel"` entfällt. `showMainSwitch:
false` am Eintrag blendet den Hauptschalter bei dauerhaft verfügbaren Seiten aus;
`mandatory` mit `mandatoryReason` erklärt, warum ein Modul nicht abschaltbar ist.

### Modul-Secrets (`ModuleSecretAccess`)

**Zweck:** Zugangsdaten eines Moduls (z. B. eine Statistik-URL mit Schlüssel)
liegen verschlüsselt pro Kanal und Modul außerhalb von Einstellungen und
Audit-Payload.

**Einsatz:** Routen erhalten `secrets(channelId)`, Alarme `context.secrets`,
Vorlagenprovider nur `status` und `read`. Schreiben und Löschen laufen als
vorbereitete Statements:

```ts
const write = await secrets.prepareWrite(NAME, value, actor, now);
const audit = prepareModuleAudit({ channelId, moduleId, action: "module.secret.replaced",
  before: null, after: { statsUrl: "replaced" } }, now);
const result = await DB.batch([write, audit]);
if ((result[0]?.meta.changes ?? 0) === 0) return managementDenied(context);
```

**Grenzen:**

- Das Schreib- und Löschstatement trägt die **verwaltende Rollenprüfung** (siehe
  `authorizeManagementMutation`) und gehört **im selben D1-Batch** wie sein
  Audit-Statement; eine nicht berechtigte Rolle ändert null Zeilen. Audit-Werte
  sind nur `replaced` oder `removed`, nie der Klartext.
- `readWithVersion(name)` liefert `{ value, version }`. `version` ist die
  gespeicherte verschlüsselte Hülle: wiederholt sich nie (zufällige IV, auch nach
  Löschen und Neuanlegen), verrät nichts und dient nur dem **Gleichheitsvergleich**
  für abhängige Schreibvorgänge (z. B. ein Testergebnis, das nur zur gelesenen
  Fassung passen darf).
- **Nie loggen, nie zurückgeben:** weder Wert noch `version` in Logs, Fehlern,
  Routenantworten, Audits, Ereignisprotokoll oder Moduldaten. Routen melden feste
  Fehlercodes. Dauert eine Route (Body lesen, Netzwerkabruf), prüft sie die
  Verwaltungsberechtigung vor dem Zugriff auf das Secret erneut, wie `belabox`.
- Overlay-`initialState` hat keinen Secret-Zugriff. Die Host-Verschlüsselung
  bindet Hülle an Kanal, Modul und Name; kopierte Zeilen lassen sich nicht lesen.

### BELABOX-Verlauf

Nur ein verbundener Relay-Poll im Intervallmodus bestätigt den aktuellen
Twitch-Stream als BELABOX-Stream. Ab dieser Messung schreibt das Modul
`belabox_minutes` und hält `belabox_streams` laufend aktuell. Vorherige
Erkennungsproben, Deskstreams und Messungen im Modus „bei Bedarf“ erzeugen keine
Verlaufsdaten. Der kumulative Paketverlustzähler wird als Delta summiert; sinkt
er, zählt der neue Stand als Reset.

Die Live-Panelreihe kommt aus dem begrenzten Zehn-Minuten-Puffer in
`belabox_status`; die Streamreihe kommt aus Minutenmittelwerten. Ein
angenommener `stream.offline`-Übergang finalisiert die Zusammenfassung und
berechnet P10 aus den Minutenmittelwerten. Vor dem Löschen nach 30 Tagen rollt
die Stundenwartung abgeschlossene Minuten in permanente Fünf-Minuten-Fenster
pro Kanal und Stream. Die Fensterstarts werden als UTC-Epoch-Millisekunden
gespeichert und sind durch 300.000 teilbar. Die Fenster enthalten Min/Max,
gewichteten Mittelwert, P10 aus den
Minutenmittelwerten, RTT-Mittelwert, Paketverlustdelta und Stichprobenzahl. Pro
Wartungslauf werden höchstens 64 Fenster (Schreibbudget gegen das tägliche D1-Limit) verarbeitet; noch nicht gerollte
Minuten bleiben bis zu einem späteren Lauf erhalten. Streamzusammenfassungen
und Fenster bleiben unbegrenzt, weil sie aggregiert sind und keine
Personendaten enthalten (Entscheidung 0003). Routenabfragen binden
`channel_id`; `/history` liefert pro Messpunkt nur numerische Werte.

### Kanalstatistiken, Stream-Timeline und Wortbaseline (#557/#558/#559)

Das verpflichtende `statistics`-Modul abonniert `channel.chat.message`,
`stream.online`, `stream.offline` und `channel.update` für jeden Kanal. Es zählt im Channel
Durable Object Nachrichten und Emote-Fragmente, ohne je Nachricht eine
D1-Zeile zu schreiben. Die Fenster beginnen an UTC-Vielfachen von 300 s
(`window_start = floor(t / 300 s) * 300 s`). Das DO hält je Fenster absolute
Nachrichten- und Emote-Zähler. Jede Zeile beschreibt das vollständige
UTC-Epoch-Fenster; Streamstart und Streamende ergeben sich aus dem ersten und
letzten Fenster mit der Stream-ID (Fünf-Minuten-Präzision), die Stream-Timeline
(#558) liefert nur Ereignisse, Titel und Kategorie. Online-/Offline-Flaps im
selben Fenster zählen in denselben Zustand.

Ein einzelner keyed Alarm läuft alle fünf Minuten, solange der Stream online
ist oder Fensterzustand im DO liegt. Er speichert absolute Werte für geänderte,
abgeschlossene Fenster per Upsert. Erfolgreich geschriebene Fenster bleiben
dirty, bis D1 bestätigt; ein Retry schreibt daher dieselben oder größere
Zähler. Viewer- und `chatters`-Werte sowie `active_chatters` werden einmal an
der Fenstergrenze erfasst und mit dem Fenster gespeichert, damit Retries sie
wiederverwenden. Zuschauer kommen aus Helix Get Streams, `chatters` ist `total`
aus Get Chatters mit Bot-Token und `moderator:read:chatters`. Nicht verfügbare
Quellen bleiben `NULL`. Ein bereits laufender Stream wird durch Zustandswiederherstellung
oder die nächste gezählte Chatnachricht neu eingeplant.

DO-Fensterzustand wird nach einem letzten Schreibversuch gelöscht, wenn
`window_end + 60 Minuten < Alarmzeit`. Ein D1-Ausfall länger als 60 Minuten
kann deshalb ungeflushte Fenster verlieren. `active_chatters` ist die
ungefähre Anzahl unterschiedlicher Chatter, die in den fünf Minuten vor der
Fenstergrenze im bestehenden rollierenden Chatter-Tracking gesehen wurden;
ein Fenster ohne Abtastung an seiner Grenze hat `NULL`. Es gibt
keine per-window Personen-Hashes oder neue personenbezogene Speicherung.
`channel_statistics` enthält nur Summen und wird unbegrenzt aufbewahrt; beim
Löschen des Kanals greift `ON DELETE CASCADE` (Entscheidung 0003, Abschnitt 6).

#### Streams-Seite (#574)

Die lazy geladene Modulansicht zeigt Streams mit Kennzahlen und einem
Fünf-Minuten-Verlauf. `GET /api/channels/:channelId/modules/statistics/streams`
liefert höchstens 50 Einträge (Standard 20) mit undurchsichtigem Cursor. Das
Panel hält die geladenen Seiten in einer Infinite Query; eine Aktualisierung
baut die Kette ab Seite eins neu auf, sodass keine Streams zwischen den Seiten
fehlen. Die Liste gruppiert ausschließlich Fenster mit nicht-NULL `stream_id`; ein Stream
ohne Timeline-Start bleibt sichtbar, solange Statistikfenster vorliegen. Der
Zeitraum beginnt mit `window_start` des ersten Fensters und endet fünf Minuten
nach `window_start` des letzten Fensters. Start und Ende haben daher
Fünf-Minuten-Präzision. Timeline-Ereignisse gehören zum Stream, wenn
`occurred_at` einschließlich des Endzeitpunkts im Fensterzeitraum liegt; der
Vergleich berücksichtigt neun Nachkommastellen. Teilen zwei Streams denselben
Fünf-Minuten-Bucket, kann ein Ereignis dieses Buckets bei beiden erscheinen.
Titel und Kategorien verwenden die letzte Metadatenbeobachtung vor dem Start
als Seed und danach die Beobachtungen im Fensterzeitraum.
`GET /api/channels/:channelId/modules/statistics/streams/:streamId` liefert die
vollständigen Fenster dieses Streams, passende Timeline-Ereignisse und
BELABOX-Bitratefenster im Fenster-UTC-Zeitraum. Emote-Spitzen werden über
`detail.windowStart` einem Streamfenster zugeordnet; ihr Ereigniszeitpunkt liegt
am Fensterende. Drops entstehen aus einem Offline-Ereignis und einem folgenden
Online-Ereignis innerhalb von zehn Minuten, sofern beide im Fensterzeitraum
liegen.
BELABOX-Stream-IDs werden dafür nicht mit Twitch-IDs verglichen. Antworten
enthalten nur Aggregate und Stream-Metadaten.

Die Stream-Auswahl gruppiert alle `channel_statistics`-Fenster des Kanals nach
`stream_id`, ordnet nach dem letzten `window_start` und wendet den Cursor auf
diese Stream-Auswahl an. Diese Gruppierung scannt alle Statistikzeilen des
Kanals, da kein vorhandener Index die Gruppierung und Reihenfolge abdeckt. Für
die ausgewählten Streams werden danach alle Fenster gelesen, damit Seiten keine
Teilaggregate liefern. Timeline-Abfragen nutzen vorhandene Kanal-/Zeitindizes
und lesen nur den Fensterzeitraum. Zusätzlich liest die Metadatenabfrage die
letzte Beobachtung vor dessen Beginn. Detailfenster lesen nur die Zeilen der
angefragten Stream-ID.
Das Seitenlimit begrenzt Antwort und Zahl ausgewählter Streams, nicht deren
Dauer oder Zahl der Fünf-Minuten-Fenster. Die Ansicht formatiert Zeitpunkte in
der Kanalzeitzone aus den Kanaleinstellungen.

#### Trends-Seite (#575)

Der Navigationseintrag „Trends“ öffnet dieselbe Statistikmodulansicht mit der
eigenen Modul-Seitenkennung. `GET /api/channels/:channelId/modules/statistics/trends?weeks=4|12|52` ist wie die
Streams-Routen nur für Kanalmitglieder verfügbar; ohne Parameter gilt ein
Zeitraum von zwölf Wochen. Die aktuelle Periode ist `[now − weeks, now)`, die
Vergleichsperiode ist die gleich lange direkt davor. Fenster bleiben
Fünf-Minuten-Daten: Streamstunden summieren Fensterdauer, Viewer-Mittel lassen
`NULL`-Stichproben aus, und Nachrichten pro Minute teilen die Nachrichtensumme
durch die beobachteten Fensterminuten.

Beide Perioden verwenden die Streamableitung aus `streams-domain.ts` auf den
Fenstern ihrer jeweiligen Periode. Wochen werden nach ISO-Wochen (Montag bis
Montag) in der Kanalzeitzone gebildet; auch Wochen ohne Fenster stehen im
Ergebnis. Für die Start-Heatmap zählen Wochentag und Stunde des ersten Fensters
eines Streams in der Periode, ebenfalls lokal im Kanal. Wiederholte Stunden bei
der Zeitumstellung bleiben dieselbe lokale Startstunde.

Kategorien stammen aus `channel_metadata`. Für jedes Fünf-Minuten-Fenster wird
die aktive Metadatenbeobachtung zeitlich angewendet: Stunden und Nachrichten
werden proportional zu den Abschnitten je Kategorie geteilt; vorhandene
Viewer-Stichproben werden nach Abschnittsdauer gewichtet. Ein Stream zählt pro
Kategorie höchstens einmal. Das hält Kategorienwechsel innerhalb eines
Fensters abgebildet, obwohl die Chat- und Viewerwerte selbst nur auf
Fensterpräzision vorliegen.

Der Leseweg führt eine indizierte `channel_statistics`-Bereichsabfrage über
beide Perioden aus und begrenzt damit den Scan auf höchstens 104 Wochen (bei
vollständiger Belegung rund 209.664 Fünf-Minuten-Zeilen). Eine einzelne
Timeline-Abfrage liest Metadaten im selben Zeitraum plus genau eine vorherige
Beobachtung als Seed; eine kleine Kanalabfrage liefert die Zeitzone. Die
`(channel_id, window_start)`-Primärschlüsselreihenfolge deckt den Statistik-
Zeitbereich ab. Die Antwort enthält nur Aggregate und Kategoriebezeichnungen.

Für die Themen-Erkennung tokenisiert das DO ausschließlich Textfragmente und
zählt Wörter je Stream. NFKC-Normalisierung, Kleinschreibung und das Entfernen
von Satzzeichen, Links, Mentions und Emote-Codes laufen vor einer gepflegten
deutschen/englischen Stopwortliste; Emote-, Mention- und Cheermote-Fragmente
werden übersprungen. Tokens mit weniger als drei oder mehr als 40 Zeichen,
Zahlen und Stopwörter werden ausgelassen; kombinierende Unicode-Zeichen
bleiben in Wörtern erhalten. Jedes normalisierte Wort zählt höchstens einmal
pro Nachricht über alle Textfragmente hinweg, maximal 20 verschiedene Wörter
pro Nachricht. Nachrichten, Nutzernamen und Mentions werden nicht gespeichert.

`excludedLogins` ergänzt die Vorschlagsliste verbreiteter Chatbots um weitere
Twitch-Logins; `!`-Nachrichten und BroBot bleiben unabhängig davon
ausgeschlossen. Mit `countWordsOncePerPerson` zählt jedes Wort je Person
höchstens einmal in einem Fünf-Minuten-Fenster. Beide Einstellungen gelten ab
dem Speichern für neue Nachrichten. Die Zuordnung aus Personen-ID und Wörtern
liegt nur flüchtig im Durable Object und wird beim Fensterwechsel gelöscht.
Sie ist auf 50.000 Paare begrenzt; weitere Paare werden wie bisher gezählt.

Das DO puffert Wortzähler in einer instanzgebundenen Map und schreibt sie erst
beim Fünf-Minuten-Statistik-Alarm mit mehrzeiligen SQLite-Upserts. Eine Eviction
vor dem Alarm kann ungefähr das ungeflushte Intervall verlieren. Je Stream
speichert das DO höchstens 20.000 verschiedene Wörter und erhöht bei erreichtem
Limit nur bekannte Wörter. Der Alarm merged einen Bucket nur, wenn D1 den Kanal
als offline oder mit einer anderen Stream-ID meldet und seit mindestens
15 Minuten kein Zuwachs im Bucket erfolgte. Fensterzustand ist dafür nicht
erforderlich. Vor jedem D1-Aufruf rotiert das DO zur nächsten Bucket-Nummer;
späte Zähler bleiben so für einen späteren Merge erhalten. Höchstens die 1.000
häufigsten Wörter eines Buckets gelangen in die kanalweite Baseline. Marker je
Stream und Batch machen Wiederholungen idempotent; je Wort speichert die
Baseline nur Gesamtzahl und letzten Zeitpunkt. Ein noch gepufferter Zuwachs
zählt für die 15-Minuten-Ruhe mit. Die Baseline behält dauerhaft die 5.000 häufigsten
Wörter pro Kanal.

#### Wörter-Seite (#576)

Die Statistiknavigation öffnet Streams und Wörter als eigene Seiten desselben
Moduls. `GET /api/channels/:channelId/modules/statistics/words` liefert 100
Einträge je Seite (`page` 1–50), sortiert nach `total_count DESC, word ASC`.
`search` ist auf 80 Zeichen begrenzt, normalisiert und sucht als
case-insensitive Teilzeichenfolge. `hideFillers` ist standardmäßig `true` und
blendet eine kurze Liste deutscher und englischer Chat-Füllwörter nur beim Lesen
aus; Baseline und Zähler bleiben unverändert. Die Rangnummer zählt innerhalb
der aktuell gefilterten Ergebnisliste. `share` verwendet die Summe aller
gespeicherten Wortzählungen des Kanals als Nenner, auch wenn Suche oder
Füllwortfilter aktiv sind. Die Antwort liefert diese Summe und die höchste
Zählerzahl für die Balkenskalierung.

Die Wörter-Seite hält Suche, Füllwortschalter und Seitennavigation über der
intern scrollbaren Tabelle. Das Suchfeld wartet vor einer neuen Anfrage kurz
ab; Tabellenplatz und Ladezeilen bleiben dabei reserviert. Ab 1.280 Pixeln ist
der Tabellenkopf im Scrollbereich fixiert. Auf schmalen Ansichten erscheint
„Zuletzt gesehen“ unter dem Wort.

Nach erfolgreichem Merge löscht das DO nur den jeweiligen Bucket. Nach
24 Stunden ab bestätigtem Streamende oder Offline-Erkennung löscht der nächste
Statistik-Alarm alle Streamdaten, unabhängig von D1-Erfolg. Ein Merge-Batch
umfasst fünf D1-Anweisungen (vier Schreibvorgänge und ein bestätigendes
SELECT); pro geändertem Statistikfenster kommt ein
absoluter Fenster-Upsert hinzu. Wortzählungen schreiben nicht pro Nachricht
nach DO-SQLite.

Die Worker-Host-Tabelle `channel_timeline_events` speichert rohe
Stream-Lifecycle-Ereignisse (`stream.online` mit Stream-ID und `started_at`,
`stream.offline`), jeweils eine aktuelle Metadatenbeobachtung aus
`channel.update` (Titel und Kategorie, fehlende Kategorie als `NULL`),
eingehende und ausgehende `channel.raid`-Ereignisse sowie bestätigte Clips,
autorisierte Werbepausen und Emote-Spitzen. Raid-Einträge speichern die
Zuschauerzahl und die öffentliche ID, den Login und den Anzeigenamen des
Partnerkanals, aber keine Zuschauer-IDs; die EventSub-Nachrichten-ID ist ihr
natürlicher Schlüssel. Bot-Clips und nach Streamende importierte Clips
verwenden die Clip-ID als natürlichen Schlüssel. Der Statistik-Alarm fragt Get Clips einmal 15 Minuten nach dem
Streamende ab, höchstens zwei Seiten beziehungsweise 200 Clips. Ein fehlgeschlagener
Abruf bleibt bis zu 24 Stunden für spätere Alarme vorgemerkt. Die Timeline
enthält bei Clips Clip-ID, Titel, Erstellungszeitpunkt, Aufruf-Snapshot und
gegebenenfalls Dauer; Creator-, Broadcaster- und Spiel-IDs werden ausgelassen.
Clips, die Twitch nach dem letzten Abruf verfügbar macht, können fehlen. Scheitert
der `ChannelObject`-RPC `transitionTimerStream`, der `endedSession` überträgt,
wird dieser Aufruf nicht wiederholt. Ebenso kann die Wiederherstellung nach
einem Helix-Abgleich die Sitzung aus dem Zustand vor der Anfrage übernehmen;
ersetzt ein gleichzeitiger EventSub-Schreibvorgang die Sitzung dazwischen, wird
möglicherweise die ältere Sitzung eingereiht. Viewer-Clips eines Streams können
also fehlen, wenn die Übergabe des Sitzungsendes verloren geht oder mit einem
Schreibvorgang konkurriert; Bot-Clips sind davon nicht betroffen. Nur
`stream.online` trägt eine Stream-ID; andere Ereignisse werden in der Analyse
anhand ihrer Zeitpunkte der Fensterspanne eines Streams zugeordnet.

Drops und Titel-/Kategorieübergänge werden nicht beim Schreiben abgeleitet.
Ein Drop ist ein Offline-Ereignis, auf das innerhalb von zehn Minuten ein
Online-Ereignis folgt. Eine Analyse kann Offline-/Online-Zeitpunkte mit einem
`JOIN` und einem Zeitfenster von `offline.occurred_at` bis
`offline.occurred_at + 10 Minuten` verknüpfen. Änderungen an Titel und Kategorie
ergeben sich durch den Vergleich sortierter Metadatenbeobachtungen, etwa mit
`LAG(...) OVER (PARTITION BY channel_id ORDER BY occurred_at)`. Wiederholungen
sind bei Lifecycle-Einträgen anhand von Ereignisart und Zeit idempotent; bei
`stream.online` gehört zusätzlich die Stream-ID zum Schlüssel. Metadaten
verwenden Ereignisart, Zeitstempel und Inhalts-Hash. Clips, Werbepausen und
Emote-Spitzen behalten ihre bisherigen stabilen Ereignisschlüssel.

Emote-Spitzen verwenden mindestens 10 Emotes und mindestens das Dreifache des
Medians der bis zu zwölf vorigen Fenster. Werbepausen gibt es nur bei
Broadcaster-Zustimmung für `channel:read:ads`; Creator- und Nutzer-IDs werden
nicht gespeichert. Beide D1-Tabellen sind unbegrenzt und mit
`ON DELETE CASCADE` kanalgebunden. Module greifen auf die Timeline nur über den
Host-Kontrakt zu.

### Modulaktionen (`actions`)

**Zweck:** Ein Modul deklariert jede direkt ausführbare Aktion. Das Dashboard
stellt alle Deklarationen in derselben Aktionsleiste und demselben Laufrahmen
dar.

**Einsatz:**

```ts
actions: [{
  id: "start-ad",
  name: { de: "Werbung starten", en: "Start ad break" },
  icon: "ad",
  conditions: ["streamLive"],
  requiredRole: "manager",
  execute: async ({ channelId, formData, signal }) => {
    // Call the module route; it checks authorization again on the server.
  },
  content: {
    presentation: "dialog",
    load: () => import("./panel/action-content"),
  },
} satisfies ModuleImmediateActionDefinition],
```

`id`, localized `name`, `icon`, `conditions`, `requiredRole`, and `execute`
are required. Use `streamLive` for the host's live-stream condition or a
module-owned async condition when availability depends on module state. A
condition can return a localized reason and an expiry time; the dashboard
refreshes it and shows the remaining wait. `content` is optional and lazy; its
module exports the middle of a standard popover or dialog, while the host owns
the title, run/cancel controls, loading state, and error line. The browser uses
`requiredRole` to mirror access, and every mutation route must enforce the same
role independently.

### Overlay-Elemente (`overlayElements`)

**Zweck:** Ein Modul liefert Darstellungen für gespeicherte Overlays
(Textblock, Abstimmungsstand, Werbe-Countdown, BELABOX-Status).

**Einsatz:** Pro Element `kind` (`<moduleId>.<name>`, eindeutig), `configVersion`,
`defaultSize`, `defaultConfig`, `parseConfig` und `load`; optional `editor`.
`editorLabel` und `editorDescription` liefern den zweisprachigen Namen und die
einzeilige Beschreibung in der Overlay-Element-Palette. Die Gruppe stammt aus
`navigationCategory` des Moduls; die Elementdeklaration führt keine eigene
Palette-Kategorie ein. `editorDescription` wird für jede Sprache (`de`, `en`)
gesetzt, damit aktivierte und ausgeschaltete Module dieselbe vollständige
Palette-Zeile erhalten.

```ts
overlayElements: [{
  kind: "chat_voting.tally", configVersion: 1, defaultSize: { width: 480, height: 240 },
  defaultConfig: {
    layout: "bars", showPercent: true, showCountdown: true, useVoteColors: true,
    hideAfterCloseSeconds: 15, width: 480,
  },
  parseConfig, load: () => import("./overlay/tally"),
  editorLabel: { de: "Abstimmungsergebnis", en: "Voting tally" },
  editorDescription: { de: "Live-Balken der Abstimmung.", en: "Live bars for the current vote." },
  initialState: (db, channelId) => readOpenTally(db, channelId),
  mergeRealtimeState: (current, incoming) => ({ ...current, ...incoming }),
}],
```

Der Style-Tab des Overlay-Editors ist der einzige Ort für gemeinsame
Darstellungseinstellungen eines Elements. Er schreibt Styles in den
verwalteten CSS-Block des Overlays und setzt am jeweiligen `[data-element]`-Root
CSS-Variablen wie `--brobot-overlay-text-color`,
`--brobot-overlay-secondary-text-color`, `--brobot-overlay-accent-color` und
`--brobot-overlay-background`. Ansichten verwenden diese Variablen und behalten
ihre bisherigen CSS-Farbwerte als Fallback. Elemente ohne sekundären oder
Akzenttext ignorieren die entsprechende Variable. Overlay-Ansichten führen
keine eigenen Felder für gemeinsame Farben ein.

Bestehende Elementkonfigurationen mit Farben bleiben zur Laufzeit als Fallback
gültig. Beim Öffnen übernimmt der Editor bekannte Legacy-Farben in das
Style-Dokument des Elements; beim nächsten expliziten Speichern stehen sie im
verwalteten CSS-Block und werden aus der Elementkonfiguration entfernt. Andere
Elementoptionen bleiben erhalten. Farben für spezielle Teile wie die Quizfarbe
der richtigen Antwort oder den Rahmen der Slot-Reels bleiben im
Element-Editor und verwenden `ColorField`.

**Grenzen:**

- **Lazy:** `load` und `editor` sind `import()`-Loader. Eine deaktivierte
  Deklaration bleibt im Entwurf erhalten, rendert nicht und lädt ihren Chunk
  nicht; direkte Imports der Ansicht heben die Bundle-Grenze auf (ESLint
  prüft das). `overlay/` importiert weder Worker- noch Zod-Code.
- **`initialState(db, channelId, config, context?)`** läuft beim Bootstrap nur,
  wenn das Modul im Kanal aktiviert ist, und erhält keinen Secret-Zugriff.
  `initialStateNeedsContext: true` reicht Vorlagen-, Bedingungs- und
  Kanalkontext durch.
- **Echtzeit:** Das Modul sendet Zustandsänderungen mit
  `publishModuleOverlayMessage` bzw. der Aktion `kind: "overlay"`
  (optional mit `recipientConfig`, um nur Overlays mit passender Konfiguration
  zu erreichen). `mergeRealtimeState` führt Teilzustände in den aktuellen Stand
  zusammen, ohne Lebenszyklusdaten zu ersetzen; Zähler tragen eine monotone
  Revision (`chat_voting.tally` nutzt sie, um veraltete Stände zu ignorieren).
  `mergeRealtimeStateOnModuleMessages` ordnet Nachrichtentypen einem Element
  zu, dessen `kind` bewusst anders heißt. `reloadStateOnModuleMessages` und
  `reloadStateOnHostEvents`
  (`channel.game.changed`, `stream.state.changed`, `template.data.changed`)
  veranlassen stattdessen ein Neuladen über `initialState`.
- **`previewState(config, language, now)`** (optional) erzeugt einen
  sprachabhängigen Beispielzustand für die Kompositionsvorschau aus Konfiguration,
  Kanalsprache und aktuellem Zeitpunkt.
- Der Host speichert `kind` und Konfiguration als JSON; `parseConfig` validiert
  beim Speichern und liefert `null` bei ungültiger Eingabe.

### Keyed Modul-Alarme (`alarms`)

**Zweck:** Zeitgesteuerte Arbeit (Abstimmung schließen, Timer auslösen) über
die gemeinsame Alarmtabelle des Channel Durable Object, statt eigener
Scheduler.

**Einsatz:** Ein Modul registriert je Handler eine `ModuleAlarmDefinition` mit
stabilem `key`; geplant wird ein **Alarmschlüssel** (eine Instanz, z. B.
`timer:<id>`) mit Fälligkeit. Aus `handleEvent` über
`context.scheduleAlarm(handlerKey, alarmKey, deadline, ownerRevision?)` und
`clearAlarm`, aus dem Handler über `context.schedule(key, deadline)` und `clear`.

```ts
alarms: [{
  key: "close",
  retryDelaysMs: [5_000, 15_000, 60_000],
  handle: async (context, alarmKey) => closeExpired(context, alarmKey),
  onScheduleInputsChanged: async (context, reason) => replan(context, reason),
}],
```

For recurring work that needs visible channel status and operator controls,
add a `job` block to the same alarm declaration. The host assigns the stable
job ID `module:<moduleId>:<alarmKey>` and stores its status beside the existing
alarm schedule in the channel Durable Object.

```ts
alarms: [{
  key: "reconcile",
  job: {
    intervalMs: 60 * 60_000,
    label: { de: "Reconcile roles", en: "Reconcile roles" },
    requiredScopes: ["moderation:read:moderators"],
  },
  handle: async (context) => {
    const job = context.channelJob;
    if (job === undefined) throw new Error("A registered channel job needs its job context.");
    job.assertCurrent();
    const changed = await reconcileExternalState(context);
    job.assertCurrent();
    return { summary: { de: changed.summaryDe, en: changed.summaryEn } };
  },
}],
```

The `job` fields are `intervalMs`, localized `label` (`de` and `en`), and
`requiredScopes`. `moduleChannelJobId(moduleId, alarmKey)` builds the stable ID
event paths pass to `markReconcileNeeded`. Job handlers use `context.channelJob` for `claimToken`,
`isCurrent()`, `assertCurrent()`, and transactional local `commit(write)`. Every local mutation must use `commit` or check the
claim immediately before committing. Event paths call
`context.markReconcileNeeded(moduleChannelJobId(moduleId, alarmKey))` before changing reconciled state; while a
job is paused, the host records that reconciliation is due and the event path
must skip the corresponding write. Returning `{ summary: { de: "…", en: "…" } }`
updates the status summary; both languages are required and each is bounded
to 180 characters. Throw `new ChannelJobError(code)` from the shared
contracts package, or return `{ ok: false, code }`, to record one of the fixed
job errors. Host-owned recurring work uses the same registration shape with an
ID in the `host:` namespace.

A module may use `beforeDisable(context, channelId)` to defer deactivation while
the same channel job performs required cleanup, then finish through the shared
host activation path.

### Consuming host-managed Twitch ranks

A module that uses the host's current VIP or moderator list declares the
resource and the alarm key that reconciles its own derived state. The key must
name an alarm on the module, and that alarm must also declare a `job` block.
This activates the host rank EventSub subscriptions and the hourly snapshot
job only while that consumer is enabled.

```ts
consumes: ["twitch_ranks"],
reconcileAlarmKeys: { twitch_ranks: "sync_roles" },
broadcasterScopeAlternatives: [["channel:read:vips", "channel:manage:vips"], ["moderation:read"]],
alarms: [{ key: "sync_roles", job: { /* interval, label, requiredScopes */ }, handle }],
```

Declare only the rank types the module uses in `broadcasterScopeAlternatives`.
Each inner array is an any-of group; the host requests the smallest alternative
unless an alternative is already granted or required by another enabled module.

`ModuleAlarmContext.twitchRanks` exposes `getTwitchRanks("vip" | "moderator")`,
which returns `{ available, complete, reason?, userIds }`. `available: false`
means the current broadcaster token lacks that rank type's scope. Incomplete
data also reports a reason; only a complete result is safe for removals.
`isDirty()` returns `{ dirty, generation }`. After applying that generation to
the consumer's state, call `markReconciled(generation)` from its fenced job
handler; the host clears the flag only through the current
`context.channelJob.commit(...)` transaction. Event changes set the flag and
schedule the declared alarm in the same ChannelObject transaction.

Rank events and snapshots may race. The host applies events immediately and
replays events newer than a snapshot's start time over the completed Helix
pages before publishing the snapshot. A page failure leaves the prior set in
place and reports the type as incomplete.

**Grenzen:**

- **Der Host wiederholt jede geworfene Ausnahme.** Er klassifiziert keine
  vorübergehenden Fehler, sondern protokolliert und wiederholt mit
  `retryDelaysMs` (letzter Wert wird unbegrenzt wiederverwendet). Bei veralteter
  Arbeit (gelöschter Eintrag, überholte `ownerRevision`, erledigter Vorgang)
  kehrt der Handler daher einfach normal zurück; ein normaler Rückgang schließt
  nur den unveränderten, beanspruchten Eintrag ab und lässt neuere Pläne
  unberührt. Ein ausdrückliches `clear` trägt `ownerRevision`. Geworfen wird nur,
  wenn eine Wiederholung gewollt ist. Deshalb muss der
  Handler **idempotent** sein und jeden Zustand selbst prüfen, statt dem Alarm zu
  vertrauen.
- `ownerRevision` verhindert, dass ein veralteter Alarm einen neu geplanten
  überschreibt: Handler vergleicht sie mit der Revision der eigenen Zeile.
- `ModuleAlarmContext` bietet `DB`, `secrets`, `ballots`, `storage`
  (`get`/`put`/`delete`, auf das Modul beschränkt), `renderTemplate`,
  `sendChat` (siehe Ausgabegrenze; `stillValid` prüft unmittelbar vor dem Senden
  erneut, ob die Ausgabe noch gelten soll), `executeTimeout`,
  `publishModuleOverlayMessage` und `resolveEventTimes`.
- `onScheduleInputsChanged(context, reason)` plant dauerhafte Pläne neu bei
  `event_times`, `channel_time_zone` und `activation`. **`activation`** deckt den
  Fall ab, dass ein Modul oder der Kanal ausgeschaltet war: der Host stellt ein
  Ereignis nur an aktivierte Module zu, ein `stream.online` im
  ausgeschalteten Zustand erreicht das Modul nie. Eine Kanalpause hält
  Dispatch an nicht verpflichtende Module an; `mandatory`-Module (etwa
  `channel_events` mit `stream.online`) erhalten Ereignisse trotzdem.
- Routen können einen Handler sofort ausführen
  (`runModuleAlarm(channelId, moduleId, handlerKey, alarmKey)`); dort gibt es
  keine automatische Wiederholung.
- **Externe Datenquellen:** Alarme mit externen Abrufen verwenden das gemeinsame
  `ModuleAlarmContext.externalFetchBudget`. Erwartbare Anbieterfehler werden als
  modulinterner Zustand gespeichert und nicht geworfen, wenn der Host sie weder
  loggen noch mit seinem Alarm-Backoff wiederholen soll. Phasenwechsel können
  über `ModuleAlarmContext.writeDiagnostics` in das Ereignisprotokoll geschrieben
  werden; Details bleiben dabei auf feste Codes begrenzt.

### Channel-Points-Aktionen (`channelPointsActions`)

Ein Modul kann `ChannelPointsActionDefinition` bereitstellen. Der Host führt
`execute` für die Twitch-Redemption-ID aus; diese ID ist der stabile
Operationsschlüssel. Die Aktion kann `requiresUserInput` und
`requiresAutomaticMode` deklarieren. Beim Speichern prüft der Host diese
Anforderungen und der gemeinsame Reward-Editor sperrt die dazugehörigen
Einstellungen.

`execute` liefert `fulfilled`, eine lokalisierte Erstattungsbegründung oder
`pending`. `pending` bedeutet, dass der Anbieter den externen Vorgang noch
verfolgt. Der Host persistiert die Redemption vor dem Aufruf und ruft die Aktion
bei Wiederholung unter derselben ID erneut auf; Anbieter müssen daher ihren
eigenen Ledger-Zustand prüfen und wiederholte Aufrufe idempotent beantworten.
`onRedemptionResolved(context, operationId, status)` meldet dem Anbieter eine
terminal von Twitch oder einer Bedienperson gesetzte Auflösung. Die Meldung
wird aus einem dauerhaften Callback-Feld wiederholt, bis der Anbieter sie
bestätigt.

Aktionen mit späterer Erfüllung erhalten über
`ModuleExecutionContext.channelPoints` beziehungsweise
`ModuleAlarmContext.channelPoints` nur zwei Operationen: eine offene Redemption
mit `FULFILLED` oder `CANCELED` auflösen und den aktuellen Twitch-Status lesen.
Der Host führt beide Operationen durch den bestehenden serialisierten
Channel-Points-Claim- und Leasepfad aus. Module speichern ihre eigene
Auflösungsverpflichtung dauerhaft, planen einen Wiederholungsalarm vor dem
finalen Ledger-Übergang und löschen sie erst nach bestätigter Auflösung.
Redemption-Status aus Helix sind dabei die Twitch-Werte `UNFULFILLED`,
`FULFILLED` und `CANCELED`.

### Host-Variablen und Kanalvariablen

`src/template-variables.ts` deklariert Namen, Kontexte, Gruppen und maximale
Ausgabelängen der Systemvariablen; die zweisprachigen Beschreibungen und
Beispiele liegen in `src/dashboard/locale.ts`. Der Host übergibt `renderTemplate`
und die kanalgebundene Funktion `readChannelVariables` über den
`ModuleExecutionContext`. Der Renderer sucht zuerst die Token im Originaltext
und fragt nur die dafür nötigen Quellen ab: Ein Text ohne Token löst weder einen
D1-Lesezugriff auf Variablen noch eine Helix-Anfrage aus, und Kanalvariablen
werden mit einer einzigen `channel_id`-gebundenen Abfrage gelesen.

Variablenaktionen von Textbefehlen liegen in `text_commands` und werden vom Host
vorbereitet. Die Aktualisierung teilt sich den Claim-Batch des Befehls und läuft
vor dem Claim; dieser prüft ihr `changes()`-Ergebnis. Die Abkühlzeit sichern
Prädikate in der Variablenaktualisierung selbst, eine Ablehnung ändert den
Wert daher nie. Revisionsprüfung, Alias-Index und Reihenfolge der
Abkühlzeit-Aktualisierung bleiben erhalten.

## Aktivierung und Bundles

Ein Modul wird pro Kanal über das Panel aktiviert, nicht per Hand-SQL: Ein Broadcaster
oder Verwalter des Kanals ruft `GET /api/channels/:channelId/modules` auf, um die
Registry mit dem gespeicherten Zustand jedes Moduls zu sehen, und schaltet es über
`PATCH /api/channels/:channelId/modules/:moduleId` mit `{ "enabled": true }` ein oder
aus. Ein `operator` darf die Liste lesen, aber nicht schreiben. Beim ersten Einschalten
schreibt der Worker `defaultSettings` des Moduls in `channel_modules.settings`; spätere
Reaktivierungen behalten die gespeicherten Einstellungen. Einstellungen
liest der Host über `GET /api/channels/:channelId/modules/:moduleId/settings` und
schreibt sie über `PATCH` derselben Route (mit `settings` und `revision` im Body, Prüfung gegen
`settingsSchema`, Verwalter-Berechtigung und Revisionskonflikt); für eigene
Formulare ist `module.panel` bzw. `module.settingsEditor` vorgesehen. Ein Modul kann zusätzlich über den Aktivierungshook einmalige, eigene
Initialdaten anlegen. Das erfordert keinen Deploy.

Für ein Modul, dessen Einstellungen sich vollständig aus den Naht-Bauteilen
zusammensetzen (Zahl, Text, Vorlage, Segment, Kartenwahl, Schalterkarte,
Chat-Ausgabeziel), muss
kein eigenes Formular geschrieben werden: `module.settingsEditor` nimmt
stattdessen eine `SettingsEditorSpec<Settings>`-Deklaration entgegen — lazy wie
`panel`, in `modules/<id>/panel/settings-editor.ts`, damit ein ausgeschaltetes
Modul weiterhin null Bytes kostet. Der Host rendert daraus in
`module-panels.tsx` den `EditorShell` samt Laden, Speichern, Server-Hinweisen,
409-Konflikt und der lesenden Fassung für Rollen ohne Recht — einmal gebaut,
nicht je Modul. Hat `settingsSchema` mindestens einen Schlüssel, verlangt ein
Guard-Test (`module-settings-editor-guard.test.ts`) die Deklaration; ein leeres
Schema (etwa Kanalereignisse) bleibt ohne Editor. `panel` bleibt daneben für
Module mit eigenem Zustand oder Sofortaktionen (Werbung); wo beide stehen,
erscheint `panel` oben und der `settingsEditor` darunter.

Mit `settingsEditorPlacement: "page"` kann ein Modul den Editor auf eine eigene
Navigationseite legen. `settingsEditorPageId` bindet ihn an den passenden Eintrag
aus `navigationEntries`; andere Einträge zeigen weiter das Modul-Panel. Ohne diese
Angabe bleibt die bisherige Bedeutung erhalten: Der Editor belegt die Modulroute.

Jede Validierung, die das Speichern blockiert, muss einen sichtbaren Feldfehler
liefern. `EditorShell.invalidFields` verwendet `{ id, label, message, sectionId }`
für die Feldliste in der Speicherleiste, die Tab-Fehlerpunkte und den Fokus auf
das erste fehlerhafte Feld. Die Liste und `SettingsEditor.fieldErrors` müssen
daher dieselbe Validierung abbilden.

### Sofortaktionen (`actions`)

Ein Modul kann einzelne Live-Cockpit-Aktionen deklarieren. Der Host prüft die
Modulbedingungen und `requiredRole`, zeigt gesperrte Aktionen mit einem Grund
am Knopf und lädt optionale Dialog- oder Popover-Inhalte erst beim Öffnen.
`execute` erhält die Formulardaten; Ausführungsfehler werden über
`errorMessage` und die modulbezogene Fehlerzuordnung lokalisiert. Für dynamische
Voraussetzungen wie eine verfügbare Timeoutliste verwendet ein Modul eine
`ModuleImmediateActionCondition`.

Votekick bietet „Timeout aufheben“ ab Operator-Rolle an, wenn mindestens ein
aktiver Votekick-Timeout existiert. Die Auswahl stammt aus der bestehenden
Votekickliste und wird über dieselbe geschützte Lift-Route wie im Cockpit
ausgeführt. Der Host vergleicht vor dem Helix-DELETE Moderator, Ballot-ID,
Dauer und Ablaufzeit; jeder Liftversuch erhält einen Audit-Eintrag.

## Referenzmodule

Die folgenden Module zeigen die Fähigkeiten im Zusammenspiel; Details ihrer Fachlogik stehen hier, nicht im Contract.

### Punkte: Aktivität und täglicher Notgroschen

Das Punkte-Modul vergibt Aktivitätspunkte ausschließlich während eines Live-Streams.
Der Notgroschen folgt derselben Live-Regel und wird bei einer Chatnachricht eines
bestehenden Kontos geprüft. Standardmäßig greift er unterhalb des kleinsten
Mindesteinsatzes eines aktivierten Punktespiels; ohne aktiviertes Spiel mit
Mindesteinsatz gibt es in diesem Modus keine Gutschrift. Alternativ lässt sich eine
feste positive Schwelle setzen. Pro Konto und UTC-Kalendertag wird höchstens eine
Gutschrift aus dem Hauskonto gebucht. Sie zählt nicht zum Aktivitäts-Tageslimit.

Der Hinweis bleibt beim Konto vorgemerkt und erscheint einmal in der nächsten
Punkte- oder Spielantwort an diese Person. Wie beim Startbonus bestätigt der Host
den Hinweis erst nach einem nachgewiesenen Versand; ein fehlgeschlagener Versand
lässt ihn vorgemerkt.

### Emote-Slots: Auszahlungen und Wahrscheinlichkeiten

Die Standardwalzen haben die Seltenheiten Normal, Normal, Selten, Episch,
Episch und Legendär mit festen Ziehgewichten `4, 4, 3, 2, 2, 1`; die
Nicht-Jackpot-Dreifachauszahlungen sind `3×, 3×, 5×, 8×, 8×`. Ein Paar zahlt
standardmäßig `1,5×` des Einsatzes. Bei einem Mindesteinsatz von 15 Punkten
wird das Paar auf 22 Punkte abgerundet. Für diese Tabelle sind die
Wahrscheinlichkeiten: 49,80 % Verlust, 46,00 % Paar, 4,17 % regulärer
Dreifachtreffer und 0,02 % Jackpot (drei Siebenen). Die Quote wird bei
`minStake` berechnet und ist eine konservative Obergrenze über alle
erlaubten Einsätze: Paarzahlung und Jackpotanteil gehen ungerundet ein, der
Startwert wird anhand der Jackpotchance beim Mindesteinsatz eingerechnet.
Die tatsächlichen Auszahlungen liegen bei jeder Einsatzhöhe höchstens leicht
darunter. Beim Lesen erhalten alte benutzerdefinierte Gewichte ab 4 die
Seltenheit Normal, 3 Selten und höchstens 2 Episch; ein altes Jackpot-Flag wird
zu Legendär und die neue Form wird erst beim nächsten Speichern geschrieben.
Mit 700 Basispunkten Jackpotanteil und dem 500-Punkte-Startwert
beträgt die erwartete Gesamtauszahlung exakt `284.479/307.200`, also rund
92,6 %.
Eine Tabelle enthält 3–12 Symbole und genau ein Legendär-Symbol; die Seltenheit
bestimmt das Ziehgewicht.

Gespeicherte Einstellungen ohne Paarfaktor stammen aus der Zeit, in der ein
Paar den Einsatz zurückgab; ihre Tabellen sind darauf abgestimmt. Beim Lesen
erhalten sie deshalb `1×` (`pairPayoutBp: 10000`), nicht `1,5×`: Die frühere
Standardtabelle (`7×, 7×, 12×, 20×, 20×`) liegt bei `1×` exakt bei
`70.201/76.800` (rund 91,4 %), bei `1,5×` aber bei `175.727/153.600` (rund 114,4 %)
und wäre gesperrt. Nur frisch angelegte Einstellungen (erstes Aktivieren des Moduls)
nutzen `1,5×` mit der neu abgestimmten Tabelle; Bestandskanäle stellen `1,5×`
und die Tabelle im Panel selbst ein. „Gesperrt“ (Quote ab 100 %)
verhindert nur das Speichern (Panel und PATCH-Route); beim Spielen wird die
Quote nicht geprüft.

### Bosskampf (`boss_fight`)

Der Bosskampf startet als Operator-Sofortaktion im Live-Cockpit und ist nur
verfügbar, wenn der Stream live und das Modul eingeschaltet ist und keine
Runde läuft; die Startroute prüft denselben Stream-Zustand erneut. `!attack` ist
im konfigurierbaren Angriffsfenster (Standard: 90 Sekunden) kostenlos; pro
Person gilt eine konfigurierbare Abklingzeit (Standard: 10 Sekunden). Jeder
Angriff verursacht gleichverteilt zufälligen Schaden aus dem eingestellten
inklusiven Bereich (Standard: 20–40).

Die Lebenspunkte sind **300 Grundpunkte plus 80 je unterschiedlichem
Angreifer**. Die Maximalpunkte werden bei jedem neuen Angreifer neu berechnet
und dürfen nie unter dem bereits angerichteten Schaden liegen. Damit wächst
das Ziel mit der Beteiligung, ohne bereits erzielten Schaden zurückzunehmen.
Wenn der Boss vor Ablauf fällt, wird der konfigurierte Beutepool (Standard:
1.000 Punkte) nach dem jeweiligen Schadensanteil aufgeteilt. Jeder Anteil wird
abgerundet; der Rest verbleibt im Hauskonto. Bei Ablauf oder wenn das Modul
während einer Runde deaktiviert wird, gibt es keine Auszahlung.

Der Chat erhält höchstens eine Startzeile und eine Ergebniszeile; eine
Halbzeitmeldung ist nicht vorgesehen. Einzelne Angriffe erzeugen keine
Antworten. Gespeichert werden nur angenommene Treffer (gehashter
Idempotenzschlüssel, damit eine erneut zugestellte Chatnachricht nicht doppelt
zählt) und je Person ein gehashter Abkühlungsschlüssel; abgelehnte Angriffe
(Abklingzeit, Runde geschlossen) hinterlassen nichts. Beides wird beim Auflösen
oder Abbrechen der Runde gelöscht. Teilnehmer und Schaden verwenden die bereits
vorhandene Spielrundentabelle mit deren Kontokennung und Login; es wird keine
zusätzliche personenbezogene Angriffs-Historie angelegt. Die Runde führt
Angreiferzahl und Gesamtschaden als Summen mit, sodass ein Treffer nur
konstant viele Zeilen liest; alle Teilnehmer werden erst bei der Abrechnung
geladen. Rundenende und Deaktivierung laufen über die gemeinsamen
Punkte-Runden und deren Alarm- und Abbruchpfad. Die Start- und Ergebniszeile
reservieren ihren Pflichtteil (Befehlshinweis mit Dauer, Top-Schaden) vor dem
frei einstellbaren Text und den Quellenangaben.

### Astronomie-, Wetter- und Währungsquellen

Die Sonnendatenquelle liegt eigenständig unter `src/modules/sun/`. Sie nutzt
Open-Meteo-Geocoding über den Host für die Standortsuche. Der Host speichert
Name, Koordinaten und Standortzeitzone in `channels` und stellt sie Sun über
`ModuleTemplateValueContext.channelLocation` und
`ModuleTemplateConditionContext.channelLocation` schreibgeschützt bereit.
Sonnenaufgang, Sonnenuntergang, bürgerliche Dämmerung, Sonnenhöchststand,
Tageslänge sowie goldene und blaue Stunde berechnet das Modul bei jeder
Auflösung lokal mit NOAA-Gleichungen nach Meeus. Die Ausgabezeiten folgen
weiterhin der Kanalzeitzone. Bei Polartag bzw. Polarnacht liefert die Höhenwinkel-Phase
weiterhin `golden_hour` oder `blue_hour` vorrangig; sonst gilt Tag bzw. Nacht; fehlende Ereigniszeiten verwenden den konfigurierbaren
zweisprachigen Fehlertext.

Die Monddatenquelle unter `src/modules/moon/` berechnet Mondphase, Beleuchtung
und Mondauf- sowie -untergang lokal mit den niedrigpräzisen Meeus-Reihen. Beide
Astronomiemodule lesen Standort und Zeitzonen ausschließlich über den
schreibgeschützten Host-Contract; das Moon-Modul speichert nur seine eigenen
zweisprachigen Fehlertexte.

Die Wetterdatenquelle `src/modules/weather/` verwendet den Kanalstandort aus
dem schreibgeschützten Contract oder einen Ort aus dem Befehlsargument.
MET Norway ist der Standardanbieter; Open-Meteo lässt sich je Kanal auswählen.
Beide Adapter liefern dieselbe normalisierte Wetterstruktur. Der Cache trennt
Anbieter und auf vier Nachkommastellen gerundete Koordinaten. MET Norway wird
bis zum Ablaufzeitpunkt des Anbieters zwischengespeichert, mit einer Obergrenze
von 24 Stunden als Sicherheitsnetz; Open-Meteo nutzt höchstens 15 Minuten.
Quellen, Lizenz
und Nutzungsgrenze stehen auf der Wetterseite. Die allgemeine Host-Ausführung
ergänzt gemeldete Namensnennungen einmal je Chatnachricht und zeigt sie bei
Textblock-Overlays am Element an.

Die Währungsdatenquelle `src/modules/currency/` stellt den parameterisierten
Vorlagenwert `{currency.convert USD EUR}` für Textbefehle bereit. Der Betrag
kommt aus dem ersten Befehlsargument, Wechselkurse werden je Währungspaar
zwischengespeichert und die Ausgabe richtet sich nach der Kanalsprache. Wetter
und Währung sind eigenständige Module und werden ausschließlich über Contract
und Registry eingebunden.

### Eigene API-Quellen

`src/modules/api_source/` ergänzt die Datenquellen über Contract und Registry.
Broadcaster und Manager eines Kanals können höchstens 20 Quellen anlegen. Der
Name besteht aus Kleinbuchstaben, Ziffern und Unterstrichen und beginnt mit
einem Buchstaben. Eine Quelle enthält eine HTTPS-URL und optional einen
JSONata-Ausdruck. In Texten und Textblöcken wird sie als
`{api.sunset}` verwendet. Eine nichtleere JSONata-Quelle lässt
sich außerdem als boolesche Bedingung für Textblockvarianten auswählen.

Beispiele ohne JavaScript:

- **Sonnenuntergang:** URL
  `https://api.open-meteo.com/v1/forecast?latitude=52.52&longitude=13.41&daily=sunset&timezone=Europe%2FBerlin`, Ausdruck
  `$substring($.daily.sunset[0], 11, 5)`, Quelle `sunset`.
- **USD nach EUR:** URL
  bei einer JSON-Antwort mit `rates.EUR` und `amount` zum Beispiel
  `$formatNumber($.rates.EUR * $.amount, '#,##0.00') & ' EUR'`, Quelle
  `usd_eur`.

JSONata 2.2.2 ist als exakte Abhängigkeit festgeschrieben. Ausdrücke sind auf
512 Zeichen begrenzt; ihr AST wird beim Speichern und erneut vor jeder
Auswertung geprüft. Die Sicherheitsgrenze ist eine AST-Knotentyp-Allowlist:
erlaubt sind Feldpfade mit optionalen nichtnegativen Ganzzahlindizes wie
`$.daily.sunset[0]`, Zeichenketten-, Zahlen-, Boolesche- und Null-Literale,
`+`, `-`, `*`, `/`, `%`, Vergleiche, `and`, `or`, `&`, `?:` und direkte Aufrufe
der festgelegten Funktionen `$string`, `$number`, `$boolean`, `$not`, `$exists`,
`$length`, `$substring`, `$substringBefore`, `$substringAfter`, `$uppercase`,
`$lowercase`, `$trim`, `$contains`, `$join`, `$sum`, `$max`, `$min`, `$average`,
`$count`, `$round`, `$floor`, `$ceil`, `$abs`, `$formatNumber`, `$fromMillis`,
`$toMillis`, `$now`, `$split` und `$replace`. Die Prozedur eines Aufrufs muss
ein unverziertes allowlistiertes `$name` sein; alle Argumente werden rekursiv
geprüft. Es sind höchstens 64 AST-Knoten und 12 Ebenen erlaubt. Arrays und
Objekte, andere Prädikate, Wildcards, `**`, Sortierung, Gruppierung,
Transformationen, Blöcke, Bindings, Lambdas, partielle Anwendung,
Funktionsverkettung, Regexliterale und alle nicht ausdrücklich freigegebenen
Knotentypen oder Eigenschaften werden zurückgewiesen. Eine Funktions-Blockliste
reicht nicht: sie übersieht Konstrukte und Kind-Eigenschaften außerhalb der
Funktionsargumente, etwa das Prädikat an `$join` in `$join[$pad(...)](...)`.
Damit können JSON-Antworten nicht als neue Ausdrücke ausgewertet werden und der
synchrone Regex-Pfad steht nicht zur Verfügung. Es gibt keine vom Nutzer
bereitgestellten Funktionen oder Bindings. Die JSON-Eingabe ist
höchstens 64 KiB, 64 Ebenen und 20.000 Knoten groß; Sequenzen sind auf 1.000
Elemente begrenzt. `$split` liefert höchstens 1.000 Teile. `$join` und
`$replace` begrenzen erzeugte Zeichenketten bereits beim Aufbau auf 2.000
Zeichen. `$replace` erfordert ein Zeichenkettenmuster und ein festes
Ganzzahllimit von höchstens zehn Treffern. Die fertige Vorlagenausgabe bleibt
ebenfalls auf 2.000 Zeichen begrenzt.

Die JSONata-Option für ein 10-ms-Timeout wird nicht verwendet: Sie prüft nur
zwischen Auswertungsschritten und kann dadurch auch einfache Ausdrücke unter
Last zurückweisen, ohne eine harte CPU-Garantie zu geben. Je Vorlagenlauf
werden höchstens zehn verschiedene Quellen-Ausdruck-Paare
ausgewertet; wiederholte Platzhalter verwenden dasselbe Ergebnis. Der
kombinierte CPU-Test rendert verschachtelte Textblöcke, zwei Bedingungen und
drei JSONata-Ausdrücke mit höchstens drei Netzwerkabrufen. Seine CPU-Messung
läuft in Node und ist keine Workers-CPU-Garantie.

Die URL-Regeln lassen nur HTTPS auf Standardport 443 zu. Zugangsdaten in der
URL, Fragmente und IP-Literale sind gesperrt; ebenso lokale, private,
reservierte, Cloudflare- und eigene Hostnamen. Weiterleitungen werden höchstens
drei Mal manuell verfolgt und bei jedem Sprung erneut geprüft. Antworten werden
über den gemeinsamen begrenzten JSON-Reader auf 64 KiB beschränkt. Pro Kanal
sind 100 echte HTTP-Aufrufe je Stunde und pro Vorlagenlauf höchstens drei
ausgehende HTTP-Aufrufe einschließlich Weiterleitungen erlaubt. Antworten
werden nach einem Hash aus Kanal-ID und URL standardmäßig 60 Sekunden und
höchstens fünf Minuten zwischengespeichert. `private`, `no-store` und
`no-cache` verhindern das Speichern; `max-age` gilt innerhalb derselben
TTL-Grenzen. Der Overlay-Host plant für Werte und Bedingungen nach 60 Sekunden
eine erneute Auflösung.

Die verbleibende DNS-Rebinding-Grenze steht in Entscheidung 0013. Ein
DNS-Name kann nach der Prüfung auf eine interne IP-Adresse aufgelöst werden;
Workers `fetch` legt die aufgelöste IP nicht offen und erlaubt nicht, sie für
die Verbindung festzuhalten.

### FAQ

Das FAQ-Modul unter `src/modules/faq/` wird direkt nach `text_commands` in der
Registry aufgeführt und nutzt denselben Chat-Event-Typ. Die Dispatch-Reihenfolge
folgt der Registry, damit Befehle vor automatischen Antworten verarbeitet
werden. Das Modul ignoriert jede Nachricht mit Befehlspräfix und vergleicht
Schlüsselwörter und Wortgruppen ohne Beachtung von Groß-/Kleinschreibung oder
Akzenten, mit `ß`/`ẞ` als `ss`. Buchstaben- und Ziffernseiten müssen an einer
Unicode-Wortgrenze liegen; Symbolseiten wie Emojis dürfen überall stehen. Vor
der Auswahl des ersten Treffers werden Spieleignung und bekannter Spielstatus
geprüft. Regex-Auslöser verwenden `re2js` mit RE2-Syntax und linearer
Laufzeitgarantie. Ein kurzer pro-Kanal-Cache hält normalisierte Schlüsselwörter
und kompilierte Regex-Matcher; lokale Schreibvorgänge leeren ihn sofort, und
Cache-Einträge laufen nach fünf Sekunden ab. Die allgemeine Abkühlzeit beträgt
mindestens 30 Sekunden; optional gilt zusätzlich eine Abkühlzeit pro Person und
FAQ-Eintrag. D1 reserviert beide vor dem Senden; bei Erfolg oder unklarem
Ausgang bleiben sie bestehen, bei sicherem Nichtversand werden sie freigegeben.
Personen-Abkühlzeiten sind pro Kanal gespeichert und werden nach einem Tag
entfernt.

FAQ-Einträge wählen Schlüsselwörter oder einen RE2-Ausdruck, eine optionale
Spielauswahl, beide Abkühlzeiten und ein eigenes gemeinsames Chat-Ziel oder das
kanalweite Standard-Chat-Ziel. Migration `0059_channel_default_chat_target.sql`
bewahrt vorhandene Ziele; neue Einträge ohne eigenes Ziel folgen der
Kanaleinstellung. `source_only` bleibt deren Standard. Antwortbausteine
werden beim Speichern sowie über den generischen `validateTemplateContent`-Contract bei späteren Textbibliotheksänderungen auf
Befehls-Eingabevariablen geprüft. Panel-Test, Aktivierung und Reihenfolge sind
kanalgebundene Modulrouten; Änderungen werden mit Audit-Einträgen gespeichert.

### Chat-Abstimmung

Das Modul `src/modules/chat_voting/` startet Ja/Nein-, 1-bis-5- und
2-bis-9-Optionen-Abstimmungen über das Panel oder `!vote yesno`, `!vote scale`
und `!vote <n>`. Nur Moderatoren und Broadcaster können Chatbefehle starten
oder beenden; die Panel-Aktion steht allen Kanalmitgliedern offen. Stimmen
Ziffernstimmen werden nur bei einer exakten Ziffer über den kanalgebundenen
Ballot im Channel Durable Object gezählt; Freitext-Stimmen verwenden dessen
generischen Term-Ballot. Ein Nutzer kann seine Stimme ändern; die letzte Wahl
zählt. Pro Kanal bleibt höchstens ein Ballot offen, auch wenn ein anderes Modul
ihn gestartet hat.

Die Modulroute startet und beendet Abstimmungen, und ein einzelner
Modul-Alarm schließt sie nach dem optionalen Timer oder spätestens nach vier
Stunden. Die Ergebniszeile `chat_votes` speichert Abstimmungsart,
Beschriftungen und aggregierte Zähler; einzelne Abstimmende werden nicht in D1
gespeichert. Das Overlay-Element `chat_voting.tally` lädt den offenen Stand
beim Start und nimmt Zähler mit monotoner Revision entgegen. Panel und Overlay
bleiben lazy geladen.

Die Presets `!vote 01` und `!vote 12` zählen ausschließlich Nachrichten, die
genau aus der jeweiligen Ziffer bestehen; `0` gilt nur bei `01`. Im Panel sind
die beiden Beschriftungspaare frei änderbar. `!vote text`, `!vote text word`
und `!vote text message` starten Freitext-Abstimmungen: `word` (Standard)
zählt das erste normalisierte Wort, `message` die normalisierte Nachricht mit
höchstens 25 Zeichen. Pro Zuschauer zählt die letzte gültige Stimme. Das Panel
zeigt alle Begriffe, das Overlay die fünf häufigsten mit Anzahl und Prozent.
Neue Begriffe bleiben dort als `?` verborgen, bis ein Moderator sie im Panel
freigibt. Die Freigabe lädt zuerst die aktuelle Twitch-Liste blockierter
Begriffe; kann Twitch diese Liste nicht liefern, bleibt der Begriff im Overlay
verborgen. Der generische Ballot-Contract speichert Stimmen pro Abstimmung nur
unter einem gehashten Zuschauerschlüssel und begrenzt die Zahl verschiedener
Begriffe auf 200; weitere Stimmen fließen in den Zähler „weitere“.

Jede Abstimmung kann eine optionale, getrimmte Frage mit bis zu 80 Unicode-
Codepunkten haben. Das Panel bietet sie neben dem Typ an; Chatbefehle wie
`!vote yesno Pizza heute?` übernehmen den Rest nach dem Typ. Bei Freitext steht
ein direkt folgendes `word` oder `message` weiterhin für den Zählmodus, der
danach folgende Text für die Frage. Frage und Ergebnis bleiben gemeinsam in der
Historie erhalten. Der Starttext ist eine optionale Vorlage mit bis zu 500
Zeichen und gilt für Panel- und Chatstarts. Der Standard nennt Frage und
Abstimmungsoptionen; ohne Frage lässt er den Fragetitel samt Trennstrich weg.
Ein leerer Starttext schaltet die Meldung aus. `{vote.title}` enthält die
optionale Frage und `{vote.options}` die lokalisierten Eingaben, zum Beispiel
`1 = Pizza, 2 = Burger, 3 = Döner`; bei Freitext erklärt die Variable die
erwartete Nachricht. Beide Variablen stehen auch im Ergebnistexte-Template zur
Verfügung (`{title}` bleibt der Stream-Titel). Start- und Ergebnismeldungen
laufen über die gemeinsame automatisierte Chat-Ausgabe. Das Overlay ersetzt
mit der Frage seine allgemeine Überschrift und reserviert dafür immer dieselbe,
auf zwei Zeilen begrenzte Höhe.

Das Panel zeigt auf breiten Ansichten Konfiguration und Ergebnis nebeneinander;
auf schmalen Ansichten stehen alle Steuerelemente oberhalb des Ergebnisses.
Typen stehen in einem gruppierten `Select` mit Chat-Eingabehinweisen. Die
Beschriftungsfelder sind pro Taste und gelten nur für diese Abstimmung;
`/current` liefert ihre vorbelegten Standardwerte, `/start` nimmt die
verwendeten Beschriftungen an. Die Einstellungen bleiben die Quelle für
Standardwerte und Chatbefehle. Während eines Ballots bleibt die gesperrte
Konfiguration mit den Werten des laufenden Ballots sichtbar. Dauer ist eine
Auswahl aus Offen, 1, 2 oder 5 Minuten und eigener Dauer bis vier Stunden; das
Sekundenfeld erscheint nur für die eigene Dauer.

Die Ergebniszeilen stehen beim Start fest: eine je gespeicherter Beschriftung,
bei Freitext genau fünf. Stimmen erscheinen als 12-px-Balken mit Zahl und
Prozent in festen Spalten; Ergebniszahl und Zeit stehen im Kopf. Scheitert das
Einplanen eines manuellen Schlusses, stellt das Modul den vorherigen
Schließgrund wieder her; Fehler im Alarmhandler werden vom Host mit Backoff
erneut versucht. Der Host stellt `ModuleBallotAccess.hasOpenBallot()` als
generische Abfrage der kanalweiten Sperre bereit, damit das Panel auch einen
Votekick erklären und den Start deaktivieren kann, ohne ein anderes Modul zu
importieren. Leere Beschriftungen verwenden Platzhalterwerte als Vorschau und
bleiben optional; ungültige eigene Beschriftungen werden erst nach Interaktion
markiert. Der Wert `autoCloseSeconds: 0` zeigt „Aus“ im Panel.

### Textbefehle

Das erste Modul ist `src/modules/text_commands/`. Es ist in der Registry als
`text_commands` eingetragen, abonniert `channel.chat.message` und definiert
seine Tabellen in der zentralen D1-Kette unter `migrations/`. Der D1-Adapter
dieses Moduls nutzt kanalgebunden `text_commands`, `text_command_aliases`
und `text_command_user_cooldowns`.

Ein Textbefehl der Art `timeout` speichert eine optionale Antwort bei Erfolg,
einen Timeout-Bereich von 1 bis 1.209.600 Sekunden, einen optionalen Grund und
einen optionalen Ersatztext bei Ablehnung. Leere Antwort- und Ersatztexte
erzeugen keine Chataktion.
Der Dienst zieht die Dauer einmal mit `rollTimeoutSeconds` und dem vom Host
bereitgestellten `secureRandomInteger`; derselbe Wert steuert die Host-Aktion
und die Variablen `{timeout.seconds}` sowie `{timeout.duration}` in Antwort,
Grund und Ersatztext. Für Broadcaster und Moderatoren wird nur der Ersatztext
gerendert. Dauer, Grund und Ersatztext liegen auf der vorhandenen Befehlstabelle
und werden gemeinsam mit der Kanalvariablenaktion und dem Audit-Eintrag
gespeichert. Migration `0031_text_command_timeout_kind.sql` wandelt vorhandene
Antwortbefehle mit Timeoutaktion in `timeout` um und bewahrt ihre übrigen Felder.
Migration `0033_text_command_silent_timeout.sql` erlaubt leere Erfolgstexte für
`timeout`-Befehle, während Antworttext für andere Arten weiter erforderlich bleibt.

Textbefehle werden im Panel angelegt, bearbeitet und entfernt. Jede Zeile hat
eine Art (`text`, `list`, `shoutout` oder `timeout`), einen Schalter und eine Mindeststufe
(`everyone`, `subscriber`, `vip`, `moderator` oder `broadcaster`). Die Art `list`
zählt beim Auslösen alle eingeschalteten Zeilen auf. Die angelegten Befehle
werden kanalbezogen als `!<name>` ausgelöst. Der Host löst Systemvariablen und
`{var.<name>}`-Kanalvariablen erst bei der Ausgabe auf; Helix- und D1-Lookups
bleiben lazy und lesen nur die angeforderten Werte. Ein Befehl kann zusätzlich
eine Kanalvariable atomar im Claim-Batch ändern. Revision-CAS und die indizierte
Alias-Tabelle bleiben Teil der bestehenden Befehlsmutationen.

Das Antwortfeld bietet am Textanfang `/timeout {user} <seconds|min-max>
[reason]`, `/announce <text>` und `/shoutout {target}` an. Beim Speichern werden
gültige Formen in Art, Antwortart und Timeoutfelder umgewandelt und aus dem
Antworttext entfernt. Zur Laufzeit wird kein Slash-Befehl geparst; gerenderte
`{args}`-Werte können daher keine Aktion auslösen.

Ein Chatbefehl, dessen gesamte Konfiguration aus Name, Mindeststufe, Abkühlzeit, Vorlage und genau einer Host-Aktion besteht, ist eine Art der Textbefehle; eine Funktion mit eigenem Zustand oder eigenen Ereignissen gehört in ein eigenes Modul.

### BELABOX-Bitraten- und Verbindungsalarme (#323)

`src/modules/belabox/domain/alert.ts` hält den Alarmablauf als reine Funktion
`advanceAlert(state, sample, settings, now)` fest. Halte- und Erholungszeiten
werden gegen Zeitstempel erfolgreicher Relay-Messungen gerechnet; `now` dient
nur der Chat-Abkühlzeit. Eine bestätigte BELABOX-Verbindung ist Voraussetzung
für Alarme und Abrufhinweise. Ein Stream ohne erfolgreiche Encoder-Verbindung
bleibt im Probe-Modus und erzeugt keinen Disconnect- oder Abrufhinweis.

Die Einstellungen beginnen bei 1.000 kbps für den Niedrig- und 2.000 kbps für
den Erholungsschwellwert. Haltezeiten müssen mindestens dem Abrufintervall
entsprechen. Weil der bestehende Abrufstandard 15 Sekunden beträgt, startet
`holdSeconds` ebenfalls bei 15 Sekunden; bei einem 5-Sekunden-Intervall ist
der kürzere 10-Sekunden-Wert zulässig. Die drei Chatvorlagen werden beim
Aktivieren passend zur Kanalsprache gesetzt; Migration
`0041_belabox_alerts.sql` ergänzt auch Bestandskonfigurationen sprachgerecht.
Die Vorlagen nutzen deklarierte
`{belabox.bitrate}`- und `{belabox.down_for}`-Variablen.

Der Statusadapter speichert ausschließlich normalisierte Stichproben und den
Alarmzustand; rohe Relay-Antworten bleiben flüchtig. Die Alarmmeldung läuft
über `ModuleAlarmContext.sendChat` mit stream- und episodenbezogenem
Idempotenzschlüssel sowie einer erneuten Phasenprüfung direkt vor der Ausgabe.
Abruffehler senden nie Chat; ein dauerhafter Hinweis erscheint erst nach drei
aufeinanderfolgenden Fehlern. Die Modulansicht reserviert dafür eine feste
Statuszeile. „Jetzt prüfen“ testet die gespeicherte URL über `/test` und
aktualisiert den Sample-Stand. Die Sofortaktion wird nur bei live erkanntem
Stream aus ihrem lazy Modul-Loader geladen. Phasenwechsel verwenden ausschließlich die festen
Diagnosecodes `belabox.alert_started`, `belabox.alert_escalated` und
`belabox.alert_recovered` mit numerischen Schwell- und Zeitwerten.

### Votekick

`src/modules/votekick/` nutzt den gemeinsamen Ballot-Speicher und die
Aktivitätsübersicht der letzten zehn Minuten. VIPs, Moderatoren und Broadcaster
können `!votekick <login>` starten; Broadcaster, Moderatoren und der Bot sind
geschützte Ziele. Der Host prüft Moderatoren mit dem Scope `moderation:read`
und dem Broadcaster-Token. Die Ja-Stimme des Starters zählt sofort. Die
Schwelle ist das Maximum aus Mindest-Netto-Ja-Stimmen und aufgerundetem Anteil
aktiver Chatter.
Ein erfolgreicher Ballot gibt dem Host eine Timeoutaktion mit fester oder
zufälliger Dauer bis 3.600 Sekunden. Ein registrierter Modul-Alarm beendet
abgelaufene Abstimmungen; die generische stündliche Modulwartung löscht rohe
Ziel-ID, Ziel-Login und Starter-ID nach 14 Tagen. Das Panel kann laufende
Ballots abbrechen und nur einen noch aktiven, passenden Votekick-Timeout
aufheben. Die Sofortaktion „Timeout aufheben“ nutzt dieselbe Liste, Route und
Audit-Spur. Vor dem Aufheben vergleicht der Host den aktuellen Twitch-Eintrag
mit Moderator, Ballot-ID, Dauer und Ablaufzeit. Twitch bietet für das Löschen
keine bedingte Sperr-ID; eine Änderung direkt zwischen Prüfung und Löschung
kann daher nicht atomar ausgeschlossen werden.

### Spiele: Überfall (#570)

`src/modules/heist/` nutzt den gemeinsamen Punkte-Rundenkern und benötigt das
Punktemodul. `!heist <Einsatz>` eröffnet pro Kanal einen Überfall oder lässt eine
Person während des Join-Fensters einmal mit ihrem eigenen Einsatz beitreten.
Der DO speichert Einsätze und Teilnehmende in den gemeinsamen Rundentabellen;
der Alarm schließt das Fenster und löst jede Person unabhängig auf. Die Chance
beginnt bei 50 %, steigt je weiterer Person um zwei Prozentpunkte und ist
standardmäßig auf 65 % begrenzt. Gewinner erhalten ihren doppelten Einsatz,
Verlierer verlieren ihren Einsatz an das Hauskonto. Start-, Beitritts- und
Ergebnistext sind lokalisierte Vorlagen mit je eigenem Schalter; es gibt keine
Einzelbestätigungen. Pro Runde gehen höchstens drei Zeilen raus: die
Startmeldung, eine gebündelte Beitrittsliste und eine kompakte
Gewinner-/Verliererzusammenfassung. Die Beitrittsliste sendet ein Modulalarm
(`confirm:<Runden-ID>`) zur Fensterhälfte, gerechnet ab der tatsächlichen
Frist der Runde; sie entfällt, solange nur die startende Person dabei ist. Der
Sendeclaim `round:<Runden-ID>:confirm` verhindert Doppelsendungen bei Retry und
Neustart. Teilnehmerzahl, Namen und Gesamteinsatz liest der Alarm über
`points.rounds.participants(roundId, nameLimit)`. Lässt sich der Alarm nicht
planen, bleibt diese Runde ohne Beitrittsliste: Einsätze und Ergebnis sind
unberührt, der Fehler landet nur als `host.module.error` im Ereignisprotokoll;
es gibt bewusst keine Nachplanung.
Einsätze werden unter `msg:<Nachrichten-ID>` gebucht, sodass eine erneut
zugestellte Chatnachricht keine spätere Runde ein zweites Mal belastet. Die
Abklingzeit prüft `!heist` beim Start nur (0 s). Begonnen wird sie vom
gemeinsamen Rundenkern in derselben Transaktion wie die Abrechnung
(Rundendaten `cooldownAfter: { key, seconds }`, gerechnet ab dem Abschluss);
ein Neustart zwischen Abrechnung und Benachrichtigung kann sie also nicht
verlieren, und eine verspätet zugestellte Startmeldung verkürzt sie nicht. Jede
Nachricht deklariert genau die Variablen, mit denen sie gerendert wird
(Start: `heist.seconds`; Beitrittsliste: `heist.count`, `heist.names`,
`heist.pot`; Ergebnis: `heist.winners`, `heist.losers`, `heist.chance`).
Das Abschalten des Moduls erstattet alle noch offenen Einsätze
über den gemeinsamen Abbruchpfad. Einstellungen begrenzen Einsatz, Join-Zeit,
Abklingzeit und optionale Chancenwerte. Der feste Befehl, Nachrichtenvariablen
und Paneltexte sind zweisprachig in Modul- und Panelkatalogen hinterlegt.

### Quiz (`quiz`)

Quiz verwaltet kanalbezogene Fragensets in `quiz_sets` und ihre geordneten Fragen
in `quiz_questions`. Es benötigt das Punkte-Modul. Beim ersten Aktivieren erhält
ein leerer Kanal ein fünf Fragen kleines Beispielset in seiner Kanalsprache;
beim erneuten Aktivieren bleiben vorhandene Sets erhalten.

Das Panel erlaubt höchstens 50 Sets je Kanal und 100 Fragen je Set. Fragetexte
sind auf 200 Zeichen, Antwortoptionen auf 80 Zeichen begrenzt; jede Frage hat
zwei bis vier Optionen und genau einen markierten Lösungseintrag. Änderungen
werden als Entwurf gesammelt und explizit gespeichert. Set- und Fragenmutationen
verwenden die FAQ-Autorisierung und den Audit-Batch; die Revisionstrigger der
beiden Tabellen aktualisieren `module:quiz:data`.

Das Cockpit kann bei laufendem Stream eine Sitzung aus einem Set mit aktiven
Fragen starten und alle oder die ersten N Fragen einfrieren. Eine Quizsitzung
liegt als gemeinsamer `game_rounds`-Round im Channel Durable Object. Pro Frage
läuft sie durch Ankündigung, Antwortfenster und Lösung; die Antwortzeit beginnt
erst nach dem Senden der Frage. Die Standardeinstellungen sind 30 Sekunden für
Antworten, 8 Sekunden für die Lösung und ein Hauspott von 500 Punkten. `0` Punkte
schaltet die Auszahlung aus, nicht die Rangliste. Chatankündigungen lassen sich
abschalten. Die Einstellungen öffnen im Fragensets-Panel über „Einstellungen“
(`panelManagesSettings`) und werden explizit gespeichert.

Im Chat zählen exakt gesendete Zahlen von `1` bis zur Optionszahl. Die letzte
Nachricht eines Viewers pro Frage zählt; Twitch-Nachrichten-IDs verhindern eine
doppelte Verarbeitung. Die Rangliste sortiert nach richtigen Antworten und teilt
Plätze bei Gleichstand. Der Pott wird gleichmäßig je richtiger Antwort verteilt;
ganze Restpunkte verbleiben beim Hauskonto. `Weiter`, `Pause`/`Fortsetzen` und
`Beenden` wirken auf die laufende Sitzung. Ein frühes Ende verteilt die Punkte
für bereits beantwortete Fragen; das Deaktivieren des Moduls bricht die Sitzung
ohne Auszahlung ab.

Die Sitzung speichert beim Start einen Fragen-Snapshot, sodass spätere Set-Edits
den Ablauf nicht ändern. Nach der Abrechnung werden die einzelnen Antworten
gelöscht; im Round-Ergebnis bleiben Fragen, Antwortverteilungen, Teilnehmerzahl,
Trefferquote und die Rangliste für Ergebnisanzeige und Statistiken erhalten.
Phasen-, Lösungs- und Ergebnisereignisse werden über Quiz-Realtime-Nachrichten
für das spätere Overlay-Modul veröffentlicht.

## Temporäre VIPs (`temp_vips`)

`!vip` vergibt ein zeitlich begrenztes VIP; erneute Vergaben addieren die Dauer
standardmäßig zur Restzeit und können alternativ die Restzeit ersetzen. Eine
optionale Obergrenze zählt aktive und bereits angenommene, noch nicht von Twitch
bestätigte Vergaben gemeinsam. Ist „Ablauf im Chat melden“ aktiv, kündigt der Bot
das Entfernen nach Ablauf einmalig an; verspätete Meldungen werden verworfen.

## Song-Wünsche (`song_requests`)

Song-Wünsche aus `!sr` verwenden das zentrale Spotify-Suchadapter und werden
als Ledger-Einträge mit `request_type = 'bot_points'` oder `'free'`
gespeichert. Die optionale Spalte `channel_points` bleibt für die spätere
Integration reserviert. Die bedingte D1-Einfügung prüft gemeinsam mit dem
Insert alle aktiven Anti-Spam-Regeln und Caps; nach erfolgreichem Insert folgt
der Punkte-Abzug mit `sr:<requestId>:charge`. Charge und Refund verwenden
idempotente Operations-IDs. Kostenlose Einträge erhalten keine Punktebewegung.

Der Annahmemodus ist automatisch mit Regeln oder moderiert. Moderierte Wünsche
erscheinen im Cockpit-Queue-Dialog; Freigabe plant denselben keyed Alarm
`submit:<requestId>` wie der automatische Modus. Ablehnung und Entfernen vor
dem Einreihen erstatten bezahlte Einträge. Nach dem Einreihen kann eine
Moderation den Ledger-Eintrag ohne Erstattung oder mit Erstattung entfernen;
Spotify spielt den Track weiter. Bis zum Rundenende zählen entfernte, bereits
eingereihte Tracks für die Duplikat- und Künstlerregeln.

`round_id` unterscheidet Twitch-Live-Streams und persistierte Offline-Runden.
Die Einstellung „Auch offline“ ist standardmäßig deaktiviert. Wenn sie aktiv
ist, funktionieren `!sr`, Song-Abstimmung, Now-Playing-Poll und Overlay ohne
Live-Stream. Eine Offline-Runde endet beim nächsten `stream.online`, beim
Ausschalten der Einstellung oder über „Liste leeren“. Noch nicht eingereihte
Einträge werden bei der Bereinigung abgelehnt und erstattet. `submitting`- und
`outcome_unknown`-Einträge werden als fehlgeschlagen abgeschlossen und ebenfalls
erstattet. Der Offline-Poll läuft mit einem längeren Basisintervall und der
vorhandenen Backoff-Strategie.

Das separate Queue-Overlay zeigt den BroBot-Ledger mit festen Zeilen-Slots
(2–20 Einträge) und einem auf unter 4 KB begrenzten Realtime-Zustand. Es liest
nicht die Spotify-Warteschlange. Modul- und Regel-Einstellungen verwenden
serverseitige Zod-Validierung sowie `useDraft`, `useDraftGuard` und explizites
Speichern.

### Statistikabschnitte

Ein Modul kann `statisticsSections` registrieren. Jeder Abschnitt besitzt eine
stabile `id`, einen deutschen und englischen Titel und lädt seine
Dashboard-Komponente über `load` erst bei Bedarf. Der gemeinsame Renderer zeigt
Abschnitte aktivierter Module in der Stream-Detailansicht mit dem Scope
`{ kind: "stream", streamId }` sowie in der Gesamtansicht mit
`{ kind: "total" }`. Die geladene Komponente fragt ausschließlich die eigene
Modulroute ab; der Host reicht `channelId`, Sprache und Scope weiter und blendet
Abschnitte deaktivierter Module aus. Datenzugriff und Darstellung bleiben im
Modul, während die Statistikseite Vertrag und Reihenfolge bereitstellt. Das
Statistikpanel selbst importiert den Renderer nicht (Modulgrenze), sondern
ruft die vom Host übergebene Funktion `renderStatisticsSections(scope)` auf.

## Checkliste für ein neues Modul

- [ ] **Contract:** `id`, `navigationCategory`, `settingsSchema`, `defaultSettings`; nur benötigte optionale Felder (`eventSubTypes`, `routes`, `panel` oder `settingsEditor` lazy, `defaultEnabled` bewusst gewählt). Bei Secrets, Ballots oder aktiven Chattern die jeweilige Deklaration und den Zugriff nur über den Kontext nutzen.
- [ ] **Registry:** Wert in `MODULES` in `src/modules/registry.ts` eintragen, an der Stelle, die die Dispatch-Reihenfolge verlangt; die Registry-Validierung (Variablen, Overlay-`kind`, Ereigniszeiten) läuft grün.
- [ ] **Migrationen:** Tabellen in der zentralen Kette unter `migrations/`, immer mit `channel_id`; für Bestandskanäle bei `defaultEnabled` eine Backfill-Migration; Schreibvorgänge mit `authorizeMutation` und Audit im selben D1-Batch.
- [ ] **Zweisprachige Kataloge:** Modulname in `src/dashboard/module-labels.ts`, Panel- und Fehlertexte, Picker-Texte, Navigationseinträge, Bedingungen und Ereigniszeit-Labels jeweils mit `de` und `en`. Deutsche Texte nur in den dafür freigegebenen Katalogdateien (`tests/unit/german-guard.test.ts`).
- [ ] **Panel:** `.module-stack`-Hülle, Bauteile aus `src/dashboard/ui`, jede blockierende Validierung als sichtbarer Feldfehler; `settingsEditor`, sobald `settingsSchema` Schlüssel hat.
- [ ] **Tests:** Domain und Service als Unit-Tests, Routen mit Rollen (Operator darf nicht verwalten), Mandantentrennung über `channelId`. **Bei Secrets zusätzlich Leak-Tests:** ein Sentinel-Wert darf in Logs, Routenantworten, Audits, Ereignisprotokoll und Moduldaten für jeden Ausgang (Erfolg, Fehler, Timeout) nirgends auftauchen (Vorbild: `tests/unit/belabox.test.ts`, `tests/unit/module-secrets.test.ts`). Alarmhandler idempotent und mit überholtem Zustand prüfen.
- [ ] **Doku:** Fachliche Besonderheiten in diesem Leitfaden, Architekturwirkung in `docs/ARCHITECTURE.md` (verlinken statt wiederholen), Betrieb in `docs/OPERATIONS.md`. Nur Platzhalter und fiktive Logins, keine echten Namen oder Secrets.
- [ ] **Vor dem Push:** `pnpm run check`.

## Discord-Kontoverknüpfung

Das Modul `discord` registriert den kanalgebundenen Chatbefehl `!discord`. Er
ist nur aktiv, wenn das Modul für den jeweiligen Kanal eingeschaltet ist. Die
Verknüpfungsseite unter `/discord/link` ist dagegen global und benötigt keine
Dashboard-Anmeldung. Sie nutzt ausschließlich die Discord-Berechtigungen
`identify` und `connections` und speichert nur bestätigte Twitch-Verknüpfungen
in `discord_links`; Discord-Zugriffstoken werden nicht gespeichert. Die Tabelle
ist absichtlich nicht kanalgebunden, damit die späteren Rollenabgleiche dieselbe
Kontoverknüpfung kanalübergreifend verwenden können.

Die Dashboard-Seite des Moduls verbindet zusätzlich je Kanal einen Discord-
Server über einen separaten Bot-Invite-OAuth-Callback. `discord_guilds` hält
Server-ID, Kanal, Verbindungszeitpunkt und verbindendes Mitglied fest;
`discord_role_mappings` speichert VIP- und Moderator-Rollen als Discord-Roh-IDs.
Die Bot-Invite-Tokens werden verworfen. Der Bot-Token ist ein Worker-Secret und
wird nur für aktuelle Abfragen von Server, Rollen und Bot-Mitgliedschaft
verwendet. Ein Server kann nur einem Kanal gehören. Eine neue Verbindung mit
einem anderen Server ersetzt die bisherige Verbindung dieses Kanals und löscht
deren Zuordnungen. Beim Trennen werden Verbindung und Zuordnungen gelöscht.

Die Rollen werden erst mit „Speichern“ übernommen. `@everyone` und verwaltete
Rollen stehen nicht zur Auswahl; zu hohe Rollen bleiben speicherbar und werden
mit einem Hinweis markiert. Subscriber-Rollen kommen aus Discords eigener
Twitch-Integration. `disconnectDiscordServer` ist der Eintrittspunkt für die
Rollenbereinigung, die ein späterer Abgleich vor dem Löschen einfügen kann.

Für spätere Discord-Rollenaktionen liefert `replaceDiscordLink` die bei einer
Neuverknüpfung ersetzten Konten zurück. `removeDiscordLink` liefert die beim
Lösen der Verknüpfung entfernte Zeile zurück. Beide Rückgabewerte sind die
Eintrittspunkte, an denen nachfolgende Teile verwaltete Discord-Rollen entfernen
können.

## Discord-Modul-Checkliste

- [x] **Contract und Registry:** `discord` registriert sich als normales Modul,
  ohne `consumes`; `!discord` folgt pro Kanal dem Modulstatus.
- [x] **Globale Verknüpfung:** `discord_links` erzwingt je eine eindeutige
  Discord- und Twitch-Identität; OAuth-Zustand ist browsergebunden und einmalig.
- [x] **Sprachen und öffentliche Seite:** Copy liegt in `de` und `en`; die
  eigenständige Seite fordert keine Dashboard-Sitzung.
- [x] **Server und Rangrollen:** Serververbindungen und explizite VIP-/Moderator-
  Zuordnungen sind kanalgebunden; der Dashboard-Status wird live geprüft.
- [x] **Folgearbeiten:** `replaceDiscordLink` und `removeDiscordLink` geben die
  betroffenen Linkzeilen für die spätere Rollenbereinigung zurück.

## Grenzen

Module importieren einander nicht. Dadurch bleiben Settings, Domainregeln, Persistenz und UI eines Slices unabhängig austauschbar. Gemeinsame, modulübergreifende Verträge gehören in `src/modules/contract.ts`; fachliche Regeln gehören nicht in diesen Host-Contract. Der Worker kennt nur Host, Registry und die von der Registry bereitgestellten Schnittstellen.
