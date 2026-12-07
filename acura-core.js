'use strict';
/*
 * Acura Comigo — núcleo de importação/exportação (formato .acura)
 *
 * Layout do arquivo .acura (binário, sem dependências externas):
 *   bytes 0–7    : "ACURAPKG" (assinatura)
 *   bytes 8–11   : tamanho N do cabeçalho (uint32 little-endian)
 *   bytes 12…    : cabeçalho JSON (UTF-8) com dados + índice das imagens
 *   depois       : imagens (bytes brutos), localizadas por offset/tamanho/sha256
 *
 * Nada do pacote é executado: o conteúdo é lido como dados, validado e higienizado.
 */
const MAGIC = 'ACURAPKG', FORMAT = 'acura-package', VERSION = 1;
const LIM = { file: 1024 * 1024 * 1024, header: 64 * 1024 * 1024, images: 20000, str: 20000 };
const IMG_RE = /^[A-Za-z0-9_-]{1,64}\.(png|jpe?g|gif|webp|bmp)$/i;
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };

class AcuraError extends Error { constructor(m) { super(m); this.name = 'AcuraError'; } }
const fail = m => { throw new AcuraError(m); };
const sha = b => require('crypto').createHash('sha256').update(b).digest('hex');
const rid = () => Date.now().toString(36) + require('crypto').randomBytes(4).toString('hex');
const S = (v, m = LIM.str) => (typeof v === 'string' ? v.slice(0, m) : '');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = s => (s ? s.split('-').reverse().join('/') : '');
const inRange = (d, lo, hi) => (!lo || d >= lo) && (!hi || d <= hi);
const overlaps = (n, lo, hi) => (!lo || n.end >= lo) && (!hi || n.start <= hi);
const safeUrl = u => (/^https?:\/\//i.test(u || '') ? u : '');
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

// ---------------------------------------------------------------- seleção
function validateSel(o) {
  if (o.mode === 'custom') {
    const c = o.cats || {};
    if (!Object.values(c).some(Boolean)) fail('Marque pelo menos um tipo de conteúdo para exportar.');
    if (o.from && !DATE_RE.test(o.from)) fail('Data inicial inválida.');
    if (o.to && !DATE_RE.test(o.to)) fail('Data final inválida.');
    if (o.from && o.to && o.from > o.to) fail('A data inicial não pode ser maior que a data final.');
    if ((c.products || c.articles || c.chats || c.artNotes || c.prodNotes) && !(o.productIds || []).length && !(o.articleIds || []).length) fail('Selecione pelo menos um produto ou artigo.');
    if (c.cps && o.cpMode === 'selected' && !(o.cpIds || []).length) fail('Selecione pelo menos um checkpoint.');
    return;
  }
  if (String(o.mode || '').startsWith('cp-')) {
    if (o.mode === 'cp-range') {
      if (!DATE_RE.test(o.from || '') || !DATE_RE.test(o.to || '')) fail('Informe a data inicial e a data final.');
      if (o.from > o.to) fail('A data inicial não pode ser maior que a data final.');
    } else if (o.mode === 'cp-current' || o.mode === 'cp-selected') { if (!(o.cpIds || []).length) fail('Nenhum checkpoint selecionado.'); }
    else if (o.mode !== 'cp-all') fail('Modo de exportação desconhecido.');
    return;
  }
  if (o.mode === 'from') { if (!DATE_RE.test(o.from || '')) fail('Informe a data inicial.'); }
  else if (o.mode === 'period') {
    if (!DATE_RE.test(o.from || '') || !DATE_RE.test(o.to || '')) fail('Informe a data inicial e a data final.');
    if (o.from > o.to) fail('A data inicial não pode ser maior que a data final.');
  } else if (o.mode === 'articles') { if (!(o.articleIds || []).length) fail('Marque pelo menos um artigo.'); }
  else fail('Modo de exportação desconhecido.');
}
const selLabel = o => o.mode === 'custom' ? 'Exportação personalizada' : o.mode === 'cp-current' ? 'Checkpoint atual' : o.mode === 'cp-selected' ? 'Checkpoints selecionados' : o.mode === 'cp-all' ? 'Todos os checkpoints' : o.mode === 'cp-range' ? `Checkpoints de ${fmt(o.from)} a ${fmt(o.to)}` : o.mode === 'from' ? `A partir de ${fmt(o.from)}` : o.mode === 'period' ? `Período ${fmt(o.from)} a ${fmt(o.to)}` : 'Artigos selecionados';
const suggestName = o => 'Acura-Comigo_' + (o.mode === 'custom' ? (o.from || o.to ? `${o.from || 'inicio'}_a_${o.to || 'hoje'}` : 'selecao') : o.mode === 'cp-current' ? 'checkpoint' : o.mode === 'cp-selected' ? 'checkpoints-selecionados' : o.mode === 'cp-all' ? 'checkpoints' : o.mode === 'cp-range' ? `checkpoints_${o.from}_a_${o.to}` : o.mode === 'from' ? `desde-${o.from}` : o.mode === 'period' ? `${o.from}_a_${o.to}` : 'artigos') + '_' + new Date().toLocaleDateString('sv') + '.acura';

/** Seleciona (sem alterar o banco) produtos, artigos, registros, anotações e imagens. */
function select(db, o) {
  validateSel(o);
  if (o.mode === 'custom') return selectCustom(db, o);
  if (String(o.mode).startsWith('cp-')) return selectCp(db, o);
  const lo = o.mode === 'articles' ? '' : o.from || '', hi = o.mode === 'period' ? o.to || '' : '';
  const byId = new Map(db.articles.map(a => [a.id, a]));
  let recs, notes, aids;
  if (o.mode === 'articles') {
    const ids = new Set(o.articleIds);
    recs = db.records.filter(r => ids.has(r.articleId));
    notes = db.notes.filter(n => ids.has(n.articleId));
    aids = new Set([...ids].filter(i => byId.has(i)));
  } else {
    recs = db.records.filter(r => inRange(r.date || '', lo, hi));
    notes = db.notes.filter(n => overlaps(n, lo, hi));
  }
  notes = notes.filter(n => (n.text || '').trim() && byId.has(n.articleId));
  recs = recs.filter(r => byId.has(r.articleId));
  if (!aids) aids = new Set([...recs.map(r => r.articleId), ...notes.map(n => n.articleId)]);
  const articles = db.articles.filter(a => aids.has(a.id)).map(a => ({ id: a.id, productId: a.productId, name: a.name, url: a.url || '' }));
  const pids = new Set(articles.map(a => a.productId));
  const products = db.products.filter(p => pids.has(p.id)).map(p => ({ id: p.id, name: p.name }));
  const records = recs.map(r => ({ id: r.id, articleId: r.articleId, chat: r.chat || '', chatUrl: r.chatUrl || '', date: r.date || '', notes: r.notes || '', images: [...(r.images || [])], created: r.created || 0 }));
  const outNotes = notes.map(n => ({ id: n.id, articleId: n.articleId, start: n.start, end: n.end, text: n.text }));
  const imageNames = [...new Set(records.flatMap(r => r.images))];
  return { products, articles, records, notes: outNotes, imageNames };
}

function selectCustom(db, o) {
  const c = o.cats || {}, lo = o.from || '', hi = o.to || '', dated = !!(lo || hi);
  const aSel = new Set(o.articleIds || []), pSel = new Set(o.productIds || []);
  const artsAll = db.articles.filter(a => aSel.has(a.id));
  const P = new Set([...pSel, ...artsAll.map(a => a.productId)]);
  const inclArt = !!(c.articles || c.chats || c.artNotes);
  const A = inclArt ? new Set(artsAll.map(a => a.id)) : new Set();
  const articles = db.articles.filter(a => A.has(a.id)).map(a => ({ id: a.id, productId: a.productId, name: a.name, url: a.url || '' }));
  const pids = inclArt || c.products || c.prodNotes ? P : new Set();
  const products = db.products.filter(p => pids.has(p.id)).map(p => ({ id: p.id, name: p.name }));
  let records = [];
  if (c.chats) {
    const specific = new Set(o.recordIds || []), byArt = new Map();
    db.records.forEach(r => { if (specific.has(r.id)) byArt.set(r.articleId, true); });
    records = db.records.filter(r => A.has(r.articleId) && (byArt.get(r.articleId) ? specific.has(r.id) : inRange(r.date || '', lo, hi)))
      .map(r => ({ id: r.id, articleId: r.articleId, chat: r.chat || '', chatUrl: r.chatUrl || '', date: r.date || '', notes: r.notes || '', images: [...(r.images || [])], created: r.created || 0 }));
  }
  const notes = c.artNotes ? db.notes.filter(n => A.has(n.articleId) && (n.text || '').trim() && (!dated || overlaps(n, lo, hi))).map(n => ({ id: n.id, articleId: n.articleId, start: n.start, end: n.end, text: n.text })) : [];
  const gnotes = [];
  for (const g of db.gnotes || []) {
    if (!(g.text || '').trim()) continue;
    if ((lo || hi) && g.start && g.end && !overlaps(g, lo, hi)) continue;
    const pr = g.start && g.end ? { start: g.start, end: g.end } : {};
    if (g.kind === 'a' && c.artNotes && A.has(g.refId)) gnotes.push({ id: g.id, kind: 'a', refId: g.refId, ...pr, text: g.text, updated: g.updated || 0 });
    else if (g.kind === 'p' && c.prodNotes && P.has(g.refId)) gnotes.push({ id: g.id, kind: 'p', refId: g.refId, ...pr, text: g.text, updated: g.updated || 0 });
  }
  let checkpoints = [];
  if (c.cps) {
    const all = db.checkpoints || [], ids = new Set(o.cpIds || []);
    checkpoints = (o.cpMode === 'selected' ? all.filter(x => ids.has(x.id)) : all.filter(x => inRange(x.meetingDate || '', lo, hi))).map(cpProj).sort((a, b) => a.meetingDate.localeCompare(b.meetingDate));
  }
  const imageNames = [...new Set(records.flatMap(r => r.images))];
  return { products, articles, records, notes, gnotes, checkpoints, imageNames };
}

const cpProj = c => ({ id: c.id, title: c.title || '', meetingDate: c.meetingDate || '', start: c.start || '', end: c.end || '', text: c.text || '', created: c.created || 0, updated: c.updated || 0 });
function selectCp(db, o) {
  const all = db.checkpoints || [];
  let l;
  if (o.mode === 'cp-all') l = all;
  else if (o.mode === 'cp-range') l = all.filter(c => inRange(c.meetingDate || '', o.from, o.to));
  else { const ids = new Set(o.cpIds); l = all.filter(c => ids.has(c.id)); }
  return { products: [], articles: [], records: [], notes: [], imageNames: [], checkpoints: l.map(cpProj).sort((a, b) => a.meetingDate.localeCompare(b.meetingDate)) };
}

function stats(d, images) {
  const cps = d.checkpoints || [];
  const ds = [...d.records.map(r => r.date), ...d.notes.flatMap(n => [n.start, n.end]), ...cps.flatMap(c => [c.meetingDate, c.start, c.end])].filter(Boolean).sort();
  return { gnotes: (d.gnotes || []).length, checkpoints: cps.length, products: d.products.length, articles: d.articles.length, records: d.records.length, notes: d.notes.length, images: images ?? (d.imageNames || []).length, min: ds[0] || '', max: ds[ds.length - 1] || '' };
}

// ---------------------------------------------------------------- exportação
function buildPackage(db, imgDir, o) {
  const fs = require('fs'), path = require('path');
  const sel = select(db, o), warnings = [], imgs = [], blobs = [], have = new Set();
  let off = 0;
  for (const name of sel.imageNames) {
    if (!IMG_RE.test(name)) { warnings.push(`Imagem com nome/tipo não suportado ignorada: ${name}`); continue; }
    let b;
    try { b = fs.readFileSync(path.join(imgDir, name)); } catch (e) { warnings.push(`Imagem não encontrada no computador: ${name}`); continue; }
    imgs.push({ name, size: b.length, sha256: sha(b), offset: off }); blobs.push(b); off += b.length; have.add(name);
  }
  sel.records.forEach(r => { r.images = r.images.filter(n => have.has(n)); });
  const data = { products: sel.products, articles: sel.articles, records: sel.records, notes: sel.notes };
  if (sel.checkpoints) data.checkpoints = sel.checkpoints;
  if (sel.gnotes) data.gnotes = sel.gnotes;
  const header = {
    format: FORMAT, version: VERSION, id: rid(), createdAt: new Date().toISOString(), app: 'Acura Comigo',
    author: S(o.author, 80), selection: { mode: o.mode, from: o.from || '', to: o.to || '', cats: o.cats || undefined },
    data, images: imgs, contentHash: sha(JSON.stringify(data)),
  };
  const hb = Buffer.from(JSON.stringify(header), 'utf8'), lenb = Buffer.alloc(4);
  lenb.writeUInt32LE(hb.length);
  const buffer = Buffer.concat([Buffer.from(MAGIC, 'latin1'), lenb, hb, ...blobs]);
  return { buffer, summary: stats(data, imgs.length), warnings, header };
}

// ---------------------------------------------------------------- leitura / validação
function readPackage(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 12) fail('Arquivo vazio ou incompleto.');
  if (buf.length > LIM.file) fail('Arquivo grande demais para importar.');
  if (buf.subarray(0, 8).toString('latin1') !== MAGIC) fail('Este arquivo não é um pacote do Acura Comigo (.acura) ou está corrompido.');
  const hl = buf.readUInt32LE(8);
  if (hl < 2 || hl > LIM.header || 12 + hl > buf.length) fail('Cabeçalho inválido — o arquivo está incompleto ou corrompido.');
  let h;
  try { h = JSON.parse(buf.subarray(12, 12 + hl).toString('utf8')); } catch (e) { fail('Não foi possível ler o conteúdo do pacote (dados corrompidos).'); }
  if (!h || typeof h !== 'object' || h.format !== FORMAT) fail('Formato de pacote não reconhecido.');
  if (!Number.isInteger(h.version) || h.version < 1) fail('Versão de pacote inválida.');
  if (h.version > VERSION) fail('Este pacote foi criado por uma versão mais nova do Acura Comigo. Atualize o aplicativo para importá-lo.');
  const d = h.data;
  if (!d || ![d.products, d.articles, d.records, d.notes, h.images].every(Array.isArray) || (d.checkpoints !== undefined && !Array.isArray(d.checkpoints)) || (d.gnotes !== undefined && !Array.isArray(d.gnotes))) fail('Estrutura do pacote incompatível.');
  if (h.images.length > LIM.images) fail('Pacote com imagens demais.');
  if (typeof h.contentHash !== 'string' || sha(JSON.stringify(d)) !== h.contentHash) fail('Os dados do pacote não passam na verificação de integridade (arquivo alterado ou corrompido).');
  if (typeof h.id !== 'string' || !ID_RE.test(h.id)) fail('Identificador do pacote inválido.');

  const blobStart = 12 + hl, blobLen = buf.length - blobStart, imgMeta = {};
  for (const im of h.images) {
    if (!im || typeof im.name !== 'string' || !IMG_RE.test(im.name)) fail('O pacote contém uma imagem com nome ou tipo inválido.');
    if (imgMeta[im.name]) fail('O pacote contém imagens duplicadas.');
    if (!Number.isSafeInteger(im.offset) || !Number.isSafeInteger(im.size) || im.offset < 0 || im.size < 0 || im.offset + im.size > blobLen) fail(`A imagem ${im.name} está incompleta no pacote (arquivo truncado ou corrompido).`);
    if (sha(buf.subarray(blobStart + im.offset, blobStart + im.offset + im.size)) !== im.sha256) fail(`A imagem ${im.name} está corrompida no pacote.`);
    imgMeta[im.name] = { offset: im.offset, size: im.size };
  }

  // higienização dos dados (tipos, tamanhos, referências)
  let dropped = 0;
  const okId = v => typeof v === 'string' && ID_RE.test(v);
  const products = [], pset = new Set();
  for (const p of d.products) { if (!p || !okId(p.id) || pset.has(p.id)) { dropped++; continue; } pset.add(p.id); products.push({ id: p.id, name: S(p.name, 200) || '(sem nome)' }); }
  const articles = [], aset = new Set();
  for (const a of d.articles) {
    if (!a || !okId(a.id) || aset.has(a.id)) { dropped++; continue; }
    let pid = a.productId;
    if (!pset.has(pid)) { pid = '__sem_produto'; if (!pset.has(pid)) { pset.add(pid); products.push({ id: pid, name: 'Sem produto' }); } }
    aset.add(a.id); articles.push({ id: a.id, productId: pid, name: S(a.name, 300) || '(sem nome)', url: S(a.url, 2000) });
  }
  const records = [], rset = new Set();
  for (const r of d.records) {
    if (!r || !okId(r.id) || rset.has(r.id) || !aset.has(r.articleId)) { dropped++; continue; }
    rset.add(r.id);
    records.push({ id: r.id, articleId: r.articleId, chat: S(r.chat, 200), chatUrl: S(r.chatUrl, 2000), date: DATE_RE.test(r.date) ? r.date : '', notes: S(r.notes), images: (Array.isArray(r.images) ? r.images : []).filter(n => typeof n === 'string' && imgMeta[n]), created: Number.isFinite(r.created) ? r.created : 0 });
  }
  const notes = [], nset = new Set();
  for (const n of d.notes) {
    if (!n || !okId(n.id) || nset.has(n.id) || !aset.has(n.articleId) || !DATE_RE.test(n.start) || !DATE_RE.test(n.end)) { dropped++; continue; }
    nset.add(n.id); notes.push({ id: n.id, articleId: n.articleId, start: n.start, end: n.end, text: S(n.text) });
  }
  const checkpoints = [], cset = new Set();
  for (const c of d.checkpoints || []) {
    if (!c || !okId(c.id) || cset.has(c.id) || !DATE_RE.test(c.meetingDate)) { dropped++; continue; }
    cset.add(c.id);
    checkpoints.push({ id: c.id, title: S(c.title, 200) || 'Checkpoint', meetingDate: c.meetingDate, start: DATE_RE.test(c.start) ? c.start : '', end: DATE_RE.test(c.end) ? c.end : '', text: S(c.text, 200000), created: Number.isFinite(c.created) ? c.created : 0, updated: Number.isFinite(c.updated) ? c.updated : 0 });
  }
  const gnotes = [], gset = new Set();
  for (const g of d.gnotes || []) {
    if (!g || !okId(g.id) || gset.has(g.id) || (g.kind !== 'a' && g.kind !== 'p') || !(g.kind === 'a' ? aset : pset).has(g.refId)) { dropped++; continue; }
    gset.add(g.id); gnotes.push({ id: g.id, kind: g.kind, refId: g.refId, ...(DATE_RE.test(g.start) && DATE_RE.test(g.end) && g.start <= g.end ? { start: g.start, end: g.end } : {}), text: S(g.text), updated: Number.isFinite(g.updated) ? g.updated : 0 });
  }
  const warnings = dropped ? [`${dropped} item(ns) inválido(s) do pacote foram ignorados.`] : [];
  const imageNames = [...new Set(records.flatMap(r => r.images))];
  return { id: h.id, createdAt: S(h.createdAt, 40), author: S(h.author, 80), app: S(h.app, 60), contentHash: h.contentHash, data: { products, articles, records, notes, gnotes, checkpoints, imageNames }, imgMeta, blobStart, buf, warnings, totalImages: h.images.length };
}

