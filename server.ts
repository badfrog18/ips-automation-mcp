/**
 * IP-Symcon Automation MCP Server
 * Für Claude Desktop – stdio Transport
 *
 * Ziel: Claude kann IPS-Skripte lesen, analysieren, umschreiben,
 *       neu erstellen und ausführen → vollautomatische Automation-Entwicklung
 *
 * Setup (claude_desktop_config.json):
 * {
 *   "mcpServers": {
 *     "ips-automation": {
 *       "command": "node",
 *       "args": ["/pfad/zu/ips-automation-mcp/dist/server.js"],
 *       "env": {
 *         "IPS_HOST": "192.168.178.60",
 *         "IPS_PORT": "3777",
 *         "IPS_USER": "deine@email.de",
 *         "IPS_PASS": "deinPasswort"
 *       }
 *     }
 *   }
 * }
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// ── Konfiguration ─────────────────────────────────────────────────────────────
const IPS_HOST = process.env.IPS_HOST ?? '127.0.0.1';
const IPS_PORT = process.env.IPS_PORT ?? '3777';
const IPS_USER = process.env.IPS_USER ?? '';
const IPS_PASS = process.env.IPS_PASS ?? '';
const IPS_URL  = `http://${IPS_HOST}:${IPS_PORT}/api/`;
// Timeout konfigurierbar – auf langsamen Systemen (Raspi, große DB) höher setzen.
const IPS_TIMEOUT = parseInt(process.env.IPS_TIMEOUT ?? '30000', 10);

// ── JSON-RPC Basis-Client ─────────────────────────────────────────────────────
let rpcId = 0;

async function rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
  const auth = Buffer.from(`${IPS_USER}:${IPS_PASS}`).toString('base64');
  const body  = { jsonrpc: '2.0', id: ++rpcId, method, params };

  let res: Response;
  try {
    res = await fetch(IPS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Basic ${auth}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(IPS_TIMEOUT),
    });
  } catch (e) {
    if (e instanceof Error && e.name === 'TimeoutError') {
      throw new Error(`Timeout (${Math.round(IPS_TIMEOUT/1000)}s) bei ${method} – IPS unter ${IPS_HOST}:${IPS_PORT} erreichbar? Bei großen Systemen ggf. IPS_TIMEOUT erhöhen.`);
    }
    throw new Error(`Verbindung zu IPS fehlgeschlagen (${IPS_HOST}:${IPS_PORT}): ${e instanceof Error ? e.message : String(e)}`);
  }

  if (res.status === 401) {
    throw new Error(`Authentifizierung fehlgeschlagen (401). IPS_USER/IPS_PASS prüfen.`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${res.statusText} bei ${method}`);
  }

  // IPS liefert bei Fehlern manchmal HTML statt JSON
  const text = await res.text();
  let data: { result?: T; error?: { code: number; message: string } };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Ungültige Antwort von IPS bei ${method} (kein JSON): ${text.slice(0, 200)}`);
  }

  if (data.error) throw new Error(`IPS Fehler [${data.error.code}] bei ${method}: ${data.error.message}`);
  return data.result as T;
}

// Hilfsfunktionen
const ok  = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const err = (e: unknown)   => ({ content: [{ type: 'text' as const, text: `❌ ${e instanceof Error ? e.message : String(e)}` }], isError: true as const });

/**
 * Löscht ein Skript zuverlässig – inklusive der PHP-Datei auf der Platte.
 *
 * Hintergrund: IPS_DeleteScript erwartet je nach Version einen zweiten Parameter
 * ($delete_file). Fehlt er, bleibt die .ips.php-Datei liegen oder der Aufruf scheitert.
 * Wir versuchen zuerst die 2-Parameter-Signatur, fallen sonst auf 1-Parameter zurück,
 * und verifizieren am Ende, dass das Objekt wirklich verschwunden ist.
 *
 * @returns true wenn das Skript danach nicht mehr existiert, sonst false
 */
