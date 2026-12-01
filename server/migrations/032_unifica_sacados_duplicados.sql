-- Unificação dos sacados com o mesmo CNPJ/CPF, feita de forma set-based (uma transação).
-- Equivale ao botão "Unificar sacados duplicados", mas sem o loop por grupo que estourava o
-- tempo no Postgres do Render (eram ~24 mil idas ao banco). Aqui são poucos UPDATEs em bloco.
-- Canônico de cada grupo: preferir quem também é cedente, depois quem tem mais títulos, menor id.
-- Reversível: os duplicados saem da lista de sacados (eh_sacado=false) e ficam inativos (se não
-- forem cedentes), com nota em obs. O runner (server/migrate.js) já envolve tudo em begin/commit.

-- Índices que faltavam e deixam o repoint (e os relatórios por sacado) rápidos.
create index if not exists ix_titulo_endossante on titulo(endossante_id);
create index if not exists ix_fiador_fiador on fiador(fiador_id);

-- Mapa duplicado -> canônico (some no commit).
create temp table _map_dup on commit drop as
  with norm as (
    select id, eh_cedente, regexp_replace(coalesce(cpf_cnpj,''),'\D','','g') as doc
      from pessoa where eh_sacado = true
  ),
  cnt as (
    select n.id, n.doc, n.eh_cedente,
           (select count(*) from titulo t where t.sacado_id = n.id) as qt
      from norm n where length(n.doc) >= 11
  ),
  grp as (select doc from cnt group by doc having count(*) > 1),
  ranked as (
    select c.*,
           row_number() over (partition by c.doc order by c.eh_cedente desc, c.qt desc, c.id) as rn,
           first_value(c.id) over (partition by c.doc order by c.eh_cedente desc, c.qt desc, c.id) as canon
      from cnt c join grp g on g.doc = c.doc
  )
  select id as dup_id, canon from ranked where rn > 1;

-- Move títulos (como sacado e como endossante) e fiadores para o cadastro canônico.
update titulo set sacado_id = m.canon from _map_dup m where titulo.sacado_id = m.dup_id;
update titulo set endossante_id = m.canon from _map_dup m where titulo.endossante_id = m.dup_id;
update fiador set fiador_id = m.canon from _map_dup m where fiador.fiador_id = m.dup_id;

-- Completa no canônico os contatos que estiverem vazios, usando os dos duplicados.
update pessoa p set
    email = coalesce(nullif(p.email,''), d.email),
    celular = coalesce(nullif(p.celular,''), d.celular),
    telefone = coalesce(nullif(p.telefone,''), d.telefone),
    endereco = coalesce(nullif(p.endereco,''), d.endereco),
    cep = coalesce(nullif(p.cep,''), d.cep),
    cidade = coalesce(nullif(p.cidade,''), d.cidade),
    uf = coalesce(nullif(p.uf,''), d.uf)
  from (
    select m.canon,
           max(nullif(x.email,'')) email, max(nullif(x.celular,'')) celular,
           max(nullif(x.telefone,'')) telefone, max(nullif(x.endereco,'')) endereco,
           max(nullif(x.cep,'')) cep, max(nullif(x.cidade,'')) cidade, max(nullif(x.uf,'')) uf
      from _map_dup m join pessoa x on x.id = m.dup_id
     group by m.canon
  ) d
 where p.id = d.canon;

-- Duplicados saem da lista de sacados; se não forem cedentes, ficam inativos (reversível).
update pessoa set
    eh_sacado = false,
    inativo = case when eh_cedente then inativo else true end,
    obs = concat(coalesce(obs,''), ' [unificado em sacado único em ', to_char(now(),'DD/MM/YYYY'), ']')
  where id in (select dup_id from _map_dup);