const getImage = (pkg, name) => { const m = pkg.imgMeta[name]; return m ? pkg.buf.subarray(pkg.blobStart + m.offset, pkg.blobStart + m.offset + m.size) : null; };

/** Aplica filtro de período e de artigos sobre os dados já validados do pacote. */
function filterData(data, f = {}) {
  const lo = f.from || '', hi = f.to || '', dated = !!(lo || hi);
  const allow = f.articleIds ? new Set(f.articleIds) : null;
  const ok = id => !allow || allow.has(id);
  const records = data.records.filter(r => ok(r.articleId) && (!dated || inRange(r.date, lo, hi)));
  const notes = data.notes.filter(n => ok(n.articleId) && (!dated || overlaps(n, lo, hi)));
  const used = new Set([...records.map(r => r.articleId), ...notes.map(n => n.articleId)]);
  const articles = data.articles.filter(a => ok(a.id) && (!dated || used.has(a.id) || (data.gnotes || []).some(g => g.kind === 'a' && g.refId === a.id)));
  const aIds = new Set(articles.map(a => a.id));
  const pids = new Set(articles.map(a => a.productId));
  const withArts = new Set(data.articles.map(a => a.productId));
  const products = data.products.filter(p => pids.has(p.id) || (!withArts.has(p.id) && !allow && !dated));
  const pIds = new Set(products.map(p => p.id));
  const gnotes = (data.gnotes || []).filter(g => (g.kind === 'a' ? aIds.has(g.refId) : pIds.has(g.refId)) && (!dated || g.kind === 'p' || aIds.has(g.refId)) && (!dated || !g.start || overlaps(g, lo, hi)));
  const imageNames = [...new Set(records.flatMap(r => r.images))];
  const cpAllow = f.cpIds ? new Set(f.cpIds) : null;
  const checkpoints = (data.checkpoints || []).filter(c => (!cpAllow || cpAllow.has(c.id)) && (!dated || inRange(c.meetingDate, lo, hi)));
  return { products, articles, records, notes, gnotes, checkpoints, imageNames };
}