async function deleteScriptSafe(scriptId: number): Promise<boolean> {
  // Versuch 1: moderne Signatur mit File-Löschung
  try {
    await rpc('IPS_DeleteScript', [scriptId, true]);
  } catch {
    // Versuch 2: alte Signatur ohne File-Flag
    try {
      await rpc('IPS_DeleteScript', [scriptId]);
    } catch {
      // Versuch 3: generisches Objekt-Löschen als letzter Ausweg
      try {
        await rpc('IPS_DeleteObject', [scriptId]);
      } catch {
        return false;
      }
    }
  }
  // Verifizieren: existiert das Objekt noch?
  try {
    await rpc('IPS_GetObject', [scriptId]);
    return false; // Objekt existiert noch → Löschen fehlgeschlagen
  } catch {
    return true;  // GetObject wirft → Objekt ist weg → Erfolg
  }
}

/**
 * Räumt verwaiste __claude_eval_…-Temp-Skripte auf.
 * @returns Array der gelöschten IDs
 */
async function cleanupEvalScripts(): Promise<number[]> {
  const deleted: number[] = [];
  let ids: number[] = [];
  try {
    ids = await rpc<number[]>('IPS_GetScriptList', []);
  } catch {
    return deleted;
  }
  for (const id of ids) {
    try {
      const obj = await rpc<{ ObjectName: string }>('IPS_GetObject', [id]);
      if (obj.ObjectName.startsWith('__claude_eval_')) {
        if (await deleteScriptSafe(id)) deleted.push(id);
      }
    } catch { /* einzelne überspringen */ }
  }
  return deleted;
}

/**
 * Serialisiert einen String injection-sicher für die Einbettung in PHP-Code.
 * Base64 umgeht alle Quoting-Probleme (Quotes, Backslashes, Umlaute, Newlines).
 */
function phpString(s: string): string {
  return `base64_decode('${Buffer.from(s, 'utf8').toString('base64')}')`;
}

/**
 * Führt PHP-Code serverseitig in IPS aus und liefert den echten Rückgabewert zurück.
 *
 * WICHTIG: IPS_RunScript läuft asynchron und liefert nur `true` – die echo-Ausgabe
 * landet dann nur im IPS-Log. Deshalb nutzen wir IPS_RunScriptWait: das führt das
 * Skript synchron aus und gibt die echo-Ausgabe als String zurück. Damit lassen sich
 * ganze Suchvorgänge in EINEM einzigen RPC-Call innerhalb von IPS erledigen – statt
 * tausender einzelner IPS_GetObject-Roundtrips vom Client aus.
 *
 * Der PHP-Code sollte seinen Rückgabewert per `return <wert>;` liefern (beliebiger
 * JSON-serialisierbarer Typ). Das Temp-Skript wird garantiert wieder aufgeräumt.
 */
