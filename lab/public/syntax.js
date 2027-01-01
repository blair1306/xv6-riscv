const C_WORDS = new Set(("auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while _Bool _Atomic _Static_assert").split(" "));
const C_TYPES = new Set(("uint8 uint16 uint32 uint64 int8 int16 int32 int64 size_t ssize_t uintptr_t").split(" "));
const RV_MNEMONICS = new Set(("add addi addiw addw sub subw mul mulh mulhu mulhsu div divu divw divuw rem remu remw remuw and andi or ori xor xori sll slli sllw slliw srl srli srlw srliw sra srai sraw sraiw lb lbu lh lhu lw lwu lwsp ld ldsp sb sh sw swsp sd sdsp beq bne blt bge bltu bgeu beqz bnez blez bgez bltz bgtz j jal jalr jr ret call tail lui auipc addi16sp addi4spn mv li la nop ecall ebreak mret sret wfi csrrw csrrs csrrc csrrwi csrrsi csrrci fence fence.i lr.w lr.d sc.w sc.d amoadd.w amoadd.d amoswap.w amoswap.d amoxor.w amoxor.d amoand.w amoand.d amoor.w amoor.d amomin.w amomax.w flw fld fsw fsd fadd.s fadd.d fmul.s fmul.d fsub.s fsub.d fdiv.s fdiv.d").split(" "));
const RV_REG = /^(?:[xf](?:[0-9]|[12][0-9]|3[01])|zero|ra|sp|gp|tp|fp|t[0-6]|s(?:[0-9]|10|11)|a[0-7])$/;
// Tokenize a C window with the true incoming block-comment state, even when
// the display window begins in the middle of a file.
export function tokenizeCWindow(lines, start, end) {
  let block = false;
  for (let i = 0; i < start; i++) block = scanCLine(lines[i] || "", block, null);
  const result = [];
  for (let i = start; i <= end; i++) {
    const tokens = [];
    block = scanCLine(lines[i] || "", block, tokens);
    result.push(tokens);
  }
  return result;
}
function scanCLine(line, block, out) {
  let i = 0;
  const add = (kind, text) => { if (out) out.push({ kind, text }); };
  while (i < line.length) {
    const s = i;
    if (block) {
      const close = line.indexOf("*/", i);
      i = close < 0 ? line.length : close + 2;
      add("comment", line.slice(s, i)); if (close < 0) break;
      block = false; continue;
    }
    if (/\s/.test(line[i])) { while (i < line.length && /\s/.test(line[i])) i++; add("", line.slice(s, i)); continue; }
    if (line.startsWith("//", i)) { add("comment", line.slice(i)); break; }
    if (line.startsWith("/*", i)) { const close = line.indexOf("*/", i + 2); if (close < 0) { add("comment", line.slice(i)); block = true; break; } i = close + 2; add("comment", line.slice(s, i)); continue; }
    if (line[i] === "#" && line.slice(0, i).trim() === "") { add("preprocessor", line.slice(i)); break; }
    if (line[i] === '"' || line[i] === "'") {
      const q = line[i++]; let escaped = false;
      while (i < line.length) { const c = line[i++]; if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === q) break; }
      add("string", line.slice(s, i)); continue;
    }
    const rest = line.slice(i);
    const num = /^(?:0[xX][\da-fA-F]+(?:[uUlL]*)|0[bB][01]+(?:[uUlL]*)|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?(?:[uUlLfF]*)?)/.exec(rest);
    const word = /^[A-Za-z_]\w*/.exec(rest);
    if (num) { i += num[0].length; add("number", num[0]); continue; }
    if (word) { i += word[0].length; const w = word[0]; add(C_WORDS.has(w) ? "keyword" : C_TYPES.has(w) ? "type" : "", w); continue; }
    i++;
    add("", line.slice(s, i));
  }
  return block;
}

export function tokenizeDisasm(text) {
  const out = [];
  const add = (kind, value) => out.push({ kind, text: value });
  let i = 0;
  let instructionSeen = false;
  while (i < text.length) {
    const s = i, ch = text[i];
    if (/\s/.test(ch)) { while (/\s/.test(text[i] || "")) i++; add("", text.slice(s, i)); continue; }
    if (ch === "#" || text.startsWith("//", i)) { add("comment", text.slice(i)); break; }
    const quoted = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.exec(text.slice(i));
    if (quoted) { i += quoted[0].length; add("string", quoted[0]); continue; }
    const symbolTarget = /^<[^>\n]*>/.exec(text.slice(i));
    if (symbolTarget) { i += symbolTarget[0].length; add("target", symbolTarget[0]); continue; }
    const target = /^(?:0x)?[0-9a-fA-F]+\s*<[^>\n]*>/.exec(text.slice(i));
    if (target) { i += target[0].length; add("target", target[0]); continue; }
    const id = /^[A-Za-z_.$][\w.$]*/.exec(text.slice(i));
    if (id) {
      i += id[0].length; const word = id[0], low = word.toLowerCase();
      const firstWord = !instructionSeen;
      const mnemonic = firstWord && RV_MNEMONICS.has(low.replace(/^c\./, ""));
      const directive = firstWord && /^\./.test(word);
      if (mnemonic || directive) instructionSeen = true;
      add(mnemonic ? "mnemonic" : directive ? "directive" : RV_REG.test(low) ? "register" : "", word); continue;
    }
    if (/^[+-]?(?:0x[0-9a-f]+|\d+)/i.test(text.slice(i))) {
      const m = /^[+-]?(?:0x[0-9a-f]+|\d+)/i.exec(text.slice(i))[0]; i += m.length; add("number", m); continue;
    }
    i++; add("", text.slice(s, i));
  }
  return out;
}

export function appendTokens(parent, tokens) {
  const frag = document.createDocumentFragment();
  for (const token of tokens) {
    if (!token.kind) frag.append(document.createTextNode(token.text));
    else { const span = document.createElement("span"); span.className = `syntax-${token.kind}`; span.textContent = token.text; frag.append(span); }
  }
  parent.append(frag);
}
