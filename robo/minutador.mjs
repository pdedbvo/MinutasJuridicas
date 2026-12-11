// Agente Minutador: roda uma vez por dia (Agendador de Tarefas do Windows, 13h).
// Abre o site de Minutas sem janela, pega os tickets de minuta "Abertos" na Central,
// gera a minuta (PDF + DOCX) com o mesmo código do site, salva no SharePoint pelo serviço
// de anexos da Central, comenta o link no ticket e passa o ticket para "Em andamento".
// Se faltar algo (CNPJ, empresa, modelo), comenta a pendência e põe "Aguardando informações".
//
// Uso:  node minutador.mjs            (execução normal)
//       node minutador.mjs --teste    (não altera a Central nem o SharePoint: salva os arquivos em ./saida)
//       node minutador.mjs --ticket 123   (só esse ticket)
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pasta = path.dirname(fileURLToPath(import.meta.url));
// .env simples (CHAVE=valor por linha), fora do Git
const env = { ...process.env };
const arqEnv = path.join(pasta, '.env');
if (fs.existsSync(arqEnv)) for (const l of fs.readFileSync(arqEnv, 'utf8').split(/\r?\n/)) {
  const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/); if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
for (const k of ['MINUTAS_EMAIL', 'MINUTAS_SENHA', 'CENTRAL_EMAIL', 'CENTRAL_SENHA'])
  if (!env[k]) { console.error(`Falta ${k} no arquivo robo/.env`); process.exit(1); }
const SITE = env.SITE_URL || 'https://dbvo-minutas-contratos.web.app/';
const TIPO = new RegExp(env.TIPO_TICKET || 'minuta', 'i');
const args = process.argv.slice(2);
const TESTE = args.includes('--teste');
const SO_TICKET = args.includes('--ticket') ? args[args.indexOf('--ticket') + 1] : null;

const logArq = path.join(pasta, 'logs', new Date().toISOString().slice(0, 10) + '.log');
fs.mkdirSync(path.dirname(logArq), { recursive: true });
const log = (...a) => { const l = `[${new Date().toLocaleTimeString('pt-BR')}] ${a.join(' ')}`; console.log(l); fs.appendFileSync(logArq, l + '\n'); };

const pad4 = n => String(n).padStart(4, '0');
// Estado local por ticket: evita subir os arquivos de novo (e duplicar no SharePoint) quando uma etapa
// posterior falha e o robô tenta outra vez. A entrada do ticket é apagada quando tudo dá certo.
const estadoArq = path.join(pasta, 'estado.json');
const lerEstado = () => { try { return JSON.parse(fs.readFileSync(estadoArq, 'utf8')); } catch { return {}; } };
const gravarEstado = e => fs.writeFileSync(estadoArq, JSON.stringify(e, null, 2));
const nomeSeguro = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w .-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