// ---------------------------------------------------------------- importação
function findDuplicate(db, pkg) {
  const l = db.imports || [];
  return l.find(e => e.pkgId === pkg.id) ? { kind: 'file', entry: l.find(e => e.pkgId === pkg.id) }
    : l.find(e => e.hash === pkg.contentHash) ? { kind: 'content', entry: l.find(e => e.hash === pkg.contentHash) } : null;
}

/** Possíveis vínculos com dados do usuário — apenas informativo, nunca substitui nada. */
function related(db, data) {
  const out = { articles: {}, records: 0, checkpoints: 0 };
  const pName = id => db.products.find(p => p.id === id)?.name || '';
  for (const a of data.articles) {
    const hits = [];
    for (const m of db.articles) {
      const label = `${pName(m.productId)} › ${m.name}`;
      if (m.id === a.id) hits.push({ kind: 'id', label });
      else if (norm(m.name) === norm(a.name)) hits.push({ kind: 'nome', label });
    }
    if (hits.length) out.articles[a.id] = hits;
  }
  const mine = new Set(db.records.map(r => r.id));
  out.records = data.records.filter(r => mine.has(r.id)).length;
  const myC = db.checkpoints || [];
  out.checkpoints = (data.checkpoints || []).filter(c => myC.some(m => m.id === c.id || m.meetingDate === c.meetingDate)).length;
  return out;
}

