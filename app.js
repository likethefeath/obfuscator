const LUA_KEYWORDS = new Set([
  "and","break","do","else","elseif","end","false","for","function",
  "goto","if","in","local","nil","not","or","repeat","return","then",
  "true","until","while"
]);

// Globals we must never rename (and never use as generated names).
const RESERVED = new Set([
  "self","_","_G","_VERSION","print","warn","error","assert","pcall","xpcall",
  "select","type","typeof","tostring","tonumber","pairs","ipairs","next",
  "rawget","rawset","rawequal","rawlen","unpack","setmetatable","getmetatable",
  "require","loadstring","load","dofile","getfenv","setfenv","getgenv","getrenv",
  "getrawmetatable","setreadonly","isreadonly","newproxy","collectgarbage",
  "tick","time","wait","spawn","delay","task","string","table","math","bit32",
  "coroutine","os","debug","utf8","io","package","shared","plugin","game",
  "workspace","script","Instance","Vector2","Vector3","Vector2int16",
  "Vector3int16","CFrame","Color3","UDim","UDim2","Enum","TweenInfo","Ray",
  "Region3","NumberRange","NumberSequence","NumberSequenceKeypoint",
  "ColorSequence","ColorSequenceKeypoint","BrickColor","Rect","Font",
  "PhysicalProperties","Axes","Faces","Random","DateTime","OverlapParams",
  "RaycastParams","RaycastResult","PathWaypoint","export","type","const"
]);

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randInt(0, i);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const STD_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".split("");

function makeShuffledAlphabet() {
  return shuffle(STD_B64).join("");
}

function encodeCustomB64(bytes, alpha) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += alpha[(n >> 18) & 63];
    out += alpha[(n >> 12) & 63];
    out += i + 1 < bytes.length ? alpha[(n >> 6) & 63] : "";
    out += i + 2 < bytes.length ? alpha[n & 63] : "";
  }
  return out;
}

function makeNameGen() {
  const used = new Set();
  const heads = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
  const body = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";
  return () => {
    let name;
    do {
      const len = randInt(7, 12);
      name = heads[randInt(0, heads.length - 1)];
      for (let i = 1; i < len; i++) name += body[randInt(0, body.length - 1)];
    } while (used.has(name) || LUA_KEYWORDS.has(name) || RESERVED.has(name) || name.startsWith("__"));
    used.add(name);
    return name;
  };
}

function fmtNum(n) {
  const mode = randInt(0, 2);
  const neg = n < 0;
  const abs = Math.abs(n);
  let s;
  if (mode === 0) s = "0x" + abs.toString(16).toUpperCase();
  else if (mode === 1 && abs < 4096) s = "0b" + abs.toString(2);
  else s = String(abs);
  return (neg ? "-" : "") + s;
}

function obfuscateNumber(val, bxorFn = "bit32.bxor", bandFn = "bit32.band") {
  if (!/^[0-9]+$/.test(val)) return val;
  const num = parseInt(val, 10);
  if (num > 65535 || isNaN(num)) return val;
  const mode = randInt(0, 3);
  if (mode === 0) {
    const mask = randInt(100, 16000);
    return `(${bxorFn}(${fmtNum(num ^ mask)},${fmtNum(mask)}))`;
  } else if (mode === 1) {
    const a = randInt(50, 9000), b = randInt(10, 900);
    return `((${fmtNum(num + a - b)})-(${fmtNum(a - b)}))`;
  } else if (mode === 2) {
    const c = randInt(2, 13), r = num % c, q = (num - r) / c;
    return `((${fmtNum(q)}*${fmtNum(c)})+${fmtNum(r)})`;
  } else {
    const m = randInt(100, 4096);
    return `(${bandFn}(${bxorFn}(${fmtNum(num ^ m)},${fmtNum(m)}),0xFFFF))`;
  }
}

// ---------------- Tokenizer (Luau-aware) ----------------

function skipQuotedStr(src, i) {
  const q = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== q) {
    if (src[j] === "\\") j += 2; else j++;
  }
  return Math.min(src.length, j + 1);
}

function skipComment(src, i) {
  let j = i + 2;
  const m = /^\[(=*)\[/.exec(src.slice(j));
  if (m) {
    const close = "]" + m[1] + "]";
    const e = src.indexOf(close, j + m[0].length);
    return e < 0 ? src.length : e + close.length;
  }
  const e = src.indexOf("\n", j);
  return e < 0 ? src.length : e;
}

function skipLongStr(src, i) {
  const m = /^\[(=*)\[/.exec(src.slice(i));
  if (!m) return -1;
  const close = "]" + m[1] + "]";
  const e = src.indexOf(close, i + m[0].length);
  return e < 0 ? src.length : e + close.length;
}

function parseInterpParts(src, start) {
  let i = start + 1;
  const n = src.length;
  const parts = [];
  let text = "";
  const flush = () => { if (text.length) { parts.push({ type: "text", raw: text }); text = ""; } };
  while (i < n) {
    const c = src[i];
    if (c === "\\") { text += src.slice(i, i + 2); i += 2; continue; }
    if (c === "`") { i++; flush(); break; }
    if (c === "{") {
      flush();
      let depth = 1, j = i + 1;
      while (j < n && depth > 0) {
        const ch = src[j];
        if (ch === '"' || ch === "'") { j = skipQuotedStr(src, j); continue; }
        if (ch === "`") { j = parseInterpParts(src, j).end; continue; }
        if (ch === "[") { const le = skipLongStr(src, j); if (le >= 0) { j = le; continue; } }
        if (ch === "-" && src[j + 1] === "-") { j = skipComment(src, j); continue; }
        if (ch === "{") depth++;
        else if (ch === "}") { depth--; if (depth === 0) break; }
        j++;
      }
      parts.push({ type: "expr", src: src.slice(i + 1, j) });
      i = (j < n) ? j + 1 : n;
      continue;
    }
    text += c; i++;
  }
  flush();
  return { parts, end: i };
}

const TWO_SYM = ["==","~=","<=",">=","..","//","->","+=","-=","*=","/=","%=","^=","::","<<",">>"];

function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = 0, nl = true;
  const push = (t) => { t.nlBefore = nl; nl = false; t.text = src.slice(t.start, t.end); tokens.push(t); };
  while (i < n) {
    const c = src[i];
    if (c === "\n" || c === "\r") { nl = true; i++; continue; }
    if (c === " " || c === "\t" || c === "\f" || c === "\v") { i++; continue; }

    // comment
    if (c === "-" && src[i + 1] === "-") {
      const end = skipComment(src, i);
      if (src.slice(i, end).includes("\n")) nl = true;
      i = end;
      continue;
    }

    // quoted string
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === "\\") j += 2; else j++;
      }
      const end = Math.min(n, j + 1);
      push({ type: "str", quote: c, raw: src.slice(i + 1, Math.min(j, n)), start: i, end });
      i = end;
      continue;
    }

    // long string
    if (c === "[") {
      const m = /^\[(=*)\[/.exec(src.slice(i));
      if (m) {
        const close = "]" + m[1] + "]";
        const e = src.indexOf(close, i + m[0].length);
        const contentStart = i + m[0].length;
        const end = e < 0 ? n : e + close.length;
        const raw = e < 0 ? src.slice(contentStart) : src.slice(contentStart, e);
        push({ type: "longstr", raw, start: i, end });
        i = end;
        continue;
      }
    }

    // interpolated string
    if (c === "`") {
      const { parts, end } = parseInterpParts(src, i);
      push({ type: "interp", parts, start: i, end });
      i = end;
      continue;
    }

    // number
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] || ""))) {
      let j = i;
      if (c === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
        j += 2;
        while (j < n && /[0-9a-fA-F_]/.test(src[j])) j++;
        if (src[j] === "p" || src[j] === "P") {
          let k = j + 1;
          if (src[k] === "+" || src[k] === "-") k++;
          if (/[0-9]/.test(src[k] || "")) { j = k; while (j < n && /[0-9_]/.test(src[j])) j++; }
        }
      } else if (c === "0" && (src[i + 1] === "b" || src[i + 1] === "B")) {
        j += 2;
        while (j < n && /[01_]/.test(src[j])) j++;
      } else {
        while (j < n) {
          const ch = src[j];
          if (/[0-9_]/.test(ch)) { j++; continue; }
          if (ch === ".") { if (src[j + 1] === ".") break; j++; continue; }
          if (ch === "e" || ch === "E") {
            let k = j + 1;
            if (src[k] === "+" || src[k] === "-") k++;
            if (/[0-9]/.test(src[k] || "")) { j = k; continue; }
            break;
          }
          break;
        }
      }
      push({ type: "num", val: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // identifier / keyword
    if (/[a-zA-Z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[a-zA-Z0-9_]/.test(src[j])) j++;
      const word = src.slice(i, j);
      push({ type: LUA_KEYWORDS.has(word) ? "kw" : "id", val: word, start: i, end: j });
      i = j;
      continue;
    }

    const three = src.slice(i, i + 3);
    if (three === "..." || three === "..=" || three === "//=") {
      push({ type: "sym", val: three, start: i, end: i + 3 });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_SYM.includes(two)) {
      push({ type: "sym", val: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    push({ type: "sym", val: c, start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

// ---------------- Byte-accurate Lua string decoding ----------------

function utf8Push(cp, out) {
  if (cp < 0x80) out.push(cp);
  else if (cp < 0x800) { out.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F)); }
  else if (cp < 0x10000) { out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F)); }
  else { out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F)); }
}

function decodeBytes(raw, isLong) {
  const out = [];
  if (isLong) {
    let s = raw.replace(/\r\n?/g, "\n");
    if (s.startsWith("\n")) s = s.slice(1);
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp < 0x80) out.push(cp); else utf8Push(cp, out);
    }
    return out;
  }
  const s = raw;
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch !== "\\") {
      const cp = s.codePointAt(i);
      if (cp < 0x80) out.push(cp); else utf8Push(cp, out);
      i += cp > 0xFFFF ? 2 : 1;
      continue;
    }
    const nx = s[i + 1];
    if (nx === undefined) break;
    if (nx === "n") { out.push(10); i += 2; continue; }
    if (nx === "r") { out.push(13); i += 2; continue; }
    if (nx === "t") { out.push(9); i += 2; continue; }
    if (nx === "a") { out.push(7); i += 2; continue; }
    if (nx === "b") { out.push(8); i += 2; continue; }
    if (nx === "f") { out.push(12); i += 2; continue; }
    if (nx === "v") { out.push(11); i += 2; continue; }
    if (nx === "\\" || nx === '"' || nx === "'" || nx === "`" || nx === "{" || nx === "}") {
      out.push(nx.charCodeAt(0)); i += 2; continue;
    }
    if (nx === "\n") { i += 2; continue; }
    if (nx === "\r") { i += (s[i + 2] === "\n" ? 3 : 2); continue; }
    if (nx === "z") {
      i += 2;
      while (i < s.length && /\s/.test(s[i])) i++;
      continue;
    }
    if (nx === "x") {
      const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(i + 2));
      if (m) { out.push(parseInt(m[0], 16)); i += 2 + m[0].length; continue; }
      out.push(120); i += 2; continue;
    }
    if (nx === "u") {
      const m = /^\{([0-9a-fA-F]+)\}/.exec(s.slice(i + 2));
      if (m) {
        const cp = parseInt(m[1], 16);
        if (cp <= 0x10FFFF) utf8Push(cp, out);
        i += 2 + m[0].length;
        continue;
      }
      out.push(117); i += 2; continue;
    }
    if (/[0-9]/.test(nx)) {
      let num = "";
      let j = i + 1;
      while (j < s.length && num.length < 3 && /[0-9]/.test(s[j])) num += s[j++];
      out.push(parseInt(num, 10) & 0xFF);
      i = j;
      continue;
    }
    const cp = s.codePointAt(i + 1);
    if (cp < 0x80) out.push(cp); else utf8Push(cp, out);
    i += 1 + (cp > 0xFFFF ? 2 : 1);
  }
  return out;
}

// ---------------- Type / scope analysis (for safe renaming) ----------------

const CONTINUE_TOKENS = new Set([
  ",", "=", "+", "-", "*", "/", "//", "%", "^", "..", "==", "~=", "<", ">",
  "<=", ">=", "and", "or", "not", "#", "(", "[", "{", "->", "|", "&", ":",
  "::", "?", ".", "+=", "-=", "*=", "/=", "//=", "%=", "^=", "..="
]);

const KEYWORD_BREAK = new Set([
  "return", "local", "if", "for", "while", "repeat", "until", "break",
  "function", "do", "then", "end", "else", "elseif", "goto"
]);

