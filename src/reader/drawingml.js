// Vẽ hình trong Word (DrawingML: wps shape, wpg group, text box, ảnh trong khung, hình tự do)
// mà docx-preview bỏ trống khi file không kèm bản VML dự phòng.
//
// Cách làm: trước khi docx-preview đọc file, mỗi hình được thay bằng một mã đánh dấu ⟦GDn⟧.
// Sau khi docx-preview dựng trang, ta thay mã đánh dấu bằng HTML/SVG tự vẽ từ XML gốc.
import JSZip from 'jszip';

const NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  mc: 'http://schemas.openxmlformats.org/markup-compatibility/2006',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
};
const EMU_PX = 9525; // 1px = 9525 EMU
const px = (emu) => (+emu || 0) / EMU_PX;
const SVGNS = 'http://www.w3.org/2000/svg';
const MARK = (i) => `⟦GD${i}⟧`;
const MARK_RE = /⟦GD(\d+)⟧/;

// ---------- tiện ích XML ----------
const kids = (el, name) => (el ? [...el.children].filter((x) => x.localName === name) : []);
const kid = (el, name) => kids(el, name)[0] || null;
const desc = (el, name) => (el ? [...el.getElementsByTagName('*')].find((x) => x.localName === name) || null : null);
const path = (el, ...names) => names.reduce((e, n) => kid(e, n), el);
const attr = (el, name) => (el ? el.getAttribute(name) ?? el.getAttributeNS(NS.w, name) ?? el.getAttribute('w:' + name) : null);
const wv = (el) => (el ? el.getAttribute('w:val') ?? el.getAttributeNS(NS.w, 'val') : null);

// ================= 1. Chuẩn bị file =================
export async function prepareDocx(data) {
  const zip = await JSZip.loadAsync(data);
  const docFile = zip.file('word/document.xml');
  if (!docFile) return { data, drawings: [] };
  const doc = new DOMParser().parseFromString(await docFile.async('string'), 'application/xml');

  const drawings = [];
  const acs = [...doc.getElementsByTagNameNS(NS.mc, 'AlternateContent')];
  for (const ac of acs) {
    if (!ac.isConnected || !doc.documentElement.contains(ac)) continue;
    const choice = kid(ac, 'Choice');
    const drawing = desc(choice, 'drawing');
    const gd = desc(drawing, 'graphicData');
    if (!gd || !/wordprocessingShape|wordprocessingGroup/.test(gd.getAttribute('uri') || '')) continue;
    // chỉ xử lý hình đứng trong một run (w:r) — chuẩn của Word
    if (ac.parentNode?.localName !== 'r') continue;
    const t = doc.createElementNS(NS.w, 'w:t');
    t.setAttribute('xml:space', 'preserve');
    t.textContent = MARK(drawings.length);
    drawings.push(drawing);
    ac.parentNode.replaceChild(t, ac);
  }
  if (!drawings.length) return { data, drawings };

  zip.file('word/document.xml', new XMLSerializer().serializeToString(doc));
  const out = await zip.generateAsync({ type: 'arraybuffer' });
  const ctx = {
    theme: await readTheme(zip),
    images: await readImages(zip),
    uid: 0,
  };
  return { data: out, drawings, ctx };
}

