-- IOF adicional editável por borderô (antes era fixo 0,38% no código)
alter table bordero add column if not exists perc_iof_adicional numeric(8,4) not null default 0.38;