function analyze(tokens) {
  const skip = new Array(tokens.length).fill(false);
  const typeNames = new Set();
  const locals = new Set();
  const labels = new Set();
  const selfShadow = new Set();

  const typeEnd = (start) => {
    const ge = (typeof luauSkipTypeExpr === "function") ? luauSkipTypeExpr(tokens, start) : start;
    if (ge > start) return ge;
    let depth = 0;
    const CONT = new Set(["|", "&", "->", "?", ",", ":", "<", "(", "[", "{", "="]);
    for (let i = start; i < tokens.length; i++) {
      const t = tokens[i];
      const v = t.val;
      if (depth === 0) {
        if ([",", ")", "]", "}", "=", ";"].includes(v)) return i;
        if (t.type === "kw" && KEYWORD_BREAK.has(v)) return i;
        if (v === "::") return i;
        if (i > start && t.nlBefore && !CONT.has(tokens[i - 1].val) && !CONT.has(v)) return i;
      }
      if (["(", "[", "{", "<"].includes(v)) depth++;
      else if ([")", "]", "}", ">"].includes(v)) depth = Math.max(0, depth - 1);
    }
    return tokens.length;
  };

  const statementEnd = (start) => {
    let depth = 0;
    for (let i = start; i < tokens.length; i++) {
      const t = tokens[i];
      if (depth === 0 && i > start) {
        if (t.val === ";") return i;
        if (t.nlBefore && !CONTINUE_TOKENS.has(tokens[i - 1].val) && !CONTINUE_TOKENS.has(t.val)) return i;
      }
      if (["(", "[", "{"].includes(t.val)) depth++;
      else if ([")", "]", "}"].includes(t.val)) depth = Math.max(0, depth - 1);
    }
    return tokens.length;
  };

  const markType = (a, b) => {
    for (let k = a; k < b && k < tokens.length; k++) {
      skip[k] = true;
      if (tokens[k].type === "id") typeNames.add(tokens[k].val);
    }
  };

  const isStmtStart = (i) => i === 0 || tokens[i].nlBefore ||
    [";", "end", "then", "do", "else", "::"].includes(tokens[i - 1].val);

  const parseNameList = (j) => {
    const names = [];
    while (j < tokens.length) {
      const t = tokens[j];
      if (t.val === "...") {
        j++;
        if (tokens[j] && tokens[j].val === ":") {
          const e = typeEnd(j + 1);
          markType(j + 1, e);
          j = e;
        }
        if (tokens[j] && tokens[j].val === ",") { j++; continue; }
        break;
      }
      if (t.type !== "id") break;
      if (t.val !== "_" && t.val !== "self") names.push(t.val);
      j++;
      if (tokens[j] && tokens[j].val === ":") {
        const e = typeEnd(j + 1);
        markType(j + 1, e);
        j = e;
      }
      if (tokens[j] && tokens[j].val === ",") { j++; continue; }
      break;
    }
    return { names, next: j };
  };

  for (let i = 0; i < tokens.length; i++) {
    if (skip[i]) continue;
    const t = tokens[i];

    if (t.type === "interp") {
      for (const part of t.parts) {
        if (part.type === "expr") {
          part.tokens = tokenize(part.src);
          const sub = analyze(part.tokens);
          part.analysis = sub;
          for (const n of sub.locals) locals.add(n);
          for (const n of sub.labels) labels.add(n);
          for (const n of sub.typeNames) typeNames.add(n);
          for (const n of sub.selfShadow) selfShadow.add(n);
        }
      }
      continue;
    }

    if (t.val === "::" && isStmtStart(i) && tokens[i + 1]?.type === "id" && tokens[i + 2]?.val === "::") {
      labels.add(tokens[i + 1].val);
      i += 2;
      continue;
    }
    if (t.type === "kw" && t.val === "goto" && tokens[i + 1]?.type === "id") {
      labels.add(tokens[i + 1].val);
      i += 1;
      continue;
    }
    if (t.val === "::") {
      const e = typeEnd(i + 1);
      markType(i + 1, e);
      i = e - 1;
      continue;
    }

    if (t.type === "id" && t.val === "type" && isStmtStart(i)) {
      const n1 = tokens[i + 1];
      if (n1 && n1.type === "id") {
        let j = i + 2;
        if (tokens[j] && tokens[j].val === "<") j = luauSkipAngles(tokens, j);
        if (tokens[j] && tokens[j].val === "=") {
          const ge = (typeof luauSkipTypeExpr === "function") ? luauSkipTypeExpr(tokens, j + 1) : j + 1;
          const e = ge > j + 1 ? ge : statementEnd(i);
          markType(i + 1, e);
          i = e - 1;
          continue;
        }
      }
    }

    if (t.type === "kw" && t.val === "local") {
      if (tokens[i + 1]?.val === "function") {
        if (tokens[i + 2]?.type === "id" && tokens[i + 2].val !== "_" && tokens[i + 2].val !== "self") {
          locals.add(tokens[i + 2].val);
        }
        continue;
      }
      const { names, next } = parseNameList(i + 1);
      for (const n of names) locals.add(n);
      if (tokens[next]?.val === "=") {
        const e = statementEnd(next + 1);
        for (const n of names) {
          for (let k = next + 1; k < e; k++) {
            if (tokens[k].type === "id" && tokens[k].val === n) { selfShadow.add(n); break; }
          }
        }
      }
      i = next - 1;
      continue;
    }

    if (t.type === "kw" && t.val === "for") {
      const { names, next } = parseNameList(i + 1);
      for (const n of names) locals.add(n);
      i = next - 1;
      continue;
    }

    if (t.type === "kw" && t.val === "function") {
      let j = i + 1;
      if (tokens[j]?.type === "id") {
        j++;
        while (tokens[j] && (tokens[j].val === "." || tokens[j].val === ":") && tokens[j + 1]?.type === "id") j += 2;
      }
      if (tokens[j]?.val === "<") {
        let d = 0, k = j;
        for (; k < tokens.length; k++) {
          if (tokens[k].val === "<") d++;
          else if (tokens[k].val === ">") { d--; if (d === 0) { k++; break; } }
          else if (tokens[k].val === ">>") { d -= 2; if (d <= 0) { k++; break; } }
        }
        markType(j, k);
        j = k;
      }
      if (tokens[j]?.val === "(") {
        const { names, next } = parseNameList(j + 1);
        for (const n of names) locals.add(n);
        let close = next;
        while (close < tokens.length && tokens[close].val !== ")") close++;
        j = close + 1;
        if (tokens[j]?.val === ":") {
          const e = typeEnd(j + 1);
          markType(j + 1, e);
          j = e;
        }
        i = j - 1;
      }
      continue;
    }
  }

  return { skip, typeNames, locals, labels, selfShadow };
}

function findGlobalUsedLocals(ast, localNames) {
  const unsafe = new Set();
  const scopes = [new Set()];
  const isBound = (name) => {
    for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].has(name)) return true;
    return false;
  };
  const useName = (name) => {
    if (localNames.has(name) && !isBound(name)) unsafe.add(name);
  };
  const push = (names) => { scopes.push(new Set(names || [])); };
  const pop = () => { if (scopes.length > 1) scopes.pop(); };

  function walkExpr(e) {
    if (!e) return;
    switch (e.t) {
      case "name": useName(e.n); break;
      case "paren": case "cast": case "un": walkExpr(e.e); break;
      case "bin": walkExpr(e.l); walkExpr(e.r); break;
      case "field": walkExpr(e.obj); break;
      case "index": walkExpr(e.obj); walkExpr(e.key); break;
      case "interp":
        for (const p of e.parts) if (p.type === "expr") walkExpr(p.e);
        break;
      case "table":
        for (const f of e.fields) { if (f.k) walkExpr(f.k); walkExpr(f.v); }
        break;
      case "ifexpr":
        for (const br of e.branches) { walkExpr(br.cond); walkExpr(br.e); }
        walkExpr(e.elseE);
        break;
      case "func": walkFunc(e); break;
      case "call":
        walkExpr(e.fn);
        for (const a of e.args) walkExpr(a);
        break;
      case "method":
        walkExpr(e.obj);
        for (const a of e.args) walkExpr(a);
        break;
    }
  }
  function walkFunc(fn) {
    push(fn.params || []);
    for (const st of fn.body) walkStmt(st);
    pop();
  }
  function walkBlock(body) {
    push();
    for (const st of body) walkStmt(st);
    pop();
  }
  function walkStmt(st) {
    if (!st) return;
    switch (st.t) {
      case "local":
        for (const e of st.exprs) walkExpr(e);
        for (const n of st.names) scopes[scopes.length - 1].add(n);
        break;
      case "localfunc":
        scopes[scopes.length - 1].add(st.name);
        walkFunc(st.fn);
        break;
      case "funcstmt":
        walkExpr(st.target);
        walkFunc(st.fn);
        break;
      case "assign":
        for (const t of st.targets) walkExpr(t);
        for (const e of st.exprs) walkExpr(e);
        break;
      case "callstmt": walkExpr(st.e); break;
      case "do": walkBlock(st.body); break;
      case "if":
        for (const br of st.branches) { walkExpr(br.cond); walkBlock(br.body); }
        if (st.orelse) walkBlock(st.orelse);
        break;
      case "while": walkExpr(st.cond); walkBlock(st.body); break;
      case "repeat":
        push();
        for (const s of st.body) walkStmt(s);
        walkExpr(st.cond);
        pop();
        break;
      case "fornum":
        walkExpr(st.start); walkExpr(st.limit);
        if (st.step) walkExpr(st.step);
        push([st.name]);
        for (const s of st.body) walkStmt(s);
        pop();
        break;
      case "forin":
        for (const e of st.exprs) walkExpr(e);
        push(st.names);
        for (const s of st.body) walkStmt(s);
        pop();
        break;
      case "return":
        for (const e of st.exprs) walkExpr(e);
        break;
      case "break": case "continue": case "noop": break;
    }
  }
  for (const st of ast.body) walkStmt(st);
  return unsafe;
}

function buildRenameMap(analysis, opts, nextName) {
  const map = new Map();
  if (!opts.rename) return map;
  const excluded = new Set([...RESERVED, ...analysis.typeNames, ...analysis.labels, ...analysis.selfShadow]);
  for (const name of analysis.locals) {
    if (excluded.has(name)) continue;
    if (LUA_KEYWORDS.has(name)) continue;
    if (!map.has(name)) map.set(name, nextName());
  }
  return map;
}

// ---------------- Transform ----------------

function needSpace(prev, curr) {
  if (!prev) return false;
  const isWord = (s) => /[a-zA-Z0-9_]/.test(s);
  if (isWord(prev[prev.length - 1]) && isWord(curr[0])) return true;
  const pl = prev[prev.length - 1], cf = curr[0];
  if (pl === "-" && cf === "-") return true;
  if (pl === "." && cf === ".") return true;
  if (/[0-9]/.test(pl) && cf === ".") return true;
  if (pl === "<" && (cf === "<" || cf === "=")) return true;
  if (pl === ">" && (cf === ">" || cf === "=")) return true;
  if (pl === "=" && cf === "=") return true;
  if (pl === "[" && (cf === "[" || cf === "=")) return true;
  if (pl === "/" && (cf === "/" || cf === "=")) return true;
  if (pl === "~" && cf === "=") return true;
  return false;
}

function transformTokens(tokens, analysis, ctx) {
  const skip = analysis.skip;
  const parts = [];
  // Block stack so we know when a token is directly inside a table field list.
  // Frames: "{" (table), "ifexpr" (transparent), "ifstmt"/"kw" (statement blocks).
  const blocks = [];
  const EXPR_BEFORE_IF = new Set(["=","(","[","{",",","return","..","+","-","*","/","//","%","^","==","~=","<","<=",">",">=","and","or","not"]);
  const nearestIfKind = () => {
    for (let j = blocks.length - 1; j >= 0; j--) {
      if (blocks[j] === "ifexpr") return "ifexpr";
      if (blocks[j] === "ifstmt" || blocks[j] === "kw") return "stmt";
    }
    return "stmt";
  };
  const directTableField = () => {
    for (let j = blocks.length - 1; j >= 0; j--) {
      if (blocks[j] === "ifexpr") continue;
      return blocks[j] === "{";
    }
    return false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (skip[i]) { parts.push(t.text); continue; }
    if (t.val === "{") blocks.push("{");
    else if (t.val === "}") {
      while (blocks.length && blocks[blocks.length - 1] === "ifexpr") blocks.pop();
      if (blocks.length && blocks[blocks.length - 1] === "{") blocks.pop();
    } else if (t.type === "kw" && (t.val === "function" || t.val === "do" || t.val === "while" || t.val === "for" || t.val === "repeat")) {
      blocks.push("kw");
    } else if (t.type === "kw" && t.val === "if") {
      const prev = tokens[i - 1];
      let kind = "ifstmt";
      if (prev && (EXPR_BEFORE_IF.has(prev.val) || (prev.val === "else" && nearestIfKind() === "ifexpr"))) kind = "ifexpr";
      blocks.push(kind);
    } else if (t.type === "kw" && (t.val === "end" || t.val === "until")) {
      while (blocks.length && blocks[blocks.length - 1] === "ifexpr") blocks.pop();
      if (blocks.length && (blocks[blocks.length - 1] === "kw" || blocks[blocks.length - 1] === "ifstmt")) blocks.pop();
    }

    if (t.type === "str" || t.type === "longstr") {
      if (!ctx.opts.enc) { parts.push(t.text); continue; }
      const bytes = decodeBytes(t.raw, t.type === "longstr");
      const id = ctx.addString(bytes);
      const idExpr = ctx.opts.num ? obfuscateNumber(String(id), ctx.api.bxor, ctx.api.band) : fmtNum(id);
      parts.push(`(${ctx.decName}(${idExpr}))`);
      continue;
    }

    if (t.type === "interp") {
      let s = "`";
      for (const part of t.parts) {
        if (part.type === "text") {
          if (ctx.opts.enc) {
            const bytes = decodeBytes(part.raw, false);
            const id = ctx.addString(bytes);
            const idExpr = ctx.opts.num ? obfuscateNumber(String(id), ctx.api.bxor, ctx.api.band) : fmtNum(id);
            s += `{${ctx.decName}(${idExpr})}`;
          } else {
            s += part.raw;
          }
        } else {
          const subTok = part.tokens || tokenize(part.src);
          const subAna = part.analysis || analyze(subTok);
          s += "{" + transformTokens(subTok, subAna, ctx) + "}";
        }
      }
      parts.push(s + "`");
      continue;
    }

    if (t.type === "num") {
      parts.push(ctx.opts.num ? obfuscateNumber(t.val, ctx.api.bxor, ctx.api.band) : t.val);
      continue;
    }

    if (t.type === "id") {
      const name = t.val;
      const renamed = ctx.renameMap.get(name);
      if (!renamed) { parts.push(name); continue; }
      const prev = tokens[i - 1], next = tokens[i + 1];
      if (prev && (prev.val === "." || prev.val === ":")) { parts.push(name); continue; }
      if (directTableField() && prev && (prev.val === "{" || prev.val === "," || prev.val === ";") && next && next.val === "=") { parts.push(name); continue; }
      parts.push(renamed);
      continue;
    }

    parts.push(t.text);
  }
  let body = "";
  for (let i = 0; i < parts.length; i++) {
    if (i > 0 && needSpace(parts[i - 1], parts[i])) body += " ";
    body += parts[i];
  }
  return body;
}

