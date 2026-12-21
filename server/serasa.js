'use strict';
// Consulta automática à Serasa pelo robô (decisão do Leo, 02/12/2026: entrar no site com o login dele).
// O login fica SÓ no Render (SERASA_USUARIO / SERASA_SENHA), cadastrado pelo próprio Leo — nunca no código nem no chat.
//
// Passo a passo do site (mapeado com o Leo em 02/12/2026):
//  1. empresas.serasaexperian.com.br/meus-produtos/login  → campos "Insira seu logon" / "Digite a sua senha" → Acessar
//     (sem captcha nem código no celular)
//  2. Meus produtos → cartão "Crednet" → Acessar  (abre cs-reports-web-prod.serasaexperian.com.br/crednet/home)
//  3. Campo #input-multiple-document: CNPJ/CPF + ";" vira etiqueta
//  4. "Protesto estadual" (#dropdown-state-protest) é obrigatório: estado do cliente (padrão Bahia)
//  5. Gerar relatório → janela "situação financeira do sócio" → "Não, obrigado" (só o Crednet básico)
//  6. /crednet/report → texto do relatório + PDF da página
// O Crednet básico NÃO traz score (é item extra pago); traz Receita, sócios, PEFIN, REFIN, dívidas vencidas,
// protestos estaduais, cheques e consultas anteriores.

const URL_LOGIN = process.env.SERASA_URL_LOGIN || 'https://empresas.serasaexperian.com.br/meus-produtos/login'; // trocar só em teste
const URL_CREDNET = 'https://cs-reports-web-prod.serasaexperian.com.br/crednet/home';

const ESTADOS = {
  AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal',
  ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso', MS: 'Mato Grosso do Sul', MG: 'Minas Gerais',
  PA: 'Pará', PB: 'Paraíba', PR: 'Paraná', PE: 'Pernambuco', PI: 'Piauí', RJ: 'Rio de Janeiro',
  RN: 'Rio Grande do Norte', RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima', SC: 'Santa Catarina',
  SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
};

function temLogin() { return !!(process.env.SERASA_USUARIO && process.env.SERASA_SENHA); }

function carregaNavegador() {
  try { require.resolve('playwright-core'); return true; } catch (e) { return false; }
}

// @sparticuz/chromium é um Chromium enxuto para servidor (o do Render não tem navegador). É módulo ESM.
async function chromiumServidor() {
  try { return (await import('@sparticuz/chromium')).default; } catch (e) { return null; }
}

function status() {
  if (!temLogin()) return { pronto: false, motivo: 'O login da Serasa ainda não foi cadastrado no Render (SERASA_USUARIO e SERASA_SENHA).' };
  if (!carregaNavegador()) return { pronto: false, motivo: 'O navegador do robô não está instalado no servidor.' };
  return { pronto: true, relatorio: 'Crednet (básico, sem score)' };
}

