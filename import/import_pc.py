#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Importador para rodar NO PC do Leo (Python 3), carregando os CSVs da Cuper
direto no Postgres do Render. É autocontido: cria o esquema e importa.

Por quê no PC: a sessão cloud não alcança bancos por TCP (só HTTPS via proxy);
o PC tem internet aberta até o Render.

Uso (no PC):
    py -m pip install pg8000
    py import_pc.py "<DATABASE_URL>" "<pasta_csv>"
ex.: py import_pc.py "postgresql://user:senha@host/db" "C:\\Users\\NF3\\Documents\\CuperExtracao\\csv"

Espelha a lógica validada do import.js (papéis por uso, troca do coringa,
FKs pendentes -> NULL, filtro empresa 1/2).
"""
import sys, os, csv, ssl, re
from urllib.parse import urlparse, unquote

CORINGA_ID = 20916
BATCH = 500
csv.field_size_limit(10_000_000)

# ---------------- conversões ----------------
_num = re.compile(r'^-?\d+(\.\d+)?$')
def s(v):
    if v is None: return None
    v = v.strip()
    return v if v != '' else None
def i(v):
    x = s(v)
    if x is None: return None
    try: return int(x)
    except ValueError:
        try: return int(float(x))
        except ValueError: return None
def n(v):
    x = s(v)
    if x is None: return None
    return x if _num.match(x) else None      # devolve string p/ NUMERIC exato
def d(v):
    x = s(v)
    return x[:10] if x else None             # só a data (AAAA-MM-DD)
def b(v):
    x = s(v)
    return None if x is None else (x.upper() == 'S')

# ---------------- conjuntos p/ FKs ----------------
pessoaIds=set(); contaIds=set(); tipoDocIds=set()
bancoIds=set(); atividadeIds=set(); classeIds=set(); restricaoIds=set()
borderoIds=set(); borderoCedente={}
cedentesUsados=set(); sacadosUsados=set(); borderoCedenteRaw={}
def vp(x): return x if (x is not None and x in pessoaIds) else None
def vin(st, v):
    x = i(v); return x if (x is not None and x in st) else None

# ---------------- CSV ----------------
def rows(csv_dir, fname):
    path = os.path.join(csv_dir, fname)
    if not os.path.exists(path):
        print("  (pulado: %s nao encontrado)" % fname); return
    with open(path, 'r', encoding='utf-8', newline='') as f:
        rd = csv.reader(f, delimiter=';', quoting=csv.QUOTE_NONE)
        header = next(rd, None)
        if not header: return
        idx = {h.strip().lower(): k for k, h in enumerate(header)}
        for row in rd:
            def g(name, _i=idx, _r=row):
                k = _i.get(name)
                return _r[k] if (k is not None and k < len(_r)) else None
            yield g

# ---------------- insert ----------------
class DB:
    def __init__(self, url):
        import pg8000.dbapi as pg
        u = urlparse(url)
        use_ssl = ('render.com' in url) or ('sslmode=require' in url)
        sslctx = None
        if use_ssl:
            sslctx = ssl.create_default_context(); sslctx.check_hostname=False; sslctx.verify_mode=ssl.CERT_NONE
        self.pg = pg
        self.con = pg.connect(user=unquote(u.username), password=(unquote(u.password) if u.password else None),
                              host=u.hostname, port=(u.port or 5432),
                              database=u.path.lstrip('/'), ssl_context=sslctx)
        self.con.autocommit = False
        self.cur = self.con.cursor()
    def exec(self, sql, params=None):
        self.cur.execute(sql, params or ())
    def commit(self): self.con.commit()
    def close(self):
        try: self.cur.close(); self.con.close()
        except Exception: pass

def flush(db, table, cols, batch):
    if not batch: return
    ncol = len(cols)
    one = '(' + ','.join(['%s']*ncol) + ')'
    sql = 'insert into %s (%s) values %s on conflict do nothing' % (table, ','.join(cols), ','.join([one]*len(batch)))
    flat = [v for rec in batch for v in rec]
    db.cur.execute(sql, flat)

def load(db, csv_dir, fname, table, cols, maprow):
    batch=[]; total=0
    for g in rows(csv_dir, fname):
        rec = maprow(g)
        if rec is None: continue
        batch.append(rec)
        if len(batch) >= BATCH:
            flush(db, table, cols, batch); total += len(batch); batch=[]
    if batch:
        flush(db, table, cols, batch); total += len(batch)
    db.commit()
    print("  %s: %d registros" % (table, total))
    return total

# ---------------- esquema ----------------
def create_schema(db, schema_path):
    with open(schema_path, 'r', encoding='utf-8') as f:
        sqltext = f.read()
    # remove comentários de linha e divide por ';'
    clean = re.sub(r'--[^\n]*', '', sqltext)
    stmts = [x.strip() for x in clean.split(';') if x.strip()]
    for st in stmts:
        db.exec(st + ';')
    db.commit()
    print("  esquema: %d comandos aplicados" % len(stmts))

# ---------------- pré-passagem (papéis) ----------------
def collect_usage(csv_dir):
    for g in rows(csv_dir, 'BORDERO_MESTRE.csv'):
        emp = i(g('bom_empresa_id'))
        if emp not in (1,2): continue
        seq = i(g('bom_sequencia_id'))
        if seq is None: continue
        ced = i(g('bom_cedente_id'))
        borderoCedenteRaw[seq] = ced
        if ced is not None: cedentesUsados.add(ced)
    for g in rows(csv_dir, 'BORDERO_DETALHE.csv'):
        bord = i(g('bod_bordero_mestre_id'))
        if bord not in borderoCedenteRaw: continue
        sac = i(g('bod_sacado_id'))
        if sac == CORINGA_ID: sac = borderoCedenteRaw.get(bord)
        if sac is not None and sac != CORINGA_ID: sacadosUsados.add(sac)
    print("  uso: %d cedentes, %d sacados" % (len(cedentesUsados), len(sacadosUsados)))

# ---------------- refresh (delta) ----------------
# Atualiza baixas de títulos JÁ existentes (incl. parciais) a partir do estado
# atual da Cuper, preservando os ajustes do sistema novo. A carga aditiva acima
# (on conflict do nothing) já trouxe os registros novos; aqui só mexemos no que
# mudou. Espelha import/refresh_delta.sql.
DELTA_UPDATE = """
update titulo t set
  situacao        = ct.situacao,
  valor_baixa     = ct.valor_baixa,
  saldo_devedor   = ct.saldo_devedor,
  dt_baixa        = ct.dt_baixa,
  dt_prorrogacao  = ct.dt_prorrogacao,
  valor_juros     = coalesce(ct.juros, t.valor_juros),
  valor_multa     = coalesce(ct.multa, t.valor_multa),
  juros_boleto    = coalesce(ct.juros, t.juros_boleto),
  multa_boleto    = coalesce(ct.multa, t.multa_boleto),
  sit_ant_baixa   = case when ct.situacao = 'B' and t.situacao in ('N','P')
                         then t.situacao else t.sit_ant_baixa end