function importPackage(pkg, f, meta, imgRoot) {
  const fs = require('fs'), path = require('path');
  const data = filterData(pkg.data, f);
  if (!data.records.length && !data.notes.length && !data.articles.length && !data.checkpoints.length) fail('Nada para importar com os filtros selecionados.');
  const id = rid(), dir = path.join(imgRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const n of data.imageNames) {
      if (!IMG_RE.test(n) || path.basename(n) !== n) fail('Nome de imagem inválido.');
      fs.writeFileSync(path.join(dir, n), getImage(pkg, n));
    }
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    fail(e instanceof AcuraError ? e.message : 'Não foi possível gravar as imagens do pacote: ' + e.message);
  }
  return {
    id, name: S(meta.name, 200) || 'Pacote importado', fileName: S(meta.fileName, 260), importedAt: Date.now(),
    exportedAt: pkg.createdAt, author: pkg.author, pkgId: pkg.id, hash: pkg.contentHash,
    filter: { from: f.from || '', to: f.to || '', partialArticles: !!f.articleIds && f.articleIds.length < pkg.data.articles.length, partialCps: !!f.cpIds && f.cpIds.length < (pkg.data.checkpoints || []).length },
    products: data.products, articles: data.articles, records: data.records, notes: data.notes, checkpoints: data.checkpoints, imageCount: data.imageNames.length,
  };
}

