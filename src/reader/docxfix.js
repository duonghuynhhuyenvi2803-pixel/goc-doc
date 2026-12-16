// Sửa các khung chữ (text box / shape) trong Word mà docx-preview vẽ thiếu:
// thư viện dùng bản VML dự phòng → mất màu nền, viền → chữ trắng thành vô hình.
// Ở đây đọc lại màu nền / viền / bo góc từ XML gốc rồi vẽ khung thành <div> bình thường.
import JSZip from 'jszip';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';

export async function readFrameStyles(data) {
  try {
    const zip = await JSZip.loadAsync(data);
    const xml = await zip.file('word/document.xml')?.async('string');
    if (!xml) return [];
    const theme = await readTheme(zip);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const out = [];
    const walk = (node) => {
      for (const el of node.children) {
        const ln = el.localName;
        if (ln === 'AlternateContent') {
          if (hasTextbox(el)) out.push(styleFromAlt(el, theme));
          continue; // không đi sâu, tránh đếm trùng Choice + Fallback
        }
        if (ln === 'pict' && hasTextbox(el)) { out.push(styleFromVml(el)); continue; }
        walk(el);
      }
    };
    walk(doc.documentElement);
    return out;
  } catch (e) {
    console.warn('readFrameStyles', e);
    return [];
  }
}

const hasTextbox = (el) => [...el.getElementsByTagName('*')].some((x) => x.localName === 'textbox' || x.localName === 'txbx');
const first = (el, name) => [...el.getElementsByTagName('*')].find((x) => x.localName === name);
const kids = (el, name) => [...(el?.children || [])].filter((x) => x.localName === name);

async function readTheme(zip) {
  const map = {};
  try {
    const f = Object.keys(zip.files).find((k) => /^word\/theme\/theme\d*\.xml$/.test(k));
    if (!f) return map;
    const t = new DOMParser().parseFromString(await zip.file(f).async('string'), 'application/xml');
    const cs = first(t.documentElement, 'clrScheme');
    for (const c of cs?.children || []) {
      const v = first(c, 'srgbClr')?.getAttribute('val') || first(c, 'sysClr')?.getAttribute('lastClr');
      if (v) map[c.localName] = v;
    }
    map.tx1 ||= map.dk1; map.bg1 ||= map.lt1; map.tx2 ||= map.dk2; map.bg2 ||= map.lt2;
  } catch {}
  return map;
}

