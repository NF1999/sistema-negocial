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

const URL_LOGIN = 'https://empresas.serasaexperian.com.br/meus-produtos/login';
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
  const browser = await pw.chromium.launch({ executablePath: executablePath || undefined, args, headless: true });
  const context = await browser.newContext({
    locale: 'pt-BR', timezoneId: 'America/Bahia', viewport: { width: 1366, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  });
  // Economiza memória: não baixa imagens, vídeos nem rastreadores de propaganda.
  await context.route('**/*', (route) => {
    const r = route.request();
    const u = r.url();
    if (['image', 'media'].includes(r.resourceType())) return route.abort();
    if (/doubleclick|google-analytics|googletagmanager|facebook|hotjar|tiktok|criteo|bing\.com|clarity|omtrdc|demdex|datadoghq|voidr\.co/.test(u)) return route.abort();
    return route.continue();
  });
  return { browser, context };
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

// Faz o login e devolve a página do Crednet já aberta.
async function entraNoCrednet(context, passo) {
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  passo('abrir a tela de login');
  await page.goto(URL_LOGIN, { waitUntil: 'domcontentloaded', timeout: 60000 });
  passo('digitar o login');
  const login = await achaCamposLogin(page);
  if (!login) throw new Error('não achei o campo de login na página da Serasa. ' + await diagnostico(page));
  await login.usuario.click();
  await login.usuario.fill(process.env.SERASA_USUARIO);
  await login.senha.click();
  await login.senha.fill(process.env.SERASA_SENHA);
  passo('clicar em Acessar');
  const botao = login.frame.getByRole('button', { name: /acessar|entrar|login/i }).first();
  if (await botao.count()) await botao.click();
  else await login.senha.press('Enter');
  passo('esperar o menu de produtos (login aceito?)');
  try {
    await page.waitForURL((u) => !/\/login/i.test(u.pathname), { timeout: 45000 });
  } catch (e) {
    const txt = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
    const msg = (txt.match(/(senha|logon|usu[aá]rio)[^\n]{0,120}(inv[aá]lid|incorret|bloquead|expirad)[^\n]*/i) || [])[0];
    throw new Error(msg ? 'a Serasa recusou o login: ' + msg.trim() : 'o login não passou da tela de entrada (senha errada, senha vencida ou verificação extra)');
  }
  passo('abrir o Crednet');
  // O botão "Acessar" do cartão Crednet pode abrir na mesma aba ou em aba nova.
  await page.getByText('Crednet', { exact: true }).first().waitFor({ timeout: 45000 });
  const cartao = page.locator('xpath=//*[normalize-space(text())="Crednet"]/ancestor::*[.//*[self::button or self::a][normalize-space()="Acessar"]][1]').first();
  const novaAba = context.waitForEvent('page', { timeout: 20000 }).catch(() => null);
  await cartao.locator('xpath=.//*[self::button or self::a][normalize-space()="Acessar"]').first().click();
  const aba = await Promise.race([
    novaAba,
    page.waitForURL(/cs-reports-web-prod/, { timeout: 20000 }).then(() => page).catch(() => null),
  ]);
  const rel = aba || page;
  if (aba && aba !== page) await page.close().catch(() => {});
  rel.setDefaultTimeout(30000);
  await rel.waitForURL(/cs-reports-web-prod/, { timeout: 45000 });
  await rel.locator('#input-multiple-document').waitFor({ timeout: 60000 });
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
    nome: ((t.match(/CNPJ:\s*[\d./-]+\s*\|?\s*\n?\s*\|?\s*\n?\s*([^\n]+)/) || [])[1] || '').replace(/^\|\s*/, '').trim() || null,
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
// ---------- Consulta de CHEQUE (pedido do Leo, 21/12/2026) ----------
// Toda consulta de cheque entra no Crednet com os dados do cheque (CMC7 ou banco/agência/conta/nº)
// para saber se ele está sustado, roubado ou extraviado. O formulário de cheque do Crednet ainda não
// foi mapeado com o Leo: o robô procura os campos por texto/placeholder/nome. Se não achar, PARA
// ANTES de "Gerar relatório" (nada é cobrado) e o erro diz o que ele viu na tela.
const SEL_TEXTO = 'input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=button]):not([type=submit])';
async function achaCampo(rel, padroes) {
  const ehTexto = async (el) => (await el.isVisible().catch(() => false))
    && !/checkbox|radio|hidden|button|submit/i.test(String(await el.getAttribute('type').catch(() => '') || ''))
    && /input|textarea/i.test(String(await el.evaluate((e) => e.tagName).catch(() => '')));
  for (const re of padroes) {
    const porRotulo = rel.getByLabel(re).first();
    if (await ehTexto(porRotulo)) return porRotulo;
    const porPh = rel.getByPlaceholder(re).first();
    if (await ehTexto(porPh)) return porPh;
  }
  const attrs = await rel.$$eval(SEL_TEXTO, (els) => els.map((e, i) => ({ i, t: [e.name, e.id, e.getAttribute('formcontrolname'), e.placeholder, e.getAttribute('aria-label')].filter(Boolean).join(' '), vis: !!(e.offsetWidth || e.offsetHeight) })));
  for (const re of padroes) {
    const a = attrs.find((x) => x.vis && re.test(x.t));
    if (a) return rel.locator(SEL_TEXTO).nth(a.i);
  }
  return null;
}

async function abreOpcaoCheque(rel) {
  // caixa/aba/botão "Cheque" (ex.: "Consultar cheque", "Incluir dados do cheque")
  const alvos = [
    rel.getByRole('checkbox', { name: /cheque/i }), rel.getByRole('switch', { name: /cheque/i }),
    rel.getByRole('tab', { name: /cheque/i }), rel.getByRole('radio', { name: /cheque/i }),
    rel.getByRole('button', { name: /cheque/i }), rel.locator('mat-checkbox, mat-slide-toggle, label').filter({ hasText: /cheque/i }),
  ];
  for (const a of alvos) {
    const el = a.first();
    if (await el.isVisible().catch(() => false)) {
      const marcado = await el.isChecked().catch(() => false);
      if (!marcado) await el.click().catch(() => {});
      await rel.waitForTimeout(800);
      return true;
    }
  }
  return false;
}

async function preencheCheque(rel, ch) {
  const abriu = await abreOpcaoCheque(rel);
  const cmc = await achaCampo(rel, [/cmc\s*-?\s*7/i]);
  if (cmc && ch.cmc7 && String(ch.cmc7).length === 30) {
    await cmc.click(); await cmc.pressSequentially(String(ch.cmc7), { delay: 30 });
    return 'cmc7';
  }
  const banco = await achaCampo(rel, [/^banco/i, /banco/i]);
  const ag = await achaCampo(rel, [/ag[eê]ncia/i]);
  const conta = await achaCampo(rel, [/conta/i]);
  const num = await achaCampo(rel, [/n[uú]mero do cheque/i, /cheque/i]);
  if (banco && ag && conta && num) {
    const dig = (s) => String(s || '').replace(/\D/g, '');
    await banco.fill(dig(ch.banco)); await ag.fill(dig(ch.agencia));
    await conta.fill(dig(ch.conta)); await num.fill(dig(ch.numero));
    return 'campos';
  }
  throw new Error((abriu ? 'abri a opção de cheque, mas ' : '') + 'não achei onde digitar os dados do cheque no Crednet. NADA FOI COBRADO. ' + await diagnostico(rel));
}

// Lê o que o relatório diz do cheque informado.
function leCheque(txt, ch) {
  const t = String(txt || '');
  const num = String(ch && ch.numero || '').replace(/^0+/, '');
  const ruim = /(sustad|roubad|furtad|extraviad|cancelad|bloquead|ocorr[eê]ncia de cheque)/i;
  // trechos que falam de cheque
  const trechos = [];
  const linhas = t.split(/\n/);
  linhas.forEach((l, i) => { if (/cheque/i.test(l)) trechos.push(linhas.slice(Math.max(0, i - 1), i + 4).join(' ').replace(/\s+/g, ' ').trim()); });
  const sobreEste = trechos.filter((x) => num && x.replace(/\D/g, ' ').split(' ').some((n) => n.replace(/^0+/, '') === num));
  const alvo = sobreEste.length ? sobreEste : trechos;
  const alerta = alvo.find((x) => ruim.test(x) && !/nada consta|n[aã]o (h[aá]|consta)|sem (registro|ocorr)/i.test(x));
  if (alerta) return { situacao: 'alerta', trecho: alerta.slice(0, 400) };
  const limpo = alvo.find((x) => /nada consta|n[aã]o (h[aá]|consta)|sem (registro|ocorr)|nenhum/i.test(x));
  if (limpo) return { situacao: 'ok', trecho: limpo.slice(0, 400) };
  return { situacao: 'conferir', trecho: (alvo[0] || '').slice(0, 400) };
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
  const passo = (p) => { etapa = p; };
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
    if (opt.cheque) {
      passo('informar os dados do cheque');
      opt.cheque.modo = await preencheCheque(rel, opt.cheque);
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
    const chq = opt.cheque ? leCheque(txt, opt.cheque) : null;
    return { ok: true, relatorio: 'Crednet', uf, ...dados, cheque: chq, pdf };
  } catch (e) {
    const m = String((e && e.message) || e).split('\n')[0].slice(0, 1200);
    return { ok: false, motivo: `o robô parou ao ${etapa} (${m})` };
  } finally {
    if (nav) await nav.browser.close().catch(() => {});
  }
}

// Teste sem custo: só entra no site e abre o Crednet, sem consultar ninguém.
async function testarLogin() {
  const s = status();
  if (!s.pronto) return { ok: false, motivo: s.motivo };
  let etapa = 'abrir o navegador';
  const passo = (p) => { etapa = p; };
  let nav = null;
  const t0 = Date.now();
  try {
    nav = await abreNavegador();
    const rel = await entraNoCrednet(nav.context, passo);
    // O que a tela do Crednet oferece sobre cheque (para mapear a consulta de cheque sem gastar nada).
    let cheque = '';
    try {
      const txt = await rel.locator('body').innerText();
      const linhas = txt.split(/\n/).map((l) => l.trim()).filter((l) => /cheque|cmc/i.test(l));
      cheque = [...new Set(linhas)].slice(0, 8).join(' | ');
      if (!cheque) cheque = 'a tela inicial do Crednet não mostra nada sobre cheque';
    } catch (e) { /* só informativo */ }
    return { ok: true, segundos: Math.round((Date.now() - t0) / 1000), memoria_mb: Math.round(process.memoryUsage().rss / 1048576), cheque };
  } catch (e) {
    return { ok: false, motivo: `o robô parou ao ${etapa} (${String((e && e.message) || e).split('\n')[0].slice(0, 1200)})` };
  } finally {
    if (nav) await nav.browser.close().catch(() => {});
  }
}

module.exports = { status, consultar, testarLogin, leRelatorio, leCheque, ESTADOS, URL_CREDNET };
