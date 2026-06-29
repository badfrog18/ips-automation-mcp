#!/usr/bin/env node
/**
 * Verbindungstest für den IPS Automation MCP Server
 *
 * Prüft VOR der Claude-Desktop-Einrichtung, ob die Zugangsdaten stimmen.
 *
 * Aufruf:
 *   IPS_HOST=192.168.178.60 IPS_USER=mail@example.com IPS_PASS=geheim node test-connection.mjs
 *
 * Oder Windows (CMD):
 *   set IPS_HOST=192.168.178.60 && set IPS_USER=mail@example.com && set IPS_PASS=geheim && node test-connection.mjs
 */

const HOST = process.env.IPS_HOST ?? '127.0.0.1';
const PORT = process.env.IPS_PORT ?? '3777';
const USER = process.env.IPS_USER ?? '';
const PASS = process.env.IPS_PASS ?? '';
const URL  = `http://${HOST}:${PORT}/api/`;

console.log('─'.repeat(55));
console.log('  IPS Automation MCP – Verbindungstest');
console.log('─'.repeat(55));
console.log(`  Ziel:     ${URL}`);
console.log(`  Benutzer: ${USER || '(LEER – bitte IPS_USER setzen!)'}`);
console.log(`  Passwort: ${PASS ? '*'.repeat(PASS.length) : '(LEER – bitte IPS_PASS setzen!)'}`);
console.log('─'.repeat(55));

if (!USER || !PASS) {
  console.error('\n❌ IPS_USER und IPS_PASS müssen gesetzt sein.\n');
  process.exit(1);
}

async function rpc(method, params = []) {
  const auth = Buffer.from(`${USER}:${PASS}`).toString('base64');
  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Basic ${auth}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401) throw new Error('401 – Benutzername oder Passwort falsch. Lizenz-E-Mail als Benutzer? Fernzugriff-Passwort gesetzt?');
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Keine JSON-Antwort (evtl. falsche URL/Port): ${text.slice(0, 120)}`); }
  if (data.error) throw new Error(`IPS Fehler [${data.error.code}]: ${data.error.message}`);
  return data.result;
}

try {
  console.log('\n[1/3] Kernel-Version abfragen ...');
  const version = await rpc('IPS_GetKernelVersion');
  console.log(`      ✅ IP-Symcon ${version}`);

  console.log('[2/3] Skripte zählen ...');
  const scripts = await rpc('IPS_GetScriptList');
  console.log(`      ✅ ${scripts.length} Skripte gefunden`);

  console.log('[3/3] Objekte zählen ...');
  const objects = await rpc('IPS_GetObjectList');
  console.log(`      ✅ ${objects.length} Objekte im System`);

  console.log('\n' + '─'.repeat(55));
  console.log('  🎉 VERBINDUNG ERFOLGREICH!');
  console.log('  Du kannst diese Zugangsdaten jetzt in Claude Desktop eintragen.');
  console.log('─'.repeat(55) + '\n');
} catch (e) {
  console.error('\n' + '─'.repeat(55));
  console.error(`  ❌ FEHLGESCHLAGEN: ${e.message}`);
  console.error('─'.repeat(55));
  console.error('\n  Checkliste:');
  console.error('   • Fernzugriff in IPS aktiviert? (Einstellungen → Fernzugriff)');
  console.error('   • Benutzer = deine Lizenz-E-Mail-Adresse?');
  console.error('   • Passwort = das Fernzugriff-Passwort (nicht Account-PW)?');
  console.error('   • IP/Port korrekt erreichbar? (Firewall, VLAN)');
  console.error('   • Bei zu vielen Fehlversuchen sperrt IPS kurzzeitig – ein paar Min. warten.\n');
  process.exit(1);
}