function makeB64DecoderLua(fnName, alphaVar, api, nextName) {
  const s = nextName(), rev = nextName(), out = nextName(), i = nextName();
  const c1 = nextName(), c2 = nextName(), c3 = nextName(), c4 = nextName(), len = nextName();
  return (
    `local function ${fnName}(${s})` +
      `local ${rev}={};` +
      `for ${i}=1,#${alphaVar} do ${rev}[${api.sbyte}(${alphaVar},${i})]=${i}-1 end;` +
      `local ${out}={};` +
      `local ${len}=#${s};` +
      `local ${i}=1;` +
      `while ${i}<=${len} do ` +
        `local ${c1}=${rev}[${api.sbyte}(${s},${i})]or 0;` +
        `local ${c2}=${rev}[${api.sbyte}(${s},${i}+1)]or 0;` +
        `local ${c3}=${rev}[${api.sbyte}(${s},${i}+2)];` +
        `local ${c4}=${rev}[${api.sbyte}(${s},${i}+3)];` +
        `${out}[#${out}+1]=${api.schar}(${api.bor}(${api.lsh}(${c1},2),${api.rsh}(${c2},4)));` +
        `if ${c3} then ` +
          `${out}[#${out}+1]=${api.schar}(${api.bor}(${api.lsh}(${api.band}(${c2},0xF),4),${api.rsh}(${c3},2)));` +
          `if ${c4} then ` +
            `${out}[#${out}+1]=${api.schar}(${api.bor}(${api.lsh}(${api.band}(${c3},0x3),6),${c4}))` +
          `end ` +
        `end;` +
        `${i}=${i}+4 ` +
      `end;` +
      `return ${api.tcat}(${out})` +
    `end;`
  );
}

function makeApiAliases(nextName) {
  const api = {
    sbyte: nextName(), schar: nextName(), tcat: nextName(),
    bxor: nextName(), bor: nextName(), band: nextName(),
    lsh: nextName(), rsh: nextName()
  };
  const decl =
    `local ${api.sbyte}=string.byte;` +
    `local ${api.schar}=string.char;` +
    `local ${api.tcat}=table.concat;` +
    `local ${api.bxor}=bit32.bxor;` +
    `local ${api.bor}=bit32.bor;` +
    `local ${api.band}=bit32.band;` +
    `local ${api.lsh}=bit32.lshift;` +
    `local ${api.rsh}=bit32.rshift;`;
  return { api, decl };
}

// === LAYER 1 & 2: SOURCE-LEVEL OBFUSCATION ===
function obfuscateSource(src, opts, nextName) {
  const tokens = tokenize(src);
  const analysis = analyze(tokens);
  if (opts.rename) {
    try {
      const ast = luauParse(src);
      const globalUsed = findGlobalUsedLocals(ast, analysis.locals);
      for (const n of globalUsed) analysis.selfShadow.add(n);
    } catch (e) { /* parser cannot analyse: keep the existing conservative selfShadow set */ }
  }
  const renameMap = buildRenameMap(analysis, opts, nextName);

  const { api, decl: apiDecl } = makeApiAliases(nextName);
  const alpha = makeShuffledAlphabet();
  const keyBytes = Array.from({ length: randInt(16, 24) }, () => randInt(1, 254));
  const salt = randInt(17, 113);
  const step = randInt(3, 19);
  const rawPool = [];
  const strIdMap = new Map();

  const alphaVar = nextName(), b64Fn = nextName();
  const poolVar = nextName(), mapVar = nextName(), decVar = nextName();
  const keyVar = nextName(), cacheVar = nextName();

  function addString(bytes) {
    const key = bytes.join(",");
    if (strIdMap.has(key)) return strIdMap.get(key);
    const enc = bytes.map((b, idx) => ((b ^ keyBytes[idx % keyBytes.length]) + (idx * step + salt)) & 255);
    const logicalId = rawPool.length + 1;
    rawPool.push({ logicalId, lit: `"${encodeCustomB64(enc, alpha)}"` });
    strIdMap.set(key, logicalId);
    return logicalId;
  }

  const ctx = { renameMap, addString, opts, api, decName: decVar };
  const body = transformTokens(tokens, analysis, ctx);

  let header = apiDecl;
  if (opts.enc && rawPool.length > 0) {
    const shuffled = shuffle(rawPool);
    const remap = new Array(rawPool.length);
    shuffled.forEach((item, idx) => { remap[item.logicalId - 1] = idx + 1; });

    const keyExpr = keyBytes.map((k) => {
      const m = randInt(1, 250);
      return `${api.bxor}(${fmtNum(k ^ m)},${fmtNum(m)})`;
    }).join(",");

    const p1 = nextName(), p2 = nextName(), p3 = nextName(), p4 = nextName(), p5 = nextName(), p6 = nextName();
    header +=
      `local ${alphaVar}="${alpha}";` +
      makeB64DecoderLua(b64Fn, alphaVar, api, nextName) +
      `local ${keyVar}={${keyExpr}};` +
      `local ${poolVar}={${shuffled.map((x) => x.lit).join(",")}};` +
      `local ${mapVar}={${remap.map(fmtNum).join(",")}};` +
      `local ${cacheVar}={};` +
      `local function ${decVar}(${p1})` +
        `local ${p2}=${mapVar}[${p1}];` +
        `if ${cacheVar}[${p2}]then return ${cacheVar}[${p2}]end;` +
        `local ${p3}=${b64Fn}(${poolVar}[${p2}]);` +
        `local ${p4}={};` +
        `for ${p5}=1,#${p3} do ` +
          `local ${p6}=(${api.sbyte}(${p3},${p5})-((${p5}-1)*${fmtNum(step)}+${fmtNum(salt)}))%256;` +
          `${p4}[${p5}]=${api.schar}(${api.bxor}(${p6},${keyVar}[((${p5}-1)%#${keyVar})+1]))` +
        `end;` +
        `${cacheVar}[${p2}]=${api.tcat}(${p4});` +
        `return ${cacheVar}[${p2}]` +
      `end;`;
  }

  const d1 = nextName(), d2 = nextName(), d3 = nextName();
  const junk = `local ${d1}=${fmtNum(randInt(10, 99))};local ${d2}=${fmtNum(randInt(10, 99))};if ${d1}>${fmtNum(randInt(200, 900))} then local ${d3}=${d1}*${d2} end;`;
  return `return(function(...)${junk}${header}${body} end)(...)`;
}


// ===== Real Luau -> custom bytecode VM (parser + compiler + emitter) =====
// Uses tokenize(), decodeBytes() from the obfuscator script.

const VM_OPS = [
  "LOADK","NIL","TRUE","FALSE","GETLOCAL","SETLOCAL","DECL","GETUP","SETUP",
  "GETGLOBAL","SETGLOBAL","NEWTABLE","SETTABLE","GETTABLE","SETFIELD","GETFIELD",
  "SELF","POP","DUP","CALL","CALLV","RETURN","RETURNTOP","JMP","JMPF","ANDJ","ORJ",
  "NOT","NEG","LEN","BNOT","ADD","SUB","MUL","DIV","IDIV","MOD","POW","CONCAT",
  "EQ","NE","LT","LE","GT","GE","BAND","BOR","BXOR","SHL","SHR","CLOSURE",
  "VARARG","VARARGTOP","SETLIST","MARK","TOSTRING","TFORPREP","JUNK"
];
const VM_BINOPS = {
  "+":"ADD","-":"SUB","*":"MUL","/":"DIV","//":"IDIV","%":"MOD","^":"POW",
  "..":"CONCAT","==":"EQ","~=":"NE","<":"LT","<=":"LE",">":"GT",">=":"GE",
  "&":"BAND","|":"BOR","~":"BXOR","<<":"SHL",">>":"SHR"
};
const VM_PREC = {
  "or":1,"and":2,"<":3,">":3,"<=":3,">=":3,"~=":3,"==":3,
  "|":4,"~":5,"&":6,"<<":7,">>":7,"..":8,"+":9,"-":9,"*":10,"/":10,"//":10,"%":10,
  "^":12
};
const VM_RIGHT = { "..":true, "^":true };

// Grammar-ish Luau type scanner: returns index right after the type expression.
function luauSkipBalanced(tokens, i, open, close) {
  let depth = 0;
  for (let j = i; j < tokens.length; j++) {
    const v = tokens[j].val;
    if (v === open) depth++;
    else if (v === close) { depth--; if (depth === 0) return j + 1; }
  }
  return tokens.length;
}
function luauSkipAngles(tokens, i) {
  let depth = 0;
  for (let j = i; j < tokens.length; j++) {
    const v = tokens[j].val;
    if (v === "<") depth++;
    else if (v === ">") { depth--; if (depth === 0) return j + 1; }
    else if (v === ">>") { depth -= 2; if (depth <= 0) return j + 1; }
  }
  return tokens.length;
}
function luauSkipTypeSimple(tokens, i) {
  let j = i;
  while (tokens[j] && tokens[j].val === "<") j = luauSkipAngles(tokens, j);
  let t = tokens[j];
  if (!t) return j;
  if (t.val === "...") { j++; t = tokens[j]; if (!t) return j; }
  const v = t.val;
  if (v === "(") {
    j = luauSkipBalanced(tokens, j, "(", ")");
    if (tokens[j] && tokens[j].val === "->") j = luauSkipTypeExpr(tokens, j + 1);
  } else if (v === "{") {
    j = luauSkipBalanced(tokens, j, "{", "}");
  } else if (v === "typeof" && tokens[j + 1] && tokens[j + 1].val === "(") {
    j = luauSkipBalanced(tokens, j + 1, "(", ")");
  } else if (t.type === "str" || t.type === "longstr" || t.type === "interp") {
    j++;
  } else if (t.type === "id" || t.type === "kw") {
    if (v === "function") {
      j++;
      if (tokens[j] && tokens[j].val === "<") j = luauSkipAngles(tokens, j);
      if (tokens[j] && tokens[j].val === "(") j = luauSkipBalanced(tokens, j, "(", ")");
      if (tokens[j] && tokens[j].val === "->") j = luauSkipTypeExpr(tokens, j + 1);
    } else {
      j++;
      while (tokens[j] && tokens[j].val === "." && tokens[j + 1] && tokens[j + 1].type === "id") j += 2;
      if (tokens[j] && tokens[j].val === "<") j = luauSkipAngles(tokens, j);
    }
  } else {
    return j;
  }
  while (tokens[j] && tokens[j].val === "?") j++;
  if (tokens[j] && tokens[j].val === "...") j++;
  return j;
}
function luauSkipTypeExpr(tokens, i) {
  let j = luauSkipTypeSimple(tokens, i);
  if (j === i) return j;
  while (tokens[j] && (tokens[j].val === "|" || tokens[j].val === "&")) {
    const k = luauSkipTypeSimple(tokens, j + 1);
    if (k === j + 1) break;
    j = k;
  }
  return j;
}