async function abreNavegador() {
  const pw = require('playwright-core');
  const sparticuz = process.env.SERASA_CHROMIUM_PATH ? null : await chromiumServidor();
  let executablePath = process.env.SERASA_CHROMIUM_PATH || null;
  let args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
  if (!executablePath && sparticuz) {
    executablePath = await sparticuz.executablePath();
    args = sparticuz.args;
  }
  // Menos memória (o servidor tem 512 MB e estourou em 21/12): um só processo de página.
  // (Limitar a memória do JS da página fez o Crednet travar: a página "morria" e o robô ficava esperando.)
  args = [...args, '--renderer-process-limit=1', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--mute-audio'];
  const browser = await pw.chromium.launch({ executablePath: executablePath || undefined, args, headless: true });
  const context = await browser.newContext({
    locale: 'pt-BR', timezoneId: 'America/Bahia', viewport: { width: 1366, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  });
  // Economiza memória: não baixa imagens, vídeos nem rastreadores de propaganda.
  await context.route('**/*', (route) => {
    const r = route.request();
    const u = r.url();
    if (['image', 'media', 'font'].includes(r.resourceType())) return route.abort();
    if (/doubleclick|google-analytics|googletagmanager|facebook|hotjar|tiktok|criteo|bing\.com|clarity|omtrdc|demdex|datadoghq|voidr\.co/.test(u)) return route.abort();
    return route.continue();
  });
  // Vigia: se a página do navegador cair (falta de memória) ou o robô passar de 5 min, fecha o navegador.
  // Sem isso o robô ficava esperando para sempre ("abrir o Crednet 356 s", 21/12).
  const nav = { browser, context, queda: null };
  const derruba = async (motivo, olhar) => {
    if (nav.queda) return;
    nav.queda = motivo;
    if (olhar) { // antes de fechar, anota o que cada aba mostrava (no máximo 8 s)
      const vistos = await Promise.race([
        Promise.all(context.pages().map((p) => diagnostico(p))),
        new Promise((r) => setTimeout(() => r([]), 8000)),
      ]).catch(() => []);
      if (vistos.length) nav.queda = motivo + '. Na tela: ' + vistos.join(' ║ ').slice(0, 1500);
    }
    browser.close().catch(() => {});
  };
  context.on('page', (p) => p.on('crash', () => derruba('a página da Serasa travou no navegador do robô (provável falta de memória no servidor)', false)));
  const vigia = setTimeout(() => derruba('passou de 8 minutos sem terminar', true), 8 * 60000);
  if (vigia.unref) vigia.unref();
  // Freio de memória: o plano do Render tem 512 MB para tudo. Perto disso, para o robô antes que o
  // servidor inteiro reinicie (e o sistema saia do ar para todos).
  const limite = Number(process.env.SERASA_MEMORIA_MAX_MB) || 470;
  const freio = setInterval(() => {
    const mb = memoriaTotalMB();
    if (mb >= limite) derruba(`o servidor chegou a ${mb} MB de memória (o plano tem 512 MB); parei o robô para o sistema não cair`, false);
  }, 2000);
  if (freio.unref) freio.unref();
  browser.on('disconnected', () => { clearTimeout(vigia); clearInterval(freio); });
  return nav;
}

// Guarda quanto tempo cada passo levou, para o erro mostrar onde o tempo foi gasto.
function linhaDoTempo() {
  const t0 = Date.now(); const l = [];
  let pico = 0;
  // Rastro no banco a cada 5 s: se o servidor cair no meio (ex.: falta de memória), depois do reinício
  // dá para dizer em que passo estava e quanta memória o servidor usava (21/12: "o teste se perdeu").
  const grava = (terminou) => {
    const mb = memoriaTotalMB(); if (mb > pico) pico = mb;
    const r = { inicio: new Date(t0).toISOString(), quando: new Date().toISOString(), passo: l.length ? l[l.length - 1][0] : 'começando',
      segundos: Math.round((Date.now() - t0) / 1000), memoria_mb: mb, pico_mb: pico, terminou: !!terminou };
    try {
      require('./db').query(`insert into app_config(chave, valor) values ('serasa_rastro', $1)
        on conflict (chave) do update set valor = excluded.valor`, [JSON.stringify(r)]).catch(() => {});
    } catch (e) { /* sem banco (teste local) */ }
  };
  const timer = setInterval(() => grava(false), 5000);
  if (timer.unref) timer.unref();
  return {
    marca(p) { l.push([p, Math.round((Date.now() - t0) / 1000)]); grava(false); },
    texto() { return l.map(([p, s]) => `${s}s ${p}`).join(' → ') + ` → ${Math.round((Date.now() - t0) / 1000)}s fim · memória máx. ${pico} MB`; },
    fim() { clearInterval(timer); grava(true); },
  };
}

// Memória de TUDO que roda no servidor (o sistema + o navegador do robô), somando os processos (Linux).
function memoriaTotalMB() {
  try {
    const fs = require('fs');
    // No Render o limite vale para o "cgroup" do serviço: usa a memória de dados dele (sem cache de disco).
    for (const [arq, chave] of [['/sys/fs/cgroup/memory.stat', 'anon'], ['/sys/fs/cgroup/memory/memory.stat', 'total_rss']]) {
      try {
        const m = fs.readFileSync(arq, 'utf8').match(new RegExp('^' + chave + ' (\\d+)', 'm'));
        if (m && Number(m[1]) > 0) return Math.round(Number(m[1]) / 1048576);
      } catch (e) {}
    }
    let kb = 0;
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try { const m = fs.readFileSync(`/proc/${d}/status`, 'utf8').match(/VmRSS:\s+(\d+)/); if (m) kb += Number(m[1]); } catch (e) {}
    }
    return Math.round(kb / 1024) || Math.round(process.memoryUsage().rss / 1048576);
  } catch (e) { return Math.round(process.memoryUsage().rss / 1048576); }
}

// Depois de um reinício: o robô estava rodando quando o servidor caiu? (lido uma vez, do rastro no banco)
let quedaLida = null;
async function quedaAnterior() {
  if (quedaLida) return quedaLida.valor;
  quedaLida = { valor: null };
  try {
    const r = (await require('./db').query(`select valor from app_config where chave = 'serasa_rastro'`)).rows[0];
    const v = r && (typeof r.valor === 'string' ? JSON.parse(r.valor) : r.valor);
    if (v && !v.terminou && Date.now() - new Date(v.quando).getTime() < 6 * 3600000 && new Date(v.quando).getTime() < BOOT) quedaLida.valor = v;
  } catch (e) {}
  return quedaLida.valor;
}
const BOOT = Date.now();
function textoQueda(v) {
  if (!v) return '';
  const hora = new Date(v.quando).toLocaleTimeString('pt-BR', { timeZone: 'America/Bahia', hour: '2-digit', minute: '2-digit' });
  return ` O robô estava no passo "${v.passo}" (${v.segundos} s) às ${hora}; o servidor usava ${v.memoria_mb} MB (pico ${v.pico_mb} MB; limite do plano: 512 MB).`;
}

// Mensagem de erro: se o vigia derrubou o navegador, explica isso em vez do erro técnico de "fechado".
function motivoErro(nav, e) {
  if (nav && nav.queda) return nav.queda;
  return String((e && e.message) || e).split('\n')[0].slice(0, 1200);
}

// O site da Serasa muda o formulário de vez em quando (placeholder, nomes, às vezes dentro de iframe
// ou numa página de login à parte). Aqui procuramos o par usuário/senha em todas as molduras da página,
// esperando até 45 s o formulário aparecer, e fechamos o aviso de cookies se ele estiver por cima.
async function achaCamposLogin(page) {
  const SEL_USUARIO = [
    'input[placeholder*="logon" i]', 'input[placeholder*="login" i]', 'input[placeholder*="usu" i]',
    'input[name*="logon" i]', 'input[name*="login" i]', 'input[name*="user" i]', 'input[id*="logon" i]',
    'input[id*="login" i]', 'input[id*="user" i]', 'input[autocomplete="username"]',
    'input[type="text"]:not([type="hidden"])', 'input[type="email"]', 'input:not([type])',
  ];
  const fim = Date.now() + 45000;
  while (Date.now() < fim) {
    for (const t of [/aceitar/i, /concordo/i, /^ok$/i, /entendi/i]) {
      await page.getByRole('button', { name: t }).first().click({ timeout: 500 }).catch(() => {});
    }
    for (const frame of page.frames()) {
      const senha = frame.locator('input[type="password"]').first();
      if (!(await senha.isVisible().catch(() => false))) continue;
      for (const sel of SEL_USUARIO) {
        const u = frame.locator(sel).first();
        if (await u.isVisible().catch(() => false)) return { frame, usuario: u, senha };
      }
    }
    await page.waitForTimeout(1500);
  }
  return null;
}

// Texto curto do que a página mostrava, para o aviso de erro dizer o que o robô viu.
async function diagnostico(page) {
  try {
    const info = [];
    info.push('Endereço: ' + page.url());
    const titulo = await page.title().catch(() => '');
    if (titulo) info.push('Título: ' + titulo);
    for (const f of page.frames()) {
      const campos = await f.$$eval('input, button', (els) => els.slice(0, 15).map((e) =>
        e.tagName.toLowerCase() + '[' + [e.type, e.name, e.id, e.placeholder, (e.innerText || '').trim().slice(0, 20)]
          .filter(Boolean).join('|') + ']')).catch(() => []);
      if (campos.length) info.push((f === page.mainFrame() ? 'Campos: ' : 'Moldura ' + f.url().slice(0, 80) + ': ') + campos.join(' '));
    }
    const txt = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (txt) info.push('Texto: ' + txt);
    return info.join(' · ').slice(0, 900);
  } catch (e) { return ''; }
}

// ---------- Código de confirmação (MFA) lido no e-mail ----------
// Caixa que recebe o código da Serasa: SERASA_EMAIL_USUARIO/SERASA_EMAIL_SENHA no Render; se não houver,
// usa a conta Yahoo do e-mail embutido (MAIL_YAHOO_USER/MAIL_YAHOO_PASS). No Yahoo é "senha de app".
function contaEmailCodigo() {
  const user = process.env.SERASA_EMAIL_USUARIO || process.env.MAIL_YAHOO_USER;
  const pass = process.env.SERASA_EMAIL_SENHA || process.env.MAIL_YAHOO_PASS;
  if (!user || !pass) return null;
  const dominio = String(user).split('@')[1] || '';
  let host = process.env.SERASA_EMAIL_IMAP_HOST;
  if (!host) host = /yahoo|ymail|rocketmail/i.test(dominio) ? 'imap.mail.yahoo.com'
    : /gmail/i.test(dominio) ? 'imap.gmail.com' : /outlook|hotmail|live/i.test(dominio) ? 'outlook.office365.com' : 'imap.email-ssl.com.br';
  return { user, pass, host };
}

// Acha no texto do e-mail o código de 6 dígitos (de preferência perto de "código"/"token").
// Tira antes o CSS e as tags do HTML: cores como #003302 eram lidas como código (21/12).
function limpaHtml(h) {
  return String(h || '').replace(/<(style|head|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&#?\w+;/g, ' ');
}
function extraiCodigo(texto) {
  const t = String(texto || '').replace(/\s+/g, ' ');
  const SEIS = '(?<![\\w#/:-]|\\d[.,])(\\d(?: ?\\d){5})(?![\\w/:-]|[.,]\\d)';
  const pal = 'c[oó]digo|token|verifica[cç][aã]o|confirma[cç][aã]o';
  const r1 = new RegExp('(?:' + pal + ')[^0-9]{0,120}?' + SEIS, 'i');
  const r2 = new RegExp(SEIS + '[^0-9]{0,40}(?:' + pal + ')', 'i');
  const m = t.match(r1) || t.match(r2) || t.match(new RegExp(SEIS));
  return m ? m[1].replace(/ /g, '') : null;
}

// Espera até 2 min o e-mail da Serasa chegar (Entrada ou Spam) e devolve o código.
async function codigoDoEmail(desde) {
  const conta = contaEmailCodigo();
  if (!conta) throw new Error('a Serasa pediu código por e-mail e a caixa de e-mail não está cadastrada no Render (SERASA_EMAIL_USUARIO e SERASA_EMAIL_SENHA)');
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const fim = Date.now() + 120000;
  let ultimoErro = null;
  while (Date.now() < fim) {
    const client = new ImapFlow({ host: conta.host, port: 993, secure: true, auth: { user: conta.user, pass: conta.pass },
      logger: false, socketTimeout: 30000, greetingTimeout: 15000, connectionTimeout: 15000 });
    // Sem este "ouvinte", um erro de rede do e-mail derrubava o servidor inteiro (Node encerra o processo).
    client.on('error', (e) => { ultimoErro = e; });
    try {
      await client.connect();
      const pastas = ['INBOX'];
      for (const mb of await client.list().catch(() => [])) {
        if (/junk/i.test(mb.specialUse || '') || /^(bulk|spam|lixo eletr)/i.test(mb.name || '')) pastas.push(mb.path);
      }
      let achado = null;
      for (const pasta of pastas) {
        const lock = await client.getMailboxLock(pasta).catch(() => null);
        if (!lock) continue;
        try {
          // Busca só e-mails da Serasa (o servidor filtra) e olha primeiro só o cabeçalho: baixar o e-mail
          // inteiro de tudo que chegou (boletos, PDFs) estourava a memória do servidor (21/12).
          const since = new Date(desde - 86400000);
          let uids = await client.search({ since, or: [{ from: 'serasa' }, { from: 'experian' }] }, { uid: true }).catch(() => null);
          if (!uids) uids = await client.search({ since }, { uid: true }).catch(() => []);
          const candidatos = [];
          for (const uid of (uids || []).slice(-20)) {
            const m = await client.fetchOne(String(uid), { envelope: true, internalDate: true, size: true }, { uid: true }).catch(() => null);
            if (!m) continue;
            const quando = new Date(m.internalDate || (m.envelope && m.envelope.date) || 0).getTime();
            if (quando < desde) continue;
            const de = ((m.envelope && m.envelope.from) || []).map((f) => (f.address || '') + ' ' + (f.name || '')).join(' ');
            const assunto = (m.envelope && m.envelope.subject) || '';
            if (!/serasa|experian/i.test(de + ' ' + assunto)) continue;
            candidatos.push({ uid, quando, assunto, size: m.size || 0 });
          }
          candidatos.sort((a, b) => b.quando - a.quando);
          for (const c of candidatos.slice(0, 2)) {
            let cod = extraiCodigo(c.assunto);
            if (!cod && c.size < 2000000) {
              const m = await client.fetchOne(String(c.uid), { source: true }, { uid: true }).catch(() => null);
              if (m && m.source) {
                const msg = await simpleParser(m.source, { skipImageLinks: true, skipTextToHtml: true });
                cod = extraiCodigo(msg.text || '') || extraiCodigo(limpaHtml(msg.html));
              }
            }
            if (cod && (!achado || c.quando > achado.quando)) { achado = { cod, quando: c.quando, assunto: c.assunto }; break; }
          }
        } finally { lock.release(); }
      }
      if (achado) return achado;
    } catch (e) {
      ultimoErro = e;
      if (e.authenticationFailed || /AUTHENTICATIONFAILED|invalid credentials/i.test(String(e.responseText || e.message || ''))) {
        throw new Error('a caixa de e-mail recusou o acesso do robô (no Yahoo precisa ser uma "senha de app", não a senha normal)');
      }
    } finally { try { await client.logout(); } catch (e) { try { client.close(); } catch (e2) {} } }
    await new Promise((r) => setTimeout(r, 6000));
  }
  throw new Error('o código da Serasa não chegou no e-mail ' + conta.user.replace(/^(..).*(@.*)$/, '$1•••$2') + ' em 2 minutos'
    + (ultimoErro ? ' (último erro do e-mail: ' + String(ultimoErro.message || ultimoErro).slice(0, 120) + ')' : ''));
}

// Faz o login e devolve a página "Meus produtos".
async function fazLogin(context, passo) {
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  passo('abrir a tela de login');
  await page.goto(URL_LOGIN, { waitUntil: 'domcontentloaded', timeout: 60000 });
  passo('digitar o login');
  const login = await achaCamposLogin(page);
  if (!login) throw new Error('não achei o campo de login na página da Serasa. ' + await diagnostico(page));
  // Digita tecla a tecla (o site só libera o botão Acessar quando "vê" a digitação).
  await login.usuario.click();
  await login.usuario.fill('');
  await login.usuario.pressSequentially(process.env.SERASA_USUARIO, { delay: 60 });
  await login.senha.click();
  await login.senha.fill('');
  await login.senha.pressSequentially(process.env.SERASA_SENHA, { delay: 60 });
  await login.senha.press('Tab').catch(() => {});
  passo('clicar em Acessar');
  const desde = Date.now() - 60000; // o código por e-mail tem de ser mais novo que isso
  const botao = login.frame.getByRole('button', { name: /^\s*(acessar|entrar)\s*$/i }).first();
  if (await botao.count()) {
    await login.frame.waitForFunction((b) => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
      await botao.elementHandle(), { timeout: 10000 }).catch(() => {});
    await botao.click({ timeout: 10000 }).catch(() => login.senha.press('Enter'));
  } else await login.senha.press('Enter');
  // Se continuar na tela de login depois de alguns segundos, tenta o Enter uma vez. Depois espera até 60 s
  // a Serasa ir para a tela do código (/mfa) ou para o menu (a tela do código às vezes demora a aparecer).
  const saiu = (u) => !/\/login/i.test(u.pathname) || /\/mfa/i.test(u.pathname);
  await page.waitForURL(saiu, { timeout: 8000 })
    .catch(() => login.senha.press('Enter').catch(() => {}));
  passo('esperar a resposta do login');
  await page.waitForURL(saiu, { timeout: 60000 }).catch(() => {});
  // Desde 21/12/2026 a Serasa pede um código de 6 dígitos enviado por e-mail (tela /login/mfa).
  // O robô lê o código na caixa de e-mail (decisão do Leo, 21/12) e digita.
  if (/\/mfa/i.test(new URL(page.url()).pathname)) {
    passo('ler o código de confirmação no e-mail');
    const email = await codigoDoEmail(desde);
    const codigo = email.cod;
    passo('digitar o código de confirmação');
    const caixas = page.locator('input[id^="otp_"], input[name^="otp_"], input[autocomplete="one-time-code"]');
    const qtd = await caixas.count();
    if (!qtd) throw new Error('não achei as caixas do código na tela da Serasa. ' + await diagnostico(page));
    // Digita como uma pessoa: clica na 1ª caixa e o próprio site pula para a seguinte.
    await caixas.first().click();
    await page.keyboard.type(codigo, { delay: 120 });
    const lido = async () => (await caixas.evaluateAll((els) => els.map((e) => e.value || '').join(''))).replace(/\D/g, '');
    if (qtd >= 6 && (await lido()) !== codigo) {
      for (let i = 0; i < 6; i++) { await caixas.nth(i).click(); await caixas.nth(i).fill(''); await page.keyboard.type(codigo[i], { delay: 60 }); }
    }
    const naTela = await lido();
    const validar = page.getByRole('button', { name: /Validar c[oó]digo/i }).first();
    await page.waitForFunction((b) => b && !b.disabled, await validar.elementHandle().catch(() => null), { timeout: 10000 }).catch(() => {});
    await validar.click({ timeout: 10000 }).catch(() => caixas.last().press('Enter').catch(() => {}));
    passo('esperar a Serasa aceitar o código');
    try {
      await page.waitForURL((u) => !/\/login/i.test(u.pathname), { timeout: 45000 });
    } catch (e) {
      const aviso = ((await page.locator('body').innerText().catch(() => '')).match(/[^\n]*(inv[aá]lid|expirad|incorret|tente novamente|bloquead)[^\n]*/i) || [])[0];
      const hora = (d) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: 'America/Bahia' });
      throw new Error('a Serasa não aceitou o código do e-mail. Código lido: ' + codigo.replace(/\d(?=\d{2})/g, '•')
        + ' (nas caixas: ' + (naTela ? naTela.replace(/\d(?=\d{2})/g, '•') : 'vazio') + '), e-mail "' + String(email.assunto || '').slice(0, 80)
        + '" das ' + hora(email.quando) + ' (login às ' + hora(desde + 60000) + ')'
        + (aviso ? '. A Serasa disse: ' + aviso.trim().slice(0, 200) : '') + '. ' + await diagnostico(page));
    }
  }
  passo('esperar o menu de produtos (login aceito?)');
  try {
    // Login aceito = saiu da tela de login OU já aparecem os cartões de produtos.
    await Promise.any([
      page.waitForURL((u) => !/\/login/i.test(u.pathname), { timeout: 45000 }),
      page.getByText(/Crednet|Meus produtos/i).first().waitFor({ timeout: 45000 }),
    ]);
  } catch (e) {
    const txt = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
    const msg = (txt.match(/(senha|logon|usu[aá]rio)[^\n]{0,120}(inv[aá]lid|incorret|bloquead|expirad)[^\n]*/i) || [])[0];
    throw new Error(msg ? 'a Serasa recusou o login: ' + msg.trim() + ' · ' + await diagnostico(page) : 'o login não passou da tela de entrada (senha errada, senha vencida ou verificação extra). ' + await diagnostico(page));
  }
  return page;
}

// Clica em "Acessar" no cartão do produto (Crednet, Achei-Recheque…). Pode abrir na mesma aba ou em aba nova.
async function abreProduto(context, page, nome, urlEspera) {
  await page.getByText(nome, { exact: true }).first().waitFor({ timeout: 45000 }).catch(() => {});
  // Fecha avisos que possam estar por cima dos cartões (cookies, novidades, pesquisa).
  await page.keyboard.press('Escape').catch(() => {});
  for (const t of [/aceitar/i, /^ok$/i, /entendi/i, /fechar/i, /^close$/i, /agora n[aã]o/i]) {
    await page.getByRole('button', { name: t }).first().click({ timeout: 700 }).catch(() => {});
  }
  // Acha, entre os botões "Acessar" VISÍVEIS, o do cartão cujo título é o produto: sobe do botão até o
  // menor bloco que contém o nome do produto e nenhum outro botão "Acessar".
  const achou = await page.evaluate((nome) => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    const norm = (x) => String(x || '').replace(/\s+/g, ' ').trim();
    const botoes = [...document.querySelectorAll('button, a, [role=button]')].filter((b) => vis(b) && /^acessar$/i.test(norm(b.innerText || b.textContent)));
    document.querySelectorAll('[data-neg-produto]').forEach((e) => e.removeAttribute('data-neg-produto'));
    for (const b of botoes) {
      let el = b.parentElement;
      while (el && el !== document.body) {
        const dentro = [...el.querySelectorAll('button, a, [role=button]')].filter((x) => botoes.includes(x));
        if (dentro.length > 1) break;
        // Título do cartão = algum elemento cujo texto é exatamente o nome do produto.
        if ([...el.querySelectorAll('*')].some((x) => vis(x) && norm(x.innerText).toLowerCase() === nome.toLowerCase())) {
          b.setAttribute('data-neg-produto', '1');
          return { ok: true, total: botoes.length };
        }
        el = el.parentElement;
      }
    }
    return { ok: false, total: botoes.length };
  }, nome);
  if (!achou.ok) throw new Error(`não achei o botão Acessar do cartão "${nome}" (botões Acessar na tela: ${achou.total}). ` + await diagnostico(page));
  const botao = page.locator('[data-neg-produto="1"]').first();
  await botao.scrollIntoViewIfNeeded().catch(() => {});
  const novaAba = context.waitForEvent('page', { timeout: 25000 }).catch(() => null);
  const antes = page.url();
  try { await botao.click({ timeout: 10000 }); } catch (e) { await botao.click({ force: true, timeout: 10000 }); }
  const aba = await Promise.race([
    novaAba,
    page.waitForURL((u) => (urlEspera ? urlEspera.test(u.href) : u.href !== antes), { timeout: 25000 }).then(() => page).catch(() => null),
  ]);
  const rel = aba || page;
  rel.setDefaultTimeout(30000);
  await rel.waitForLoadState('domcontentloaded').catch(() => {});
  return rel;
}

