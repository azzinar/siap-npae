// Server LDAP tiruan untuk uji coba lokal (bukan untuk produksi).
// Jalankan: node test/mock-ldap.js  → ldap://127.0.0.1:3890
const ldap = require('ldapjs');
const BASE = 'dc=contoh,dc=co,dc=id';
const users = {
  aridho:   { pw:'rahasia1', cn:'Ali Ridho', employeeID:'10223298', groups:['NPAE-Team'] },
  azzinar:  { pw:'rahasia2', cn:'Muhammad Azzinar Faizien', employeeID:'88121101', groups:['NOP-Head'] },
  hlubis:   { pw:'rahasia3', cn:'Hendra Lubis', employeeID:'99000001', groups:['AOH-Requester'] },
  tamu:     { pw:'rahasia4', cn:'Tamu Tanpa Grup', employeeID:'1', groups:[] },
};
const SVC_DN = 'cn=svc-npae,ou=service,' + BASE, SVC_PW = 'svcpass';
const dnOf = u => `cn=${users[u].cn},ou=people,${BASE}`;
const server = ldap.createServer();
server.bind(BASE, (req, res, next) => {
  const dn = req.dn.toString().replace(/\s+/g,'').toLowerCase(); const pw = req.credentials;
  if (dn === SVC_DN.replace(/\s+/g,'').toLowerCase() && pw === SVC_PW) { res.end(); return next(); }
  for (const u of Object.keys(users)) if (dnOf(u).replace(/\s+/g,'').toLowerCase() === dn && users[u].pw === pw) { res.end(); return next(); }
  return next(new ldap.InvalidCredentialsError());
});
server.search(BASE, (req, res, next) => {
  if (Array.isArray(res.attributes)) res.attributes = res.attributes.map(a => String(a).toLowerCase());
  for (const u of Object.keys(users)) {
    const obj = { dn: dnOf(u), attributes: { samaccountname: u, displayname: users[u].cn, employeeid: users[u].employeeID, title: 'Staff',
      memberof: users[u].groups.map(g => `cn=${g},ou=groups,${BASE}`), objectclass: 'user' } };
    const m = /samaccountname=([^)]+)/i.exec(req.filter.toString());
    if (m && m[1].toLowerCase() === u) res.send(obj, true);
  }
  res.end(); return next();
});
server.listen(3890, '127.0.0.1', () => console.log('Mock LDAP di ldap://127.0.0.1:3890'));