function luauParse(src) {
  const tokens = tokenize(src);
  let p = 0;
  const tk = (k = 0) => tokens[p + k];
  const at = (v) => { const t = tk(); return !!t && t.val === v; };
  const isKw = (v) => { const t = tk(); return !!t && t.type === "kw" && t.val === v; };
  const next = () => tokens[p++];
  const blk = [];
  const err = (msg) => { const t = tk(); const ctx = tokens.slice(Math.max(0, p - 8), p).map((x) => x.text).join(" "); const bs = blk.slice(-6).map(b => `[${b.term}@${b.at}:${b.tok}]`).join(" "); throw new Error(`LUAU_PARSE ${msg} near ${t ? JSON.stringify(t.text) : "EOF"} @${p} prev: ${ctx} blocks: ${bs}`); };
  const expect = (v) => { if (!at(v)) err(`expected '${v}'`); return next(); };
  const expectId = () => { const t = tk(); if (!t || t.type !== "id") err("expected identifier"); p++; return t.val; };

  const TYPE_BREAK_KW = new Set(["return","local","if","for","while","repeat","until","break","function","do","then","end","else","elseif","goto","continue"]);
  const TYPE_CONT = new Set(["|","&","->","?",",",":","<","(","[","{","="]);

  function scanTypeEnd(start) {
    let depth = 0;
    for (let i = start; i < tokens.length; i++) {
      const t = tokens[i], v = t.val;
      if (depth === 0) {
        if ([",", ")", "]", "}", "=", ";"].includes(v)) return i;
        if (t.type === "kw" && TYPE_BREAK_KW.has(v)) return i;
        if (v === "::") return i;
        if (i > start && t.nlBefore && !TYPE_CONT.has(tokens[i - 1].val)) return i;
      }
      if (["(", "[", "{", "<"].includes(v)) depth++;
      else if ([")", "]", "}", ">"].includes(v)) depth = Math.max(0, depth - 1);
    }
    return tokens.length;
  }
  function skipType() {
    const e = luauSkipTypeExpr(tokens, p);
    if (e > p) { p = e; return; }
    p = scanTypeEnd(p);
  }

  function scanStatementEnd(start) {
    let depth = 0;
    const CONT = new Set([",", "=", "+", "-", "*", "/", "//", "%", "^", "..", "==", "~=", "<", ">", "<=", ">=", "and", "or", "not", "#", "(", "[", "{", "->", "|", "&", ":", "::", "?", "."]);
    for (let i = start; i < tokens.length; i++) {
      const t = tokens[i];
      if (depth === 0 && i > start) {
        if (t.val === ";") return i;
        if (t.nlBefore && !CONT.has(tokens[i - 1].val) && !CONT.has(t.val)) return i;
      }
      if (["(", "[", "{"].includes(t.val)) depth++;
      else if ([")", "]", "}"].includes(t.val)) depth = Math.max(0, depth - 1);
    }
    return tokens.length;
  }

  function parseNumberLiteral(text) {
    const s = text.replace(/_/g, "");
    if (/^0[xX]/.test(s)) {
      const m = /^0[xX]([0-9a-fA-F]+)(?:\.([0-9a-fA-F]*))?(?:[pP]([+-]?\d+))?$/.exec(s);
      if (!m) return Number(s);
      let v = parseInt(m[1], 16);
      if (m[2]) for (let i = 0; i < m[2].length; i++) v += parseInt(m[2][i], 16) * Math.pow(16, -(i + 1));
      if (m[3]) v *= Math.pow(2, parseInt(m[3], 10));
      return v;
    }
    if (/^0[bB]/.test(s)) return parseInt(s.slice(2), 2);
    return Number(s);
  }

  function parseBlock(terminators) {
    const out = [];
    blk.push({ term: terminators.join("/"), at: p, tok: tokens[p - 1] ? tokens[p - 1].text : "" });
    while (p < tokens.length) {
      const t = tk();
      if (t.type === "kw" && terminators.includes(t.val)) break;
      const st = parseStmt();
      if (st) out.push(st);
      if (st && (st.t === "return")) {
        while (at(";")) p++;
        break;
      }
    }
    blk.pop();
    return out;
  }

  function parseStmt() {
    const t = tk();
    if (!t) return null;
    if (t.val === ";") { p++; return { t: "noop" }; }
    if (t.type === "kw") {
      switch (t.val) {
        case "local": {
          p++;
          if (isKw("function")) {
            p++;
            const name = expectId();
            const fn = parseFuncBody();
            return { t: "localfunc", name, fn };
          }
          const names = [];
          while (true) {
            const name = expectId();
            if (at("<")) { p++; while (p < tokens.length && !at(">")) p++; expect(">"); }
            if (at(":")) { p++; skipType(); }
            names.push(name);
            if (at(",")) { p++; continue; }
            break;
          }
          const exprs = at("=") ? (p++, parseExprList()) : [];
          return { t: "local", names, exprs };
        }
        case "function": {
          p++;
          let target = { t: "name", n: expectId() };
          while (at(".")) { p++; target = { t: "field", obj: target, name: expectId() }; }
          let imethod = false;
          if (at(":")) { p++; target = { t: "field", obj: target, name: expectId() }; imethod = true; }
          const fn = parseFuncBody(imethod);
          return { t: "funcstmt", target, fn };
        }
        case "if": {
          p++;
          const branches = [];
          let cond = parseExpr();
          expect("then");
          let body = parseBlock(["elseif", "else", "end"]);
          branches.push({ cond, body });
          while (isKw("elseif")) {
            p++;
            cond = parseExpr();
            expect("then");
            body = parseBlock(["elseif", "else", "end"]);
            branches.push({ cond, body });
          }
          let orelse = null;
          if (isKw("else")) { p++; orelse = parseBlock(["end"]); }
          expect("end");
          return { t: "if", branches, orelse };
        }
        case "while": {
          p++;
          const cond = parseExpr();
          expect("do");
          const body = parseBlock(["end"]);
          expect("end");
          return { t: "while", cond, body };
        }
        case "repeat": {
          p++;
          const body = parseBlock(["until"]);
          expect("until");
          const cond = parseExpr();
          return { t: "repeat", body, cond };
        }
        case "do": {
          p++;
          const body = parseBlock(["end"]);
          expect("end");
          return { t: "do", body };
        }
        case "for": {
          p++;
          const first = expectId();
          if (at(":")) { p++; skipType(); }
          if (at("=")) {
            p++;
            const start = parseExpr();
            expect(",");
            const limit = parseExpr();
            let step = null;
            if (at(",")) { p++; step = parseExpr(); }
            expect("do");
            const body = parseBlock(["end"]);
            expect("end");
            return { t: "fornum", name: first, start, limit, step, body };
          }
          const names = [first];
          while (at(",")) {
            p++;
            names.push(expectId());
            if (at(":")) { p++; skipType(); }
          }
          expect("in");
          const exprs = parseExprList();
          expect("do");
          const body = parseBlock(["end"]);
          expect("end");
          return { t: "forin", names, exprs, body };
        }
        case "return": {
          p++;
          if (p >= tokens.length || at(";") || (tk().type === "kw" && ["end","else","elseif","until"].includes(tk().val))) {
            return { t: "return", exprs: [] };
          }
          const exprs = parseExprList();
          return { t: "return", exprs };
        }
        case "break": p++; return { t: "break" };
        case "goto": {
          p++; expectId();
          return { t: "noop" };
        }
      }
    }
    if (t.type === "id" && t.val === "continue") {
      const nt = tokens[p + 1];
      const asExpr = nt && ["=", ",", ".", "[", "(", ":", "+=", "-=", "*=", "/=", "//=", "%=", "^=", "..="].includes(nt.val);
      if (!asExpr) { p++; return { t: "continue" }; }
    }
    if (t.val === "::") {
      p++;
      expectId();
      expect("::");
      return { t: "noop" };
    }
    if (t.type === "id" && t.val === "type" && !(tokens[p + 1] && (tokens[p + 1].val === "(" || tokens[p + 1].val === "."))) {
      const n1 = tokens[p + 1];
      if (n1 && n1.type === "id") {
        let j = p + 2;
        if (tokens[j] && tokens[j].val === "<") j = luauSkipAngles(tokens, j);
        if (tokens[j] && tokens[j].val === "=") {
          const e = luauSkipTypeExpr(tokens, j + 1);
          p = e > j + 1 ? e : scanStatementEnd(p);
          return { t: "noop" };
        }
      }
    }
    if (t.type === "id" && t.val === "export" && tokens[p + 1] && tokens[p + 1].val === "type") {
      p++;
      return parseStmt();
    }

    // expression statement / assignment
    let first = parsePrefixExp();
    const nxt = tk();
    if (at("=") || at(",") || (nxt && ["+=","-=","*=","/=","//=","%=","^=","..="].includes(nxt.val))) {
      const targets = [first];
      while (at(",")) { p++; targets.push(parsePrefixExp()); }
      let op = null;
      const ct = tk();
      if (ct && ["+=","-=","*=","/=","//=","%=","^=","..="].includes(ct.val)) {
        op = next().val.slice(0, -1);
      } else {
        expect("=");
      }
      const exprs = parseExprList();
      return { t: "assign", targets, exprs, op };
    }
    return { t: "callstmt", e: first };
  }

  function parseFuncBody(imethod) {
    if (at("<")) {
      let d = 0;
      p++;
      d = 1;
      while (p < tokens.length && d > 0) {
        if (at("<")) d++;
        else if (at(">")) d--;
        else if (at(">>")) d -= 2;
        p++;
      }
    }
    expect("(");
    const params = [];
    if (imethod) params.push("self");
    let isVararg = false;
    while (!at(")")) {
      if (at("...")) {
        p++;
        isVararg = true;
        if (at(":")) { p++; skipType(); }
      } else {
        params.push(expectId());
        if (at(":")) { p++; skipType(); }
      }
      if (at(",")) { p++; continue; }
      break;
    }
    expect(")");
    if (at(":")) { p++; skipType(); }
    const body = parseBlock(["end"]);
    expect("end");
    return { t: "func", params, isVararg, body };
  }

  function parseExprList() {
    const out = [parseExpr()];
    while (at(",")) { p++; out.push(parseExpr()); }
    return out;
  }

  function parseExpr(minPrec = 0) {
    let left = parseUnary();
    for (;;) {
      const t = tk();
      if (!t) break;
      let op = t.val;
      if (op === "and" || op === "or") { /* keywords */ }
      else if (!(op in VM_PREC)) break;
      const prec = VM_PREC[op];
      if (prec < minPrec) break;
      p++;
      const right = parseExpr(VM_RIGHT[op] ? prec : prec + 1);
      left = { t: "bin", op, l: left, r: right };
    }
    return left;
  }

  function parseUnary() {
    const t = tk();
    if (t && (t.val === "not" || t.val === "-" || t.val === "#" || t.val === "~")) {
      p++;
      const e = parseExpr(11);
      return { t: "un", op: t.val, e };
    }
    return parseSuffixed();
  }

  function parsePrimary() {
    const t = tk();
    if (!t) err("unexpected EOF");
    if (t.val === "nil") { p++; return { t: "nil" }; }
    if (t.val === "true") { p++; return { t: "true" }; }
    if (t.val === "false") { p++; return { t: "false" }; }
    if (t.type === "num") { p++; return { t: "num", v: parseNumberLiteral(t.val) }; }
    if (t.type === "str") { p++; return { t: "str", b: decodeBytes(t.raw, false) }; }
    if (t.type === "longstr") { p++; return { t: "str", b: decodeBytes(t.raw, true) }; }
    if (t.type === "interp") {
      p++;
      const parts = [];
      for (const part of t.parts) {
        if (part.type === "text") parts.push({ type: "text", b: decodeBytes(part.raw, false) });
        else {
          const ch = luauParse("return " + part.src);
          parts.push({ type: "expr", e: ch.body[0].exprs[0] });
        }
      }
      return { t: "interp", parts };
    }
    if (t.val === "...") { p++; return { t: "vararg" }; }
    if (t.type === "kw" && t.val === "function") { p++; return parseFuncBody(false); }
    if (t.val === "{") { p++; return parseTable(); }
    if (t.type === "kw" && t.val === "if") {
      p++;
      const cond = parseExpr();
      expect("then");
      const thenE = parseExpr();
      const branches = [{ cond, e: thenE }];
      while (isKw("elseif")) {
        p++;
        const c2 = parseExpr();
        expect("then");
        const e2 = parseExpr();
        branches.push({ cond: c2, e: e2 });
      }
      let elseE;
      if (isKw("else")) { p++; elseE = parseExpr(); }
      else err("if-expression requires else");
      let node = { t: "ifexpr", branches, elseE };
      return node;
    }
    if (t.val === "(") {
      p++;
      const e = parseExpr();
      expect(")");
      return { t: "paren", e };
    }
    if (t.type === "id") {
      p++;
      return { t: "name", n: t.val };
    }
    err("unexpected token");
  }

  function parseSuffixed() {
    let node = parsePrimary();
    return parseSuffixes(node);
  }

  function parseSuffixes(node) {
    for (;;) {
      const t = tk();
      if (!t) break;
      if (t.val === "[") {
        p++;
        const k = parseExpr();
        expect("]");
        node = { t: "index", obj: node, key: k };
        continue;
      }
      if (t.val === ".") {
        p++;
        node = { t: "field", obj: node, name: expectId() };
        continue;
      }
      if (t.val === ":") {
        p++;
        const name = expectId();
        const args = parseArgs();
        node = { t: "method", obj: node, name, args };
        continue;
      }
      if (t.val === "(" || t.val === "{" || t.type === "str" || t.type === "longstr" || t.type === "interp") {
        const args = parseArgs();
        node = { t: "call", fn: node, args };
        continue;
      }
      if (t.val === "::") {
        p++;
        skipType();
        node = { t: "cast", e: node };
        continue;
      }
      break;
    }
    return node;
  }

  function parseArgs() {
    if (at("(")) {
      p++;
      const args = [];
      if (!at(")")) args.push(...parseExprList());
      expect(")");
      return args;
    }
    return [parsePrimary()];
  }

  function parsePrefixExp() {
    const t = tk();
    if (!t) err("expected expression");
    if (t.type === "id") { p++; return parseSuffixes({ t: "name", n: t.val }); }
    if (t.val === "(") {
      p++;
      const e = parseExpr();
      expect(")");
      return parseSuffixes({ t: "paren", e });
    }
    err("expected prefix expression");
  }

  function parseTable() {
    const fields = [];
    while (!at("}")) {
      if (at("[")) {
        p++;
        const k = parseExpr();
        expect("]");
        expect("=");
        const v = parseExpr();
        fields.push({ k, v });
      } else {
        const t1 = tk(), t2 = tk(1);
        if (t1 && t1.type === "id" && t2 && t2.val === "=") {
          p += 2;
          const v = parseExpr();
          fields.push({ k: { t: "str", b: Array.from(new TextEncoder().encode(t1.val)) }, v });
        } else {
          const v = parseExpr();
          fields.push({ k: null, v });
        }
      }
      if (at(",") || at(";")) { p++; continue; }
      break;
    }
    expect("}");
    return { t: "table", fields };
  }

  const body = parseBlock([]);
  if (p < tokens.length) err("unexpected trailing tokens");
  return { t: "chunk", body };
}

// ---------------- Compiler ----------------

function vmNewCtx(parent) {
  return {
    parent, upvals: [], upmap: new Map(),
    code: [], nextSlot: 0, maxSlot: 0,
    scopes: [{ names: new Map(), baseSlot: 0 }],
    loops: [],
    isVararg: false,
  };
}

function vmEmit(ctx, op, a = 0, b = 0) {
  if (op !== "JUNK" && Math.random() < 0.04) {
    ctx.code.push({ op: "JUNK", a: randInt(0, 255), b: randInt(0, 255) });
  }
  ctx.code.push({ op, a, b });
  return ctx.code.length - 1;
}
const VM_JUMPS = new Set(["JMP","JMPF","ANDJ","ORJ"]);