/**
 * Integra os dados do pacote (já filtrados) ao banco local. Não altera `db`: devolve
 * uma cópia de trabalho (w), o resumo, o manifesto e as imagens a gravar.
 * policy: 'merge' (incorporar novidades), 'skip' (ignorar existentes), 'separate' (manter separados).
 */
function integrate(db, pkg, f, opts, meta, imgDir) {
  const fs = require('fs'), path = require('path');
  const policy = ['merge', 'skip', 'separate'].includes(opts && opts.policy) ? opts.policy : 'merge';
  const data = filterData(pkg.data, f || {});
  const clone = o => JSON.parse(JSON.stringify(o));
  const w = { products: clone(db.products), articles: clone(db.articles), records: clone(db.records), notes: clone(db.notes || []), gnotes: clone(db.gnotes || []), checkpoints: clone(db.checkpoints || []) };
  const impId = (meta && meta.importId) || rid(), now = Date.now();
  const src = { imp: impId, file: S(meta && meta.fileName, 260), author: pkg.author || '', at: now };
  const mark = `— Incorporado de ${src.file || 'arquivo importado'}${src.author ? ' (' + src.author + ')' : ''} em ${new Date(now).toLocaleDateString('pt-BR')} —`;
  const sum = { products: { added: 0, merged: 0 }, articles: { added: 0, merged: 0 }, records: { added: 0, merged: 0, skipped: 0, separate: 0 }, notes: { added: 0, merged: 0, skipped: 0 }, gnotes: { added: 0, merged: 0, skipped: 0 }, checkpoints: { added: 0, merged: 0, skipped: 0, separate: 0 }, images: { added: 0, skipped: 0 } };
  const man = { products: [], articles: [], recordIds: [], noteIds: [], gnoteIds: [], checkpointIds: [] };
  const files = [], used = new Set([...w.products, ...w.articles, ...w.records, ...w.notes, ...w.gnotes, ...w.checkpoints].map(x => x.id));
  const newId = want => { let id = want && !used.has(want) ? want : rid(); while (used.has(id)) id = rid(); used.add(id); return id; };
  const hasText = (hay, needle) => norm(hay).includes(norm(needle));
  // produtos
  const pm = {};
  for (const p of data.products) {
    const hit = w.products.find(x => x.id === p.id) || w.products.find(x => norm(x.name) === norm(p.name));
    if (hit) { pm[p.id] = hit.id; sum.products.merged++; man.products.push({ id: hit.id, name: hit.name, status: 'merged' }); }
    else { const id = newId(p.id); w.products.push({ id, name: p.name, src }); pm[p.id] = id; sum.products.added++; man.products.push({ id, name: p.name, status: 'new' }); }
  }
  // artigos
  const am = {};
  for (const a of data.articles) {
    const lp = pm[a.productId];
    const hit = w.articles.find(x => x.productId === lp && (x.id === a.id || norm(x.name) === norm(a.name)));
    if (hit) { am[a.id] = hit.id; if (!hit.url && a.url) hit.url = a.url; sum.articles.merged++; man.articles.push({ id: hit.id, name: hit.name, productId: lp, status: 'merged' }); }
    else { const id = newId(a.id); w.articles.push({ id, productId: lp, name: a.name, url: a.url || '', src }); am[a.id] = id; sum.articles.added++; man.articles.push({ id, name: a.name, productId: lp, status: 'new' }); }
  }
  // imagens
  const localSha = new Map();
  const shaOf = n => { if (!localSha.has(n)) { try { localSha.set(n, sha(fs.readFileSync(path.join(imgDir, n)))); } catch (e) { localSha.set(n, null); } } return localSha.get(n); };
  const copyImg = n => { const b = getImage(pkg, n); if (!b) return null; const name = rid() + '.' + n.split('.').pop().toLowerCase(); files.push({ name, data: b }); sum.images.added++; return name; };
  // conversas
  for (const r of data.records) {
    const la = am[r.articleId]; if (!la) continue;
    const hit = w.records.find(x => x.articleId === la && (x.id === r.id || (r.chat && x.chat === r.chat && x.date === r.date)));
    if (!hit) {
      const id = newId(r.id), images = r.images.map(copyImg).filter(Boolean);
      w.records.push({ id, articleId: la, chat: r.chat, chatUrl: r.chatUrl, date: r.date, notes: r.notes, images, fav: false, created: r.created || now, src });
      sum.records.added++; man.recordIds.push(id); continue;
    }
    const have = new Set((hit.images || []).map(shaOf).filter(Boolean));
    const newImgs = r.images.filter(n => { const b = getImage(pkg, n); return b && !have.has(sha(b)); });
    const noteNew = r.notes.trim() && !hasText(hit.notes, r.notes), urlNew = r.chatUrl && !hit.chatUrl;
    if (!noteNew && !newImgs.length && !urlNew) { sum.records.skipped++; sum.images.skipped += r.images.length; continue; }
    if (policy === 'skip') { sum.records.skipped++; sum.images.skipped += r.images.length; continue; }
    if (policy === 'separate') {
      const id = newId(null), images = r.images.map(copyImg).filter(Boolean);
      w.records.push({ id, articleId: la, chat: r.chat, chatUrl: r.chatUrl, date: r.date, notes: r.notes, images, fav: false, created: now, src });
      sum.records.separate++; man.recordIds.push(id); continue;
    }
    if (noteNew) hit.notes = (hit.notes ? hit.notes + '\n\n' : '') + mark + '\n' + r.notes;
    if (urlNew) hit.chatUrl = r.chatUrl;
    hit.images = [...(hit.images || []), ...newImgs.map(copyImg).filter(Boolean)];
    sum.images.skipped += r.images.length - newImgs.length;
    sum.records.merged++; man.recordIds.push(hit.id);
  }
  // anotações (semanais e gerais): nunca sobrescrevem; texto novo é anexado
  const mergeText = (hit, text, bucket, idList) => {
    if (!text.trim() || hasText(hit.text, text)) { bucket.skipped++; return; }
    if (policy === 'skip') { bucket.skipped++; return; }
    hit.text = (hit.text ? hit.text + '\n\n' : '') + mark + '\n' + text; hit.updated = now; bucket.merged++; idList.push(hit.id);
  };
  for (const n of data.notes) {
    const la = am[n.articleId]; if (!la) continue;
    const hit = w.notes.find(x => x.articleId === la && x.start === n.start && x.end === n.end);
    if (!hit) { const id = newId(n.id); w.notes.push({ id, articleId: la, start: n.start, end: n.end, text: n.text, updated: now, src }); sum.notes.added++; man.noteIds.push(id); }
    else mergeText(hit, n.text, sum.notes, man.noteIds);
  }
  for (const g of data.gnotes) {
    const ref = (g.kind === 'a' ? am : pm)[g.refId]; if (!ref) continue;
    const hit = w.gnotes.find(x => x.kind === g.kind && x.refId === ref && (x.start || '') === (g.start || '') && (x.end || '') === (g.end || ''));
    if (!hit) { const id = newId(g.id); w.gnotes.push({ id, kind: g.kind, refId: ref, ...(g.start ? { start: g.start, end: g.end } : {}), text: g.text, updated: now, src }); sum.gnotes.added++; man.gnoteIds.push(id); }
    else mergeText(hit, g.text, sum.gnotes, man.gnoteIds);
  }
  // checkpoints
  const addCp = c => { const id = newId(null); w.checkpoints.push({ id, srcId: c.id, origin: 'imported', importId: impId, fileName: src.file, author: src.author, importedAt: now, title: c.title, meetingDate: c.meetingDate, start: c.start, end: c.end, text: c.text, created: c.created || now, updated: c.updated || c.created || now, edits: 0, history: [] }); man.checkpointIds.push(id); return id; };
  for (const c of data.checkpoints) {
    const hit = w.checkpoints.find(x => x.id === c.id || x.srcId === c.id);
    if (!hit) { addCp(c); sum.checkpoints.added++; continue; }
    if (norm(hit.text) === norm(c.text) || hasText(hit.text, c.text)) { sum.checkpoints.skipped++; continue; }
    if (policy === 'skip') { sum.checkpoints.skipped++; continue; }
    if (policy === 'separate') { addCp(c); sum.checkpoints.separate++; continue; }
    hit.history = [...(hit.history || []), { at: hit.updated, text: hit.text }].slice(-20);
    hit.text = (hit.text ? hit.text + '\n\n' : '') + mark + '\n' + c.text; hit.updated = now; hit.edits = (hit.edits || 0) + 1;
    sum.checkpoints.merged++; man.checkpointIds.push(hit.id);
  }
  const total = Object.values(sum).reduce((n, b) => n + Object.entries(b).filter(([k]) => k !== 'skipped').reduce((m, [, v]) => m + v, 0), 0) - sum.images.added - sum.images.skipped;
  return { w, summary: sum, manifest: man, files, importId: impId, src, policy, nothing: total <= 0 && !data.products.length, empty: !data.products.length && !data.articles.length && !data.records.length && !data.notes.length && !data.gnotes.length && !data.checkpoints.length };
}

