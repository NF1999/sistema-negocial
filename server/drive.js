'use strict';
// Upload de anexos para o Google Drive via conta de serviço.
// Configurado por 2 variáveis de ambiente (no Render):
//   GOOGLE_SA_JSON   -> o conteúdo do arquivo JSON da conta de serviço
//   GDRIVE_FOLDER_ID -> id da pasta do Drive compartilhada com a conta de serviço
const { google } = require('googleapis');
const { Readable } = require('stream');

function configurado() {
  return !!(process.env.GOOGLE_SA_JSON && process.env.GDRIVE_FOLDER_ID);
}

// aceita tanto o ID puro quanto a URL da pasta colada do navegador
function folderRaiz() {
  const v = String(process.env.GDRIVE_FOLDER_ID || '').trim();
  let m = v.match(/\/folders\/([-\w]+)/); if (m) return m[1];
  m = v.match(/[?&]id=([-\w]+)/); if (m) return m[1];
  return v.replace(/[\/?#].*$/, '');
}

let _drive = null;
function cliente() {
  if (_drive) return _drive;
  const creds = JSON.parse(process.env.GOOGLE_SA_JSON);
  const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/drive'] });
  _drive = google.drive({ version: 'v3', auth });
  return _drive;
}

// garante uma subpasta (por nome) dentro da pasta raiz e devolve o id; cacheia
const _cachePastas = new Map();
async function subpastaId(nome) {
  const raiz = folderRaiz();
  if (!nome) return raiz;
  const chave = String(nome).trim();
  if (_cachePastas.has(chave)) return _cachePastas.get(chave);
  const drive = cliente();
  const q = `name='${chave.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${raiz}' in parents and trashed=false`;
  const achou = await drive.files.list({ q, fields: 'files(id)', pageSize: 1, supportsAllDrives: true, includeItemsFromAllDrives: true });
  let id;
  if (achou.data.files && achou.data.files.length) id = achou.data.files[0].id;
  else {
    const nova = await drive.files.create({
      requestBody: { name: chave, mimeType: 'application/vnd.google-apps.folder', parents: [raiz] },
      fields: 'id', supportsAllDrives: true
    });
    id = nova.data.id;
  }
  _cachePastas.set(chave, id);
  return id;
}

// faz upload de um arquivo; retorna { id, link, nome }
async function uploadArquivo(buffer, nome, mimetype, pasta) {
  if (!configurado()) throw new Error('Google Drive não configurado no servidor');
  const drive = cliente();
  const parent = await subpastaId(pasta);
  const r = await drive.files.create({
    requestBody: { name: nome || 'anexo', parents: [parent] },
    media: { mimeType: mimetype || 'application/octet-stream', body: Readable.from(buffer) },
    fields: 'id, name, webViewLink', supportsAllDrives: true
  });
  return { id: r.data.id, link: r.data.webViewLink, nome: r.data.name };
}

module.exports = { configurado, uploadArquivo };