function vmCompile(chunk, addString) {
  const protos = [];
  const constMap = new Map();
  const constList = []; // {kind:"num"/"bool"/"str", idx, value/id}
  const constIndexToValue = new Map();

  function addConst(kind, value) {
    let key;
    if (kind === "num") key = "n:" + value;
    else if (kind === "bool") key = "b:" + value;
    else key = "s:" + value.join(",");
    if (constMap.has(key)) return constMap.get(key);
    const idx = constList.length + 1;
    constMap.set(key, idx);
    if (kind === "str") constList.push({ kind, id: addString(value) });
    else constList.push({ kind, value });
    return idx;
  }

  function enterScope(ctx) {
    ctx.scopes.push({ names: new Map(), baseSlot: ctx.nextSlot });
  }
  function leaveScope(ctx) {
    const sc = ctx.scopes.pop();
    ctx.nextSlot = sc.baseSlot;
  }
  function declare(ctx, name) {
    const slot = ctx.nextSlot++;
    if (slot + 1 > ctx.maxSlot) ctx.maxSlot = slot + 1;
    ctx.scopes[ctx.scopes.length - 1].names.set(name, slot);
    return slot;
  }
  function allocHidden(ctx) {
    const slot = ctx.nextSlot++;
    if (slot + 1 > ctx.maxSlot) ctx.maxSlot = slot + 1;
    return slot;
  }
  function resolve(ctx, name) {
    for (let i = ctx.scopes.length - 1; i >= 0; i--) {
      if (ctx.scopes[i].names.has(name)) return { k: "loc", slot: ctx.scopes[i].names.get(name) };
    }
    if (!ctx.parent) return { k: "glob" };
    const r = resolve(ctx.parent, name);
    if (r.k === "glob") return r;
    if (r.k === "loc") {
      const key = "L" + r.slot;
      if (!ctx.upmap.has(key)) { ctx.upmap.set(key, ctx.upvals.length); ctx.upvals.push({ from: "loc", slot: r.slot }); }
      return { k: "up", idx: ctx.upmap.get(key) };
    }
    const key = "U" + r.idx;
    if (!ctx.upmap.has(key)) { ctx.upmap.set(key, ctx.upvals.length); ctx.upvals.push({ from: "up", idx: r.idx }); }
    return { k: "up", idx: ctx.upmap.get(key) };
  }

  function emitReadVar(ctx, name) {
    const r = resolve(ctx, name);
    if (r.k === "loc") vmEmit(ctx, "GETLOCAL", r.slot);
    else if (r.k === "up") vmEmit(ctx, "GETUP", r.idx);
    else vmEmit(ctx, "GETGLOBAL", addConst("str", Array.from(new TextEncoder().encode(name))));
  }
  function emitWriteVarAfterValue(ctx, name) {
    const r = resolve(ctx, name);
    if (r.k === "loc") vmEmit(ctx, "SETLOCAL", r.slot);
    else if (r.k === "up") vmEmit(ctx, "SETUP", r.idx);
    else vmEmit(ctx, "SETGLOBAL", addConst("str", Array.from(new TextEncoder().encode(name))));
  }

  function isMultiCapable(e) {
    return e && (e.t === "call" || e.t === "method" || e.t === "vararg");
  }
  function callB(nres) { return nres < 0 ? 0 : nres + 1; }

  function compileExpr(ctx, e, nres = 1) {
    switch (e.t) {
      case "nil": vmEmit(ctx, "NIL"); break;
      case "true": vmEmit(ctx, "TRUE"); break;
      case "false": vmEmit(ctx, "FALSE"); break;
      case "num": vmEmit(ctx, "LOADK", addConst("num", e.v)); break;
      case "str": vmEmit(ctx, "LOADK", addConst("str", e.b)); break;
      case "vararg":
        if (nres < 0) vmEmit(ctx, "VARARGTOP");
        else vmEmit(ctx, "VARARG", nres === 1 ? 1 : nres);
        return;
      case "name": emitReadVar(ctx, e.n); break;
      case "paren": compileExpr(ctx, e.e, 1); break;
      case "cast": compileExpr(ctx, e.e, nres); return;
      case "un": {
        compileExpr(ctx, e.e, 1);
        const map = { "not": "NOT", "-": "NEG", "#": "LEN", "~": "BNOT" };
        vmEmit(ctx, map[e.op]);
        break;
      }
      case "bin": {
        if (e.op === "and") {
          compileExpr(ctx, e.l, 1);
          const j = vmEmit(ctx, "ANDJ", 0);
          compileExpr(ctx, e.r, 1);
          ctx.code[j].a = ctx.code.length;
          break;
        }
        if (e.op === "or") {
          compileExpr(ctx, e.l, 1);
          const j = vmEmit(ctx, "ORJ", 0);
          compileExpr(ctx, e.r, 1);
          ctx.code[j].a = ctx.code.length;
          break;
        }
        compileExpr(ctx, e.l, 1);
        compileExpr(ctx, e.r, 1);
        if (e.op === "..") {
          // if RHS was a binary concat already... CONCAT needs n values: handle chain
          // compile l and r as single -> emit CONCAT 2; compiler may fold chains via bin tree
          vmEmit(ctx, "CONCAT", 2);
        } else {
          vmEmit(ctx, VM_BINOPS[e.op]);
        }
        break;
      }
      case "interp": {
        const n = e.parts.length;
        for (const part of e.parts) {
          if (part.type === "text") {
            vmEmit(ctx, "LOADK", addConst("str", part.b));
          } else {
            compileExpr(ctx, part.e, 1);
            vmEmit(ctx, "TOSTRING");
          }
        }
        vmEmit(ctx, "CONCAT", n);
        break;
      }
      case "field": {
        compileExpr(ctx, e.obj, 1);
        vmEmit(ctx, "GETFIELD", addConst("str", Array.from(new TextEncoder().encode(e.name))));
        break;
      }
      case "index": {
        compileExpr(ctx, e.obj, 1);
        compileExpr(ctx, e.key, 1);
        vmEmit(ctx, "GETTABLE");
        break;
      }
      case "table": {
        const base = ctx.nextSlot;
        const tSlot = allocHidden(ctx);
        vmEmit(ctx, "NEWTABLE");
        vmEmit(ctx, "DECL", tSlot);
        let arrIndex = 1;
        for (let i = 0; i < e.fields.length; i++) {
          const f = e.fields[i];
          if (f.k) {
            vmEmit(ctx, "GETLOCAL", tSlot);
            compileExpr(ctx, f.k, 1);
            compileExpr(ctx, f.v, 1);
            vmEmit(ctx, "SETTABLE");
          } else {
            const last = i === e.fields.length - 1;
            if (last && isMultiCapable(f.v)) {
              vmEmit(ctx, "MARK");
              compileExpr(ctx, f.v, -1);
              vmEmit(ctx, "SETLIST", tSlot, arrIndex);
            } else {
              vmEmit(ctx, "GETLOCAL", tSlot);
              vmEmit(ctx, "LOADK", addConst("num", arrIndex));
              compileExpr(ctx, f.v, 1);
              vmEmit(ctx, "SETTABLE");
              arrIndex++;
            }
          }
        }
        vmEmit(ctx, "GETLOCAL", tSlot);
        ctx.nextSlot = base;
        break;
      }
      case "ifexpr": {
        const endJumps = [];
        for (let i = 0; i < e.branches.length; i++) {
          const br = e.branches[i];
          compileExpr(ctx, br.cond, 1);
          const jf = vmEmit(ctx, "JMPF", 0);
          compileExpr(ctx, br.e, 1);
          const jend = vmEmit(ctx, "JMP", 0);
          endJumps.push(jend);
          ctx.code[jf].a = ctx.code.length;
        }
        compileExpr(ctx, e.elseE, 1);
        for (const j of endJumps) ctx.code[j].a = ctx.code.length;
        break;
      }
      case "func": {
        const pidx = compileFunction(ctx, e);
        vmEmit(ctx, "CLOSURE", pidx);
        break;
      }
      case "call": {
        const args = e.args;
        const lastMulti = args.length > 0 && isMultiCapable(args[args.length - 1]);
        compileExpr(ctx, e.fn, 1);
        if (lastMulti) {
          const fixed = args.length - 1;
          for (let i = 0; i < fixed; i++) compileExpr(ctx, args[i], 1);
          vmEmit(ctx, "MARK");
          compileExpr(ctx, args[fixed], -1);
          vmEmit(ctx, "CALLV", fixed, callB(nres));
        } else {
          for (const a of args) compileExpr(ctx, a, 1);
          vmEmit(ctx, "CALL", args.length, callB(nres));
        }
        return;
      }
      case "method": {
        compileExpr(ctx, e.obj, 1);
        vmEmit(ctx, "SELF", addConst("str", Array.from(new TextEncoder().encode(e.name))));
        const args = e.args;
        const lastMulti = args.length > 0 && isMultiCapable(args[args.length - 1]);
        if (lastMulti) {
          const fixed = args.length - 1;
          for (let i = 0; i < fixed; i++) compileExpr(ctx, args[i], 1);
          vmEmit(ctx, "MARK");
          compileExpr(ctx, args[fixed], -1);
          vmEmit(ctx, "CALLV", 1 + fixed, callB(nres));
        } else {
          for (const a of args) compileExpr(ctx, a, 1);
          vmEmit(ctx, "CALL", 1 + args.length, callB(nres));
        }
        return;
      }
      default:
        throw new Error("VM compile: unsupported expr " + e.t);
    }
    // adjust result count if needed for non-multi expr
    if (nres < 0) {
      // single value used in multi context: one value is fine already
    } else if (nres > 1) {
      for (let i = 1; i < nres; i++) vmEmit(ctx, "NIL");
    }
  }

  function compileExprListAdjusted(ctx, exprs, n) {
    if (n === 0) {
      for (const e of exprs) { compileExpr(ctx, e, 1); vmEmit(ctx, "POP"); }
      return;
    }
    if (exprs.length === 0) {
      for (let i = 0; i < n; i++) vmEmit(ctx, "NIL");
      return;
    }
    if (exprs.length > n) {
      for (let i = 0; i < n; i++) compileExpr(ctx, exprs[i], 1);
      for (let i = n; i < exprs.length; i++) { compileExpr(ctx, exprs[i], 1); vmEmit(ctx, "POP"); }
      return;
    }
    const fixed = exprs.length - 1;
    for (let i = 0; i < fixed; i++) compileExpr(ctx, exprs[i], 1);
    const last = exprs[fixed];
    if (isMultiCapable(last)) {
      compileExpr(ctx, last, n - fixed);
    } else {
      compileExpr(ctx, last, 1);
      for (let i = exprs.length; i < n; i++) vmEmit(ctx, "NIL");
    }
  }

  function compileFunction(parentCtx, node) {
    const ctx = vmNewCtx(parentCtx);
    ctx.isVararg = !!node.isVararg;
    ctx.paramCount = node.params.length;
    for (const prm of node.params) declare(ctx, prm);
    for (const st of node.body) compileStmt(ctx, st);
    vmEmit(ctx, "RETURN", 0);
    const pidx = protos.length + 1; // 1-based
    protos.push(null);
    protos[pidx - 1] = {
      ctx, upvals: ctx.upvals, maxSlot: ctx.maxSlot,
      nparams: node.params.length, isVararg: !!node.isVararg,
    };
    return pidx;
  }

  function compileStmt(ctx, st) {
    switch (st.t) {
      case "noop": break;
      case "local": {
        compileExprListAdjusted(ctx, st.exprs, st.names.length);
        const slots = new Array(st.names.length);
        for (let i = st.names.length - 1; i >= 0; i--) {
          slots[i] = declare(ctx, st.names[i]);
          vmEmit(ctx, "DECL", slots[i]);
        }
        // Lua: in `local a, a = 1, 2` the LAST `a` shadows earlier ones.
        const localScope = ctx.scopes[ctx.scopes.length - 1];
        for (let i = 0; i < st.names.length; i++) localScope.names.set(st.names[i], slots[i]);
        break;
      }
      case "localfunc": {
        const slot = declare(ctx, st.name);
        vmEmit(ctx, "NIL");
        vmEmit(ctx, "DECL", slot);
        const pidx = compileFunction(ctx, st.fn);
        vmEmit(ctx, "CLOSURE", pidx);
        vmEmit(ctx, "SETLOCAL", slot);
        break;
      }
      case "funcstmt": {
        compileAssign(ctx, [st.target], [st.fn], null);
        break;
      }
      case "assign": {
        compileAssign(ctx, st.targets, st.exprs, st.op);
        break;
      }
      case "callstmt": {
        if (st.e.t === "call" || st.e.t === "method") compileExpr(ctx, st.e, 0);
        else { compileExpr(ctx, st.e, 1); vmEmit(ctx, "POP"); }
        break;
      }
      case "do": {
        enterScope(ctx);
        for (const s of st.body) compileStmt(ctx, s);
        leaveScope(ctx);
        break;
      }
      case "if": {
        const endJumps = [];
        for (const br of st.branches) {
          compileExpr(ctx, br.cond, 1);
          const jf = vmEmit(ctx, "JMPF", 0);
          enterScope(ctx);
          for (const s of br.body) compileStmt(ctx, s);
          leaveScope(ctx);
          endJumps.push(vmEmit(ctx, "JMP", 0));
          ctx.code[jf].a = ctx.code.length;
        }
        if (st.orelse) {
          enterScope(ctx);
          for (const s of st.orelse) compileStmt(ctx, s);
          leaveScope(ctx);
        }
        for (const j of endJumps) ctx.code[j].a = ctx.code.length;
        break;
      }
      case "while": {
        const loop = { breakJ: [], contJ: [], contTarget: null };
        ctx.loops.push(loop);
        const start = ctx.code.length;
        loop.contTarget = start;
        enterScope(ctx);
        compileExpr(ctx, st.cond, 1);
        const jf = vmEmit(ctx, "JMPF", 0);
        for (const s of st.body) compileStmt(ctx, s);
        vmEmit(ctx, "JMP", start);
        leaveScope(ctx);
        ctx.code[jf].a = ctx.code.length;
        for (const j of loop.breakJ) ctx.code[j].a = ctx.code.length;
        for (const j of loop.contJ) ctx.code[j].a = loop.contTarget;
        ctx.loops.pop();
        break;
      }
      case "repeat": {
        const loop = { breakJ: [], contJ: [], contTarget: null };
        ctx.loops.push(loop);
        const start = ctx.code.length;
        enterScope(ctx);
        for (const s of st.body) compileStmt(ctx, s);
        loop.contTarget = ctx.code.length;
        compileExpr(ctx, st.cond, 1);
        const jf = vmEmit(ctx, "JMPF", 0);
        ctx.code[jf].a = start;
        leaveScope(ctx);
        for (const j of loop.breakJ) ctx.code[j].a = ctx.code.length;
        for (const j of loop.contJ) ctx.code[j].a = loop.contTarget;
        ctx.loops.pop();
        break;
      }
      case "fornum": {
        const base = ctx.nextSlot;
        const cSlot = allocHidden(ctx);
        const limSlot = allocHidden(ctx);
        const stpSlot = allocHidden(ctx);
        const iSlot = allocHidden(ctx);
        compileExpr(ctx, st.start, 1);
        vmEmit(ctx, "DECL", cSlot);
        compileExpr(ctx, st.limit, 1);
        vmEmit(ctx, "DECL", limSlot);
        if (st.step) compileExpr(ctx, st.step, 1); else vmEmit(ctx, "LOADK", addConst("num", 1));
        vmEmit(ctx, "DECL", stpSlot);
        vmEmit(ctx, "NIL");
        vmEmit(ctx, "DECL", iSlot);

        const loop = { breakJ: [], contJ: [], contTarget: null };
        ctx.loops.push(loop);
        const loopStart = ctx.code.length;

        // condition: if step >= 0 then ctrl <= limit else ctrl >= limit
        vmEmit(ctx, "GETLOCAL", stpSlot);
        vmEmit(ctx, "LOADK", addConst("num", 0));
        vmEmit(ctx, "GE");
        const jfNeg = vmEmit(ctx, "JMPF", 0);
        vmEmit(ctx, "GETLOCAL", cSlot);
        vmEmit(ctx, "GETLOCAL", limSlot);
        vmEmit(ctx, "LE");
        const jCond = vmEmit(ctx, "JMP", 0);
        ctx.code[jfNeg].a = ctx.code.length;
        vmEmit(ctx, "GETLOCAL", cSlot);
        vmEmit(ctx, "GETLOCAL", limSlot);
        vmEmit(ctx, "GE");
        ctx.code[jCond].a = ctx.code.length;
        const jEnd = vmEmit(ctx, "JMPF", 0);

        // fresh loop variable box each iteration (closures capture per-iteration value)
        vmEmit(ctx, "GETLOCAL", cSlot);
        vmEmit(ctx, "DECL", iSlot);

        enterScope(ctx);
        ctx.scopes[ctx.scopes.length - 1].names.set(st.name, iSlot);
        for (const s of st.body) compileStmt(ctx, s);
        leaveScope(ctx);

        loop.contTarget = ctx.code.length;
        vmEmit(ctx, "GETLOCAL", cSlot);
        vmEmit(ctx, "GETLOCAL", stpSlot);
        vmEmit(ctx, "ADD");
        vmEmit(ctx, "SETLOCAL", cSlot);
        vmEmit(ctx, "JMP", loopStart);

        ctx.code[jEnd].a = ctx.code.length;
        for (const j of loop.breakJ) ctx.code[j].a = ctx.code.length;
        for (const j of loop.contJ) ctx.code[j].a = loop.contTarget;
        ctx.loops.pop();
        ctx.nextSlot = base;
        break;
      }
      case "forin": {
        const base = ctx.nextSlot;
        const iterSlot = allocHidden(ctx), stateSlot = allocHidden(ctx), ctrlSlot = allocHidden(ctx);
        const nvars = st.names.length;
        compileExprListAdjusted(ctx, st.exprs, 3);
        // stack has v1,v2,v3 → DECL ctrl, state, iter
        vmEmit(ctx, "DECL", ctrlSlot);
        vmEmit(ctx, "DECL", stateSlot);
        vmEmit(ctx, "DECL", iterSlot);
        vmEmit(ctx, "TFORPREP", iterSlot);
        const tempSlots = [];
        for (let i = 0; i < nvars; i++) tempSlots.push(allocHidden(ctx));

        const loop = { breakJ: [], contJ: [], contTarget: null };
        ctx.loops.push(loop);
        const loopStart = ctx.code.length;
        vmEmit(ctx, "GETLOCAL", iterSlot);
        vmEmit(ctx, "GETLOCAL", stateSlot);
        vmEmit(ctx, "GETLOCAL", ctrlSlot);
        vmEmit(ctx, "CALL", 2, nvars + 1); // exactly nvars results
        for (let i = nvars - 1; i >= 0; i--) {
          vmEmit(ctx, "DECL", tempSlots[i]);
        }
        // if temp[0] == nil then break
        vmEmit(ctx, "GETLOCAL", tempSlots[0]);
        vmEmit(ctx, "NIL");
        vmEmit(ctx, "EQ");
        const jNotNil = vmEmit(ctx, "JMPF", 0); // not (temp0 == nil) -> continue
        const jBreak = vmEmit(ctx, "JMP", 0);   // temp0 == nil -> break
        ctx.code[jNotNil].a = ctx.code.length;
        // set ctrl = temp[0]
        vmEmit(ctx, "GETLOCAL", tempSlots[0]);
        vmEmit(ctx, "SETLOCAL", ctrlSlot);

        enterScope(ctx);
        const nameSlots = [];
        for (let i = 0; i < nvars; i++) {
          vmEmit(ctx, "GETLOCAL", tempSlots[i]);
          const slot = declare(ctx, st.names[i]);
          vmEmit(ctx, "DECL", slot);
          nameSlots.push(slot);
        }
        // continue in generic for loops to next iteration: jump to loopStart
        loop.contTarget = loopStart;
        for (const s of st.body) compileStmt(ctx, s);
        leaveScope(ctx);
        vmEmit(ctx, "JMP", loopStart);
        ctx.code[jBreak].a = ctx.code.length;
        for (const j of loop.breakJ) ctx.code[j].a = ctx.code.length;
        for (const j of loop.contJ) ctx.code[j].a = loop.contTarget;
        ctx.loops.pop();
        ctx.nextSlot = base;
        break;
      }
      case "break": {
        const loop = ctx.loops[ctx.loops.length - 1];
        if (!loop) throw new Error("break outside loop");
        loop.breakJ.push(vmEmit(ctx, "JMP", 0));
        break;
      }
      case "continue": {
        const loop = ctx.loops[ctx.loops.length - 1];
        if (!loop) throw new Error("continue outside loop");
        loop.contJ.push(vmEmit(ctx, "JMP", 0));
        break;
      }
      case "return": {
        const exprs = st.exprs;
        if (exprs.length === 0) { vmEmit(ctx, "RETURN", 0); break; }
        if (isMultiCapable(exprs[exprs.length - 1])) {
          for (let i = 0; i < exprs.length - 1; i++) compileExpr(ctx, exprs[i], 1);
          compileExpr(ctx, exprs[exprs.length - 1], -1);
          vmEmit(ctx, "RETURNTOP");
        } else {
          for (const e of exprs) compileExpr(ctx, e, 1);
          vmEmit(ctx, "RETURN", exprs.length);
        }
        break;
      }
      default:
        throw new Error("VM compile: unsupported stmt " + st.t);
    }
  }

  function compileAssign(ctx, targets, exprs, op) {
    // validate targets
    for (const t of targets) {
      if (!(t.t === "name" || t.t === "field" || t.t === "index")) throw new Error("VM compile: invalid assignment target " + t.t);
    }
    if (op) {
      const t = targets[0];
      const binop = op;
      if (t.t === "name") {
        emitReadVar(ctx, t.n);
        compileExpr(ctx, exprs[0], 1);
        if (binop === "..") vmEmit(ctx, "CONCAT", 2); else vmEmit(ctx, VM_BINOPS[binop]);
        emitWriteVarAfterValue(ctx, t.n);
      } else if (t.t === "field") {
        const base = ctx.nextSlot;
        const oSlot = allocHidden(ctx);
        compileExpr(ctx, t.obj, 1);
        vmEmit(ctx, "DECL", oSlot);
        vmEmit(ctx, "GETLOCAL", oSlot);
        vmEmit(ctx, "GETFIELD", addConst("str", Array.from(new TextEncoder().encode(t.name))));
        compileExpr(ctx, exprs[0], 1);
        if (binop === "..") vmEmit(ctx, "CONCAT", 2); else vmEmit(ctx, VM_BINOPS[binop]);
        const vSlot = allocHidden(ctx);
        vmEmit(ctx, "DECL", vSlot);
        vmEmit(ctx, "GETLOCAL", oSlot);
        vmEmit(ctx, "GETLOCAL", vSlot);
        vmEmit(ctx, "SETFIELD", addConst("str", Array.from(new TextEncoder().encode(t.name))));
        ctx.nextSlot = base;
      } else {
        const base = ctx.nextSlot;
        const oSlot = allocHidden(ctx), kSlot = allocHidden(ctx);
        compileExpr(ctx, t.obj, 1);
        vmEmit(ctx, "DECL", oSlot);
        compileExpr(ctx, t.key, 1);
        vmEmit(ctx, "DECL", kSlot);
        vmEmit(ctx, "GETLOCAL", oSlot);
        vmEmit(ctx, "GETLOCAL", kSlot);
        vmEmit(ctx, "GETTABLE");
        compileExpr(ctx, exprs[0], 1);
        if (binop === "..") vmEmit(ctx, "CONCAT", 2); else vmEmit(ctx, VM_BINOPS[binop]);
        const vSlot = allocHidden(ctx);
        vmEmit(ctx, "DECL", vSlot);
        vmEmit(ctx, "GETLOCAL", oSlot);
        vmEmit(ctx, "GETLOCAL", kSlot);
        vmEmit(ctx, "GETLOCAL", vSlot);
        vmEmit(ctx, "SETTABLE");
        ctx.nextSlot = base;
      }
      return;
    }
    // evaluate target address expressions first (Lua order)
    const base = ctx.nextSlot;
    const addr = targets.map((t) => {
      if (t.t === "name") return { kind: "name", name: t.n };
      if (t.t === "field") {
        const oSlot = allocHidden(ctx);
        compileExpr(ctx, t.obj, 1);
        vmEmit(ctx, "DECL", oSlot);
        return { kind: "field", oSlot, name: t.name };
      }
      const oSlot = allocHidden(ctx), kSlot = allocHidden(ctx);
      compileExpr(ctx, t.obj, 1);
      vmEmit(ctx, "DECL", oSlot);
      compileExpr(ctx, t.key, 1);
      vmEmit(ctx, "DECL", kSlot);
      return { kind: "index", oSlot, kSlot };
    });
    const n = targets.length;
    compileExprListAdjusted(ctx, exprs, n);
    // values v1..vn on stack; store into hidden slots reverse
    const vSlots = [];
    for (let i = 0; i < n; i++) vSlots.push(allocHidden(ctx));
    for (let i = n - 1; i >= 0; i--) vmEmit(ctx, "DECL", vSlots[i]);
    for (let i = 0; i < n; i++) {
      const a = addr[i];
      if (a.kind === "name") {
        vmEmit(ctx, "GETLOCAL", vSlots[i]);
        emitWriteVarAfterValue(ctx, a.name);
      } else if (a.kind === "field") {
        vmEmit(ctx, "GETLOCAL", a.oSlot);
        vmEmit(ctx, "GETLOCAL", vSlots[i]);
        vmEmit(ctx, "SETFIELD", addConst("str", Array.from(new TextEncoder().encode(a.name))));
      } else {
        vmEmit(ctx, "GETLOCAL", a.oSlot);
        vmEmit(ctx, "GETLOCAL", a.kSlot);
        vmEmit(ctx, "GETLOCAL", vSlots[i]);
        vmEmit(ctx, "SETTABLE");
      }
    }
    ctx.nextSlot = base;
  }

  // top-level chunk
  const root = vmNewCtx(null);
  root.isVararg = true;
  for (const st of chunk.body) compileStmt(root, st);
  vmEmit(root, "RETURN", 0);
  const rootProto = { ctx: root, upvals: [], maxSlot: root.maxSlot, nparams: 0, isVararg: true };
  const entryIdx = protos.length + 1;
  protos.push(rootProto);

  return { protos, entryIdx, constList, addConst };
}