function removeImportFiles(id, imgRoot) {
  const fs = require('fs'), path = require('path');
  if (typeof id !== 'string' || !ID_RE.test(id)) return;
  fs.rmSync(path.join(imgRoot, id), { recursive: true, force: true });
}

// ---------------------------------------------------------------- relatório (HTML → PDF)
const CSS_DOC = `@page{size:A4;margin:18mm}body{font:12pt/1.5 "Segoe UI",Arial,sans-serif;color:#111;margin:0}h1{font-size:22pt;margin:0 0 2pt}.sub{font-size:14pt;color:#333;margin-bottom:10pt}
table.meta{border-collapse:collapse;margin:8pt 0 14pt}table.meta td{padding:3pt 14pt 3pt 0;vertical-align:top}table.meta td:first-child{color:#555}h2{font-size:13pt;border-bottom:2px solid #2f6bff;padding-bottom:3pt;margin:14pt 0 8pt}
.txt{white-space:pre-wrap;overflow-wrap:anywhere}.foot{margin-top:22pt;color:#777;font-size:9pt;border-top:1px solid #ddd;padding-top:5pt}.cp{page-break-after:always}.cp:last-of-type{page-break-after:auto}`;
/** Versão de impressão de UM checkpoint (sem elementos da interface). */
function cpPrintHtml(c) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Checkpoint Semanal</title><style>${CSS_DOC}</style></head><body>
<h1>Checkpoint Semanal</h1><div class="sub">${esc(c.title || '')}</div>
<table class="meta"><tr><td>Data da reunião</td><td><b>${fmt(c.meetingDate) || '—'}</b></td></tr><tr><td>Período discutido</td><td><b>${c.start && c.end ? `${fmt(c.start)} a ${fmt(c.end)}` : '—'}</b></td></tr></table>
<h2>Anotações</h2><div class="txt">${esc(c.text) || '<i>Sem anotações.</i>'}</div><div class="foot">Acura Comigo · impresso em ${new Date().toLocaleString('pt-BR')}</div></body></html>`;
}
function buildCpReport(db, o) {
  const sel = select(db, o);
  let h = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Checkpoints Semanais</title><style>${CSS_DOC}</style></head><body>`;
  sel.checkpoints.forEach((c, i) => {
    h += `<div class="cp"><h1>Checkpoint Semanal</h1><div class="sub">${esc(c.title)}</div><table class="meta"><tr><td>Data da reunião</td><td><b>${fmt(c.meetingDate)}</b></td></tr><tr><td>Período discutido</td><td><b>${c.start && c.end ? `${fmt(c.start)} a ${fmt(c.end)}` : '—'}</b></td></tr></table><h2>Anotações</h2><div class="txt">${esc(c.text) || '<i>Sem anotações.</i>'}</div>${i === sel.checkpoints.length - 1 ? `<div class="foot">Acura Comigo${o.author ? ' · ' + esc(o.author) : ''} · gerado em ${new Date().toLocaleString('pt-BR')}</div>` : ''}</div>`;
  });
  return { html: h + '</body></html>', summary: stats(sel) };
}