// Faz o login e devolve a página do Crednet já aberta.
async function entraNoCrednet(context, passo) {
  const page = await fazLogin(context, passo);
  passo('abrir o Crednet');
  await abreProduto(context, page, 'Crednet', /cs-reports-web-prod/);
  // O Crednet pode abrir na mesma aba, em aba nova ou passar por páginas intermediárias: procura em TODAS
  // as abas até 60 s. Se não aparecer, clica de novo uma vez e, por fim, diz o que cada aba mostra.
  const acha = () => context.pages().find((p) => /cs-reports-web-prod/.test(p.url()));
  let rel = null;
  for (let i = 0; i < 60 && !rel; i++) {
    rel = acha();
    if (!rel) {
      if (i === 25) await abreProduto(context, page, 'Crednet', /cs-reports-web-prod/).catch(() => {});
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!rel) {
    const abas = [];
    for (const p of context.pages()) abas.push(await diagnostico(p));
    throw new Error('o Crednet não abriu depois do clique em Acessar. ' + abas.join(' ║ ').slice(0, 1500));
  }
  for (const p of context.pages()) if (p !== rel) await p.close().catch(() => {});
  rel.setDefaultTimeout(30000);
  passo('esperar a tela do Crednet carregar');
  try {
    await rel.locator('#input-multiple-document').waitFor({ timeout: 60000 });
  } catch (e) {
    throw new Error('o Crednet abriu mas a tela de consulta não carregou. ' + await diagnostico(rel));
  }
  // Fecha o "tour" de novidades, se aparecer.
  await rel.getByRole('button', { name: /Pular tour/i }).click({ timeout: 4000 }).catch(() => {});
  return rel;
}

function n(s) { return Number(String(s).replace(/\./g, '').replace(',', '.')); }

// Lê o texto do relatório Crednet.
function leRelatorio(txt) {
  const t = String(txt || '');
  const bloco = (rotulo, fim) => {
    const i = t.search(rotulo);
    if (i < 0) return null;
    const resto = t.slice(i);
    const j = fim ? resto.slice(20).search(fim) : -1;
    return j > 0 ? resto.slice(0, j + 20) : resto.slice(0, 400);
  };
  const ANOT = /\n\s*(PEFIN|REFIN|D[ií]vidas vencidas|Protestos|Cheque|Consultas [àa] Serasa Experian)\s*\n/;
  const item = (rotulo) => {
    const b = bloco(new RegExp('\\n\\s*' + rotulo + '\\s*\\n', 'i'), ANOT) || '';
    if (!b) return null;
    if (/Sem registros/i.test(b.slice(0, 200))) return { qtd: 0, valor: 0, texto: b.trim() };
    const qtd = (b.match(/(\d+)\s*(registro|ocorr|anota|t[ií]tulo|protesto|cheque)/i) || [])[1];
    const vals = [...b.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) => n(m[1]));
    return { qtd: qtd ? Number(qtd) : 1, valor: vals.length ? Math.max(...vals) : null, texto: b.trim().slice(0, 600) };
  };
  const pefin = item('PEFIN'); const refin = item('REFIN'); const venc = item('D[ií]vidas vencidas');
  const prot = item('Protestos'); const cheque = item('Cheque');
  const total = (t.match(/Total de d[ií]vidas:\s*R\$\s*([\d.]+,\d{2})/i) || [])[1];
  const restQ = [pefin, refin, venc, cheque].reduce((s, x) => s + (x ? x.qtd : 0), 0);
  const consultas = [...t.matchAll(/\n(\d{2}\/\d{2}\/\d{4})\n([^\n]+)\n(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})\n(\d+)/g)]
    .map((m) => ({ data: m[1], consultante: m[2].trim(), cnpj: m[3], qtd: Number(m[4]) }));
  return {
    nome: ((t.match(/(?:CNPJ|CPF):\s*[\d./-]+\s*\|?\s*\n?\s*\|?\s*\n?\s*([^\n]+)/) || [])[1] || '').replace(/^\|\s*/, '').trim() || null,
    situacao_receita: ((t.match(/Situa[cç][aã]o na Receita Federal\s*\n\s*([A-ZÁÉÍÓÚÃÕÇ ]+)/) || [])[1] || '').trim() || null,
    score: null, // Crednet básico não traz score
    restricoes_qtd: restQ,
    restricoes_valor: total != null ? n(total) : null,
    protestos_qtd: prot ? prot.qtd : null,
    acoes_qtd: null, // Crednet básico não traz ações judiciais
    detalhe: { pefin, refin, dividas_vencidas: venc, protestos: prot, cheques: cheque },
    consultas_anteriores: consultas,
  };
}