// ===== Real bytecode VM emitter =====
// Compiles the (already L1-transformed) Lua source to custom bytecode and emits
// a self-contained Lua interpreter. No payload text and no loadstring boundary.

function makeSubst(nextName, seed = {}) {
  const map = new Map(Object.entries(seed));
  return (code) => code.replace(/@@([A-Za-z0-9_]+)@@/g, (_, k) => {
    if (!map.has(k)) map.set(k, nextName());
    return map.get(k);
  });
}

function wrapInVM(src, nextName) {
  const { api, decl: apiDecl } = makeApiAliases(nextName);
  const alpha = makeShuffledAlphabet();
  const keyBytes = Array.from({ length: randInt(16, 24) }, () => randInt(1, 254));
  const salt = randInt(17, 113);
  const step = randInt(3, 19);

  const rawPool = [];
  const strIdMap = new Map();
  const decVar = nextName(), b64Fn = nextName(), alphaVar = nextName();
  const poolVar = nextName(), mapVar = nextName(), keyVar = nextName(), cacheVar = nextName();

  function addString(bytes) {
    const key = bytes.join(",");
    if (strIdMap.has(key)) return strIdMap.get(key);
    const enc = bytes.map((b, idx) => ((b ^ keyBytes[idx % keyBytes.length]) + (idx * step + salt)) & 255);
    const logicalId = rawPool.length + 1;
    const b64 = encodeCustomB64(enc, alpha);
    rawPool.push({ logicalId, lit: `"${b64}"`, b64 });
    strIdMap.set(key, logicalId);
    return logicalId;
  }

  const ast = luauParse(src);
  const compiled = vmCompile(ast, addString);

  // ---- self-test program: runs before payload; detects interpreter tampering ----
  const ST_SRC = [
    "local function mix(a, b) return (a * 31 + b) % 1000003 end",
    "local acc = 7",
    "for i = 1, 25 do acc = mix(acc, i) end",
    "local t = {10, 20, 30, x = 5}",
    "t[1] = t[1] + t.x",
    "local function mk(n) return function(k) return n * k end end",
    "acc = mix(acc, t[1] * mk(3)(4))",
    "local s = \"ab\" .. \"cd\" .. tostring(acc % 97)",
    "acc = mix(acc, #s)",
    "acc = acc + (5 // 2) + (2 ^ 5) + (17 % 5)",
    "if acc > 999999 then acc = acc // 7 end",
    "local sum = 0",
    "for _, v in {3, 4, 5} do sum += v end",
    "acc = mix(acc, sum)",
    "local obj = {v = 9}",
    "function obj:get() return self.v end",
    "acc = mix(acc, obj:get() + select(\"#\", 1, 2, 3))",
    "local function vt(...) return select(\"#\", ...) * 10 + (select(1, ...) or 0) end",
    "acc = mix(acc, vt(4, 5, 6))",
    "acc = mix(acc, bit32.bxor(10, 3) + string.byte(\"A\"))",
    "return acc",
  ].join("\n");
  const stCompiled = vmCompile(luauParse(ST_SRC), addString);
  const stProtoOffset = compiled.protos.length;
  const stConstOffset = compiled.constList.length;
  for (const c of stCompiled.constList) compiled.constList.push(c);
  for (const pr of stCompiled.protos) {
    for (const ins of pr.ctx.code) {
      if (ins.op === "CLOSURE") ins.a += stProtoOffset;
      else if (["LOADK", "GETGLOBAL", "SETGLOBAL", "GETFIELD", "SETFIELD", "SELF"].includes(ins.op)) ins.a += stConstOffset;
    }
    compiled.protos.push(pr);
  }
  const stEntry = stCompiled.entryIdx + stProtoOffset;
  // expected value mirrors the Lua selftest exactly (verified against Luau)
  const stExpect = (() => {
    let acc = 7;
    const mix = (a, b) => (a * 31 + b) % 1000003;
    for (let i = 1; i <= 25; i++) acc = mix(acc, i);
    const t1 = 10 + 5;
    const mk = (n) => (k) => n * k;
    acc = mix(acc, t1 * mk(3)(4));
    const s = "ab" + "cd" + String(acc % 97);
    acc = mix(acc, s.length);
    acc = acc + Math.floor(5 / 2) + Math.pow(2, 5) + (17 % 5);
    if (acc > 999999) acc = Math.floor(acc / 7);
    acc = mix(acc, 3 + 4 + 5);
    acc = mix(acc, 9 + 3);
    const vt = (...a) => a.length * 10 + (a[0] || 0);
    acc = mix(acc, vt(4, 5, 6));
    acc = mix(acc, (10 ^ 3) + 65);
    return acc;
  })();

  const { protos, entryIdx, constList } = compiled;

  // ---- constants (numeric constants stored as canonical decimal strings so
  // the GSUM hash matches exactly in JS and Lua for every double, incl. 1e308) ----
  const ktEntries = [], kstEntries = [];
  for (let i = 0; i < constList.length; i++) {
    const c = constList[i];
    if (c.kind === "num") ktEntries.push(`[${i + 1}]="${String(c.value)}"`);
    else if (c.kind === "bool") ktEntries.push(`[${i + 1}]=${c.value ? "true" : "false"}`);
    else kstEntries.push(`[${i + 1}]=${c.id}`);
  }

  // ---- opcode map (canonical + random alias opcodes) ----
  const ALIAS_POOL = VM_OPS.filter((o) => o !== "JUNK");
  const aliasTargets = shuffle(ALIAS_POOL.slice()).slice(0, 16);
  const totalOpNums = VM_OPS.length + aliasTargets.length;
  const allOpNums = shuffle(Array.from({ length: totalOpNums }, (_, i) => i + 1));
  const opNum = {};
  VM_OPS.forEach((name, i) => { opNum[name] = allOpNums[i]; });
  const aliasNum = {};
  aliasTargets.forEach((name, i) => { aliasNum[name] = allOpNums[VM_OPS.length + i]; });

  // ---- encode protos (rolling LCG keystream per instruction) ----
  const protoLits = [];
  const protoDesc = [];
  for (const proto of protos) {
    const code = proto.ctx.code;
    const kop = randInt(0, 255), ka = randInt(0, 65535), kb = randInt(0, 65535);
    const m1 = (randInt(3, 250) | 1) % 256, c1 = randInt(0, 255), o1 = randInt(0, 255);
    const m2 = (randInt(3, 65533) | 1) % 65536, c2 = randInt(0, 65535), o2 = randInt(0, 65535);
    const m3 = (randInt(3, 65533) | 1) % 65536, c3 = randInt(0, 65535), o3 = randInt(0, 65535);
    const keys = [kop, ka, kb, m1, c1, o1, m2, c2, o2, m3, c3, o3];
    let s1 = o1, s2 = o2, s3 = o3;
    const bytes = [];
    for (let i = 0; i < code.length; i++) {
      const ins = code[i];
      let a = ins.a, b = ins.b;
      if (VM_JUMPS.has(ins.op)) {
        const off = a - (i + 1);
        a = ((off % 65536) + 65536) % 65536;
      }
      const useAlias = aliasNum[ins.op] !== undefined && Math.random() < 0.5;
      const target = useAlias ? aliasNum[ins.op] : opNum[ins.op];
      s1 = (s1 * m1 + c1) % 256;
      s2 = (s2 * m2 + c2) % 65536;
      s3 = (s3 * m3 + c3) % 65536;
      const eo = (target + kop + s1) % 256;
      const ea = (((a % 65536) + 65536) % 65536 + ka + s2) % 65536;
      const eb = (((b % 65536) + 65536) % 65536 + kb + s3) % 65536;
      bytes.push(eo, ea & 255, Math.floor(ea / 256) & 255, eb & 255, Math.floor(eb / 256) & 255);
    }
    let sum = 0;
    for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i] * ((i % 17) + 1)) % 65521;
    const b64 = encodeCustomB64(bytes, alpha);
    const ups = proto.upvals.map((u) => (u.from === "loc" ? [1, u.slot] : [2, u.idx]));
    // descriptor blob: maxSlot u16, nparams u16, isVararg u8, nup u16,
    // [kind u8, idx u16]*, 12 keys u16, checksum u16
    const dbytes = [];
    const d16 = (x) => { dbytes.push(x & 255, Math.floor(x / 256) & 255); };
    d16(proto.maxSlot || 0);
    d16(proto.nparams || 0);
    dbytes.push(proto.isVararg ? 1 : 0);
    d16(ups.length);
    for (const [kind, idx] of ups) { dbytes.push(kind); d16(idx); }
    for (const k of keys) d16(k);
    d16(sum);
    const d64 = encodeCustomB64(dbytes, alpha);
    protoDesc.push(d64);
    protoLits.push(`{d="${d64}",b="${b64}"}`);
  }

  // ---- pool header ----
  const shuffledPool = shuffle(rawPool);
  const remap = new Array(rawPool.length);
  shuffledPool.forEach((item, idx) => { remap[item.logicalId - 1] = idx + 1; });
  const keyExpr = keyBytes.map((k) => {
    const m = randInt(1, 250);
    return `${api.bxor}(${fmtNum(k ^ m)},${fmtNum(m)})`;
  }).join(",");

  let poolHeader = `local @@alpha@@="${alpha}";` +
    makeB64DecoderLua("@@b64@@", "@@alpha@@", api, nextName) +
    `local @@keyv@@={${keyExpr}};` +
    (rawPool.length
      ? `local @@poolv@@={${shuffledPool.map((x) => x.lit).join(",")}};` +
        `local @@mapv@@={${remap.map(fmtNum).join(",")}};` +
        `local @@cachev@@={};` +
        `local function @@dec@@(p1)` +
        `local p2=@@mapv@@[p1];` +
        `if @@cachev@@[p2]then return @@cachev@@[p2]end;` +
        `local p3=@@b64@@(@@poolv@@[p2]);` +
        `local p4={};` +
        `for p5=1,#p3 do ` +
        `local p6=(@@sbyte@@(p3,p5)-((p5-1)*${fmtNum(step)}+${fmtNum(salt)}))%256;` +
        `p4[p5]=@@schar@@(@@bxor@@(p6,@@keyv@@[((p5-1)%#@@keyv@@)+1]))` +
        `end;` +
        `@@cachev@@[p2]=@@tcat@@(p4);` +
        `return @@cachev@@[p2]` +
        `end;`
      : `local function @@dec@@(p1) return "" end;`);

  // ---- global integrity checksum (shuffled pool + keys + constants + proto metadata) ----
  const gsumExpect = (() => {
    let h = 0;
    const mx = (v) => { h = (h * 33 + v) % 65521; };
    for (const p of shuffledPool) {
      const b = p.b64;
      for (let i = 0; i < b.length; i++) mx(b.charCodeAt(i));
    }
    for (const k of keyBytes) mx(k % 65521);
    for (const c of compiled.constList) {
      if (c.kind === "bool") mx(c.value ? 101 : 202);
      else if (c.kind === "str") {
        mx(Math.floor(c.id) % 65521);
        mx(0);
      } else {
        const s = String(c.value);
        for (let i = 0; i < s.length; i++) mx(s.charCodeAt(i));
      }
    }
    for (const s of protoDesc) {
      for (let i = 0; i < s.length; i++) mx(s.charCodeAt(i));
    }
    return h;
  })();

  // ---- interpreter template ----
  let tpl = `
local @@G@@ = (getfenv and (getfenv(1) or getfenv(0))) or _G
local @@NF@@ = @@G@@["next"] or next
local @@tunp@@, @@tsel@@, @@ts@@, @@cp@@, @@tnum@@ = table.unpack or unpack, select, tostring, pcall, tonumber
local function @@pk@@(...) return {n=@@tsel@@("#",...), ...} end
${poolHeader}
local @@kt@@={${ktEntries.join(",")}}
local @@kst@@={${kstEntries.join(",")}}
local @@protos@@={${protoLits.join(",")}}
local @@MRK@@={}
local function @@loadp@@(ci)
	local p=@@protos@@[ci]
	if p.c then return p end
	local dd=@@b64@@(p.d)
	local function @@u16@@(o) return @@sbyte@@(dd,o)+@@sbyte@@(dd,o+1)*256 end
	p.n=@@u16@@(1)
	p.p=@@u16@@(3)
	p.v=@@sbyte@@(dd,5)==1
	local un=@@u16@@(6)
	local uu={}
	local o=8
	for i=1,un do uu[i]={@@sbyte@@(dd,o),@@u16@@(o+1)};o=o+3 end
	p.u=uu
	local kk={}
	for i=1,12 do kk[i]=@@u16@@(o);o=o+2 end
	p.k=kk
	p.s=@@u16@@(o)
	local raw=@@b64@@(p.b)
	local s=0
	for i=1,#raw do s=(s+@@sbyte@@(raw,i)*(((i-1)%17)+1))%65521 end
	if s~=p.s then error("!") end
	local c={}
	local kop,ka,kb,m1,c1,o1,m2,c2,o2,m3,c3,o3=p.k[1],p.k[2],p.k[3],p.k[4],p.k[5],p.k[6],p.k[7],p.k[8],p.k[9],p.k[10],p.k[11],p.k[12]
	local s1,s2,s3=o1,o2,o3
	local j=1
	for i=1,#raw,5 do
		s1=(s1*m1+c1)%256
		s2=(s2*m2+c2)%65536
		s3=(s3*m3+c3)%65536
		local eo,ea0,ea1,eb0,eb1=@@sbyte@@(raw,i,i+4)
		c[j]=(eo-kop-s1)%256
		c[j+1]=((ea0+ea1*256)-ka-s2)%65536
		c[j+2]=((eb0+eb1*256)-kb-s3)%65536
		c[j+3]=0
		j=j+4
	end
	p.c=c
	p.b=nil
	return p
end
local @@kn@@={}
local function @@K@@(i)
	local v=@@kt@@[i]
	if v==nil then return @@dec@@(@@kst@@[i]) end
	if type(v)=="string" then
		local n=@@kn@@[i]
		if n==nil then n=@@tnum@@(v);@@kn@@[i]=n end
		return n
	end
	return v
end
local @@run@@
@@run@@=function(ci,up,...)
	local p=@@protos@@[ci]
	if not p.c then @@loadp@@(ci) end
	local code=p.c
	local va={...}
	local nva=@@tsel@@("#",...)
	local vp=p.p or 0
	local slots={}
	for i=1,vp do slots[i-1]={v=va[i]} end
	local st={}
	local sp=0
	local pc=1
	while true do
		local base=(pc-1)*4
		local op=code[base+1]
		local a=code[base+2]
		local b=code[base+3]
		pc=pc+1
		<HANDLERS>
	end
end
local function @@GSUM@@()
	local h=0
	local function mx(v) h=(h*33+v)%65521 end
	for i=1,#@@poolv@@ do local s=@@poolv@@[i]; for j=1,#s do mx(@@sbyte@@(s,j)) end end
	for i=1,#@@keyv@@ do mx(@@keyv@@[i]%65521) end
	for i=1,@@KN@@ do local v=@@kt@@[i]; if v==nil then v=@@kst@@[i] end; if v==true then mx(101) elseif v==false then mx(202) elseif type(v)=="string" then for j=1,#v do mx(@@sbyte@@(v,j)) end else mx(math.floor(v)%65521); mx(math.floor((v%1)*1000003)%65521) end end
	for i=1,#@@protos@@ do local s=@@protos@@[i].d; for j=1,#s do mx(@@sbyte@@(s,j)) end end
	return h
end
local function @@EP@@()
	if @@sbyte@@("A",1)~=65 then return false end
	if @@schar@@(66)~="B" then return false end
	if @@tcat@@({"a","b"})~="ab" then return false end
	if @@tsel@@("#",1,2,3)~=3 then return false end
	if @@ts@@(12)~="12" then return false end
	if @@tnum@@("12")~=12 then return false end
	local u1,u2=@@tunp@@({4,5},1,2)
	if u1~=4 or u2~=5 then return false end
	if @@bxor@@(5,3)~=6 or @@band@@(6,3)~=2 or @@bor@@(1,2)~=3 or @@lsh@@(1,3)~=8 or @@rsh@@(8,2)~=2 then return false end
	local ok,v=@@cp@@(function() return 7 end)
	if not ok or v~=7 then return false end
	return true
end
if not @@EP@@() then error("!") end
if @@GSUM@@()~=@@GSUM_EXPECT@@ then error("!") end
local @@stok@@,@@stres@@=@@cp@@(@@run@@,@@SELF_TEST@@,{})
if not @@stok@@ or @@stres@@~=@@SELF_EXPECT@@ then error("!") end
if @@GSUM@@()~=@@GSUM_EXPECT@@ then error("!") end
return @@run@@(@@ENTRY@@, {}, ...)
`;

  const H = [];
  const J = (target) => target; // targets already patched to absolute indices
  H.push(["LOADK", "sp=sp+1;st[sp]=@@K@@(a)"]);
  H.push(["NIL", "sp=sp+1;st[sp]=nil"]);
  H.push(["TRUE", "sp=sp+1;st[sp]=true"]);
  H.push(["FALSE", "sp=sp+1;st[sp]=false"]);
  H.push(["GETLOCAL", "sp=sp+1;st[sp]=slots[a].v"]);
  H.push(["SETLOCAL", "slots[a].v=st[sp];sp=sp-1"]);
  H.push(["DECL", "local v=st[sp];sp=sp-1;slots[a]={v=v}"]);
  H.push(["GETUP", "sp=sp+1;st[sp]=up[a].v"]);
  H.push(["SETUP", "up[a].v=st[sp];sp=sp-1"]);
  H.push(["GETGLOBAL", "sp=sp+1;st[sp]=@@G@@[@@K@@(a)]"]);
  H.push(["SETGLOBAL", "@@G@@[@@K@@(a)]=st[sp];sp=sp-1"]);
  H.push(["NEWTABLE", "sp=sp+1;st[sp]={}"]);
  H.push(["SETTABLE", "local v=st[sp];local k=st[sp-1];local t=st[sp-2];sp=sp-3;t[k]=v"]);
  H.push(["GETTABLE", "local k=st[sp];local t=st[sp-1];sp=sp-1;st[sp]=t[k]"]);
  H.push(["SETFIELD", "local v=st[sp];local t=st[sp-1];sp=sp-2;t[@@K@@(a)]=v"]);
  H.push(["GETFIELD", "local t=st[sp];st[sp]=t[@@K@@(a)]"]);
  H.push(["SELF", "local o=st[sp];st[sp]=o[@@K@@(a)];sp=sp+1;st[sp]=o"]);
  H.push(["POP", "sp=sp-1"]);
  H.push(["DUP", "st[sp+1]=st[sp];sp=sp+1"]);
  H.push(["CALL", "local fb=sp-a;local fn=st[fb];local r=@@pk@@(fn(@@tunp@@(st,fb+1,sp)));local n=(b==0)and r.n or(b-1);for j=1,n do st[fb+j-1]=r[j] end;sp=fb+n-1"]);
  H.push(["CALLV", "local m=sp;while st[m]~=@@MRK@@ do m=m-1 end;local ex=sp-m;for j=m,sp-1 do st[j]=st[j+1] end;sp=sp-1;local fb=sp-(a+ex);local fn=st[fb];local r=@@pk@@(fn(@@tunp@@(st,fb+1,sp)));local n=(b==0)and r.n or(b-1);for j=1,n do st[fb+j-1]=r[j] end;sp=fb+n-1"]);
  H.push(["RETURN", "return @@tunp@@(st,sp-a+1,sp)"]);
  H.push(["RETURNTOP", "return @@tunp@@(st,1,sp)"]);
  H.push(["JMP", "local off=a;if off>32767 then off=off-65536 end;pc=pc+off"]);
  H.push(["JMPF", "local v=st[sp];sp=sp-1;if not v then local off=a;if off>32767 then off=off-65536 end;pc=pc+off end"]);
  H.push(["ANDJ", "if not st[sp] then local off=a;if off>32767 then off=off-65536 end;pc=pc+off else sp=sp-1 end"]);
  H.push(["ORJ", "if st[sp] then local off=a;if off>32767 then off=off-65536 end;pc=pc+off else sp=sp-1 end"]);
  H.push(["NOT", "st[sp]=not st[sp]"]);
  H.push(["NEG", "st[sp]=-st[sp]"]);
  H.push(["LEN", "st[sp]=#st[sp]"]);
  H.push(["BNOT", "st[sp]=bit32.bnot(st[sp])"]);
  const binLua = { ADD: "+", SUB: "-", MUL: "*", DIV: "/", IDIV: "//", MOD: "%", POW: "^",
    EQ: "==", NE: "~=", LT: "<", LE: "<=", GT: ">", GE: ">=" };
  for (const [op, sym] of Object.entries(binLua)) {
    H.push([op, `local y=st[sp];local x=st[sp-1];sp=sp-1;st[sp]=x${sym}y`]);
  }
  H.push(["CONCAT", "local s=st[sp-a+1];for j=sp-a+2,sp do s=s..st[j] end;sp=sp-a+1;st[sp]=s"]);
  H.push(["BAND", "local y=st[sp];local x=st[sp-1];sp=sp-1;st[sp]=@@band@@(x,y)"]);
  H.push(["BOR", "local y=st[sp];local x=st[sp-1];sp=sp-1;st[sp]=@@bor@@(x,y)"]);
  H.push(["BXOR", "local y=st[sp];local x=st[sp-1];sp=sp-1;st[sp]=@@bxor@@(x,y)"]);
  H.push(["SHL", "local y=st[sp];local x=st[sp-1];sp=sp-1;st[sp]=@@lsh@@(x,y)"]);
  H.push(["SHR", "local y=st[sp];local x=st[sp-1];sp=sp-1;st[sp]=@@rsh@@(x,y)"]);
  H.push(["CLOSURE", "local p2=@@protos@@[a];if not p2.c then @@loadp@@(a) end;local ups={};for j=1,#p2.u do local d=p2.u[j];if d[1]==1 then ups[j-1]=slots[d[2]] else ups[j-1]=up[d[2]] end end;sp=sp+1;local ci2=a;st[sp]=function(...) return @@run@@(ci2,ups,...) end"]);
  H.push(["VARARG", "for j=1,a do sp=sp+1;st[sp]=va[vp+j] end"]);
  H.push(["VARARGTOP", "for j=vp+1,nva do sp=sp+1;st[sp]=va[j] end"]);
  H.push(["SETLIST", "local m=sp;while st[m]~=@@MRK@@ do m=m-1 end;local t=slots[a].v;local ix=b;for j=m+1,sp do t[ix]=st[j];ix=ix+1 end;sp=m-1"]);
  H.push(["MARK", "sp=sp+1;st[sp]=@@MRK@@"]);
  H.push(["TOSTRING", "st[sp]=@@ts@@(st[sp])"]);
  H.push(["JUNK", "local _=(a*3+b)%11"]);
  H.push(["TFORPREP", "if type(slots[a].v)==\"table\" then slots[a+1].v=slots[a].v;slots[a+2].v=nil;slots[a].v=@@NF@@ end"]);

  const bodyOf = {};
  for (const [op, body] of H) bodyOf[op] = body;
  const chainEntries = [];
  for (const [op, body] of H) chainEntries.push([opNum[op], body]);
  for (const op of aliasTargets) chainEntries.push([aliasNum[op], bodyOf[op]]);
  shuffle(chainEntries);
  const chain = chainEntries.map(([num, body], i) => `${i ? "elseif" : "if"} op==${num} then ${body} `).join("") + "else error(\"!\") end";
  tpl = tpl.replace("<HANDLERS>", chain);
  tpl = tpl.replace(/@@ENTRY@@/g, String(entryIdx));
  tpl = tpl.replace(/@@KN@@/g, String(compiled.constList.length));
  tpl = tpl.replace(/@@GSUM_EXPECT@@/g, String(gsumExpect));
  tpl = tpl.replace(/@@SELF_TEST@@/g, String(stEntry));
  tpl = tpl.replace(/@@SELF_EXPECT@@/g, String(stExpect));

  const subst = makeSubst(nextName, {
    sbyte: api.sbyte, schar: api.schar, tcat: api.tcat,
    bxor: api.bxor, bor: api.bor, band: api.band, lsh: api.lsh, rsh: api.rsh,
    dec: decVar, b64: b64Fn, alpha: alphaVar,
    poolv: poolVar, mapv: mapVar, keyv: keyVar, cachev: cacheVar,
  });
  const out = `return(function(...)\n${apiDecl}\n${subst(tpl)}\nend)(...)`;
  return out;
}

