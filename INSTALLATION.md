# Installation & Inbetriebnahme – IPS Automation MCP Server

Schritt-für-Schritt-Anleitung, damit Claude deine IP-Symcon Skripte lesen,
analysieren, umbauen und ausführen kann.

---

## Überblick: Wie das Ganze funktioniert

```
┌─────────────────┐   stdio    ┌──────────────────┐   JSON-RPC    ┌──────────────┐
│  Claude Desktop │ ─────────► │  MCP Server      │ ────────────► │  IP-Symcon   │
│  (dein PC)      │            │  (Node.js)       │   Port 3777   │  (Unraid)    │
└─────────────────┘            └──────────────────┘               └──────────────┘
```

Der MCP-Server läuft **auf demselben PC wie Claude Desktop** (nicht auf Unraid).
Er verbindet sich übers Netzwerk mit IPS auf deinem Unraid-Server (192.168.178.60).

---

## TEIL A – Voraussetzungen schaffen (in IP-Symcon)

### Schritt 1: Fernzugriff in IPS aktivieren

Die JSON-RPC API ist durch den Fernzugriff abgesichert. Ohne gesetztes
Fernzugriff-Passwort funktioniert nichts.

1. Öffne die **IP-Symcon Verwaltungskonsole**
2. Gehe zu **Einstellungen → Fernzugriff**
3. Vergib ein **Passwort** (falls noch keins gesetzt ist)
4. **Speichern**

> ⚠️ Wichtig: Das ist NICHT dein Account-Passwort von symcon.de.
> Es ist ein separates Fernzugriff-Passwort.

### Schritt 2: Zugangsdaten notieren

Du brauchst gleich drei Dinge:

| Was | Wert (Beispiel) | Dein Wert |
|-----|-----------------|-----------|
| **Host/IP** | `192.168.178.60` (dein Unraid) | _________________ |
| **Benutzer** | deine **Lizenz-E-Mail-Adresse** | _________________ |
| **Passwort** | das Fernzugriff-Passwort aus Schritt 1 | _________________ |

> Der Benutzername ist immer die **Lizenz-E-Mail**, nicht der Account-Name.

---

## TEIL B – Node.js installieren (auf deinem PC)

### Schritt 3: Node.js prüfen / installieren

Öffne eine Eingabeaufforderung (Windows: `cmd`) und tippe:

```bash
node --version
```

- Erscheint eine Version **v18 oder höher** → weiter zu Teil C.
- Erscheint ein Fehler → installiere Node.js:
  - Lade die **LTS-Version** von https://nodejs.org herunter
  - Installiere mit Standardeinstellungen
  - Eingabeaufforderung **neu öffnen** und `node --version` erneut prüfen

---

## TEIL C – MCP Server einrichten

### Schritt 4: Archiv entpacken

1. Entpacke `ips-automation-mcp.tar.gz` an einen festen Ort, z.B.:
   - Windows: `C:\Tools\ips-automation-mcp`
   - macOS/Linux: `~/Tools/ips-automation-mcp`

> Merke dir diesen Pfad – du brauchst ihn in Schritt 7.

### Schritt 5: Abhängigkeiten installieren & bauen

Öffne eine Eingabeaufforderung **in diesem Ordner**:

```bash
cd C:\Tools\ips-automation-mcp
npm install
npm run build
```

Das erstellt den `dist`-Ordner mit der lauffähigen `server.js`.

### Schritt 6: Verbindung TESTEN (wichtig!)

Bevor du Claude einrichtest, prüfe ob die Verbindung steht. Ersetze die Werte
durch deine echten Zugangsdaten aus Schritt 2:

**Windows (CMD):**
```cmd
set IPS_HOST=192.168.178.60 && set IPS_USER=deine@email.de && set IPS_PASS=deinPasswort && node test-connection.mjs
```

**macOS/Linux:**
```bash
IPS_HOST=192.168.178.60 IPS_USER=deine@email.de IPS_PASS=deinPasswort node test-connection.mjs
```

✅ Bei Erfolg siehst du die IPS-Version und Anzahl deiner Skripte/Objekte.
❌ Bei Fehler zeigt das Skript eine Checkliste – arbeite sie durch, bevor du weitermachst.

---

## TEIL D – Claude Desktop verbinden

### Schritt 7: Konfigurationsdatei öffnen

Die Datei `claude_desktop_config.json` liegt hier:

- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
  (in die Adresszeile des Explorers `%APPDATA%\Claude` eingeben)
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`

Existiert die Datei nicht? Einfach neu anlegen.

> Alternativ in Claude Desktop: **Einstellungen → Entwickler → Konfiguration bearbeiten**

### Schritt 8: Server eintragen

Füge folgenden Inhalt ein (Pfad und Zugangsdaten anpassen!):

```json
{
  "mcpServers": {
    "ips-automation": {
      "command": "node",
      "args": ["C:/Tools/ips-automation-mcp/dist/server.js"],
      "env": {
        "IPS_HOST": "192.168.178.60",
        "IPS_PORT": "3777",
        "IPS_USER": "deine@email.de",
        "IPS_PASS": "deinPasswort"
      }
    }
  }
}
```

> ⚠️ Pfad-Hinweis (Windows): Im JSON entweder **Schrägstriche** `/` verwenden
> (`C:/Tools/...`) oder **doppelte Backslashes** `\\` (`C:\\Tools\\...`).
> Einfache Backslashes funktionieren nicht.

> Falls du schon andere MCP-Server (z.B. n8n) konfiguriert hast: Füge nur den
> `"ips-automation"`-Block innerhalb von `"mcpServers"` hinzu, nicht die ganze Datei ersetzen.

### Schritt 9: Claude Desktop neu starten

**Komplett beenden** (nicht nur Fenster schließen – im System-Tray rechtsklick → Beenden)
und neu öffnen.

### Schritt 10: Funktion prüfen

Schreibe Claude:

> „Zeige mir alle meine IP-Symcon Skripte"

Claude sollte jetzt `script_list` aufrufen und deine Skripte auflisten.
Erscheint stattdessen nichts oder ein Fehler → siehe Fehlerbehebung unten.

---

## TEIL E – Loslegen: typische Aufgaben

Sobald alles läuft, kannst du Claude z.B. bitten:

| Was du sagst | Was Claude tut |
|--------------|----------------|
| „Zeig alle Skripte mit 'Pool' im Namen" | `script_list` mit Filter |
| „Lies das Pool-Pump-Skript und erkläre es" | `script_read` + Analyse |
| „Optimiere das Skript und schreib es zurück" | `script_read` → `script_write` |
| „Erstelle eine Automation die X macht" | `object_search` → `script_create` |
| „Führ das Skript aus und prüf auf Fehler" | `script_execute` → `system_log` |
| „Finde die Variablen-ID des Außentemperatursensors" | `object_search` |

> 💡 Tipp: Lass Claude bei Änderungen immer erst `script_read` machen,
> damit der Originalcode bekannt ist, bevor optimiert wird.

---

## Fehlerbehebung

**Claude zeigt keine Tools / „kein MCP-Server"**
- Pfad in der config falsch? Prüfe ob `dist/server.js` wirklich existiert.
- JSON-Syntaxfehler? Prüfe auf fehlende Kommas / Klammern (z.B. mit jsonlint.com).
- Claude Desktop wirklich komplett neugestartet (Tray)?

**„401 – Authentifizierung fehlgeschlagen"**
- Benutzer = Lizenz-E-Mail? Passwort = Fernzugriff-Passwort?
- Fernzugriff in IPS überhaupt aktiviert (Teil A)?
- Zu viele Fehlversuche → IPS sperrt kurz. Ein paar Minuten warten.

**„Verbindung fehlgeschlagen / Timeout"**
- IP/Port erreichbar? Im Browser `http://192.168.178.60:3777` testen.
- Firewall/VLAN-Regeln zwischen PC und Unraid? (Du hast Multi-VLAN-Setup!)
- Läuft IPS auf Unraid wirklich auf Port 3777?

**Server startet, aber Tool-Aufruf bringt „kein JSON"**
- Falscher Port oder falsche URL – meist ein Tippfehler in `IPS_HOST`/`IPS_PORT`.

---

## Sicherheitshinweis

Der MCP-Server hat **vollen Schreibzugriff** auf deine IPS-Skripte (lesen,
ändern, ausführen, löschen). Das ist gewollt – aber behandle die
`claude_desktop_config.json` wie ein Passwort-File. Sie enthält dein
Fernzugriff-Passwort im Klartext. Halte den PC entsprechend abgesichert.

---

## Haftungsausschluss

**Die Nutzung dieser Software erfolgt vollständig auf eigene Gefahr und eigene
Verantwortung.** Der Autor übernimmt **keinerlei Haftung** für direkte oder indirekte
Schäden, Datenverluste, Fehlfunktionen oder sonstige Folgen, die aus Installation,
Konfiguration oder Nutzung entstehen – gleich aus welchem Rechtsgrund.

Da Claude eigenständig Skripte ändern, ausführen und löschen kann, wird vor dem
produktiven Einsatz dringend ein **vollständiges Backup** des IP-Symcon Systems empfohlen.
Die Software wird „wie besehen" ohne jegliche Gewährleistung bereitgestellt.