async function readImages(zip) {
  const map = {};
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (!relsFile) return map;
  const rels = new DOMParser().parseFromString(await relsFile.async('string'), 'application/xml');
  for (const r of rels.getElementsByTagName('Relationship')) {
    if (!/\/image$/.test(r.getAttribute('Type') || '')) continue;
    if (r.getAttribute('TargetMode') === 'External') continue;
    let target = r.getAttribute('Target').replace(/^\//, '');
    if (!target.startsWith('word/')) target = 'word/' + target;
    target = target.replace(/\/[^/]+\/\.\.\//g, '/');
    const f = zip.file(target);
    if (!f) continue;
    const ext = target.split('.').pop().toLowerCase();
    const type = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', bmp: 'image/bmp', webp: 'image/webp' }[ext];
    if (!type) continue; // emf/wmf: trình duyệt không vẽ được
    // data URL để html2canvas (chụp vùng) cũng chụp được ảnh
    const b64 = await f.async('base64');
    map[r.getAttribute('Id')] = `data:${type};base64,${b64}`;
  }
  return map;
}

async function readTheme(zip) {
  const t = { colors: {}, fonts: {}, lnW: [9525, 25400, 38100] };
  try {
    const f = Object.keys(zip.files).find((k) => /^word\/theme\/theme\d*\.xml$/.test(k));
    if (!f) return t;
    const x = new DOMParser().parseFromString(await zip.file(f).async('string'), 'application/xml');
    for (const c of desc(x.documentElement, 'clrScheme')?.children || []) {
      const v = desc(c, 'srgbClr')?.getAttribute('val') || desc(c, 'sysClr')?.getAttribute('lastClr');
      if (v) t.colors[c.localName] = v;
    }
    const C = t.colors;
    C.tx1 ||= C.dk1; C.bg1 ||= C.lt1; C.tx2 ||= C.dk2; C.bg2 ||= C.lt2;
    const fs = desc(x.documentElement, 'fontScheme');
    t.fonts.major = desc(kid(fs, 'majorFont'), 'latin')?.getAttribute('typeface');
    t.fonts.minor = desc(kid(fs, 'minorFont'), 'latin')?.getAttribute('typeface');
    const ls = desc(x.documentElement, 'lnStyleLst');
    if (ls) t.lnW = kids(ls, 'ln').map((l) => +l.getAttribute('w') || 9525);
  } catch {}
  return t;
}

// ---------- màu ----------
function colorOf(el, theme) {
  if (!el) return null;
  const c = ['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'scrgbClr'].map((n) => kid(el, n)).find(Boolean);
  if (!c) return null;
  const n = c.localName, v = c.getAttribute('val');
  let hex = n === 'srgbClr' ? v
    : n === 'schemeClr' ? theme.colors[v === 'phClr' ? 'accent1' : v]
    : n === 'sysClr' ? c.getAttribute('lastClr') || (v === 'window' ? 'FFFFFF' : '000000')
    : n === 'prstClr' ? ({ black: '000000', white: 'FFFFFF', red: 'FF0000', blue: '0000FF', green: '008000', yellow: 'FFFF00' }[v] || '000000')
    : '000000';
  if (!hex) return null;
  let [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  let alpha = 1;
  for (const m of c.children) {
    const val = +m.getAttribute('val') / 100000;
    switch (m.localName) {
      case 'lumMod': case 'lumOff': {
        let [h, s, l] = rgb2hsl(r, g, b);
        l = m.localName === 'lumMod' ? l * val : l + val;
        [r, g, b] = hsl2rgb(h, s, Math.min(1, Math.max(0, l)));
        break;
      }
      case 'tint': [r, g, b] = [r, g, b].map((x) => x + (1 - x) * (1 - val)); break;
      case 'shade': [r, g, b] = [r, g, b].map((x) => x * val); break;
      case 'alpha': alpha = val; break;
    }
  }
  const to = (x) => Math.round(Math.min(1, Math.max(0, x)) * 255);
  return alpha < 1 ? `rgba(${to(r)},${to(g)},${to(b)},${alpha.toFixed(3)})` : `rgb(${to(r)},${to(g)},${to(b)})`;
}
function rgb2hsl(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}
function hsl2rgb(h, s, l) {
  if (!s) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}
const wColor = (v) => (v && v !== 'auto' && /^[0-9a-f]{6}$/i.test(v) ? '#' + v : null);

// ================= 2. Dựng hình sau khi docx-preview xong =================
export function renderDrawings(root, prep) {
  if (!prep?.drawings?.length) return;
  const ctx = prep.ctx;
  // tìm mã đánh dấu
  const hits = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) if (MARK_RE.test(n.data)) hits.push(n);
  const anchors = [];
  for (const node of hits) {
    let t = node, m;
    while ((m = MARK_RE.exec(t.data))) {
      const after = t.splitText(m.index);
      t = after.splitText(m[0].length);
      const drawing = prep.drawings[+m[1]];
      const holder = document.createElement('span');
      holder.className = 'gd-draw-ref';
      after.replaceWith(holder);
      try {
        const res = renderDrawing(drawing, ctx);
        if (res) {
          if (res.anchor) anchors.push({ holder, ...res });
          else holder.replaceWith(res.el);
        }
      } catch (e) { console.warn('drawing', e); }
    }
  }
  // Hình neo (anchor): đặt tuyệt đối theo trang — cần đo bố cục nên làm sau cùng
  for (const a of anchors) placeAnchor(a);
}

function renderDrawing(drawing, ctx) {
  const inline = kid(drawing, 'inline');
  const anchor = kid(drawing, 'anchor');
  const host = inline || anchor;
  if (!host) return null;
  const ext = kid(host, 'extent');
  const W = px(ext?.getAttribute('cx')), H = px(ext?.getAttribute('cy'));
  const gd = desc(host, 'graphicData');
  const top = [...gd.children].find((c) => /^(wgp|wsp|pic)$/.test(c.localName));
  if (!top) return null;

  const el = document.createElement('span');
  el.className = 'gd-draw';
  el.style.width = W + 'px';
  el.style.height = H + 'px';
  renderNode(top, { x: 0, y: 0, w: W, h: H }, el, ctx, true);

  if (inline) {
    el.classList.add('gd-inline');
    return { el };
  }
  return { el, anchor, W, H, anchorEl: anchor };
}

// Vẽ 1 nút (group / shape / ảnh) vào khung box (px, toạ độ trong cha)
function renderNode(node, box, parent, ctx, isTop = false) {
  const ln = node.localName;
  if (ln === 'wgp' || ln === 'grpSp') {
    const g = document.createElement('div');
    g.className = 'gd-group';
    setBox(g, box);
    const xfrm = desc(kid(node, 'grpSpPr'), 'xfrm');
    const ext = kid(xfrm, 'ext'), chOff = kid(xfrm, 'chOff'), chExt = kid(xfrm, 'chExt');
    const cx = +chExt?.getAttribute('cx') || +ext?.getAttribute('cx') || 1;
    const cy = +chExt?.getAttribute('cy') || +ext?.getAttribute('cy') || 1;
    const ox = +chOff?.getAttribute('x') || 0, oy = +chOff?.getAttribute('y') || 0;
    const sx = box.w / cx, sy = box.h / cy;
    applyXfrm(g, xfrm, false);
    for (const c of node.children) {
      if (!/^(wsp|grpSp|pic|wgp)$/.test(c.localName)) continue;
      const cxf = desc(c, 'xfrm');
      const off = kid(cxf, 'off'), ce = kid(cxf, 'ext');
      renderNode(c, {
        x: ((+off?.getAttribute('x') || 0) - ox) * sx,
        y: ((+off?.getAttribute('y') || 0) - oy) * sy,
        w: (+ce?.getAttribute('cx') || 0) * sx,
        h: (+ce?.getAttribute('cy') || 0) * sy,
      }, g, ctx);
    }
    parent.appendChild(g);
    return;
  }
  if (ln === 'wsp' || ln === 'pic') {
    parent.appendChild(renderShape(node, box, ctx));
  }
}

function setBox(el, b) {
  el.style.left = b.x + 'px';
  el.style.top = b.y + 'px';
  el.style.width = Math.max(0, b.w) + 'px';
  el.style.height = Math.max(0, b.h) + 'px';
}

function applyXfrm(el, xfrm, flip = true) {
  if (!xfrm) return;
  const rot = +xfrm.getAttribute('rot') || 0;
  const t = [];
  if (rot) t.push(`rotate(${rot / 60000}deg)`);
  if (t.length) el.style.transform = t.join(' ');
  return { flipH: flip && xfrm.getAttribute('flipH') === '1', flipV: flip && xfrm.getAttribute('flipV') === '1' };
}

function renderShape(sp, box, ctx) {
  const theme = ctx.theme;
  const el = document.createElement('div');
  el.className = 'gd-shape';
  setBox(el, box);
  const spPr = kid(sp, 'spPr');
  const style = kid(sp, 'style');
  const xfrm = kid(spPr, 'xfrm');
  const flips = applyXfrm(el, xfrm) || {};
  const W = Math.max(box.w, 0.01), H = Math.max(box.h, 0.01);

  // --- nền ---
  let fill = null, img = null;
  const blipFill = kid(spPr, 'blipFill') || kid(sp, 'blipFill');
  if (kid(spPr, 'noFill')) fill = 'none';
  else if (kid(spPr, 'solidFill')) fill = colorOf(kid(spPr, 'solidFill'), theme);
  else if (kid(spPr, 'gradFill')) {
    const stops = kids(kid(kid(spPr, 'gradFill'), 'gsLst'), 'gs');
    fill = colorOf(stops[0], theme);
    if (stops.length > 1) fill = { grad: stops.map((s) => [(+s.getAttribute('pos') || 0) / 1000, colorOf(s, theme)]) };
  } else if (blipFill) {
    const rid = desc(blipFill, 'blip')?.getAttributeNS(NS.r, 'embed') || desc(blipFill, 'blip')?.getAttribute('r:embed');
    img = ctx.images[rid] || null;
    fill = 'none';
  } else if (style) {
    const ref = kid(style, 'fillRef');
    if (ref && ref.getAttribute('idx') !== '0') fill = colorOf(ref, theme);
  }
  if (sp.localName === 'pic' && !img) {
    const rid = desc(sp, 'blip')?.getAttributeNS(NS.r, 'embed');
    img = ctx.images[rid] || null;
  }

  // --- viền ---
  let stroke = null, sw = 0, dash = null;
  const lnEl = kid(spPr, 'ln');
  const lnRef = kid(style, 'lnRef');
  const refW = lnRef && lnRef.getAttribute('idx') !== '0' ? theme.lnW[(+lnRef.getAttribute('idx') || 1) - 1] || 9525 : 0;
  if (lnEl && kid(lnEl, 'noFill')) stroke = null;
  else if (lnEl && kid(lnEl, 'solidFill')) { stroke = colorOf(kid(lnEl, 'solidFill'), theme); sw = px(lnEl.getAttribute('w') || refW || 9525); }
  else if (refW) { stroke = colorOf(lnRef, theme); sw = px(lnEl?.getAttribute('w') || refW); }
  if (stroke) {
    sw = Math.max(sw, 0.75);
    const d = kid(lnEl, 'prstDash')?.getAttribute('val');
    if (d && d !== 'solid') dash = { dash: [4, 3], sysDash: [3, 1], dot: [1, 2], sysDot: [1, 1], lgDash: [8, 3], dashDot: [4, 3, 1, 3], lgDashDot: [8, 3, 1, 3], sysDashDot: [3, 1, 1, 1] }[d]?.map((x) => x * sw).join(' ');
  }

  // --- hình dạng ---
  const geomD = geometry(spPr, W, H);
  const isLine = geomD.line;
  if (fill || img || stroke) {
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', 'gd-geom');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    if (flips.flipH || flips.flipV) svg.style.transform = `scale(${flips.flipH ? -1 : 1},${flips.flipV ? -1 : 1})`;
    const id = 'gd' + ++ctx.uid;
    let defs = '';
    let fillAttr = 'none';
    if (fill && typeof fill === 'object') {
      defs += `<linearGradient id="${id}g" x1="0" y1="0" x2="1" y2="0">${fill.grad.map(([o, c]) => `<stop offset="${o}%" stop-color="${c}"/>`).join('')}</linearGradient>`;
      fillAttr = `url(#${id}g)`;
    } else if (fill && fill !== 'none' && !isLine) fillAttr = fill;
    let body = '';
    if (img) {
      defs += `<clipPath id="${id}c"><path d="${geomD.d}"/></clipPath>`;
      body += `<image href="${img}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="none" clip-path="url(#${id}c)"/>`;
    }
    body += `<path d="${geomD.d}" fill="${isLine ? 'none' : fillAttr}" ${stroke ? `stroke="${stroke}" stroke-width="${sw}" vector-effect="non-scaling-stroke"${dash ? ` stroke-dasharray="${dash}"` : ''}` : 'stroke="none"'}/>`;
    svg.innerHTML = (defs ? `<defs>${defs}</defs>` : '') + body;
    el.appendChild(svg);
  }

  // --- chữ ---
  const txbx = kid(sp, 'txbx');
  const content = kid(txbx, 'txbxContent');
  if (content) {
    const body = kid(sp, 'bodyPr');
    const t = document.createElement('div');
    t.className = 'gd-text';
    const ins = (k, d) => px(body?.hasAttribute(k) ? body.getAttribute(k) : d);
    t.style.padding = `${ins('tIns', 45720)}px ${ins('rIns', 91440)}px ${ins('bIns', 45720)}px ${ins('lIns', 91440)}px`;
    t.style.justifyContent = { ctr: 'center', b: 'flex-end' }[body?.getAttribute('anchor')] || 'flex-start';
    if (body?.getAttribute('wrap') === 'none') t.style.whiteSpace = 'nowrap';
    const fontRef = kid(style, 'fontRef');
    const fc = colorOf(fontRef, theme);
    if (fc) t.style.color = fc;
    const vert = body?.getAttribute('vert');
    if (vert === 'vert' || vert === 'eaVert') t.style.writingMode = 'vertical-rl';
    else if (vert === 'vert270') { t.style.writingMode = 'vertical-rl'; t.style.transform = 'rotate(180deg)'; }
    renderBlocks(content, t, ctx);
    el.appendChild(t);
    if (desc(body, 'spAutoFit')) { el.style.height = 'auto'; el.style.minHeight = H + 'px'; t.style.position = 'relative'; t.style.minHeight = H + 'px'; }
  }
  return el;
}

// Đường viền hình (SVG path) theo prstGeom / custGeom, trong hệ toạ độ W×H px
function geometry(spPr, W, H) {
  const cust = kid(spPr, 'custGeom');
  if (cust) {
    let d = '';
    for (const p of kids(kid(cust, 'pathLst'), 'path')) {
      const pw = +p.getAttribute('w') || W, ph = +p.getAttribute('h') || H;
      const sx = W / (pw || 1), sy = H / (ph || 1);
      const pt = (e) => `${(+e.getAttribute('x') * sx).toFixed(2)} ${(+e.getAttribute('y') * sy).toFixed(2)}`;
      let cur = [0, 0];
      for (const c of p.children) {
        const pts = kids(c, 'pt');
        switch (c.localName) {
          case 'moveTo': d += `M${pt(pts[0])} `; cur = [+pts[0].getAttribute('x') * sx, +pts[0].getAttribute('y') * sy]; break;
          case 'lnTo': d += `L${pt(pts[0])} `; cur = [+pts[0].getAttribute('x') * sx, +pts[0].getAttribute('y') * sy]; break;
          case 'cubicBezTo': d += `C${pts.map(pt).join(' ')} `; cur = [+pts[2].getAttribute('x') * sx, +pts[2].getAttribute('y') * sy]; break;
          case 'quadBezTo': d += `Q${pts.map(pt).join(' ')} `; cur = [+pts[1].getAttribute('x') * sx, +pts[1].getAttribute('y') * sy]; break;
          case 'arcTo': {
            const wr = +c.getAttribute('wR') * sx, hr = +c.getAttribute('hR') * sy;
            const st = (+c.getAttribute('stAng') / 60000) * Math.PI / 180, sweep = (+c.getAttribute('swAng') / 60000) * Math.PI / 180;
            const cx0 = cur[0] - wr * Math.cos(st), cy0 = cur[1] - hr * Math.sin(st);
            const ex = cx0 + wr * Math.cos(st + sweep), ey = cy0 + hr * Math.sin(st + sweep);
            d += `A${wr} ${hr} 0 ${Math.abs(sweep) > Math.PI ? 1 : 0} ${sweep > 0 ? 1 : 0} ${ex.toFixed(2)} ${ey.toFixed(2)} `;
            cur = [ex, ey];
            break;
          }
          case 'close': d += 'Z '; break;
        }
      }
    }
    return { d: d || `M0 0H${W}V${H}H0Z` };
  }
  const pg = kid(spPr, 'prstGeom');
  const prst = pg?.getAttribute('prst') || 'rect';
  const adj = (i, def) => {
    const g = kids(kid(pg, 'avLst'), 'gd')[i];
    const m = /val\s+(-?\d+)/.exec(g?.getAttribute('fmla') || '');
    return m ? +m[1] : def;
  };
  const ss = Math.min(W, H);
  const poly = (pts) => 'M' + pts.map((p) => p.map((v) => v.toFixed(2)).join(' ')).join(' L') + ' Z';
  switch (prst) {
    case 'line': case 'straightConnector1': case 'bentConnector3':
      return { d: `M0 0 L${W} ${H}`, line: true };
    case 'roundRect': case 'flowChartAlternateProcess': {
      const r = Math.min(ss / 2, (ss * adj(0, 16667)) / 100000);
      return { d: `M${r} 0H${W - r}A${r} ${r} 0 0 1 ${W} ${r}V${H - r}A${r} ${r} 0 0 1 ${W - r} ${H}H${r}A${r} ${r} 0 0 1 0 ${H - r}V${r}A${r} ${r} 0 0 1 ${r} 0Z` };
    }
    case 'round2SameRect': {
      const r = Math.min(ss / 2, (ss * adj(0, 16667)) / 100000);
      return { d: `M${r} 0H${W - r}A${r} ${r} 0 0 1 ${W} ${r}V${H}H0V${r}A${r} ${r} 0 0 1 ${r} 0Z` };
    }
    case 'flowChartTerminator': {
      const r = ss / 2;
      return { d: `M${r} 0H${W - r}A${r} ${r} 0 0 1 ${W - r} ${H}H${r}A${r} ${r} 0 0 1 ${r} 0Z` };
    }
    case 'ellipse': case 'flowChartConnector': case 'donut':
      return { d: `M0 ${H / 2}A${W / 2} ${H / 2} 0 1 0 ${W} ${H / 2}A${W / 2} ${H / 2} 0 1 0 0 ${H / 2}Z` };
    case 'homePlate': { const x1 = W - (ss * adj(0, 50000)) / 100000; return { d: poly([[0, 0], [x1, 0], [W, H / 2], [x1, H], [0, H]]) }; }
    case 'chevron': { const x1 = (ss * adj(0, 50000)) / 100000; return { d: poly([[0, 0], [W - x1, 0], [W, H / 2], [W - x1, H], [0, H], [x1, H / 2]]) }; }
    case 'triangle': case 'flowChartExtract': return { d: poly([[W / 2, 0], [W, H], [0, H]]) };
    case 'rtTriangle': return { d: poly([[0, 0], [W, H], [0, H]]) };
    case 'diamond': case 'flowChartDecision': return { d: poly([[W / 2, 0], [W, H / 2], [W / 2, H], [0, H / 2]]) };
    case 'parallelogram': case 'flowChartInputOutput': { const x = (ss * adj(0, 25000)) / 100000; return { d: poly([[x, 0], [W, 0], [W - x, H], [0, H]]) }; }
    case 'trapezoid': { const x = (ss * adj(0, 25000)) / 100000; return { d: poly([[x, 0], [W - x, 0], [W, H], [0, H]]) }; }
    case 'hexagon': { const x = (ss * adj(0, 25000)) / 100000; return { d: poly([[x, 0], [W - x, 0], [W, H / 2], [W - x, H], [x, H], [0, H / 2]]) }; }
    case 'octagon': { const x = (ss * adj(0, 29289)) / 100000; return { d: poly([[x, 0], [W - x, 0], [W, x], [W, H - x], [W - x, H], [x, H], [0, H - x], [0, x]]) }; }
    case 'snip1Rect': { const x = (ss * adj(0, 16667)) / 100000; return { d: poly([[0, 0], [W - x, 0], [W, x], [W, H], [0, H]]) }; }
    case 'rightArrow': { const hh = H * adj(0, 50000) / 100000 / 2, hx = W - (ss * adj(1, 50000)) / 100000; return { d: poly([[0, H / 2 - hh], [hx, H / 2 - hh], [hx, 0], [W, H / 2], [hx, H], [hx, H / 2 + hh], [0, H / 2 + hh]]) }; }
    case 'leftArrow': { const hh = H * adj(0, 50000) / 100000 / 2, hx = (ss * adj(1, 50000)) / 100000; return { d: poly([[W, H / 2 - hh], [hx, H / 2 - hh], [hx, 0], [0, H / 2], [hx, H], [hx, H / 2 + hh], [W, H / 2 + hh]]) }; }
    case 'star5': {
      const pts = [];
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5, r = i % 2 ? 0.38 : 0.5;
        pts.push([W / 2 + Math.cos(a) * W * r, H / 2 + Math.sin(a) * H * r]);
      }
      return { d: poly(pts) };
    }
    default:
      return { d: `M0 0H${W}V${H}H0Z` };
  }
}

// ---------- chữ trong text box ----------
function renderBlocks(container, out, ctx) {
  for (const c of container.children) {
    if (c.localName === 'p') out.appendChild(renderPara(c, ctx));
    else if (c.localName === 'tbl') out.appendChild(renderTable(c, ctx));
    else if (c.localName === 'sdt') renderBlocks(kid(c, 'sdtContent') || c, out, ctx);
  }
}

function renderTable(tbl, ctx) {
  const t = document.createElement('table');
  t.className = 'gd-tbl';
  for (const tr of kids(tbl, 'tr')) {
    const row = t.insertRow();
    for (const tc of kids(tr, 'tc')) {
      const cell = row.insertCell();
      const span = wv(desc(kid(tc, 'tcPr'), 'gridSpan'));
      if (span) cell.colSpan = +span;
      const shd = desc(kid(tc, 'tcPr'), 'shd');
      const fillC = wColor(shd?.getAttribute('w:fill'));
      if (fillC) cell.style.background = fillC;
      renderBlocks(tc, cell, ctx);
    }
  }
  return t;
}

const tw = (v) => (+v || 0) / 20; // twips → pt

function renderPara(p, ctx) {
  const el = document.createElement('p');
  el.className = 'gd-p';
  const pPr = kid(p, 'pPr');
  const jc = wv(kid(pPr, 'jc'));
  if (jc) el.style.textAlign = { center: 'center', right: 'right', end: 'right', both: 'justify', distribute: 'justify' }[jc] || 'left';
  const sp = kid(pPr, 'spacing');
  if (sp) {
    const g = (k) => sp.getAttribute('w:' + k);
    if (g('before') != null) el.style.marginTop = tw(g('before')) + 'pt';
    if (g('after') != null) el.style.marginBottom = tw(g('after')) + 'pt';
    if (g('line') != null) {
      const rule = g('lineRule') || 'auto';
      el.style.lineHeight = rule === 'auto' ? (+g('line') / 240) * 1.15 + '' : tw(g('line')) + 'pt';
    }
  }
  const ind = kid(pPr, 'ind');
  if (ind) {
    const g = (k) => ind.getAttribute('w:' + k);
    if (g('left') || g('start')) el.style.marginLeft = tw(g('left') || g('start')) + 'pt';
    if (g('right') || g('end')) el.style.marginRight = tw(g('right') || g('end')) + 'pt';
    if (g('firstLine')) el.style.textIndent = tw(g('firstLine')) + 'pt';
    if (g('hanging')) el.style.textIndent = -tw(g('hanging')) + 'pt';
  }
  const shd = kid(pPr, 'shd');
  const pf = wColor(shd?.getAttribute('w:fill'));
  if (pf) el.style.background = pf;
  if (kid(pPr, 'numPr')) {
    const b = document.createElement('span');
    b.textContent = '• ';
    el.appendChild(b);
  }
  renderRuns(p, el, ctx);
  if (!el.textContent && !el.querySelector('img,.gd-draw')) el.innerHTML = '&#8203;';
  return el;
}

function renderRuns(parent, out, ctx) {
  for (const c of parent.children) {
    const ln = c.localName;
    if (ln === 'r') out.appendChild(renderRun(c, ctx));
    else if (['hyperlink', 'smartTag', 'ins', 'fldSimple', 'customXml', 'bdo', 'dir'].includes(ln)) renderRuns(c, out, ctx);
    else if (ln === 'sdt') renderRuns(kid(c, 'sdtContent') || c, out, ctx);
  }
}

function renderRun(r, ctx) {
  const s = document.createElement('span');
  const rPr = kid(r, 'rPr');
  if (rPr) {
    const on = (n) => { const e = kid(rPr, n); return e && !/^(0|false|off)$/.test(wv(e) || ''); };
    if (on('b')) s.style.fontWeight = 'bold';
    if (on('i')) s.style.fontStyle = 'italic';
    const u = kid(rPr, 'u');
    const deco = [];
    if (u && wv(u) !== 'none') deco.push('underline');
    if (on('strike') || on('dstrike')) deco.push('line-through');
    if (deco.length) s.style.textDecoration = deco.join(' ');
    if (on('caps')) s.style.textTransform = 'uppercase';
    if (on('smallCaps')) s.style.fontVariant = 'small-caps';
    const col = kid(rPr, 'color');
    const cc = wColor(wv(col));
    if (cc) s.style.color = cc;
    else if (col?.getAttribute('w:themeColor')) {
      const tc = ctx.theme.colors[{ text1: 'dk1', text2: 'dk2', background1: 'lt1', background2: 'lt2' }[col.getAttribute('w:themeColor')] || col.getAttribute('w:themeColor')];
      if (tc) s.style.color = '#' + tc;
    }
    const sz = wv(kid(rPr, 'sz'));
    if (sz) s.style.fontSize = +sz / 2 + 'pt';
    const f = kid(rPr, 'rFonts');
    if (f) {
      const name = f.getAttribute('w:ascii') || f.getAttribute('w:hAnsi')
        || (f.getAttribute('w:asciiTheme') ? ctx.theme.fonts[/major/.test(f.getAttribute('w:asciiTheme')) ? 'major' : 'minor'] : null);
      if (name) s.style.fontFamily = `"${name}", sans-serif`;
    }
    const va = wv(kid(rPr, 'vertAlign'));
    if (va === 'superscript') { s.style.verticalAlign = 'super'; s.style.fontSize = 'smaller'; }
    if (va === 'subscript') { s.style.verticalAlign = 'sub'; s.style.fontSize = 'smaller'; }
    const hl = wv(kid(rPr, 'highlight'));
    if (hl && hl !== 'none') s.style.background = hl;
    const rs = wColor(kid(rPr, 'shd')?.getAttribute('w:fill'));
    if (rs) s.style.background = rs;
  }
  for (const c of r.children) {
    switch (c.localName) {
      case 't': s.appendChild(document.createTextNode(c.textContent)); break;
      case 'tab': s.appendChild(document.createTextNode('\t')); break;
      case 'br': case 'cr': s.appendChild(document.createElement('br')); break;
      case 'noBreakHyphen': s.appendChild(document.createTextNode('‑')); break;
      case 'sym': {
        let code = parseInt(c.getAttribute('w:char') || '0', 16);
        const font = c.getAttribute('w:font') || '';
        if (code >= 0xf000) code -= 0xf000;
        const sym = document.createElement('span');
        sym.style.fontFamily = `"${font}"`;
        sym.textContent = String.fromCharCode(code);
        s.appendChild(sym);
        break;
      }
    }
  }
  return s;
}

// ---------- đặt hình neo (anchor) ----------
function placeAnchor({ holder, el, anchorEl, W, H }) {
  const section = holder.closest('section') || holder.parentElement;
  const wrapNone = kid(anchorEl, 'wrapNone') || anchorEl.getAttribute('behindDoc') === '1';
  const wrapTB = kid(anchorEl, 'wrapTopAndBottom');
  const posH = kid(anchorEl, 'positionH'), posV = kid(anchorEl, 'positionV');
  const cs = getComputedStyle(section);
  const padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0, padT = parseFloat(cs.paddingTop) || 0;
  const secR = section.getBoundingClientRect();
  const para = holder.closest('p') || holder.parentElement;
  const paraR = para.getBoundingClientRect();
  const holdR = holder.getBoundingClientRect();
  const pageW = section.offsetWidth, contentW = pageW - padL - padR;

  // ngang
  let x = padL;
  const hFrom = posH?.getAttribute('relativeFrom') || 'column';
  const hBase = hFrom === 'page' ? 0 : hFrom === 'character' ? holdR.left - secR.left : padL;
  const hSpan = hFrom === 'page' ? pageW : contentW;
  const hAlign = kid(posH, 'align')?.textContent;
  const hOff = kid(posH, 'posOffset')?.textContent;
  if (hAlign) x = hBase + (hAlign === 'center' ? (hSpan - W) / 2 : hAlign === 'right' || hAlign === 'outside' ? hSpan - W : 0);
  else x = hBase + px(hOff);

  // dọc
  const vFrom = posV?.getAttribute('relativeFrom') || 'paragraph';
  const vBase = vFrom === 'page' ? 0 : vFrom === 'margin' || vFrom === 'topMargin' ? padT : vFrom === 'line' ? holdR.top - secR.top : paraR.top - secR.top;
  const vAlign = kid(posV, 'align')?.textContent;
  const vOff = kid(posV, 'posOffset')?.textContent;
  let y;
  if (vAlign) {
    const span = vFrom === 'page' ? section.offsetHeight : section.offsetHeight - padT - (parseFloat(cs.paddingBottom) || 0);
    y = vBase + (vAlign === 'center' ? (span - H) / 2 : vAlign === 'bottom' ? span - H : 0);
  } else y = vBase + px(vOff);

  if (!wrapNone && wrapTB) {
    // chiếm chỗ: đặt như khối trong dòng chảy văn bản
    el.classList.add('gd-block');
    el.style.marginLeft = Math.max(0, x - padL) + 'px';
    holder.replaceWith(el);
    return;
  }
  el.classList.add('gd-abs');
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  el.style.zIndex = anchorEl.getAttribute('behindDoc') === '1' ? '0' : '3';
  if (getComputedStyle(section).position === 'static') section.style.position = 'relative';
  section.appendChild(el);
  holder.remove();
}