async function evalPhp<T = unknown>(phpBody: string): Promise<T> {
  let temp_id: number | null = null;
  try {
    const tag = `__claude_eval_${Date.now()}_${Math.floor(Math.random() * 100000)}__`;
    temp_id = await rpc<number>('IPS_CreateScript', [0]);
    await rpc('IPS_SetName', [temp_id, tag]);
    // Der Trick: wir wrappen den Body in eine Funktion, fangen den Return ab
    // und geben ihn als JSON über die echo-Ausgabe zurück.
    const wrapped =
      `<?php\n` +
      `$__result = (function() {\n${phpBody}\n})();\n` +
      `echo json_encode($__result);\n`;
    await rpc('IPS_SetScriptContent', [temp_id, wrapped]);
    // Synchron ausführen – liefert die echo-Ausgabe zurück (und macht das
    // anschließende Löschen im finally-Block gefahrlos, da das Skript fertig ist).
    const raw = await rpc<string>('IPS_RunScriptWait', [temp_id]);
    if (raw === undefined || raw === null || raw === '') {
      return null as T;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  } finally {
    if (temp_id !== null) {
      await deleteScriptSafe(temp_id);
    }
  }
}

// ── MCP Server ────────────────────────────────────────────────────────────────
const server = new McpServer({ name: 'ips-automation', version: '2.3.0' });

// ═══════════════════════════════════════════════════════════════════════════════
// GRUPPE 1: SKRIPT-TOOLS  (das Herzstück für Automation-Entwicklung)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Skript-Inhalt lesen
 * → Claude kann bestehende Automationen analysieren und verstehen
 */
server.tool(
  'script_read',
  'Liest den PHP-Quellcode eines IP-Symcon Skripts anhand seiner Objekt-ID. ' +
  'Gibt den vollständigen Skriptinhalt zurück, den Claude analysieren und optimieren kann.',
  { script_id: z.number().int().positive().describe('Objekt-ID des Skripts in IP-Symcon') },
  async ({ script_id }) => {
    try {
      const info = await rpc<{ ScriptFile: string; ScriptIsBroken: boolean; ScriptExecuted: number }>('IPS_GetScript', [script_id]);
      const obj  = await rpc<{ ObjectName: string; ObjectInfo: string }>('IPS_GetObject', [script_id]);
      const content = await rpc<string>('IPS_GetScriptContent', [script_id]);
      const lastRun = info.ScriptExecuted
        ? new Date(info.ScriptExecuted * 1000).toLocaleString('de-AT')
        : 'Noch nie';

      return ok(
        `📄 Skript: "${obj.ObjectName}" (ID: ${script_id})\n` +
        `Info: ${obj.ObjectInfo || '–'}\n` +
        `Defekt: ${info.ScriptIsBroken ? '⚠️ JA' : 'Nein'}\n` +
        `Zuletzt ausgeführt: ${lastRun}\n` +
        `${'─'.repeat(60)}\n` +
        content
      );
    } catch (e) { return err(e); }
  }
);

/**
 * Skript-Inhalt schreiben/überschreiben
 * → Claude kann optimierten Code direkt zurückschreiben
 */
server.tool(
  'script_write',
  'Schreibt neuen PHP-Code in ein bestehendes IP-Symcon Skript (überschreibt den Inhalt). ' +
  'Verwende dies nach einer Analyse um optimierten oder reparierten Code zu speichern.',
  {
    script_id: z.number().int().positive().describe('Objekt-ID des Skripts'),
    content:   z.string().min(1).describe('Der neue PHP-Quellcode (vollständig, ersetzt alten Inhalt)'),
  },
  async ({ script_id, content }) => {
    try {
      const obj = await rpc<{ ObjectName: string; ObjectType: number }>('IPS_GetObject', [script_id]);
      if (obj.ObjectType !== 3) {
        const typeNames = ['Kategorie','Instanz','Variable','Skript','Event','Media','Link'];
        return err(`Objekt #${script_id} ist kein Skript, sondern "${typeNames[obj.ObjectType] ?? obj.ObjectType}". Abgebrochen, um Datenverlust zu vermeiden.`);
      }
      await rpc('IPS_SetScriptContent', [script_id, content]);
      return ok(`✅ Skript "${obj.ObjectName}" (ID: ${script_id}) erfolgreich aktualisiert.\nZeilen: ${content.split('\n').length}`);
    } catch (e) { return err(e); }
  }
);

/**
 * Neues Skript anlegen
 * → Claude kann neue Automationen von Grund auf erstellen
 */
server.tool(
  'script_create',
  'Erstellt ein neues PHP-Skript in IP-Symcon und setzt sofort den Inhalt. ' +
  'Gibt die neue Skript-ID zurück. Ideal für neue Automationen die Claude komplett erstellt.',
  {
    name:      z.string().min(1).describe('Name des neuen Skripts (erscheint im IPS-Objektbaum)'),
    parent_id: z.number().int().default(0).describe('Übergeordnetes Objekt (0 = Root-Kategorie)'),
    content:   z.string().min(1).describe('PHP-Quellcode des neuen Skripts'),
    info:      z.string().default('').describe('Optionale Beschreibung/Info-Text'),
  },
  async ({ name, parent_id, content, info }) => {
    let new_id: number | null = null;
    try {
      new_id = await rpc<number>('IPS_CreateScript', [0]); // 0 = PHP Script
      await rpc('IPS_SetParent', [new_id, parent_id]);
      await rpc('IPS_SetName', [new_id, name]);
      if (info) await rpc('IPS_SetInfo', [new_id, info]);
      await rpc('IPS_SetScriptContent', [new_id, content]);
      return ok(`✅ Neues Skript erstellt!\nName: "${name}"\nID: ${new_id}\nParent: ${parent_id}\nZeilen: ${content.split('\n').length}`);
    } catch (e) {
      // Rollback: bei Teilfehler das halb angelegte Skript wieder entfernen
      if (new_id !== null) {
        try { await deleteScriptSafe(new_id); } catch {}
      }
      return err(e);
    }
  }
);

/**
 * Skript ausführen und Ergebnis zurückbekommen
 * → Claude kann testen ob sein Code funktioniert
 */
server.tool(
  'script_execute',
  'Führt ein IP-Symcon Skript synchron aus und gibt die Ausgabe (echo/print) und Laufzeit zurück. ' +
  'Claude kann damit eigene Skripte nach dem Schreiben sofort testen.',
  {
    script_id:  z.number().int().positive().describe('Objekt-ID des auszuführenden Skripts'),
    parameters: z.record(z.union([z.string(), z.number(), z.boolean()])).optional()
                  .describe('Optionale Parameter als Key-Value-Objekt (landen in $_IPS)'),
  },
  async ({ script_id, parameters }) => {
    try {
      const obj   = await rpc<{ ObjectName: string }>('IPS_GetObject', [script_id]);
      const start = Date.now();
      let result: string;

      // Wait-Varianten: laufen synchron und liefern die echo-Ausgabe zurück.
      // (IPS_RunScript/-Ex laufen asynchron und geben nur `true` zurück.)
      if (parameters && Object.keys(parameters).length > 0) {
        result = await rpc<string>('IPS_RunScriptWaitEx', [script_id, parameters]);
      } else {
        result = await rpc<string>('IPS_RunScriptWait', [script_id]);
      }

      const ms = Date.now() - start;
      // Nach Ausführung Skript-Status prüfen
      const info = await rpc<{ ScriptIsBroken: boolean }>('IPS_GetScript', [script_id]);

      return ok(
        `▶️ Skript "${obj.ObjectName}" ausgeführt (${ms}ms)\n` +
        `Status: ${info.ScriptIsBroken ? '❌ FEHLER – Skript ist als defekt markiert!' : '✅ Erfolgreich'}\n` +
        `Ausgabe: ${result || '(keine Ausgabe)'}`
      );
    } catch (e) { return err(e); }
  }
);

/**
 * Alle Skripte auflisten
 * → Claude bekommt einen Überblick was schon existiert
 */
server.tool(
  'script_list',
  'Listet alle vorhandenen IP-Symcon Skripte auf (Name, ID, Status, letzter Lauf). ' +
  'Ideal als erster Schritt um zu verstehen welche Automationen bereits existieren.',
  {
    search: z.string().default('').describe('Optionaler Suchbegriff für Skriptnamen (leer = alle)'),
  },
  async ({ search }) => {
    try {
      // Serverseitig in IPS auflisten – ein einziger RPC-Call statt N Roundtrips.
      const php = `
        $term = ${phpString(search)};
        $out = [];
        $total = 0;
        foreach (IPS_GetScriptList() as $id) {
            $total++;
            $o = IPS_GetObject($id);
            if ($term !== '' && mb_stripos($o['ObjectName'], $term) === false) continue;
            $s = IPS_GetScript($id);
            $out[] = [
                'id'       => $id,
                'name'     => $o['ObjectName'],
                'info'     => $o['ObjectInfo'],
                'broken'   => $s['ScriptIsBroken'],
                'executed' => $s['ScriptExecuted'],
            ];
        }
        return ['total' => $total, 'items' => $out];
      `;

      type SItem = { id: number; name: string; info: string; broken: boolean; executed: number };
      const res = await evalPhp<{ total: number; items: SItem[] }>(php);

      if (!res) return err('Keine Antwort von IPS erhalten.');

      const lines: string[] = [
        `📋 IP-Symcon Skripte (${res.total} gesamt${search ? `, ${res.items.length} passend zu "${search}"` : ''}):\n`,
      ];
      for (const s of res.items) {
        const lastRun = s.executed
          ? new Date(s.executed * 1000).toLocaleString('de-AT')
          : 'nie';
        const status = s.broken ? '❌' : '✅';
        lines.push(`${status} #${String(s.id).padEnd(8)} "${s.name}"${s.info ? ' – ' + s.info : ''} (zuletzt: ${lastRun})`);
      }

      return ok(lines.join('\n'));
    } catch (e) { return err(e); }
  }
);

/**
 * Skript löschen
 */
server.tool(
  'script_delete',
  'Löscht ein IP-Symcon Skript dauerhaft. Vorsicht: nicht rückgängig machbar!',
  { script_id: z.number().int().positive().describe('Objekt-ID des zu löschenden Skripts') },
  async ({ script_id }) => {
    try {
      const obj = await rpc<{ ObjectName: string; ObjectType: number }>('IPS_GetObject', [script_id]);
      if (obj.ObjectType !== 3) {
        const typeNames = ['Kategorie','Instanz','Variable','Skript','Event','Media','Link'];
        return err(`Objekt #${script_id} ist kein Skript, sondern "${typeNames[obj.ObjectType] ?? obj.ObjectType}". Abgebrochen.`);
      }
      const success = await deleteScriptSafe(script_id);
      if (!success) {
        return err(`Skript "${obj.ObjectName}" (ID: ${script_id}) konnte nicht vollständig gelöscht werden.`);
      }
      return ok(`🗑️ Skript "${obj.ObjectName}" (ID: ${script_id}) wurde gelöscht (inkl. PHP-Datei).`);
    } catch (e) { return err(e); }
  }
);

// ═══════════════════════════════════════════════════════════════════════════════
// GRUPPE 2: VARIABLEN & OBJEKTE  (Kontext für die Automationen)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Variablen/Objekte suchen
 * → Claude findet IDs für Geräte/Sensoren die im Skript verwendet werden sollen
 */
server.tool(
  'object_search',
  'Sucht IP-Symcon Objekte nach Name (Teilmatch). Gibt ID, Typ, aktuellen Wert zurück. ' +
  'Claude braucht das um die richtigen Variablen-IDs für neue Skripte zu finden.',
  {
    query:   z.string().min(2).describe('Suchbegriff, z.B. "Pool", "Temperatur", "Licht"'),
    types:   z.array(z.number().int().min(0).max(6)).default([]).describe(
               'Objekttypen filtern: 0=Kat, 1=Inst, 2=Var, 3=Skript, 4=Event, 5=Media, 6=Link (leer=alle)'
             ),
    max:     z.number().int().min(1).max(100).default(30).describe('Max. Ergebnisse'),
  },
  async ({ query, types, max }) => {
    try {
      // Suche läuft komplett SERVERSEITIG in IPS (ein einziger RPC-Call).
      // Das ist auch bei >10.000 Objekten schnell, weil keine tausenden
      // Einzel-Roundtrips vom Client nötig sind.
      const typeNames = ['Kategorie','Instanz','Variable','Skript','Event','Media','Link'];
      const typeFilter = JSON.stringify(types);

      const php = `
        $term = ${phpString(query)};
        $types = json_decode('${typeFilter}', true);
        $max = ${max};
        $out = [];
        foreach (IPS_GetObjectList() as $id) {
            if (count($out) >= $max) break;
            $o = IPS_GetObject($id);
            if (mb_stripos($o['ObjectName'], $term) === false) continue;
            if (!empty($types) && !in_array($o['ObjectType'], $types)) continue;
            $entry = [
                'id'   => $id,
                'name' => $o['ObjectName'],
                'type' => $o['ObjectType'],
                'val'  => null,
            ];
            if ($o['ObjectType'] === 2) { // Variable → formatierter Wert
                $entry['val'] = @GetValueFormatted($id);
            }
            $out[] = $entry;
        }
        return ['total' => count($out), 'items' => $out];
      `;

      type Hit = { id: number; name: string; type: number; val: string | null };
      const res = await evalPhp<{ total: number; items: Hit[] }>(php);

      if (!res || !res.items || res.items.length === 0) {
        return ok(`🔍 "${query}" – keine Treffer.`);
      }

      const limitHit = res.items.length >= max;
      const lines: string[] = [
        `🔍 "${query}" – ${res.items.length} Treffer${limitHit ? ' (Limit erreicht, ggf. max erhöhen)' : ''}:\n`,
      ];
      for (const h of res.items) {
        const extra = h.val !== null && h.val !== undefined ? ` = ${h.val}` : '';
        lines.push(`#${String(h.id).padEnd(8)} [${typeNames[h.type] ?? h.type}] "${h.name}"${extra}`);
      }
      return ok(lines.join('\n'));
    } catch (e) { return err(e); }
  }
);

/**
 * Variable lesen
 */
server.tool(
  'variable_read',
  'Liest den aktuellen Wert einer IP-Symcon Variable (formatiert und roh).',
  { variable_id: z.number().int().positive() },
  async ({ variable_id }) => {
    try {
      const obj       = await rpc<{ ObjectName: string }>('IPS_GetObject', [variable_id]);
      const formatted = await rpc<string>('GetValueFormatted', [variable_id]);
      const raw       = await rpc('GetValue', [variable_id]);
      const varInfo   = await rpc<{ VariableType: number; VariableProfile: string; VariableUpdated: number }>(
        'IPS_GetVariable', [variable_id]
      );
      const typeNames = ['Boolean','Integer','Float','String'];
      const updated   = new Date(varInfo.VariableUpdated * 1000).toLocaleString('de-AT');

      return ok(
        `📊 Variable "${obj.ObjectName}" (#${variable_id})\n` +
        `Typ: ${typeNames[varInfo.VariableType] ?? varInfo.VariableType}\n` +
        `Profil: ${varInfo.VariableProfile || '–'}\n` +
        `Wert: ${formatted} (roh: ${JSON.stringify(raw)})\n` +
        `Aktualisiert: ${updated}`
      );
    } catch (e) { return err(e); }
  }
);

/**
 * Variable schreiben / Aktion auslösen
 */
server.tool(
  'variable_set',
  'Setzt eine IP-Symcon Variable oder löst eine Aktion aus (für Aktoren: RequestAction bevorzugt).',
  {
    variable_id:    z.number().int().positive(),
    value:          z.union([z.boolean(), z.number(), z.string()]),
    use_action:     z.boolean().default(true).describe('true = RequestAction (für Aktoren), false = SetValue (direkt)'),
  },
  async ({ variable_id, value, use_action }) => {
    try {
      const obj = await rpc<{ ObjectName: string }>('IPS_GetObject', [variable_id]);
      if (use_action) {
        await rpc('RequestAction', [variable_id, value]);
        return ok(`✅ RequestAction auf "${obj.ObjectName}" (#${variable_id}) → ${value}`);
      } else {
        await rpc('SetValue', [variable_id, value]);
        return ok(`✅ SetValue auf "${obj.ObjectName}" (#${variable_id}) → ${value}`);
      }
    } catch (e) { return err(e); }
  }
);

/**
 * Objektbaum/Struktur lesen
 */
server.tool(
  'object_children',
  'Listet alle Kind-Objekte eines IPS-Objekts auf (ID=0 für Root). Zeigt die Baumstruktur.',
  { parent_id: z.number().int().default(0) },
  async ({ parent_id }) => {
    try {
      const php = `
        $out = [];
        foreach (IPS_GetChildrenIDs(${parent_id}) as $id) {
            $o = IPS_GetObject($id);
            $out[] = ['id' => $id, 'name' => $o['ObjectName'], 'type' => $o['ObjectType'], 'hasChildren' => $o['HasChildren']];
        }
        return $out;
      `;
      type Child = { id: number; name: string; type: number; hasChildren: boolean };
      const kids = await evalPhp<Child[]>(php);
      const typeNames = ['📁','🔧','📊','📄','⚡','🎬','🔗'];

      if (!kids || kids.length === 0) {
        return ok(`Objekt #${parent_id} hat keine Kinder.`);
      }
      const lines = [`Kinder von #${parent_id} (${kids.length}):\n`];
      for (const o of kids) {
        const icon = typeNames[o.type] ?? '?';
        lines.push(`${icon} #${String(o.id).padEnd(8)} "${o.name}"${o.hasChildren ? ' ▶' : ''}`);
      }
      return ok(lines.join('\n'));
    } catch (e) { return err(e); }
  }
);

// ═══════════════════════════════════════════════════════════════════════════════
// GRUPPE 3: SYSTEM & DIAGNOSE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Status-Log lesen
 * → Claude sieht Fehler nach Skript-Ausführung
 */
server.tool(
  'system_log',
  'Liest das IP-Symcon Statusprotokoll. Nach einem Skript-Fehler zeigt dies die genaue Fehlermeldung. ' +
  'Claude nutzt das zur Fehlerdiagnose nach script_execute.',
  {
    types: z.array(z.number().int().min(0).max(6)).default([3, 4])
             .describe('Log-Typen: 0=Info, 1=OK, 2=Hinweis, 3=Warnung, 4=Fehler, 5=Debug, 6=Custom'),
    limit: z.number().int().min(1).max(100).default(20),
  },
  async ({ types, limit }) => {
    try {
      const loggerIDs = await rpc<number[]>(
        'IPS_GetInstanceListByModuleID', ['{B69010EA-96D5-46DF-B885-24821B8C8DBD}']
      );
      if (!loggerIDs || loggerIDs.length === 0) {
        return err('Keine UtilityControl-Logger-Instanz gefunden. System-Log nicht verfügbar.');
      }
      const loggerID = loggerIDs[0];

      const typeLabels = ['ℹ️ Info','✅ OK','💬 Hinweis','⚠️ Warnung','❌ Fehler','🐛 Debug','📌 Custom'];
      type LogMsg = { TimeStamp: number; Sender: string; Message: string; Type: number };
      let messages: LogMsg[] = [];

      for (const type of types) {
        const msgs = await rpc<LogMsg[]>('UC_GetLastLogMessages', [loggerID, type]);
        if (Array.isArray(msgs)) {
          messages.push(...msgs.map(m => ({ ...m, Type: type })));
        }
      }

      messages.sort((a, b) => b.TimeStamp - a.TimeStamp);
      messages = messages.slice(0, limit);

      if (messages.length === 0) {
        return ok('📋 System-Log: keine Einträge für die gewählten Typen.');
      }

      const lines = [`📋 System-Log (${messages.length} Einträge):\n`];
      for (const m of messages) {
        const time = new Date(m.TimeStamp * 1000).toLocaleString('de-AT');
        lines.push(`${typeLabels[m.Type] ?? m.Type} [${time}] ${m.Sender}: ${m.Message}`);
      }
      return ok(lines.join('\n'));
    } catch (e) { return err(e); }
  }
);

/**
 * IPS System-Info
 */
server.tool(
  'system_info',
  'Gibt IP-Symcon Systeminformationen zurück (Version, Laufzeit).',
  {},
  async () => {
    try {
      const version   = await rpc<string>('IPS_GetKernelVersion', []);
      const revision  = await rpc<string>('IPS_GetKernelRevision', []);
      // IPS_GetKernelRuntime existiert nicht (mehr) – Uptime aus der Startzeit berechnen.
      const startTime = await rpc<number>('IPS_GetKernelStartTime', []);
      const uptime    = Math.max(0, Math.floor(Date.now() / 1000) - startTime);
      const d = Math.floor(uptime / 86400);
      const h = Math.floor((uptime % 86400) / 3600);
      const m = Math.floor((uptime % 3600) / 60);
      return ok(`🏠 IP-Symcon ${version} (Rev. ${revision.slice(0, 10)})\nLaufzeit: ${d ? `${d}d ` : ''}${h}h ${m}min\nHost: ${IPS_HOST}:${IPS_PORT}`);
    } catch (e) { return err(e); }
  }
);

/**
 * PHP-Code direkt evaluieren (ohne persistentes Skript)
 * → Claude kann Code-Schnipsel testen ohne ein Skript anzulegen
 */
server.tool(
  'php_eval',
  'Führt PHP-Code direkt in IP-Symcon aus ohne ein persistentes Skript anzulegen. ' +
  'Ideal zum schnellen Testen von Code-Schnipseln, Variablen-IDs prüfen, etc. ' +
  'Erstellt intern ein Temp-Skript, führt es aus, löscht es wieder.',
  {
    code: z.string().min(1).describe('PHP-Code der ausgeführt werden soll (ohne <?php Tag)'),
  },
  async ({ code }) => {
    let temp_id: number | null = null;
    try {
      // Temp-Skript mit eindeutigem Namen anlegen (verhindert Kollisionen bei parallelen Calls)
      const tag = `__claude_eval_${Date.now()}_${Math.floor(Math.random() * 100000)}__`;
      temp_id = await rpc<number>('IPS_CreateScript', [0]);
      await rpc('IPS_SetName', [temp_id, tag]);
      const phpCode = code.trimStart().startsWith('<?') ? code : `<?php\n${code}`;
      await rpc('IPS_SetScriptContent', [temp_id, phpCode]);

      // Synchron ausführen – IPS_RunScriptWait liefert die echo-Ausgabe zurück.
      // (IPS_RunScript läuft asynchron, gibt nur `true` zurück und die Ausgabe
      // landet dann bloß im IPS-Log statt hier.)
      const start  = Date.now();
      const result = await rpc<string>('IPS_RunScriptWait', [temp_id]);
      const ms     = Date.now() - start;

      const info = await rpc<{ ScriptIsBroken: boolean }>('IPS_GetScript', [temp_id]);

      if (info.ScriptIsBroken) {
        // Bei Fehler: letzten Fehler-Logeintrag holen für aussagekräftige Diagnose
        let detail = '';
        try {
          const loggerIDs = await rpc<number[]>('IPS_GetInstanceListByModuleID', ['{B69010EA-96D5-46DF-B885-24821B8C8DBD}']);
          if (loggerIDs?.length) {
            const errs = await rpc<Array<{ Message: string; TimeStamp: number }>>('UC_GetLastLogMessages', [loggerIDs[0], 4]);
            if (Array.isArray(errs) && errs.length) {
              detail = `\nFehlermeldung: ${errs[errs.length - 1].Message}`;
            }
          }
        } catch {}
        return ok(`🧪 PHP Eval (${ms}ms) – ❌ Fehler${detail}\nAusgabe: ${result || '(keine)'}`);
      }

      return ok(`🧪 PHP Eval (${ms}ms) – ✅ OK\nAusgabe: ${result || '(keine Ausgabe – echo/print verwenden)'}`);
    } catch (e) {
      return err(e);
    } finally {
      // Temp-Skript zuverlässig aufräumen (inkl. PHP-Datei auf der Platte)
      if (temp_id !== null) {
        await deleteScriptSafe(temp_id);
      }
    }
  }
);

/**
 * Aufräum-Tool: entfernt verwaiste __claude_eval_…-Temp-Skripte
 */
server.tool(
  'cleanup_eval_scripts',
  'Räumt alle verwaisten Temp-Skripte (Namen beginnen mit "__claude_eval_") auf, ' +
  'die durch fehlgeschlagene php_eval-Aufräumung übrig geblieben sind. ' +
  'Listet zuerst die Kandidaten auf, wenn dry_run=true (Standard).',
  {
    dry_run: z.boolean().default(true).describe('true = nur auflisten was gelöscht würde, false = tatsächlich löschen'),
  },
  async ({ dry_run }) => {
    try {
      const ids = await rpc<number[]>('IPS_GetScriptList', []);
      const candidates: Array<{ id: number; name: string }> = [];
      for (const id of ids) {
        try {
          const obj = await rpc<{ ObjectName: string }>('IPS_GetObject', [id]);
          if (obj.ObjectName.startsWith('__claude_eval_')) {
            candidates.push({ id, name: obj.ObjectName });
          }
        } catch {}
      }

      if (candidates.length === 0) {
        return ok('✨ Keine verwaisten __claude_eval_-Skripte gefunden. Alles sauber.');
      }

      if (dry_run) {
        const list = candidates.map(c => `  #${c.id} "${c.name}"`).join('\n');
        return ok(
          `🔍 ${candidates.length} verwaiste Eval-Skripte gefunden (Vorschau, noch nichts gelöscht):\n\n${list}\n\n` +
          `Zum tatsächlichen Löschen erneut mit dry_run=false aufrufen.`
        );
      }

      // Tatsächlich löschen
      const deleted: number[] = [];
      const failed: number[] = [];
      for (const c of candidates) {
        if (await deleteScriptSafe(c.id)) deleted.push(c.id);
        else failed.push(c.id);
      }

      let msg = `🗑️ ${deleted.length} Eval-Skripte gelöscht.`;
      if (failed.length) msg += `\n⚠️ ${failed.length} konnten nicht gelöscht werden: ${failed.join(', ')}`;
      return ok(msg);
    } catch (e) { return err(e); }
  }
);

// ═══════════════════════════════════════════════════════════════════════════════
// SERVER START
// ═══════════════════════════════════════════════════════════════════════════════
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`🏠 IPS Automation MCP Server gestartet\n`);
  process.stderr.write(`   IPS: http://${IPS_HOST}:${IPS_PORT}\n`);
  process.stderr.write(`   User: ${IPS_USER || '(nicht gesetzt!)'}\n`);

  // Beim Start verwaiste Eval-Leichen automatisch aufräumen (best effort, non-blocking)
  if (IPS_USER && IPS_PASS) {
    cleanupEvalScripts()
      .then(deleted => {
        if (deleted.length) {
          process.stderr.write(`🧹 ${deleted.length} verwaiste Eval-Skripte beim Start aufgeräumt.\n`);
        }
      })
      .catch(() => { /* still ignorieren – darf den Start nicht blockieren */ });
  }
}

main().catch(e => {
  process.stderr.write(`FATAL: ${e}\n`);
  process.exit(1);
});