const navegador = await chromium.launch();
const resumo = { inicio: new Date().toISOString(), teste: TESTE, emitidas: [], pendencias: [], erros: [] };
try {
  const page = await navegador.newPage();
  page.on('pageerror', e => log('Erro na página:', e.message));
  await page.goto(SITE, { waitUntil: 'networkidle' });

  // 1) Login no site de Minutas (projeto dbvo-minutas-contratos) e espera os dados da nuvem
  await page.evaluate(([e, s]) => nuvemApp.auth().signInWithEmailAndPassword(e, s), [env.MINUTAS_EMAIL, env.MINUTAS_SENHA]);
  await page.waitForFunction(() => nuvem.pronto || (nuvem.erro && nuvem.msg), null, { timeout: 60000 });
  const erroNuvem = await page.evaluate(() => nuvem.pronto ? '' : nuvem.msg);
  if (erroNuvem) throw new Error('Site de Minutas: ' + erroNuvem);

  // 2) Login na Central e leitura das configurações (serviços de anexo e e-mail)
  const cfg = await page.evaluate(async ([e, s]) => {
    const { auth, db } = centralApp();
    await auth.signInWithEmailAndPassword(e, s);
    const st = await db.collection('app_settings').get();
    const o = {}; st.docs.forEach(d => { const x = d.data(); o[x.key || d.id] = x.value; });
    return { uid: auth.currentUser.uid, anexosUrl: o.anexos_gas_url, anexosSecret: o.anexos_shared_secret, emailUrl: o.email_gas_url, emailSecret: o.email_shared_secret };
  }, [env.CENTRAL_EMAIL, env.CENTRAL_SENHA]);
  if (!TESTE && (!cfg.anexosUrl || !cfg.anexosSecret)) throw new Error('Serviço de anexos da Central não configurado.');

  // 3) Tickets abertos dos tipos de minuta
  const tickets = await page.evaluate(async ([re, so]) => {
    const { db } = centralApp();
    const tipos = await db.collection('request_types').get();
    const ids = new Set(tipos.docs.filter(d => new RegExp(re, 'i').test(d.data().name || '')).map(d => d.id));
    const abertos = await db.collection('requests').where('status', '==', 'aberta').get();
    return abertos.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(r => ids.has(String(r.request_type_id)) && (!so || String(r.code) === String(so)))
      .map(r => ({ id: r.id, code: r.code, title: r.title }));
  }, [TIPO.source, SO_TICKET]);
  log(`${tickets.length} ticket(s) de minuta em aberto.` + (TESTE ? ' MODO TESTE: nada será alterado.' : ''));

  for (const tk of tickets) {
    let etapa = 'ler o ticket na Central e gerar a minuta';
    try {
      // 4) Preparar e gerar a minuta dentro do site
      const r = await page.evaluate(async ([code, cfg]) => {
        const t = await buscarTicket(code, '');
        const pend = [];
        if (!t.cnpj) pend.push('CNPJ do fornecedor não informado no ticket.');
        else if (!t.receita) pend.push('CNPJ ' + fmtDoc(t.cnpj) + ' não encontrado na Receita (' + (t.cnpjErro || 'sem resposta') + ').');
        else if (!t.ativa) pend.push('CNPJ ' + fmtDoc(t.cnpj) + ' está com situação "' + t.receita.descricao_situacao_cadastral + '" na Receita.');
        if (!t.empresaId) pend.push('Empresa contratante não identificada a partir de "' + (t.empresaContrato || '—') + '"' + (t.empresaMotivo ? ': ' + t.empresaMotivo : '') + '.');
        if (!t.modeloId) pend.push('Modelo de minuta não identificado para "' + (t.tipoMinuta || '—') + '"' + (t.aditivo ? ' (aditivo)' : '') + '.');
        if (pend.length) return { pend, razao: t.receita ? t.receita.razao_social : '' };

        const co = load(K.c, []).find(c => c.id === t.empresaId), tp = load(K.t, []).find(x => x.id === t.modeloId);
        wiz.ticket = t;
        const hoje = new Date().toISOString().slice(0, 10), values = {}, faltando = [];
        extractFields(tp).forEach(f => {
          let v = ticketValorParaCampo(f);
          if (!v && f.type === 'select') v = f.defaultOption || '';
          if (!v && f.type === 'citydate') v = hoje;
          if (!v) { faltando.push(f.label); v = f.label; }
          values[f.key] = v;
        });
        const signers = pickSignersForValue(co, contractValueFromFields(tp, values));
        // Orçamento aprovado do ticket no fim do documento, como "ANEXO I - PROPOSTA COMERCIAL"
        const anexos = [], avisos = [];
        const prop = anexoPropostaDoTicket(t);
        if (!prop) avisos.push('O ticket não tem o orçamento aprovado anexado: a minuta saiu sem a Proposta Comercial.');
        else {
          try {
            const res = await fetch(cfg.anexosUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
              body: JSON.stringify({ secret: cfg.anexosSecret, acao: 'sp_download', link: prop.url, nomeArquivo: prop.arquivo, subpasta: String(code).padStart(4, '0') }) });
            const j = await res.json();
            if (!j.ok) throw new Error(j.erro || 'sem resposta');
            const nomeArq = j.nome || prop.arquivo || '';
            const pelaExt = /\.pdf$/i.test(nomeArq) ? 'application/pdf' : /\.png$/i.test(nomeArq) ? 'image/png' : /\.jpe?g$/i.test(nomeArq) ? 'image/jpeg' : '';
            const tipo = (j.mimeType && /^(application\/pdf|image\/(png|jpeg))/.test(j.mimeType)) ? j.mimeType.split(';')[0] : (pelaExt || j.mimeType || '');
            if (!/^(application\/pdf|image\/(png|jpeg))$/.test(tipo)) throw new Error('formato ' + tipo + ' não pode ser anexado (use PDF, PNG ou JPG)');
            anexos.push({ name: prop.arquivo, type: tipo, data: 'data:' + tipo + ';base64,' + j.base64, titulo: tituloAnexoProposta(tp) });
          } catch (e) { avisos.push('Não consegui anexar o orçamento "' + prop.arquivo + '" (' + e.message + '): anexe-o manualmente ao fim do documento.'); }
        }
        const b64 = blob => new Promise(ok => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
        const pdf = await b64(await generatePdf(co, tp, values, anexos, signers));
        const docx = await b64(await generateDocx(co, tp, values, anexos, signers));
        const base = nomePadraoArquivo(co, tp, t) || `${tp.name} - ${t.receita.razao_social} - Ticket ${code}`;
        const docs = load(K.d, []);
        docs.unshift({ id: uid(), companyId: co.id, companyName: co.legalName, templateId: tp.id, templateName: tp.name, fieldValues: values,
          attachments: [], signerIds: signers.map(s => s.id), generatedAt: new Date().toISOString(), fileName: base + '.pdf', ticketCode: code, geradoPor: 'Agente Minutador' });
        return { pdf, docx, base, docs, avisos, empresa: co.legalName, modelo: tp.name, razao: t.receita.razao_social, faltando, assinantes: signers.map(s => s.name) };
      }, [tk.code, cfg]);

      if (r.pend) {
        const texto = '🤖 Agente Minutador: não consegui emitir a minuta deste ticket.\n\n' + r.pend.map(p => '• ' + p).join('\n') +
          '\n\nCorrija o ticket e volte o status para "Aberta"; eu tento de novo na próxima execução (13h).';
        log(`#${tk.code}: pendência — ${r.pend.join(' | ')}`);
        resumo.pendencias.push({ code: tk.code, pendencias: r.pend });
        if (!TESTE) { etapa = 'comentar a pendência no ticket da Central'; await page.evaluate(central_comentar, { id: tk.id, texto, cfg });
          etapa = 'mudar o status do ticket na Central para Aguardando'; await page.evaluate(central_status, { id: tk.id, status: 'aguardando' }); }
        continue;
      }

      const nome = nomeSeguro(r.base);
      let links;
      if (TESTE) {
        const out = path.join(pasta, 'saida'); fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, nome + '.pdf'), Buffer.from(r.pdf, 'base64'));
        fs.writeFileSync(path.join(out, nome + '.docx'), Buffer.from(r.docx, 'base64'));
        links = { pdf: 'saida/' + nome + '.pdf', docx: 'saida/' + nome + '.docx' };
      } else {
        const estado = lerEstado();
        let st = estado[tk.code];
        if (!st || st.nome !== nome) st = estado[tk.code] = { nome };
        // 5) Registro no site de Minutas (antes de subir: se falhar, nada vai para o SharePoint)
        if (!st.registrado) {
          etapa = 'registrar o documento no site de Minutas';
          await page.evaluate(async docs => {
            // o site avisa falha de gravação com alert(): aqui o aviso vira erro, para o robô não seguir como se tivesse gravado
            let falha = ''; const alertOriginal = window.alert; window.alert = m => { falha = String(m); };
            try { save(K.d, docs); await nuvem.fila; } finally { window.alert = alertOriginal; }
            if (falha) throw new Error(falha);
          }, r.docs);
          st.registrado = true; gravarEstado(estado);
        }
        // 6) SharePoint pelo serviço de anexos da Central, na pasta do ticket (uma vez só por ticket)
        if (!st.links) {
          etapa = 'enviar os arquivos ao SharePoint';
          const subir = async (b64, ext, mime) => {
            const res = await fetch(cfg.anexosUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
              body: JSON.stringify({ secret: cfg.anexosSecret, acao: 'sp_upload', nomeArquivo: `${nome}.${ext}`, mimeType: mime, base64: b64, subpasta: pad4(tk.code) }) });
            const j = await res.json(); if (!j.ok) throw new Error('SharePoint: ' + j.erro); return j.arquivo.link;
          };
          st.links = { pdf: await subir(r.pdf, 'pdf', 'application/pdf'), docx: await subir(r.docx, 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') };
          gravarEstado(estado);
        }
        links = st.links;
        // 7) Comentário com os links (uma vez só) e status "Em andamento" (a Ana revisa e conclui)
        if (!st.comentado) {
          etapa = 'comentar no ticket da Central';
          const texto = '🤖 Agente Minutador: minuta pronta para aprovação.\n\n' +
            `Modelo: ${r.modelo}\nContratante: ${r.empresa}\nFornecedor: ${r.razao}\nAssinantes: ${r.assinantes.join(', ')}\n\n` +
            `PDF: ${links.pdf}\nDOCX: ${links.docx}\n` +
            (r.avisos.length ? `\n⚠️ ${r.avisos.join('\n⚠️ ')}\n` : '') +
            (r.faltando.length ? `\n⚠️ Campos que não encontrei no ticket (ficaram com o nome da chave, completar no DOCX):\n${r.faltando.map(f => '• ' + f).join('\n')}\n` : '') +
            '\nAprovando, conclua o ticket e envie para assinatura no Clicksign.';
          await page.evaluate(central_comentar, { id: tk.id, texto, cfg });
          st.comentado = true; gravarEstado(estado);
        }
        etapa = 'mudar o status do ticket na Central para Em andamento';
        await page.evaluate(central_status, { id: tk.id, status: 'em_andamento' });
        delete estado[tk.code]; gravarEstado(estado);
      }
      log(`#${tk.code}: minuta emitida (${r.modelo} · ${r.razao})` + (r.faltando.length ? ` — ${r.faltando.length} campo(s) a completar` : ''));
      resumo.emitidas.push({ code: tk.code, modelo: r.modelo, fornecedor: r.razao, links, faltando: r.faltando });
    } catch (e) {
      log(`#${tk.code}: ERRO ao ${etapa} — ${e.message}`);
      resumo.erros.push({ code: tk.code, erro: `Ao ${etapa}: ${e.message}` });
    }
  }

  // 8) Registro da execução no Firebase do site de Minutas (o escritório de IA lê daqui)
  resumo.fim = new Date().toISOString();
  if (!TESTE) await page.evaluate(async r => { await ndb().collection('robo_execucoes').doc(r.inicio).set(r); }, JSON.parse(JSON.stringify(resumo)));
  log(`Fim: ${resumo.emitidas.length} emitida(s), ${resumo.pendencias.length} pendência(s), ${resumo.erros.length} erro(s).`);
} catch (e) {
  log('FALHA GERAL:', e.message);
  process.exitCode = 1;
} finally {
  await navegador.close();
}

// Roda dentro da página: muda o status do ticket na Central.
async function central_status({ id, status }) {
  const { db } = centralApp();
  await db.collection('requests').doc(id).set({ status, completed_at: null }, { merge: true });
}
// Roda dentro da página: comenta no ticket e dispara o e-mail de comentário da Central.
async function central_comentar({ id, texto, cfg }) {
  const { db } = centralApp();
  await db.collection('request_comments').add({ request_id: id, author_id: cfg.uid, body: texto, created_at: new Date().toISOString() });
  if (cfg.emailUrl && cfg.emailSecret) {
    try {
      await fetch(cfg.emailUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ secret: cfg.emailSecret, action: 'comentario_novo', payload: { id, autorId: cfg.uid, texto } }) });
    } catch (e) { /* o comentário já ficou no ticket */ }
  }
}