from _cuper_td ct
where ct.id = t.id
  and t.situacao <> 'C'
  and coalesce(t.situacao,'') <> 'I'
  and coalesce(t.situacao_cobranca_id,0) <> 9
  and t.recompra_bordero_id is null
  and not exists (select 1 from baixa_titulo b
         where b.titulo_id = t.id and b.estornado = false
           and coalesce(b.criado_por,'') not in ('migração','migração-refresh'))
  and ( t.situacao is distinct from ct.situacao
     or coalesce(t.valor_baixa, -1)   is distinct from coalesce(ct.valor_baixa, -1)
     or coalesce(t.saldo_devedor, -1) is distinct from coalesce(ct.saldo_devedor, -1)
     or t.dt_baixa is distinct from ct.dt_baixa
     or t.dt_prorrogacao is distinct from ct.dt_prorrogacao )
"""
DELTA_SYNTH = """
insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, multa, principal, pagante, tipo, origem, criado_por)
select t.id, coalesce(t.dt_baixa, current_date),
       coalesce(t.valor_baixa, t.valor_titulo),
       coalesce(t.juros_boleto, 0), coalesce(t.multa_boleto, 0),
       greatest(0, coalesce(t.valor_titulo,0) - coalesce(t.saldo_devedor,0)),
       coalesce(t.baixa_pagante, 'sacado'),
       case when t.situacao = 'B' then 'total' else 'parcial' end,
       'baixa', 'migração-refresh'
  from titulo t
 where t.situacao in ('B','N','P') and coalesce(t.valor_baixa,0) > 0
   and not exists (select 1 from baixa_titulo b where b.titulo_id = t.id and b.estornado = false)
