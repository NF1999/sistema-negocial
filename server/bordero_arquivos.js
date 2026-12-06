'use strict';
// Arquiva no Google Drive os arquivos lidos ao lançar títulos no borderô (foto, PDF, XML).
// Pasta: "Negocial — Sistema/Borderôs/<Negocial|NF>/<nº> — <cedente>" (empresas nunca se misturam).
// Simulação não envia nada: os arquivos esperam no banco até a simulação virar borderô.
const { query } = require('./db');
const google = require('./routes/google');

function nomeEmpresa(b) { return b.oficial ? 'Negocial' : 'NF'; }
function limpaNome(s) { return String(s || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim(); }

async function driveConectado() {
  const r = (await query(`select 1 from app_config where chave='google_refresh_token'`)).rows[0];
  return !!r;
}

// Garante a pasta do borderô e guarda o id no próprio borderô (renomear cedente não duplica pasta)
async function pastaBordero(b) {
  if (b.drive_pasta_id) return b.drive_pasta_id;
  const { subs } = await google.ensureTree();
  const emp = await google.ensureFolder(nomeEmpresa(b), subs['Borderôs'].id);
  const nome = limpaNome(String(b.numero) + (b.cedente ? ' — ' + b.cedente : ''));
  const pasta = await google.ensureFolder(nome, emp.id);
  await query(`update bordero set drive_pasta_id=$2 where id=$1`, [b.id, pasta.id]);
  return pasta.id;
}

// Envia ao Drive os arquivos ainda não enviados de um borderô (não faz nada se for simulação).
const _emCurso = new Set(), _deNovo = new Set();
async function sincroniza(borderoId) {
  const id = Number(borderoId);
  if (_emCurso.has(id)) { _deNovo.add(id); return { pulado: true }; }
  _emCurso.add(id);
  try {
    let r;
    do { _deNovo.delete(id); r = await sincronizaUmaVez(id); } while (_deNovo.has(id));
    return r;
  } finally { _emCurso.delete(id); }
}
async function sincronizaUmaVez(id) {
  {
    const b = (await query(
      `select b.id, b.numero, b.simulacao, b.drive_pasta_id, e.oficial, p.nome as cedente
         from bordero b join empresa e on e.id=b.empresa_id left join pessoa p on p.id=b.cedente_id
        where b.id=$1`, [id])).rows[0];
    if (!b || b.simulacao || !b.numero) return { aguardando: true };
    const pend = (await query(`select id from bordero_arquivo where bordero_id=$1 and drive_id is null and conteudo is not null order by id`, [id])).rows;
    if (!pend.length) return { enviados: 0 };
    if (!(await driveConectado())) {
      await query(`update bordero_arquivo set erro='Google Drive não conectado' where bordero_id=$1 and drive_id is null`, [id]);
      return { erro: 'Google Drive não conectado' };
    }
    const pastaId = await pastaBordero(b);
    let ok = 0;
    for (const a of pend) {
      const f = (await query(`select nome, mime, conteudo from bordero_arquivo where id=$1`, [a.id])).rows[0];
      try {
        const up = await google.uploadNaPasta(pastaId, f.conteudo, f.nome, f.mime || 'application/octet-stream');
        await query(`update bordero_arquivo set drive_id=$2, drive_link=$3, enviado_em=now(), erro=null, conteudo=null where id=$1`, [a.id, up.id, up.link]);
        ok++;
      } catch (e) {
        await query(`update bordero_arquivo set erro=$2 where id=$1`, [a.id, String(e.message || e).slice(0, 300)]);
      }
    }
    return { enviados: ok, falhas: pend.length - ok };
  }
}
// dispara sem segurar a resposta (o Drive pode demorar)
function sincronizaDepois(borderoId) {
  setImmediate(() => { sincroniza(borderoId).catch(e => console.error('[drive borderô]', borderoId, e.message)); });
}

module.exports = { sincroniza, sincronizaDepois, pastaBordero };
