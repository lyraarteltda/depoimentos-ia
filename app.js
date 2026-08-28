/**
 * Depoimentos IA — Main Application Logic
 * Studio de Prova Social: raw client feedback -> curated testimonials (multi-format
 * copy + star rating + pull-quote) -> designed PNG cards (post/story) + HTML wall.
 *
 * BYOK: all AI runs on the user's own key (localStorage, via ApiKeyManager). Nothing
 * is sent to our servers. Backend contact is only the shared n8n gate/feedback.
 *
 * Resilience (proven CORs): reasoning:{effort:'low'} on OpenRouter EXCEPT deepseek/*
 * (COR-034/035) + empty-content retry-without-reasoning (COR-035) + auto-reroll once
 * on JSON parse failure (COR-032) + repair ladder + null-string normalizer (COR-015).
 * Init is gate-independent via a MutationObserver on #app-screen (COR-044).
 */
const App = (function () {
  'use strict';

  var wired = false;
  var pieces = [];      // curated testimonial objects
  var seq = 0;

  // ---------------- helpers ----------------
  function $(id) { return document.getElementById(id); }
  function clean(v) {
    if (v === null || v === undefined) return '';
    var s = String(v).trim();
    var low = s.toLowerCase();
    if (low === 'null' || low === 'undefined' || low === 'n/a' || low === 'na' || low === '-' || low === '—') return '';
    return s;
  }
  function arr(v) { return Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function clampStars(n) { n = parseInt(n, 10); if (isNaN(n)) return 5; return Math.max(1, Math.min(5, n)); }
  function normalizeHex(h) {
    h = clean(h).replace(/[^#0-9a-fA-F]/g, '');
    if (h[0] !== '#') h = '#' + h;
    if (/^#[0-9a-fA-F]{3}$/.test(h)) h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
    return /^#[0-9a-fA-F]{6}$/.test(h) ? h.toLowerCase() : '#b08d4c';
  }
  function hexToRgb(h) { h = normalizeHex(h); return { r: parseInt(h.slice(1, 3), 16), g: parseInt(h.slice(3, 5), 16), b: parseInt(h.slice(5, 7), 16) }; }
  function luminance(h) { var c = hexToRgb(h); var f = function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); }
  function onColor(h) { return luminance(h) > 0.52 ? '#22201b' : '#ffffff'; }

  function toast(msg, isErr) {
    var t = $('toast'); if (!t) return;
    t.textContent = msg; t.className = isErr ? 'show err' : 'show';
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.className = ''; }, isErr ? 4200 : 2400);
  }
  function copyText(str) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(str).then(function () { toast('Copiado ✓'); }, function () { fallbackCopy(str); });
    } else { fallbackCopy(str); }
  }
  function fallbackCopy(str) {
    var ta = document.createElement('textarea'); ta.value = str; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Copiado ✓'); } catch (_) { toast('Não foi possível copiar', true); }
    document.body.removeChild(ta);
  }

  function activeKey() { return window.ApiKeyManager ? ApiKeyManager.getActiveKey() : null; }
  function chipVal(groupId) { var g = $(groupId); if (!g) return ''; var a = g.querySelector('.chip.active'); return a ? a.getAttribute('data-val') : ''; }

  // ---------------- LLM plumbing (proven COR set) ----------------
  function friendlyHttp(status, body) {
    var detail = '';
    try { var j = JSON.parse(body); detail = (j.error && (j.error.message || j.error)) || j.message || ''; } catch (_) {}
    if (status === 401) return 'Chave inválida ou expirada. Verifique em Gerenciar chaves.';
    if (status === 402) return 'Créditos insuficientes na sua chave. Adicione créditos ou escolha outro modelo.';
    if (status === 403) return 'Acesso negado pelo provedor. ' + (detail || 'Verifique permissões/faturamento da sua chave.');
    if (status === 429) return 'Muitas requisições ou limite atingido. Aguarde alguns segundos e tente de novo.';
    if (status >= 500) return 'O provedor de IA está instável agora. Tente novamente em instantes.';
    return 'Erro do provedor (' + status + ')' + (detail ? ': ' + detail : '') + '.';
  }
  function fetchContent(messages, active, temperature, noReasoning) {
    var model = ApiKeyManager.getModel();
    var url, headers, body;
    if (active.service === 'openrouter') {
      url = 'https://openrouter.ai/api/v1/chat/completions';
      headers = { 'Authorization': 'Bearer ' + active.key, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://depoimentosia.maestrosdaia.com', 'X-Title': 'Depoimentos IA' };
      body = { model: model, messages: messages, temperature: temperature, max_tokens: 8000 };
      var isDeepSeek = model.indexOf('deepseek/') === 0;              // COR-035
      if (!noReasoning && !isDeepSeek) body.reasoning = { effort: 'low' }; // COR-034
    } else if (active.service === 'gemini') {
      url = 'https://openrouter.ai/api/v1/chat/completions'; // not used; gemini native handled below
      headers = {}; body = {};
    } else {
      url = 'https://api.openai.com/v1/chat/completions';
      headers = { 'Authorization': 'Bearer ' + active.key, 'Content-Type': 'application/json' };
      var oaModel = (model.indexOf('openai/') === 0) ? model.slice(7) : 'gpt-4o';
      body = { model: oaModel, messages: messages, temperature: temperature, max_tokens: 8000 };
    }
    // Native Gemini path (when the active key is a Google key)
    if (active.service === 'gemini') { return fetchGemini(messages, active, temperature); }
    return fetch(url, { method: 'POST', headers: headers, body: JSON.stringify(body) }).then(function (res) {
      return res.text().then(function (txt) {
        if (!res.ok) { var e = new Error(friendlyHttp(res.status, txt)); e.status = res.status; throw e; }
        var data; try { data = JSON.parse(txt); } catch (_) { throw new Error('Resposta inesperada do provedor.'); }
        var choice = (data.choices && data.choices[0]) || {};
        var content = choice.message && choice.message.content;
        if (!content || !String(content).trim()) { var e2 = new Error('Resposta vazia do modelo.'); e2.emptyContent = true; throw e2; }
        return String(content);
      });
    });
  }
  function fetchGemini(messages, active, temperature) {
    var model = ApiKeyManager.getModel();
    var gModel = (model.indexOf('google/') === 0) ? model.slice(7) : 'gemini-2.5-flash';
    var sys = messages.filter(function (m) { return m.role === 'system'; }).map(function (m) { return m.content; }).join('\n\n');
    var contents = messages.filter(function (m) { return m.role !== 'system'; }).map(function (m) {
      return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] };
    });
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + gModel + ':generateContent?key=' + encodeURIComponent(active.key);
    var body = { contents: contents, generationConfig: { temperature: temperature, maxOutputTokens: 8000 } };
    if (sys) body.systemInstruction = { parts: [{ text: sys }] };
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (res) {
      return res.text().then(function (txt) {
        if (!res.ok) { var e = new Error(friendlyHttp(res.status, txt)); e.status = res.status; throw e; }
        var data; try { data = JSON.parse(txt); } catch (_) { throw new Error('Resposta inesperada do provedor.'); }
        var cand = (data.candidates && data.candidates[0]) || {};
        var parts = (cand.content && cand.content.parts) || [];
        var content = parts.map(function (p) { return p.text || ''; }).join('');
        if (!content.trim()) { var e2 = new Error('Resposta vazia do modelo.'); e2.emptyContent = true; throw e2; }
        return content;
      });
    });
  }
  function fetchResilient(messages, active, temperature) {
    return fetchContent(messages, active, temperature, false).catch(function (e) {
      if (e && e.emptyContent && active.service === 'openrouter') return fetchContent(messages, active, temperature, true);
      throw e;
    });
  }
  function stripToObject(s) {
    s = s.replace(/```json/gi, '').replace(/```/g, '');
    var i = s.indexOf('{'), j = s.lastIndexOf('}');
    if (i >= 0 && j > i) s = s.slice(i, j + 1);
    return s.trim();
  }
  function tryParse(s) { try { return JSON.parse(s); } catch (_) { return null; } }
  function repairJSON(raw) {
    var cand = stripToObject(raw);
    var out = tryParse(cand); if (out) return out;
    var c2 = cand.replace(/,(\s*[}\]])/g, '$1');
    out = tryParse(c2); if (out) return out;
    var c3 = c2.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[\x00-\x1f]+/g, ' ');
    out = tryParse(c3); if (out) return out;
    return null;
  }
  function generateJSON(messages, active) {
    return RateLimiter.executeWithLimit('depoimentos-generate', function () {
      return fetchResilient(messages, active, 0.75).then(function (text) {
        var obj = repairJSON(text);
        if (obj) return obj;
        var strict = messages.concat([{ role: 'user', content: 'Sua resposta anterior NÃO era um JSON válido. Responda NOVAMENTE apenas com o objeto JSON pedido, com aspas retas ("), sem markdown, sem comentários e sem texto fora do JSON.' }]);
        return fetchResilient(strict, active, 0.4).then(function (t2) {
          var o2 = repairJSON(t2);
          if (o2) return o2;
          throw new Error('O modelo não devolveu um JSON válido. Tente gerar novamente.');
        });
      });
    });
  }

  // ---------------- prompt ----------------
  function buildMessages(opts) {
    var sys = 'Você é um editor especialista em prova social e depoimentos de clientes para pequenos negócios, ' +
      'infoprodutores e criadores brasileiros. Recebe feedback BRUTO de clientes (às vezes bagunçado, com áudio transcrito, ' +
      'gírias, erros) e transforma em depoimentos POLIDOS, mantendo a VOZ AUTÊNTICA do cliente — sem inventar fatos, sem exagerar, ' +
      'sem clichê genérico. Corrige apenas gramática/pontuação e organiza. Responda SEMPRE em português do Brasil e SOMENTE com JSON válido.';

    var ctx = clean(opts.context);
    var user = 'Transforme o(s) feedback(s) abaixo em depoimentos prontos para publicar.\n\n' +
      'TOM desejado: ' + (opts.tone || 'Autêntico') + '.\n' +
      (ctx ? 'CONTEXTO (produto/serviço do vendedor): ' + ctx + '.\n' : '') +
      (clean(opts.defName) ? 'Se um feedback não indicar o autor, use como nome padrão: "' + clean(opts.defName) + '".\n' : '') +
      (clean(opts.defRole) ? 'Cargo/empresa padrão quando não houver: "' + clean(opts.defRole) + '".\n' : '') +
      '\nSe houver VÁRIOS feedbacks (separados por linha em branco), gere um objeto por feedback.\n\n' +
      'Para CADA depoimento devolva:\n' +
      '- nome: nome do cliente (use o padrão se não houver; nunca invente sobrenome falso)\n' +
      '- cargo: cargo/empresa curtos (ou "" se não houver)\n' +
      '- estrelas: inteiro 1–5 refletindo o sentimento real do feedback (a maioria elogiosa = 5)\n' +
      '- destaque: a MELHOR frase de impacto, curta e citável (máx ~90 caracteres), sem aspas\n' +
      '- curto: versão para Instagram/legenda, 1–2 frases, natural\n' +
      '- medio: versão para site/página de vendas, 3–4 frases\n' +
      '- longo: depoimento completo e polido em 1 parágrafo, na 1ª pessoa do cliente\n\n' +
      'Regras: preserve a voz do cliente; NÃO invente resultados/números que não estejam no feedback; ' +
      'sem emojis nos textos longo/medio; no máximo 1 emoji sutil no curto se combinar com o tom.\n\n' +
      'Formato EXATO (apenas JSON):\n' +
      '{"depoimentos":[{"nome":"","cargo":"","estrelas":5,"destaque":"","curto":"","medio":"","longo":""}]}\n\n' +
      '--- FEEDBACK(S) BRUTO(S) ---\n' + opts.raw;

    return [{ role: 'system', content: sys }, { role: 'user', content: user }];
  }

  function normalize(obj, opts) {
    var list = arr(obj && obj.depoimentos).length ? obj.depoimentos : arr(obj);
    return list.map(function (d) {
      d = d || {};
      return {
        id: 'p' + (++seq),
        nome: clean(d.nome) || clean(opts.defName) || 'Cliente',
        cargo: clean(d.cargo) || clean(opts.defRole) || '',
        estrelas: clampStars(d.estrelas),
        destaque: clean(d.destaque) || clean(d.curto),
        curto: clean(d.curto) || clean(d.destaque),
        medio: clean(d.medio) || clean(d.curto),
        longo: clean(d.longo) || clean(d.medio) || clean(d.curto),
        ver: 'curto'
      };
    }).filter(function (d) { return d.destaque || d.curto || d.longo; });
  }

  // ---------------- render ----------------
  function starStr(n) {
    var s = '';
    for (var i = 1; i <= 5; i++) s += (i <= n ? '★' : '<span class="off">★</span>');
    return s;
  }
  function verLabel(v) { return v === 'curto' ? 'Instagram' : (v === 'medio' ? 'Site' : 'Completo'); }

  function render() {
    var g = $('gallery'), empty = $('empty-state'), acts = $('wall-actions');
    if (!pieces.length) { g.style.display = 'none'; empty.style.display = 'flex'; acts.style.display = 'none'; return; }
    empty.style.display = 'none'; g.style.display = 'grid'; acts.style.display = 'flex';
    g.innerHTML = pieces.map(pieceHTML).join('');
    pieces.forEach(wirePiece);
  }
  function pieceHTML(p) {
    var body = p[p.ver] || p.curto;
    return '' +
      '<article class="piece" data-id="' + p.id + '">' +
        '<div class="piece-mat">' +
          '<div class="piece-stars">' + starStr(p.estrelas) + '</div>' +
          '<p class="piece-quote">' + esc(p.destaque || p.curto) + '</p>' +
          '<div class="piece-versions">' +
            '<div class="ver-tabs">' +
              ['curto', 'medio', 'longo'].map(function (v) {
                return '<button type="button" class="ver-tab' + (p.ver === v ? ' active' : '') + '" data-ver="' + v + '">' + verLabel(v) + '</button>';
              }).join('') +
            '</div>' +
            '<div class="ver-body">' + esc(body) + '</div>' +
          '</div>' +
          '<div class="plaque">' +
            '<span class="plaque-name">' + esc(p.nome) + '</span>' +
            (p.cargo ? '<span class="plaque-role">' + esc(p.cargo) + '</span>' : '') +
          '</div>' +
        '</div>' +
        '<div class="piece-actions">' +
          '<button data-act="copy">Copiar texto</button>' +
          '<button data-act="post" class="dl">Baixar card (post)</button>' +
          '<button data-act="story" class="dl">Baixar card (story)</button>' +
        '</div>' +
      '</article>';
  }
  function wirePiece(p) {
    var el = document.querySelector('.piece[data-id="' + p.id + '"]');
    if (!el) return;
    el.querySelectorAll('.ver-tab').forEach(function (t) {
      t.addEventListener('click', function () {
        p.ver = t.getAttribute('data-ver');
        el.querySelectorAll('.ver-tab').forEach(function (x) { x.classList.remove('active'); });
        t.classList.add('active');
        el.querySelector('.ver-body').textContent = p[p.ver] || p.curto;
      });
    });
    el.querySelectorAll('.piece-actions button').forEach(function (b) {
      b.addEventListener('click', function () {
        var act = b.getAttribute('data-act');
        if (act === 'copy') copyText(p[p.ver] || p.curto);
        else downloadCard(p, act === 'story' ? 'story' : 'post');
      });
    });
  }

  // ---------------- canvas PNG cards (real artifact, system fonts) ----------------
  function wrap(ctx, text, maxW) {
    var words = String(text).split(/\s+/), lines = [], line = '';
    for (var i = 0; i < words.length; i++) {
      var test = line ? line + ' ' + words[i] : words[i];
      if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = words[i]; }
      else line = test;
    }
    if (line) lines.push(line);
    return lines;
  }
  function drawCard(p, format, brand) {
    var W = 1080, H = format === 'story' ? 1920 : 1080;
    var cv = $('export-canvas'); cv.width = W; cv.height = H;
    var ctx = cv.getContext('2d');
    var ink = '#22201b', paper = '#faf8f3', brandOn = onColor(brand);

    // paper background
    ctx.fillStyle = paper; ctx.fillRect(0, 0, W, H);
    // top brand band
    var bandH = format === 'story' ? 26 : 20;
    ctx.fillStyle = brand; ctx.fillRect(0, 0, W, bandH);
    ctx.fillRect(0, H - bandH, W, bandH);

    var padX = format === 'story' ? 120 : 108;
    var maxW = W - padX * 2;
    var y = format === 'story' ? 300 : 208;

    // opening quote mark
    ctx.fillStyle = brand;
    ctx.font = '700 ' + (format === 'story' ? 260 : 220) + 'px Georgia, "Times New Roman", serif';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('“', padX - 12, y);
    y += format === 'story' ? 40 : 30;

    // stars
    ctx.font = (format === 'story' ? 60 : 52) + 'px Arial, sans-serif';
    ctx.fillStyle = brand;
    var stars = ''; for (var s = 0; s < p.estrelas; s++) stars += '★ ';
    var starsDim = ''; for (var s2 = p.estrelas; s2 < 5; s2++) starsDim += '★ ';
    ctx.fillText(stars.trim(), padX, y);
    var sw = ctx.measureText(stars.trim() + ' ').width;
    ctx.fillStyle = '#cdc5b6';
    if (starsDim) ctx.fillText(starsDim.trim(), padX + sw, y);
    y += format === 'story' ? 90 : 74;

    // quote (the strongest line for the card = destaque, fallback medio)
    var quote = p.destaque || p.medio || p.curto;
    var qSize = format === 'story' ? 68 : 60;
    if (quote.length > 150) qSize -= 10;
    if (quote.length > 240) qSize -= 8;
    ctx.font = '600 ' + qSize + 'px Georgia, "Times New Roman", serif';
    ctx.fillStyle = ink;
    var lines = wrap(ctx, quote, maxW);
    var lh = qSize * 1.32;
    for (var li = 0; li < lines.length; li++) { ctx.fillText(lines[li], padX, y + li * lh); }
    y += lines.length * lh + (format === 'story' ? 80 : 60);

    // brass rule
    ctx.strokeStyle = brand; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(padX, y); ctx.lineTo(padX + 90, y); ctx.stroke();
    y += format === 'story' ? 70 : 56;

    // name
    ctx.font = '700 ' + (format === 'story' ? 52 : 46) + 'px Arial, sans-serif';
    ctx.fillStyle = ink; ctx.fillText(p.nome, padX, y);
    y += format === 'story' ? 58 : 50;
    // role
    if (p.cargo) {
      ctx.font = (format === 'story' ? 38 : 34) + 'px Arial, sans-serif';
      ctx.fillStyle = '#6b6459'; ctx.fillText(p.cargo, padX, y);
    }
    return cv;
  }
  function downloadCard(p, format) {
    try {
      var brand = normalizeHex($('brand-hex').value || '#b08d4c');
      var cv = drawCard(p, format, brand);
      cv.toBlob(function (blob) {
        if (!blob) { toast('Falha ao gerar imagem', true); return; }
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'depoimento-' + (p.nome || 'cliente').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + format + '.png';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
        toast('Card baixado ✓');
      }, 'image/png');
    } catch (e) { toast('Erro ao exportar: ' + e.message, true); }
  }

  // ---------------- wall export ----------------
  function copyAll() {
    var out = pieces.map(function (p, i) {
      return '★'.repeat(p.estrelas) + '\n' + (p.longo || p.medio || p.curto) + '\n— ' + p.nome + (p.cargo ? ', ' + p.cargo : '');
    }).join('\n\n──────────\n\n');
    copyText(out);
  }
  function exportWall() {
    var brand = normalizeHex($('brand-hex').value || '#b08d4c');
    var cards = pieces.map(function (p) {
      return '  <figure class="dep-card">\n' +
        '    <div class="dep-stars">' + '★'.repeat(p.estrelas) + '<span class="off">' + '★'.repeat(5 - p.estrelas) + '</span></div>\n' +
        '    <blockquote>' + esc(p.medio || p.longo || p.curto) + '</blockquote>\n' +
        '    <figcaption><strong>' + esc(p.nome) + '</strong>' + (p.cargo ? '<span>' + esc(p.cargo) + '</span>' : '') + '</figcaption>\n' +
        '  </figure>';
    }).join('\n');
    var html = '<!-- Mural de depoimentos — gerado por Depoimentos IA (Maestros da IA). Cole no seu site. -->\n' +
      '<section class="mural-depoimentos" style="--dep-brand:' + brand + '">\n' +
      '<style>\n' +
      '.mural-depoimentos{--dep-brand:' + brand + ';font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:20px;max-width:1100px;margin:0 auto;padding:24px}\n' +
      '.mural-depoimentos .dep-card{background:#fff;border:1px solid #e6e0d3;border-top:4px solid var(--dep-brand);border-radius:8px;padding:22px;box-shadow:0 8px 24px -16px rgba(0,0,0,.35)}\n' +
      '.mural-depoimentos .dep-stars{color:var(--dep-brand);letter-spacing:2px;margin-bottom:10px;font-size:18px}\n' +
      '.mural-depoimentos .dep-stars .off{color:#d8d2c4}\n' +
      '.mural-depoimentos blockquote{margin:0 0 14px;font-size:16px;line-height:1.5;color:#22201b}\n' +
      '.mural-depoimentos figcaption{font-size:14px;color:#22201b}\n' +
      '.mural-depoimentos figcaption span{display:block;color:#6b6459;font-size:12.5px;margin-top:2px}\n' +
      '</style>\n' + cards + '\n</section>';
    var blob = new Blob([html], { type: 'text/html' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'mural-depoimentos.html';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    toast('Mural HTML baixado ✓');
  }

  // ---------------- generate ----------------
  function generate() {
    var raw = clean($('raw-input').value);
    if (!raw) { showErr('Cole pelo menos um feedback de cliente para começar.'); return; }
    var active = activeKey();
    if (!active) { showErr('Configure sua chave de API primeiro (ícone de chave no topo).'); return; }

    var opts = {
      raw: raw,
      tone: chipVal('tone-chips') || 'Autêntico',
      context: $('context').value,
      defName: $('def-name').value,
      defRole: $('def-role').value
    };
    setLoading(true); showErr('');
    generateJSON(buildMessages(opts), active).then(function (obj) {
      var next = normalize(obj, opts);
      if (!next.length) { showErr('Não consegui extrair um depoimento desse texto. Tente com mais contexto.'); setLoading(false); return; }
      pieces = next.concat(pieces);   // newest on top
      render();
      setLoading(false);
      toast(next.length > 1 ? next.length + ' depoimentos na galeria ✓' : 'Depoimento na galeria ✓');
    }).catch(function (e) {
      setLoading(false); showErr(e && e.message ? e.message : 'Erro ao gerar. Tente novamente.');
    });
  }
  function setLoading(on) {
    var b = $('generate-btn'); if (!b) return;
    b.disabled = on;
    b.querySelector('.btn-text').style.display = on ? 'none' : 'inline';
    b.querySelector('.btn-loading').style.display = on ? 'inline' : 'none';
  }
  function showErr(msg) {
    var e = $('gen-error'); if (!e) return;
    if (!msg) { e.style.display = 'none'; e.textContent = ''; return; }
    e.textContent = msg; e.style.display = 'block';
  }

  // ---------------- wire ----------------
  function wire() {
    if (wired) return; wired = true;

    var sess = window.MembershipGate && MembershipGate.getSession ? MembershipGate.getSession() : null;

    // model pickers (COR-041: wire all selects that exist)
    if (window.ApiKeyManager && ApiKeyManager.renderModelPicker) ApiKeyManager.renderModelPicker('model-select');

    // chips
    var chips = $('tone-chips');
    if (chips) chips.querySelectorAll('.chip').forEach(function (c) {
      c.addEventListener('click', function () {
        chips.querySelectorAll('.chip').forEach(function (x) { x.classList.remove('active'); });
        c.classList.add('active');
      });
    });

    // color sync
    var color = $('brand-color'), hex = $('brand-hex');
    if (color && hex) {
      color.addEventListener('input', function () { hex.value = color.value; });
      hex.addEventListener('change', function () { var v = normalizeHex(hex.value); hex.value = v; color.value = v; });
    }

    var gb = $('generate-btn'); if (gb) gb.addEventListener('click', generate);
    var ca = $('copy-all-btn'); if (ca) ca.addEventListener('click', copyAll);
    var ew = $('export-wall-btn'); if (ew) ew.addEventListener('click', exportWall);

    // Ctrl/Cmd+Enter to generate
    var ta = $('raw-input');
    if (ta) ta.addEventListener('keydown', function (e) { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); generate(); } });

    render();
  }

  function init() {
    // 1) event from the gate
    window.addEventListener('maestria:app-ready', wire);
    // 2) DOMContentLoaded fallback for returning users (app-screen already active)
    if (document.readyState !== 'loading') { maybeWire(); }
    else document.addEventListener('DOMContentLoaded', maybeWire);
    // 3) gate-independent MutationObserver (COR-044)
    var app = $('app-screen');
    if (app && window.MutationObserver) {
      var mo = new MutationObserver(function () { if (app.classList.contains('active')) wire(); });
      mo.observe(app, { attributes: true, attributeFilter: ['class'] });
    }
  }
  function maybeWire() { var a = $('app-screen'); if (a && a.classList.contains('active')) wire(); }

  return { init: init };
})();

App.init();