// === ASCII ART HEADER (TETAP UTUH) ===
const GLYPH = {
  V: ["█   █", "█   █", "█   █", " █ █ ", "  █  "],
  A: [" ███ ", "█   █", "█████", "█   █", "█   █"],
  J: ["  ███", "    █", "    █", "█   █", " ███ "],
  E: ["█████", "█    ", "████ ", "█    ", "█████"],
  S: [" ████", "█    ", " ███ ", "    █", "████ "],
  T: ["█████", "  █  ", "  █  ", "  █  ", "  █  "],
  Y: ["█   █", " █ █ ", "  █  ", "  █  ", "  █  "],
  O: [" ███ ", "█   █", "█   █", "█   █", " ███ "],
  B: ["████ ", "█   █", "████ ", "█   █", "████ "],
  F: ["█████", "█    ", "████ ", "█    ", "█    "],
  U: ["█   █", "█   █", "█   █", "█   █", " ███ "]
};
const BW = 76;
let COLS = 72;

function measureCols() {
  const ta = document.getElementById("output");
  const cs = getComputedStyle(ta);
  const ctx = document.createElement("canvas").getContext("2d");
  ctx.font = `${cs.fontSize} ${cs.fontFamily}`;
  const cw = ctx.measureText("M").width || 8;
  const inner = ta.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  return Math.max(BW + 2, Math.floor(inner / cw));
}
function center(s, width) {
  const left = Math.floor((width - s.length) / 2);
  return " ".repeat(Math.max(0, left)) + s;
}
function bigRows(word) {
  const rows = [];
  for (let r = 0; r < 5; r++) {
    rows.push(word.split("").map(ch => GLYPH[ch][r].padEnd(5)).join(" "));
  }
  return rows;
}