function buildReportHtml(db, imgDir, o) {
  if (String(o.mode).startsWith('cp-')) return buildCpReport(db, o);
  const fs = require('fs'), path = require('path');
  const sel = select(db, o);
  const img = n => {
    if (!IMG_RE.test(n)) return '';
    try { return `<img src="data:${MIME[n.split('.').pop().toLowerCase()]};base64,${fs.readFileSync(path.join(imgDir, n)).toString('base64')}">`; } catch (e) { return ''; }
  };
  let h = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Relatório Acura Comigo</title><style>
body{font:12px "Segoe UI",Arial,sans-serif;color:#111;margin:0}h1{font-size:20px;margin:0}h2{font-size:16px;margin:22px 0 4px;border-bottom:2px solid #2f6bff;padding-bottom:3px}
h3{font-size:14px;margin:14px 0 4px}.meta{color:#555;margin:2px 0 8px}.note{background:#eef4ff;border-left:4px solid #3fa7ff;padding:8px 10px;margin:6px 0;white-space:pre-wrap}
.chat{border:1px solid #ccc;border-radius:6px;padding:8px 10px;margin:6px 0;page-break-inside:avoid}.chat b{font-size:13px}.obs{white-space:pre-wrap;margin:4px 0}
.imgs img{max-width:300px;max-height:220px;margin:4px 6px 0 0;border:1px solid #ddd}a{color:#1a4fd6}</style></head><body>
<h1>Relatório Acura Comigo</h1><div class="meta">${esc(selLabel(o))} · gerado em ${new Date().toLocaleString('pt-BR')}${o.author ? ' · por ' + esc(o.author) : ''}</div>`;
  const byName = (a, b) => a.name.localeCompare(b.name, 'pt-BR');
  for (const p of [...sel.products].sort(byName)) {
    h += `<h2>${esc(p.name)}</h2>`;
    for (const g of (sel.gnotes || []).filter(x => x.kind === 'p' && x.refId === p.id)) h += `<div class="note"><b>Anotações do produto${g.start ? ' · ' + fmt(g.start) + ' a ' + fmt(g.end) : ''}</b><br>${esc(g.text)}</div>`;
    for (const a of sel.articles.filter(x => x.productId === p.id).sort(byName)) {
      h += `<h3>${esc(a.name)}</h3>${safeUrl(a.url) ? `<div class="meta"><a href="${esc(a.url)}">${esc(a.url)}</a></div>` : ''}`;
      for (const g of (sel.gnotes || []).filter(x => x.kind === 'a' && x.refId === a.id)) h += `<div class="note"><b>Anotações do artigo${g.start ? ' · ' + fmt(g.start) + ' a ' + fmt(g.end) : ''}</b><br>${esc(g.text)}</div>`;
      for (const n of sel.notes.filter(x => x.articleId === a.id).sort((x, y) => x.start.localeCompare(y.start))) h += `<div class="note"><b>Anotação — ${fmt(n.start)} a ${fmt(n.end)}</b><br>${esc(n.text)}</div>`;
      for (const r of sel.records.filter(x => x.articleId === a.id).sort((x, y) => (x.date || '').localeCompare(y.date || ''))) {
        h += `<div class="chat"><b>Chat #${esc(r.chat || '—')}</b> · ${fmt(r.date) || 'sem data'}${safeUrl(r.chatUrl) ? ` · <a href="${esc(r.chatUrl)}">link</a>` : ''}<div class="obs">${esc(r.notes) || '<i>Sem observações</i>'}</div>`;
        if (o.withImages && r.images.length) h += `<div class="imgs">${r.images.map(img).join('')}</div>`;
        else if (r.images.length) h += `<div class="meta">${r.images.length} imagem(ns) anexada(s)</div>`;
        h += '</div>';
      }
    }
  }
  if ((sel.checkpoints || []).length) { h += '<h2>Checkpoints semanais</h2>'; for (const c of sel.checkpoints) h += `<div class="chat"><b>${esc(c.title)}</b> · reunião ${fmt(c.meetingDate)} · período ${c.start && c.end ? fmt(c.start) + ' a ' + fmt(c.end) : '—'}<div class="obs">${esc(c.text) || '<i>Sem anotações</i>'}</div></div>`; }
  return { html: h + '</body></html>', summary: stats(sel) };
}

module.exports = { AcuraError, select, stats, buildPackage, readPackage, getImage, filterData, findDuplicate, related, importPackage, removeImportFiles, buildReportHtml, cpPrintHtml, integrate, suggestName, selLabel, IMG_RE, DATE_RE, fmt };