"""

def refresh_delta(db, csv_dir):
    print("== REFRESH (delta de baixas) ==")
    db.exec("drop table if exists _cuper_td")
    db.exec("""create temp table _cuper_td (
        id bigint primary key, situacao text, valor_baixa numeric, saldo_devedor numeric,
        dt_baixa date, dt_prorrogacao date, juros numeric, multa numeric, valor_titulo numeric)""")
    cols = ['id','situacao','valor_baixa','saldo_devedor','dt_baixa','dt_prorrogacao','juros','multa','valor_titulo']
    batch = []; total = 0
    for g in rows(csv_dir, 'BORDERO_DETALHE.csv'):
        idv = i(g('bod_codigo_id'))
        if idv is None: continue
        emp = None  # não filtra por empresa aqui: o join por id já restringe aos títulos migrados
        batch.append([idv, s(g('bod_situacao')), n(g('bod_valor_baixa')), n(g('bod_saldo_devedor')),
                      d(g('bod_dt_baixa')), d(g('bod_dt_prorrogacao')), n(g('bod_valor_juros')),
                      n(g('bod_valor_multa')), n(g('bod_valor_titulo'))])
        if len(batch) >= BATCH:
            _flush_td(db, cols, batch); total += len(batch); batch = []
    if batch:
        _flush_td(db, cols, batch); total += len(batch)
    db.commit()
    print("  _cuper_td: %d títulos da Cuper" % total)
    db.cur.execute(DELTA_UPDATE); upd = db.cur.rowcount
    db.cur.execute(DELTA_SYNTH);  syn = db.cur.rowcount
    db.commit()
    print("  títulos atualizados (baixa/prorrogação): %d" % (upd if upd is not None else -1))
    print("  baixa_titulo sintetizados: %d" % (syn if syn is not None else -1))
    db.exec("drop table if exists _cuper_td"); db.commit()

def _flush_td(db, cols, batch):
    one = '(' + ','.join(['%s']*len(cols)) + ')'
    sql = 'insert into _cuper_td (%s) values %s on conflict (id) do nothing' % (','.join(cols), ','.join([one]*len(batch)))
    db.cur.execute(sql, [v for rec in batch for v in rec])

# ---------------- principal ----------------
def main():
    if len(sys.argv) < 3:
        print("Uso: py import_pc.py <DATABASE_URL> <pasta_csv> [pasta_do_schema_sql]"); sys.exit(1)
    url = sys.argv[1]; csv_dir = sys.argv[2]
    schema_path = sys.argv[3] if len(sys.argv) > 3 else os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'db', 'schema.sql')
    db = DB(url)
    print("Conectado ao banco. Criando esquema...")
    create_schema(db, schema_path)

    db.exec("""insert into empresa (id,razao_social,nome_fantasia,cnpj,oficial) values
        (1,'NEGOCIAL FACTORING LTDA','Negocial','03.391.803/0001-02',true),
        (2,'NEGOCIAL FACTORING LTDA','NF','03.391.803/0001-02',false)
        on conflict (id) do nothing""")
    db.commit(); print("  empresa: 2 (Negocial, NF)")

    def cap(st, idf):
        def f(x):
            if x is not None: st.add(x)
            return x
        return f

    load(db, csv_dir, 'BANCO.csv', 'banco', ['id','nome','cnab','conta_contabil'],
         lambda g: [cap(bancoIds,0)(s(g('ban_codigo_id'))), s(g('ban_nome')), s(g('ban_cnab')), s(g('ban_conta_contabil'))])
    load(db, csv_dir, 'AGENCIA.csv', 'agencia', ['id','banco_id','numero','nome','digito'],
         lambda g: [s(g('agc_codigo_id')), (s(g('agc_banco_id')) if s(g('agc_banco_id')) in bancoIds else None), s(g('agc_numero')), s(g('agc_nome')), s(g('agc_digito_verificador'))])
    load(db, csv_dir, 'PORTADORES.csv', 'portador', ['id','descricao','tipo'],
         lambda g: [s(g('prt_codigo_id')), s(g('prt_descricao')), s(g('prt_tipo'))])
    load(db, csv_dir, 'TIPO_DOCUMENTO.csv', 'tipo_documento', ['id','descricao','taxa','emitir_boleto','qtd_dias'],
         lambda g: [cap(tipoDocIds,0)(i(g('tdc_codigo_id'))), s(g('tdc_descricao')), n(g('tdc_taxa')), b(g('tdc_emitir_boleto')), i(g('tdc_qtd_dias'))])
    load(db, csv_dir, 'TIPO_DOCUMENTO_STATUS.csv', 'motivo_devolucao', ['id','descricao','perc_juros','perc_multa','taxa_banco'],
         lambda g: [i(g('tds_codigo_id')), s(g('tds_descricao')), n(g('tds_percem_juros')), n(g('tds_percem_multa')), n(g('tds_valor_taxa_banco'))])
    load(db, csv_dir, 'CLASSE.csv', 'classe', ['id','descricao'],
         lambda g: [cap(classeIds,0)(i(g('cls_codigo_id'))), s(g('cls_descricao'))])
    load(db, csv_dir, 'ATIV_PROFISSIONAL.csv', 'atividade_profissional', ['id','descricao'],
         lambda g: [cap(atividadeIds,0)(i(g('atp_codigo_id'))), s(g('atp_descricao'))])
    load(db, csv_dir, 'RISCOS_SCORE.csv', 'risco_score', ['id','descricao','fator'],
         lambda g: [i(g('rsc_codigo_id')), s(g('rsc_descricao')), n(g('rsc_fator'))])
    load(db, csv_dir, 'RESTRICOES.csv', 'restricao', ['id','descricao'],
         lambda g: [cap(restricaoIds,0)(i(g('rst_codigo_id'))), s(g('rst_descricao'))])

    print("  (lendo borderos/titulos para descobrir papeis...)")
    collect_usage(csv_dir)

    def map_pessoa(g):
        idv = i(g('csa_codigo_id'))
        if idv is None or idv == CORINGA_ID: return None
        pessoaIds.add(idv)
        tipo = s(g('csa_tipo'))
        ehc = idv in cedentesUsados
        ehs = (idv in sacadosUsados) or ehc
        pf = s(g('csa_pessoa'))
        return [idv, tipo, ehc, ehs, s(g('csa_nome')), s(g('csa_nome_fantasia')), s(g('csa_cpf_cnpj')),
                (pf.upper()=='F' if pf else None), s(g('csa_email')), s(g('csa_telefone')), s(g('csa_celular')),
                s(g('csa_status')), vin(atividadeIds,g('csa_ativ_prof_id')), vin(classeIds,g('csa_classe_id')),
                vin(restricaoIds,g('csa_restrincao_id')), n(g('csa_risco_score')), n(g('csa_limite')),
                n(g('csa_limite_utilizado')), n(g('csa_limite_sacado')), n(g('csa_val_fator')), n(g('csa_val_comissao')),
                n(g('csa_val_tx_juros')), n(g('csa_val_tx_desagio')), n(g('csa_taxa_prorroga')), i(g('csa_prazo_maximo')),
                i(g('csa_prazo_minimo')), d(g('csa_dt_contrato')), d(g('csa_dt_cadastro')), s(g('csa_obs'))]
    load(db, csv_dir, 'CEDENTE_SACADO.csv', 'pessoa',
         ['id','tipo_cuper','eh_cedente','eh_sacado','nome','nome_fantasia','cpf_cnpj','pessoa_fisica','email',
          'telefone','celular','status','atividade_id','classe_id','restricao_id','risco_score','limite',
          'limite_utilizado','limite_sacado','taxa_fator','taxa_comissao','taxa_juros','taxa_desagio','taxa_prorroga',
          'prazo_maximo','prazo_minimo','dt_contrato','dt_cadastro','obs'], map_pessoa)

    def map_conta(g):
        idv = i(g('cos_codigo_id'))
        if idv is None: return None
        contaIds.add(idv)
        return [idv, vp(i(g('cos_cedente_sacado_id'))), s(g('cos_agencia_id')), s(g('cos_conta')),
                s(g('cos_compensacao')), s(g('cos_nome_favorecido')), s(g('cos_cpfcnpj_favorecido')), s(g('cos_tipo_favorecido'))]
    load(db, csv_dir, 'CONTA_CEDENTE_SACADO.csv', 'conta_bancaria',
         ['id','pessoa_id','agencia_id','conta','compensacao','favorecido','cpfcnpj_favorecido','tipo_favorecido'], map_conta)

    def map_fiador(g):
        c=vp(i(g('cfi_cedente_id'))); f=vp(i(g('cfi_fiador_id')))
        if c is None or f is None: return None
        return [c, f, s(g('cfi_tipo_fiador')), s(g('cfi_tipo_responsavel')), n(g('cfi_quantidade_total_cota')), n(g('cfi_valor_cota'))]
    load(db, csv_dir, 'CEDENTE_FIADOR.csv', 'fiador',
         ['cedente_id','fiador_id','tipo_fiador','tipo_responsavel','qtd_cota','valor_cota'], map_fiador)

    def map_limite(g):
        p=vp(i(g('lcs_cedente_sacado_id')))
        if p is None: return None
        return [p, vin(tipoDocIds,g('lcs_tipo_documento_id')), s(g('lcs_tipo')), n(g('lcs_valor'))]
    load(db, csv_dir, 'LIMITE_CEDENTE_SACADO.csv', 'limite',
         ['pessoa_id','tipo_documento_id','tipo','valor'], map_limite)

    def map_log(g):
        idv=i(g('lgr_codigo_id'))
        if idv is None: return None
        return [idv, vin(restricaoIds,g('lgr_restricoes_id')), vp(i(g('lgr_cedente_sacado_id'))), s(g('lgr_tipo')), s(g('lgr_obs')), d(g('lgr_dt_cadastro'))]
    load(db, csv_dir, 'LOG_RESTRICOES.csv', 'log_restricao',
         ['id','restricao_id','pessoa_id','tipo','obs','dt_cadastro'], map_log)

    def map_bordero(g):
        idv=i(g('bom_sequencia_id'))
        if idv is None: return None
        emp=i(g('bom_empresa_id'))
        if emp not in (1,2): return None
        ced=vp(i(g('bom_cedente_id')))
        borderoIds.add(idv); borderoCedente[idv]=ced
        conta=i(g('bom_conta_cedente_id'))
        return [idv, i(g('bom_codigo_id')), emp, ced, (conta if conta in contaIds else None), s(g('bom_nota_fiscal')),
                s(g('bom_tipo')), s(g('bom_situacao')), s(g('bom_origem')), n(g('bom_valor_tot_titulos')), n(g('bom_valor_tot_liquido')),
                n(g('bom_valor_tot_comissao')), n(g('bom_valor_tot_f_compra')), n(g('bom_valor_tot_iof')), n(g('bom_valor_tot_iss')),
                n(g('bom_valor_tot_pis')), n(g('bom_valor_tot_cofins')), n(g('bom_valor_tot_csll')), n(g('bom_valor_tot_irenda')),
                n(g('bom_valor_tot_despesa')), n(g('bom_percem_iof')), n(g('bom_percem_desagio')), n(g('bom_percem_comissao')),
                d(g('bom_dt_digitacao')), d(g('bom_dt_movimentacao')), d(g('bom_dt_faturamento')), b(g('bom_pago')), s(g('bom_observacao'))]
    load(db, csv_dir, 'BORDERO_MESTRE.csv', 'bordero',
         ['id','numero','empresa_id','cedente_id','conta_cedente_id','nota_fiscal','tipo','situacao','origem',
          'valor_titulos','valor_liquido','valor_comissao','valor_f_compra','valor_iof','valor_iss','valor_pis',
          'valor_cofins','valor_csll','valor_irenda','valor_despesa','perc_iof','perc_desagio','perc_comissao',
          'dt_digitacao','dt_movimentacao','dt_faturamento','pago','observacao'], map_bordero)

    trocas=[0]
    def map_titulo(g):
        idv=i(g('bod_codigo_id'))
        if idv is None: return None
        bord=i(g('bod_bordero_mestre_id'))
        if bord not in borderoIds: return None
        sac=i(g('bod_sacado_id')); era=False
        if sac == CORINGA_ID:
            sac = borderoCedente.get(bord); era=True; trocas[0]+=1
        else:
            sac = vp(sac)
        td=i(g('bod_tipo_doc_id'))
        return [idv, bord, sac, (td if td in tipoDocIds else None), s(g('bod_portador_id')), s(g('bod_numero_doc')),
                n(g('bod_valor_titulo')), n(g('bod_valor_liquido')), n(g('bod_valor_final')), n(g('bod_valor_baixa')),
                n(g('bod_valor_f_compra')), n(g('bod_valor_comissao')), n(g('bod_valor_desagio')), n(g('bod_valor_juros')),
                n(g('bod_valor_multa')), n(g('bod_valor_iof')), n(g('bod_valor_despesa')), n(g('bod_saldo_devedor')),
                n(g('bod_juros_boleto')), n(g('bod_multa_boleto')), n(g('bod_percem_juros')), n(g('bod_percem_desagio')),
                i(g('bod_qtd_dias')), s(g('bod_situacao')), s(g('bod_tipo_juros')), d(g('bod_dt_vencimento')),
                d(g('bod_dt_baixa')), d(g('bod_dt_digitacao')), d(g('bod_dt_prorrogacao')), s(g('bod_nosso_numero')),
                s(g('bod_remessa')), s(g('bod_banco_id')), s(g('bod_agencia_id')), vp(i(g('bod_endossante_id'))),
                s(g('bod_ch_comp')), s(g('bod_ch_conta')), False, False, era]
    load(db, csv_dir, 'BORDERO_DETALHE.csv', 'titulo',
         ['id','bordero_id','sacado_id','tipo_doc_id','portador_id','numero_doc','valor_titulo','valor_liquido',
          'valor_final','valor_baixa','valor_f_compra','valor_comissao','valor_desagio','valor_juros','valor_multa',
          'valor_iof','valor_despesa','saldo_devedor','juros_boleto','multa_boleto','perc_juros','perc_desagio',
          'qtd_dias','situacao','tipo_juros','dt_vencimento','dt_baixa','dt_digitacao','dt_prorrogacao','nosso_numero',
          'remessa','banco_id','agencia_id','endossante_id','ch_comp','ch_conta','cobranca_remessa','cobranca_retorno','era_coringa'], map_titulo)
    print("  (trocas de sacado coringa->cedente: %d)" % trocas[0])

    if '--refresh' in sys.argv:
        refresh_delta(db, csv_dir)

    # verificação
    for t in ('pessoa','bordero','titulo','conta_bancaria'):
        db.cur.execute('select count(*) from %s' % t)
        print("  TOTAL %s = %d" % (t, db.cur.fetchone()[0]))
    db.close()
    print("Concluido.")

if __name__ == '__main__':
    main()