// Màu DrawingML: srgbClr / schemeClr (+ lumMod/lumOff/tint/shade)
function colorOf(el, theme) {
  if (!el) return null;
  const c = kids(el, 'srgbClr')[0] || kids(el, 'schemeClr')[0] || kids(el, 'sysClr')[0] || kids(el, 'prstClr')[0];
  if (!c) return null;
  let hex = c.localName === 'srgbClr' ? c.getAttribute('val')
    : c.localName === 'schemeClr' ? theme[c.getAttribute('val')]
    : c.localName === 'sysClr' ? c.getAttribute('lastClr')
    : { black: '000000', white: 'FFFFFF', red: 'FF0000', blue: '0000FF' }[c.getAttribute('val')];
  if (!hex) return null;
  let [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  let alpha = 1;
  for (const m of c.children) {
    const v = +m.getAttribute('val') / 100000;
    if (m.localName === 'lumMod' || m.localName === 'lumOff') {
      let [h, s, l] = rgb2hsl(r, g, b);
      l = m.localName === 'lumMod' ? l * v : l + v;
      [r, g, b] = hsl2rgb(h, s, Math.min(1, Math.max(0, l)));
    } else if (m.localName === 'tint') { [r, g, b] = [r, g, b].map((x) => x + (1 - x) * (1 - v)); }
    else if (m.localName === 'shade') { [r, g, b] = [r, g, b].map((x) => x * v); }
    else if (m.localName === 'alpha') alpha = v;
  }
  const to = (x) => Math.round(x * 255);
  return alpha < 1 ? `rgba(${to(r)},${to(g)},${to(b)},${alpha.toFixed(2)})` : `rgb(${to(r)},${to(g)},${to(b)})`;
}

function styleFromAlt(alt, theme) {
  const choice = kids(alt, 'Choice')[0];
  const sp = choice && first(choice, 'spPr');
  if (!sp) return styleFromVml(kids(alt, 'Fallback')[0] || alt);
  const st = {};
  const fill = kids(sp, 'solidFill')[0];
  if (fill) st.fill = colorOf(fill, theme);
  else if (kids(sp, 'gradFill')[0]) st.fill = colorOf(first(kids(sp, 'gradFill')[0], 'gs'), theme);
  else if (!kids(sp, 'noFill')[0]) {
    // không ghi → lấy theo style của shape (wps:style/a:fillRef)
    const ref = first(choice, 'fillRef');
    if (ref && ref.getAttribute('idx') !== '0') st.fill = colorOf(ref, theme);
  }
  const ln = kids(sp, 'ln')[0];
  if (ln && !kids(ln, 'noFill')[0]) {
    st.line = colorOf(kids(ln, 'solidFill')[0], theme) || '#000';
    st.lineW = Math.max(0.5, (+ln.getAttribute('w') || 9525) / 12700); // EMU → pt
  } else if (!ln) {
    const ref = first(choice, 'lnRef');
    if (ref && ref.getAttribute('idx') !== '0') { st.line = colorOf(ref, theme); st.lineW = 0.75; }
  }
  const geom = first(sp, 'prstGeom')?.getAttribute('prst') || '';
  st.round = /roundRect|round\dRect|flowChartAlternateProcess/.test(geom) ? 10 : /ellipse/.test(geom) ? 999 : 0;
  const body = first(choice, 'bodyPr');
  if (body) {
    const emu = (k, d) => (body.hasAttribute(k) ? +body.getAttribute(k) : d) / 12700;
    st.pad = [emu('tIns', 45720), emu('rIns', 91440), emu('bIns', 45720), emu('lIns', 91440)];
    st.vAlign = { ctr: 'center', b: 'flex-end' }[body.getAttribute('anchor')] || 'flex-start';
  }
  const ext = first(choice, 'extent');
  if (ext) { st.w = +ext.getAttribute('cx') / 12700; st.h = +ext.getAttribute('cy') / 12700; }
  return st;
}

function styleFromVml(el) {
  const shape = [...el.getElementsByTagName('*')].find((x) => /^(shape|rect|roundrect|oval)$/.test(x.localName));
  if (!shape) return {};
  const st = {};
  const filled = shape.getAttribute('filled');
  const fc = shape.getAttribute('fillcolor');
  if (filled !== 'f' && filled !== 'false') st.fill = vmlColor(fc) || (fc ? null : '#ffffff');
  const stroked = shape.getAttribute('stroked');
  if (stroked !== 'f' && stroked !== 'false') {
    st.line = vmlColor(shape.getAttribute('strokecolor')) || '#000';
    st.lineW = parseFloat(shape.getAttribute('strokeweight')) || 0.75;
  }
  st.round = shape.localName === 'roundrect' ? 10 : shape.localName === 'oval' ? 999 : 0;
  return st;
}

function vmlColor(c) {
  if (!c) return null;
  const m = /#?([0-9a-f]{6})/i.exec(c);
  return m ? '#' + m[1] : null;
}

// Thay các <svg> (text box VML) do docx-preview tạo bằng <div> có màu nền/viền đúng
export function fixFrames(root, styles) {
  const svgs = [...root.querySelectorAll('svg')].filter((s) => s.querySelector('foreignObject') && !s.closest('header,footer'));
  svgs.forEach((svg, i) => {
    const st = styles[i] || {};
    const fo = svg.querySelector('foreignObject');
    const box = document.createElement('div');
    box.className = 'gd-frame';
    const css = svg.getAttribute('style') || '';
    const wm = /width:\s*([\d.]+)(pt|px)/.exec(css), hm = /height:\s*([\d.]+)(pt|px)/.exec(css);
    const w = st.w || (wm ? +wm[1] * (wm[2] === 'px' ? 0.75 : 1) : 0);
    const h = st.h || (hm ? +hm[1] * (hm[2] === 'px' ? 0.75 : 1) : 0);
    if (w) box.style.width = `min(100%, ${w}pt)`;
    if (h) box.style.minHeight = h + 'pt';
    if (st.fill) box.style.background = st.fill;
    if (st.line) box.style.border = `${st.lineW || 0.75}pt solid ${st.line}`;
    if (st.round) box.style.borderRadius = st.round === 999 ? '50%' : st.round + 'px';
    const pad = st.pad || [3.6, 7.2, 3.6, 7.2];
    box.style.padding = pad.map((v) => v + 'pt').join(' ');
    box.style.justifyContent = st.vAlign || 'flex-start';
    // chữ trắng mà khung không có nền → cho nền tối để còn đọc được
    if (!st.fill && [...fo.querySelectorAll('span')].some((s) => /rgb\(25[0-5], 25[0-5], 25[0-5]\)|#fff/i.test(s.style.color))) {
      box.style.background = '#1f4e79';
    }
    while (fo.firstChild) box.appendChild(fo.firstChild);
    svg.replaceWith(box);
  });
}