function breakStatements(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j += 2; else j++;
      }
      j = Math.min(src.length, j + 1);
      out += src.slice(i, j); i = j; continue;
    }
    if (c === "[") {
      const m = /^\[(=*)\[/.exec(src.slice(i));
      if (m) {
        const close = "]" + m[1] + "]";
        const e = src.indexOf(close, i + m[0].length);
        const end = e < 0 ? src.length : e + close.length;
        out += src.slice(i, end); i = end; continue;
      }
    }
    if (c === ";") { out += ";\n"; i++; continue; }
    out += c; i++;
  }
  return out;
}

function needsLuaSpace(a, b) {
  const wordA = a.type === "kw" || a.type === "id" || a.type === "num";
  const wordB = b.type === "kw" || b.type === "id" || b.type === "num";
  if (wordA && wordB) return true;
  if (a.type === "num" && b.text.startsWith(".")) return true;
  if ((a.type === "str" || a.type === "longstr" || a.type === "interp") && wordB) return true;
  if (wordA && (b.type === "str" || b.type === "longstr" || b.type === "interp")) return true;
  const at = a.text, bt = b.text;
  if (at.endsWith("-") && bt.startsWith("-")) return true;
  if (at.endsWith("/") && bt.startsWith("/")) return true;
  if (at.endsWith("[") && (bt.startsWith("[") || bt.startsWith("="))) return true;
  if (at.endsWith("~") && bt.startsWith("=")) return true;
  if (at.endsWith("<") && (bt.startsWith("<") || bt.startsWith("="))) return true;
  if (at.endsWith(">") && (bt.startsWith(">") || bt.startsWith("="))) return true;
  if (at.endsWith("=") && bt.startsWith("=")) return true;
  if (at.endsWith("/") && bt.startsWith("=")) return true;
  if (at.endsWith(".") && bt.startsWith(".")) return true;
  return false;
}

function minifyLua(src) {
  const tokens = tokenize(src);
  let out = "";
  let prev = null;
  for (const t of tokens) {
    if (prev && needsLuaSpace(prev, t)) out += " ";
    out += t.text;
    prev = t;
  }
  return out;
}

document.getElementById("run").onclick = () => {
  const src = document.getElementById("input").value;
  const resultEl = document.getElementById("result");
  const out = document.getElementById("output");
  const statEl = document.getElementById("stat");

  if (!src.trim()) {
    resultEl.hidden = false;
    out.value = "";
    statEl.textContent = "Input kosong — tempel script atau pilih file .lua dulu.";
    return;
  }

  const opts = {
    enc: document.getElementById("optEnc").checked,
    rename: document.getElementById("optRen").checked,
    num: document.getElementById("optNum").checked,
    vm: document.getElementById("optVm").checked,
    minify: document.getElementById("optMin").checked
  };

  let result;
  try {
    const nextName = makeNameGen();
    result = obfuscateSource(src, opts, nextName);
    if (opts.vm) {
      result = wrapInVM(result, nextName);
      const nestEl = document.getElementById("optNest");
      if (!nestEl || nestEl.checked) {
        result = wrapInVM(result, nextName);
      }
    }
    if (opts.minify) {
      result = minifyLua(result);
    } else {
      result = breakStatements(result);
    }
  } catch (e) {
    resultEl.hidden = false;
    out.value = "";
    statEl.textContent = "Gagal obfuscate: " + (e && e.message ? e.message : String(e));
    return;
  }

  resultEl.hidden = false;
  COLS = measureCols();

  const title = [...bigRows("VAJESTY"), "", ...bigRows("OBFUS")]
    .map(l => (l ? center(l, COLS) : ""))
    .join("\n");

  const bannerInner = [
    "",
    "PROTECTED BY Vajesty SECURITY SYSTEM",
    "OBFUSCATED & ENCRYPTED CODE",
    ""
  ].map(t => {
    const left = Math.floor((BW - t.length) / 2);
    return "║" + " ".repeat(Math.max(0, left)) + t + " ".repeat(Math.max(0, BW - t.length - left)) + "║";
  });
  const boxPad = " ".repeat(Math.max(0, Math.floor((COLS - (BW + 2)) / 2)));
  const banner = [
    "╔" + "═".repeat(BW) + "╗",
    ...bannerInner,
    "╚" + "═".repeat(BW) + "╝"
  ].map(l => boxPad + l).join("\n");

  out.value = "--[==[\n" + title + "\n\n" + banner + "\n]==]\n" + result;
  statEl.textContent =
    `Asli: ${src.length} karakter → Hasil: ${result.length} karakter, ${result.split("\n").length} baris` + (opts.vm ? " (Bytecode VM Aktif)" : " (Standalone)");
};

document.getElementById("copy").onclick = async () => {
  const out = document.getElementById("output");
  const stat = document.getElementById("stat");
  try {
    await navigator.clipboard.writeText(out.value);
    stat.textContent = "Hasil disalin.";
  } catch (e) {
    out.select();
    stat.textContent = "Gagal menyalin otomatis, tekan Ctrl+C.";
  }
};

// ---- file upload + download (.vajes.lua) ----
let loadedName = "";

function baseName(fileName) {
  const parts = String(fileName || "").split(/[\\/]/);
  const last = parts[parts.length - 1] || "";
  return last.replace(/\.(lua|luau|txt)$/i, "");
}

function downloadedName() {
  const base = baseName(loadedName) || "script";
  return base + ".vajes.lua";
}

document.getElementById("fileInput").onchange = (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    document.getElementById("input").value = String(reader.result || "");
    loadedName = file.name;
    document.getElementById("fileName").textContent = file.name + " (siap diobfuscate)";
    document.getElementById("stat").textContent = "File dimuat: " + file.name;
    document.getElementById("result").hidden = true;
  };
  reader.onerror = () => {
    document.getElementById("fileName").textContent = "Gagal membaca file.";
  };
  reader.readAsText(file);
};

document.getElementById("download").onclick = () => {
  const out = document.getElementById("output");
  const stat = document.getElementById("stat");
  const text = out.value || "";
  if (!text) {
    stat.textContent = "Belum ada hasil untuk diunduh. Klik Obfuscate dulu.";
    return;
  }
  const name = downloadedName();
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  stat.textContent = "Diunduh sebagai " + name;
};