let fila = Promise.resolve();

// doc = CNPJ/CPF; opt.uf = estado do cliente (para o protesto estadual).
// Retorna { ok, score, restricoes_qtd, restricoes_valor, protestos_qtd, acoes_qtd, pdf(Buffer), motivo, ... }
// ---------- Consulta de CHEQUE no Achei-Recheque (pedido do Leo, 21/12/2026) ----------
// Duplicata/empresa = Crednet. Cheque = produto "Achei-Recheque" (outro cartão em Meus produtos).
// Tela mapeada pelo print do Leo (21/12): "Consultar com" Parte superior do Cheque (padrão) | CMC7;
// Dados do documento: Tipo CPF/CNPJ + nº (só números); Banco*, Agência, Conta, Cheque Inicial*,
// Cheque Final*, Data do cheque* (DD/MM/AAAA), Valor do cheque* (0.000,00); CEP e Telefone (vazios).
// Os extras de "Adicione mais informações" (Alerta de Cheque, Risco, etc.) são COBRADOS: nunca marcar.
// O robô só clica em consultar se achou TODOS os campos na ordem certa; senão para sem custo.

async function camposDoCheque(pg) {
  // Os campos ficam numa tabela antiga (sem <label for>). Confere os títulos das colunas na ordem e
  // marca, na ordem da tela, os 4 botões redondos (Parte superior, CMC7, CPF, CNPJ) e as 8 caixas de
  // texto que vêm depois do botão CNPJ (documento, banco, agência, conta, inicial, final, data, valor).
  const txt = (await pg.locator('body').innerText()).replace(/\s+/g, ' ');
  let pos = txt.indexOf('Dados do documento');
  for (const r of ['Tipo de Documento', 'Banco', 'Agência', 'Conta', 'Cheque Inicial', 'Cheque Final', 'Data do cheque', 'Valor do cheque']) {
    const i = txt.indexOf(r, pos);
    if (pos < 0 || i < 0) throw new Error(`a tela do Achei-Recheque mudou (não achei "${r}" na ordem esperada). NADA FOI COBRADO.`);
    pos = i;
  }
  const r = await pg.evaluate(() => {
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight);
    const els = [...document.querySelectorAll('input')].filter(vis);
    const radios = els.filter((e) => e.type === 'radio');
    if (radios.length < 4) return { erro: `achei ${radios.length} botões redondos (esperava 4)` };
    radios.slice(0, 4).forEach((e, i) => e.setAttribute('data-neg', 'radio' + i));
    const depois = els.slice(els.indexOf(radios[3]) + 1).filter((e) => e.type === 'text' || !e.getAttribute('type'));
    if (depois.length < 8) return { erro: `achei ${depois.length} caixas de texto depois de CNPJ (esperava 8)` };
    const nomes = ['doc', 'banco', 'agencia', 'conta', 'ini', 'fim', 'data', 'valor'];
    depois.slice(0, 8).forEach((e, i) => e.setAttribute('data-neg', nomes[i]));
    return { ok: true };
  });
  if (r.erro) throw new Error(r.erro + '. NADA FOI COBRADO. ' + await diagnostico(pg));
  const L = (n) => pg.locator(`[data-neg="${n}"]`);
  return { superior: L('radio0'), cpf: L('radio2'), cnpj: L('radio3'), doc: L('doc'), banco: L('banco'), agencia: L('agencia'),
    conta: L('conta'), ini: L('ini'), fim: L('fim'), data: L('data'), valor: L('valor') };
}

function fmtValor(v) {
  return Number(v).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// Lê o resultado do Achei-Recheque.
function leRecheque(txt) {
  let t = String(txt || '').replace(/[ \t]+/g, ' ');
  const ini = t.search(/resultado da consulta/i);
  if (ini >= 0) t = t.slice(ini + 21);
  const ruim = /(sustad|roubad|furtad|extraviad|cancelad|bloquead|encerrad|devolvid|fraude|irregular|inexistente|n[aã]o confere|diverg)/i;
  const limpo = /(nada consta|n[aã]o (h[aá]|constam?|foram encontrad)|sem (registro|ocorr[eê]ncia|restri)|nenhum(a)? (registro|ocorr[eê]ncia))/i;
  const linhas = t.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const alerta = linhas.find((l) => ruim.test(l) && !limpo.test(l));
  if (alerta) return { situacao: 'alerta', trecho: alerta.slice(0, 400) };
  const ok = linhas.find((l) => limpo.test(l));
  if (ok) return { situacao: 'ok', trecho: ok.slice(0, 400) };
  return { situacao: 'conferir', trecho: '' };
}

function consultarCheque(doc, ch) {
  const job = fila.then(() => consultarChequeAgora(doc, ch));
  fila = job.catch(() => {});
  return job;
}

async function consultarChequeAgora(doc, ch) {
  const s = status();
  if (!s.pronto) return { ok: false, motivo: s.motivo };
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length !== 14 && d.length !== 11) return { ok: false, motivo: 'CPF/CNPJ inválido no cadastro.' };
  const dig = (x) => String(x || '').replace(/\D/g, '');
  if (!dig(ch.banco) || !dig(ch.numero)) return { ok: false, motivo: 'faltam banco e nº do cheque.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ch.bom_para || ''))) return { ok: false, motivo: 'falta a data do cheque.' };
  if (!(Number(ch.valor) > 0)) return { ok: false, motivo: 'falta o valor do cheque.' };
  let etapa = 'abrir o navegador';
  const tempos = linhaDoTempo();
  const passo = (p) => { etapa = p; tempos.marca(p); };
  let nav = null;
  try {
    nav = await abreNavegador();
    const page = await fazLogin(nav.context, passo);
    passo('abrir o Achei-Recheque');
    const pg = await abreProduto(nav.context, page, 'Achei-Recheque');
    await pg.getByText(/Dados do documento/i).first().waitFor({ timeout: 60000 });
    pg.on('dialog', (dl) => dl.accept().catch(() => {}));
    passo('conferir a tela do Achei-Recheque');
    let c = await camposDoCheque(pg);
    passo('escolher "Parte superior do Cheque" e CPF/CNPJ');
    await c.superior.check();
    await pg.waitForTimeout(500);
    c = await camposDoCheque(pg); // a página pode redesenhar ao trocar a opção
    await (d.length === 11 ? c.cpf : c.cnpj).check();
    await pg.waitForTimeout(500);
    c = await camposDoCheque(pg);
    passo('digitar os dados do cheque');
    const [a, m, dd] = ch.bom_para.split('-');
    await c.doc.fill(d);
    await c.banco.fill(dig(ch.banco).slice(-3));
    if (dig(ch.agencia)) await c.agencia.fill(dig(ch.agencia));
    if (dig(ch.conta)) await c.conta.fill(dig(ch.conta));
    await c.ini.fill(dig(ch.numero));
    await c.fim.fill(dig(ch.numero));
    await c.data.fill(`${dd}/${m}/${a}`);
    await c.valor.fill(fmtValor(ch.valor));
    // garante que nenhum extra cobrado ficou marcado
    for (const cb of await pg.locator('input[type=checkbox]:checked').all()) await cb.uncheck().catch(() => {});
    passo('clicar em consultar');
    const achou = await pg.evaluate(() => {
      const valor = document.querySelector('[data-neg="valor"]');
      const cands = [...document.querySelectorAll('button, a, input[type=submit], input[type=button], input[type=image]')]
        .filter((e) => valor.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)
        .filter((e) => !!(e.offsetWidth || e.offsetHeight));
      const rot = (e) => ((e.innerText || '') + ' ' + (e.value || '') + ' ' + (e.alt || '') + ' ' + (e.title || '')).trim();
      const b = cands.find((e) => /consult|pesquis|continuar|enviar/i.test(rot(e)) && !/adicionar|manual|limpar|cancel|voltar/i.test(rot(e)));
      if (!b) return '';
      b.setAttribute('data-neg', 'btn');
      return rot(b);
    });
    if (!achou) throw new Error('não achei o botão de consultar. NADA FOI COBRADO. ' + await diagnostico(pg));
    const btn = pg.locator('[data-neg="btn"]');
    await btn.click();
    passo('esperar o resultado');
    // a tela de digitação some quando o resultado abre (mesma aba ou nova)
    const novaAba = nav.context.waitForEvent('page', { timeout: 90000 }).catch(() => null);
    const saiu = pg.waitForFunction(() => !document.querySelector('[data-neg="doc"]'), null, { timeout: 90000 }).then(() => pg).catch(() => null);
    let res_pg = await Promise.race([saiu, novaAba]);
    if (!res_pg) {
      const t = await pg.locator('body').innerText().catch(() => '');
      const aviso = (t.match(/[^\n]*(obrigat|inv[aá]lid|incorret|preencha)[^\n]*/i) || [''])[0].trim();
      throw new Error(aviso ? 'a Serasa não aceitou os dados: ' + aviso.slice(0, 200) : 'o resultado não abriu. ' + await diagnostico(pg));
    }
    await res_pg.waitForLoadState('domcontentloaded').catch(() => {});
    await res_pg.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    const txt = await res_pg.locator('body').innerText();
    const res = leRecheque(txt);
    passo('gerar o PDF');
    await res_pg.emulateMedia({ media: 'screen' });
    const pdf = await res_pg.pdf({ format: 'A4', printBackground: true, margin: { top: '10mm', bottom: '10mm', left: '8mm', right: '8mm' } });
    return { ok: true, relatorio: 'Achei-Recheque', cheque: res, pdf };
  } catch (e) {
    return { ok: false, motivo: `o robô parou ao ${etapa} (${motivoErro(nav, e)}) · Tempos: ${tempos.texto()}` };
  } finally {
    if (nav) await nav.browser.close().catch(() => {});
    tempos.fim();
  }
}

function consultar(doc, opt = {}) {
  const job = fila.then(() => consultarAgora(doc, opt));
  fila = job.catch(() => {});
  return job;
}

async function consultarAgora(doc, opt = {}) {
  const s = status();
  if (!s.pronto) return { ok: false, motivo: s.motivo };
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length !== 14 && d.length !== 11) return { ok: false, motivo: 'CPF/CNPJ inválido no cadastro.' };
  const uf = String(opt.uf || 'BA').toUpperCase();
  const estado = ESTADOS[uf] || 'Bahia';
  let etapa = 'abrir o navegador';
  const tempos = linhaDoTempo();
  const passo = (p) => { etapa = p; tempos.marca(p); if (opt.aoPasso) opt.aoPasso(p); };
  let nav = null;
  try {
    nav = await abreNavegador();
    const rel = await entraNoCrednet(nav.context, passo);
    if (d.length === 11) {
      passo('escolher CPF');
      await rel.getByText(/CPF\s*-\s*Pessoa f[ií]sica/i).first().click();
      await rel.locator('#input-multiple-document').waitFor();
    }
    passo('digitar o documento');
    const campo = rel.locator('#input-multiple-document');
    await campo.click();
    await campo.pressSequentially(d, { delay: 40 });
    await campo.pressSequentially(';');
    passo('escolher o estado do protesto');
    const dd = rel.locator('#dropdown-state-protest mat-select, #dropdown-state-protest [role=combobox]').first();
    if (await dd.count()) {
      const atual = (await dd.innerText().catch(() => '')).trim();
      if (atual !== estado) {
        await dd.click();
        await rel.locator('mat-option, [role=option]').filter({ hasText: new RegExp('^\\s*' + estado + '\\s*$') }).first().click();
      }
    }
    passo('gerar o relatório');
    const gerar = rel.getByRole('button', { name: /Gerar relat[oó]rio/i }).first();
    await rel.waitForFunction(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /Gerar relat/i.test(x.textContent));
      return b && !b.disabled;
    }, null, { timeout: 30000 });
    await gerar.click();
    // Janela "situação financeira do sócio": só o Crednet básico (sem cobrança extra).
    await rel.getByRole('button', { name: /N[aã]o,\s*obrigado/i }).click({ timeout: 8000 }).catch(() => {});
    passo('esperar o resultado');
    await rel.waitForURL(/\/crednet\/report/, { timeout: 90000 });
    await rel.getByText(/RELAT[OÓ]RIO CREDNET/i).first().waitFor({ timeout: 90000 });
    await rel.getByText(/Consultas [àa] Serasa Experian/i).first().waitFor({ timeout: 60000 }).catch(() => {});
    await rel.waitForTimeout(1500);
    const txt = await rel.locator('body').innerText();
    if (!txt.replace(/\D/g, '').includes(d)) throw new Error('o relatório aberto não é do documento pedido');
    const dados = leRelatorio(txt);
    passo('gerar o PDF');
    await rel.emulateMedia({ media: 'screen' });
    const pdf = await rel.pdf({ format: 'A4', printBackground: true, margin: { top: '10mm', bottom: '10mm', left: '8mm', right: '8mm' } });
    return { ok: true, relatorio: 'Crednet', uf, ...dados, pdf };
  } catch (e) {
    return { ok: false, motivo: `o robô parou ao ${etapa} (${motivoErro(nav, e)}) · Tempos: ${tempos.texto()}` };
  } finally {
    if (nav) await nav.browser.close().catch(() => {});
    tempos.fim();
  }
}

// Teste sem custo: só entra no site e abre o Crednet, sem consultar ninguém.
async function testarLogin(aoPasso) {
  const s = status();
  if (!s.pronto) return { ok: false, motivo: s.motivo };
  let etapa = 'abrir o navegador';
  const tempos = linhaDoTempo();
  const passo = (p) => { etapa = p; tempos.marca(p); if (aoPasso) aoPasso(p); };
  let nav = null;
  const t0 = Date.now();
  try {
    nav = await abreNavegador();
    const rel = await entraNoCrednet(nav.context, passo);
    return { ok: true, segundos: Math.round((Date.now() - t0) / 1000), memoria_mb: Math.round(process.memoryUsage().rss / 1048576) };
  } catch (e) {
    return { ok: false, motivo: `o robô parou ao ${etapa} (${motivoErro(nav, e)}) · Tempos: ${tempos.texto()}` };
  } finally {
    if (nav) await nav.browser.close().catch(() => {});
    tempos.fim();
  }
}

module.exports = { quedaAnterior, textoQueda, memoriaTotalMB, _teste: { camposDoCheque, fmtValor, extraiCodigo, limpaHtml }, status, consultar, consultarCheque, testarLogin, leRelatorio, leRecheque, ESTADOS, URL_CREDNET };
